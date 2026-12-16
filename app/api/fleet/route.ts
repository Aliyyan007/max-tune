import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { cmd, jobGet, queueEnabled } from '@/lib/queue';
import { clientIp, rateLimit, rateLimitReset } from '@/lib/rate-limit';
import { collectWorkerBootstrapEnv, effectiveDecryptorSecret, effectiveWorkerSecret } from '@/lib/fleet-config';
import { notifyJobCompleted, pushEnabled } from '@/lib/push-notify';

export const runtime = 'nodejs';

function secretEquals(a: string, b: string): boolean {
    if (!a || !b) return false;
    const ha = crypto.createHash('sha256').update(a).digest();
    const hb = crypto.createHash('sha256').update(b).digest();
    return crypto.timingSafeEqual(ha, hb);
}

function bearerToken(request: NextRequest): string {
    const h = request.headers.get('authorization') ?? '';
    const m = /^Bearer\s+(.+)$/i.exec(h.trim());
    return m?.[1]?.trim() ?? '';
}

function validSecret(secret: string | undefined): secret is string {
    // 32 bytes hex-encoded is 64 chars. 32 chars is the absolute floor for a
    // random alphanumeric secret; anything shorter is not accepted as a fleet
    // root credential.
    return !!secret && secret.length >= 32;
}

function json(body: any, status = 200) {
    return NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

function privateHost(hostname: string): boolean {
    const h = hostname.toLowerCase();
    if (h === 'localhost' || h === '::1' || h.endsWith('.localhost')) return true;
    if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
    const m172 = /^172\.(\d+)\./.exec(h);
    if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
    return h.startsWith('fc') || h.startsWith('fd') || h === '[::1]';
}

function validateWrapperUrl(raw: unknown): { url?: string; error?: string } {
    const value = String(raw ?? '').trim().replace(/\/+$/, '');
    if (!value) return { error: 'wrapper url required' };
    let parsed: URL;
    try {
        parsed = new URL(value);
    } catch {
        return { error: 'wrapper url is invalid' };
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) return { error: 'wrapper url must be http or https' };
    if (parsed.username || parsed.password) return { error: 'wrapper url must not contain credentials' };
    if (parsed.pathname !== '/' || parsed.search || parsed.hash) return { error: 'wrapper url must be the service origin only' };
    if (process.env.NODE_ENV === 'production' && process.env.ALLOW_PRIVATE_WRAPPER_URLS !== '1' && privateHost(parsed.hostname)) {
        return { error: 'private/loopback wrapper urls cannot be registered remotely in production' };
    }
    return { url: parsed.origin + (parsed.port ? '' : '') };
}

// POST /api/fleet — authenticated machine-to-machine control plane.
// Actions:
//   worker-bootstrap         bootstrap a standalone worker's allowlisted env
//   push-complete            relay a verified completion push through web-held VAPID keys
//   register-apple-wrapper   heartbeat/register one decryptor
//   deregister-apple-wrapper graceful decryptor shutdown
//   decryptor-session-push   store an encrypted decryptor session blob in R2
//   decryptor-session-pull   retrieve an encrypted decryptor session blob
export async function POST(request: NextRequest) {
    const ip = clientIp(request.headers);
    const rlKey = `fleet:${ip}`;
    if (!(await rateLimit(rlKey, 40, 600))) return json({ success: false, error: 'too many fleet requests' }, 429);

    const body = await request.json().catch(() => null);
    const action = String(body?.action ?? '');
    const token = bearerToken(request);
    const expected = action === 'worker-bootstrap' || action === 'push-complete' ? effectiveWorkerSecret() : effectiveDecryptorSecret();
    if (!validSecret(expected)) {
        return json({ success: false, error: 'fleet secret is not configured on the main service' }, 503);
    }
    if (!secretEquals(token, expected)) {
        return json({ success: false, error: 'invalid fleet secret' }, 401);
    }
    await rateLimitReset(rlKey);

    try {
        if (action === 'worker-bootstrap') {
            return json({
                success: true,
                data: {
                    env: collectWorkerBootstrapEnv(),
                    generatedAt: Date.now()
                }
            });
        }

        if (action === 'push-complete') {
            const jobId = String(body?.jobId ?? '').trim();
            if (!/^[A-Za-z0-9_-]{8,128}$/.test(jobId)) return json({ success: false, error: 'valid jobId required' }, 400);
            const j = await jobGet(jobId).catch(() => null);
            if (!j || j.stage !== 'done') return json({ success: false, error: 'job is not complete' }, 409);
            const clean = (v: unknown, max: number) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
            const sent = pushEnabled()
                ? await notifyJobCompleted(
                    jobId,
                    clean(body?.title, 120) || 'Download ready',
                    clean(body?.body, 240) || 'Your download is ready — tap to download it.'
                )
                : 0;
            return json({ success: true, data: { sent, pushConfigured: pushEnabled() } });
        }

        if (action === 'register-apple-wrapper' || action === 'deregister-apple-wrapper') {
            if (!queueEnabled()) return json({ success: false, error: 'queue redis is not configured' }, 503);
            const input = body?.wrapper ?? body ?? {};
            const checked = validateWrapperUrl(input?.url);
            if (!checked.url) return json({ success: false, error: checked.error }, 400);
            const holder = crypto.createHash('sha256').update(token).digest('hex').slice(0, 24);
            const existingRaw = await cmd('HGET', 'applewrappers', checked.url).catch(() => null);
            let existing: any = null;
            try { existing = existingRaw ? JSON.parse(String(existingRaw)) : null; } catch {}
            if (existing?.holder && existing.holder !== holder) {
                return json({ success: false, error: 'wrapper registration is owned by a different fleet credential' }, 409);
            }
            if (action === 'deregister-apple-wrapper') {
                await cmd('HDEL', 'applewrappers', checked.url);
                return json({ success: true, data: { deregistered: true } });
            }

            const regions = Array.isArray(input?.regions)
                ? input.regions.map((r: any) => String(r).trim().toLowerCase()).filter((r: string) => /^[a-z]{2}$/.test(r)).slice(0, 16)
                : [];
            if (!regions.length) return json({ success: false, error: 'wrapper must report at least one Apple storefront region' }, 400);
            const entry = {
                url: checked.url,
                regions,
                version: String(input?.version ?? '').slice(0, 80) || undefined,
                host: String(input?.host ?? '').slice(0, 120) || undefined,
                authRequired: input?.authRequired !== false,
                transport: input?.transport === 'https-pinned' || input?.transport === 'https' ? input.transport : input?.transport === 'http-auth' ? 'http-auth' : 'http',
                tlsFingerprint: String(input?.tlsFingerprint ?? '').replace(/[^A-Fa-f0-9:]/g, '').slice(0, 128) || undefined,
                maxConcurrency: Math.max(1, Math.min(8, Number(input?.maxConcurrency ?? 1) || 1)),
                holder,
                registeredBy: 'fleet-api',
                at: Date.now()
            };
            await cmd('HSET', 'applewrappers', checked.url, JSON.stringify(entry));
            return json({ success: true, data: { registered: true, url: checked.url, at: entry.at } });
        }

        // Encrypted decryptor-session relay. The standalone decryptor services
        // hold no R2 credentials — they replicate their AES-GCM-encrypted Apple
        // session snapshots through here so a Render redeploy never costs a
        // re-login. Blobs are opaque ciphertext to this service; the plaintext
        // key is derived from the fleet secret on the decryptor side.
        if (action === 'decryptor-session-push' || action === 'decryptor-session-pull') {
            const { validInstanceName, sessionBlobPut, sessionBlobGet } = await import('@/lib/decryptor-session-store');
            const instance = validInstanceName(body?.instance);
            if (!instance) return json({ success: false, error: 'valid instance name required (lowercase alphanumeric/dash)' }, 400);
            if (action === 'decryptor-session-push') {
                const b64 = String(body?.blob ?? '');
                if (!/^[A-Za-z0-9+/=\s]+$/.test(b64) || b64.length > 12 * 1024 * 1024) {
                    return json({ success: false, error: 'blob must be base64 within the size cap' }, 400);
                }
                const blob = Buffer.from(b64.replace(/\s+/g, ''), 'base64');
                const stored = await sessionBlobPut(instance, blob);
                return json({ success: true, data: { stored: true, instance, size: stored.size } });
            }
            const blob = await sessionBlobGet(instance);
            if (!blob) return json({ success: false, error: `no session blob found for instance '${instance}'` }, 404);
            return json({ success: true, data: { instance, blob: blob.toString('base64') } });
        }

        return json({ success: false, error: `unknown fleet action ${action}` }, 400);
    } catch (e: any) {
        return json({ success: false, error: String(e?.message ?? 'fleet operation failed').slice(0, 240) }, 500);
    }
}
