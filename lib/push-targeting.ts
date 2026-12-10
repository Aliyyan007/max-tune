// Server-side routing keys for per-browser web-push delivery.
// Job ids alone are not ownership identities because queue dedupe can attach a
// second browser to an already-running job; each job therefore carries a small
// Redis set of the browser/device ids waiting for its completion.
import crypto from 'crypto';
import { cmd } from '@/lib/queue';

const JOB_PUSH_TTL = 24 * 3600;
const DEVICE_RE = /^[a-f0-9]{32,64}$/;

export function normalizePushDevice(value: unknown): string {
    const device = String(value ?? '').trim().toLowerCase();
    return DEVICE_RE.test(device) ? device : '';
}

export function pushDeviceIndexKey(device: string): string {
    return `pushsubs:device:${crypto.createHash('sha256').update(device).digest('hex').slice(0, 24)}`;
}

export async function registerJobPushDevice(jobId: string, device: string): Promise<void> {
    if (!jobId || !normalizePushDevice(device)) return;
    const key = `jobpush:${jobId}`;
    try {
        await cmd('SADD', key, device);
        await cmd('EXPIRE', key, JOB_PUSH_TTL);
    } catch {}
}

export async function jobPushDevices(jobId: string): Promise<string[]> {
    try {
        const values = (await cmd('SMEMBERS', `jobpush:${jobId}`).catch(() => [])) ?? [];
        return (Array.isArray(values) ? values : []).map(String).filter((v) => DEVICE_RE.test(v));
    } catch {
        return [];
    }
}

// Pure targeting predicate kept separate from Redis/web-push I/O so the privacy
// boundary is testable. Empty legacy job lists are deliberately not wildcards.
export function pushSubscriptionMatchesJob(sub: any, jobId: string, targetDevices: ReadonlySet<string>): boolean {
    const device = normalizePushDevice(sub?.device);
    const jobs: string[] = Array.isArray(sub?.jobs) ? sub.jobs.map(String) : [];
    if (device && targetDevices.has(device)) return true;
    return targetDevices.size === 0 && jobs.includes(jobId);
}
