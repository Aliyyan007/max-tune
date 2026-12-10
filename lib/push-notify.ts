// Server/worker-side web-push fan-out.
//
// When a job completes, only browser subscriptions whose random per-device
// identity registered interest in that job get a "download ready" push.
// Delivery is best-effort and fully optional — the artifact is durable in R2
// either way; the push is only the doorbell that brings the user back to
// collect it.
import { cmd, queueEnabled } from '@/lib/queue';
import { jobPushDevices, normalizePushDevice, pushDeviceIndexKey, pushSubscriptionMatchesJob } from '@/lib/push-targeting';

let webpush: any = null;
let configured = false;

async function getWebPush() {
    if (webpush) return webpush;
    try {
        const mod = await import('web-push');
        webpush = mod.default ?? mod;
        const pub = process.env.VAPID_PUBLIC_KEY;
        const priv = process.env.VAPID_PRIVATE_KEY;
        if (pub && priv) {
            webpush.setVapidDetails(process.env.VAPID_SUBJECT ?? 'mailto:admin@localhost', pub, priv);
            configured = true;
        }
    } catch {}
    return configured ? webpush : null;
}

export function pushEnabled(): boolean {
    return queueEnabled() && !!(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
}

// Fan a completion push out to every subscription listing this job id.
// Returns the number of notifications successfully handed to push services.
export async function notifyJobCompleted(jobId: string, title: string, body: string): Promise<number> {
    if (!pushEnabled()) return 0;
    const wp = await getWebPush();
    if (!wp) return 0;
    try {
        // Fleet-wide idempotency: lease recovery can occasionally produce a
        // duplicate completion path, but a job must only ring the doorbell once.
        // The atomic NX claim prevents concurrent workers/web replicas from
        // fanning the same job notification out twice.
        const firstSender = await cmd('SET', `pushsent:${jobId}`, String(Date.now()), 'PX', 24 * 3600 * 1000, 'NX').catch(() => null);
        if (firstSender !== 'OK') return 0;
        const targetDevices = await jobPushDevices(jobId);
        const targetSet = new Set(targetDevices);
        // New jobs are routed by random per-browser device ids. Prefer the
        // per-device subscription index, but fall back to the full registry if
        // an index write was lost. While pre-device jobs age out (24h), an
        // unrouted job may still use the legacy exact-job list — never an
        // empty list, which used to mean an unintended broadcast.
        const indexed = targetDevices.length
            ? (await Promise.all(targetDevices.map((device) => cmd('SMEMBERS', pushDeviceIndexKey(device)).catch(() => [])))).flat().map(String)
            : [];
        const keys: string[] = indexed.length
            ? [...new Set(indexed)]
            : ((await cmd('SMEMBERS', 'pushsubs:index').catch(() => [])) ?? []);
        if (!keys.length) return 0;
        const payload = JSON.stringify({
            title,
            body,
            tag: `maxtune-job-${jobId}`,
            url: '/',
            icon: '/icons/maxtune-192.png',
            badge: '/icons/maxtune-192.png'
        });
        let sent = 0;
        await Promise.all(
            keys.map(async (k) => {
                const raw = await cmd('GET', k).catch(() => null);
                if (!raw) {
                    await cmd('SREM', 'pushsubs:index', k).catch(() => {});
                    return;
                }
                let sub: any = null;
                try {
                    sub = JSON.parse(String(raw));
                } catch {}
                if (!sub?.endpoint || !sub?.keys?.p256dh) return;
                // Privacy boundary: completion pushes go only to the browser
                // identity attached to this job. Legacy subscriptions created
                // before device ids existed may match an exact job id, but an
                // empty jobs list is never a wildcard broadcast.
                const device = normalizePushDevice(sub.device);
                if (!pushSubscriptionMatchesJob(sub, jobId, targetSet)) return;
                try {
                    await wp.sendNotification(
                        { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } },
                        payload,
                        { TTL: 86400 }
                    );
                    sent++;
                } catch (e: any) {
                    // 404/410 = subscription expired or revoked — prune it.
                    if (e?.statusCode === 404 || e?.statusCode === 410) {
                        if (device) await cmd('SREM', pushDeviceIndexKey(device), k).catch(() => {});
                        await cmd('DEL', k).catch(() => {});
                        await cmd('SREM', 'pushsubs:index', k).catch(() => {});
                    }
                }
            })
        );
        return sent;
    } catch {
        return 0;
    }
}
