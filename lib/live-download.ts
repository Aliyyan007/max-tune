import crypto from 'crypto';

// Direct-worker artifact fast lane. The token is derived from the shared job
// encryption secret rather than stored in Redis, so web and worker independently
// agree on it without exposing it in public job-status responses.
export function workerPublicBase(): string {
    const explicit = (process.env.WORKER_PUBLIC_URL ?? '').trim().replace(/\/+$/, '');
    if (explicit) return explicit;
    if (process.env.NODE_ENV !== 'production') return `http://127.0.0.1:${process.env.WORKER_PORT ?? 3101}`;
    return '';
}

export function liveDownloadsEnabled(): boolean {
    return process.env.LIVE_DOWNLOADS !== '0' && !!process.env.JOB_PAYLOAD_ENCRYPTION_KEY && !!workerPublicBase();
}

export function liveTokenForJob(jobId: string): string {
    const secret = process.env.JOB_PAYLOAD_ENCRYPTION_KEY;
    if (!secret) return '';
    return crypto.createHmac('sha256', secret).update(`live-download:${jobId}`).digest('hex');
}

export function liveUrlForJob(jobId: string): string | null {
    if (!liveDownloadsEnabled()) return null;
    return `${workerPublicBase()}/live/${jobId}?token=${liveTokenForJob(jobId)}`;
}

// Multi-worker routing: the live artifact exists only on the worker that
// produced it, so a fleet cannot rely on one static WORKER_PUBLIC_URL. Workers
// advertise their public base in the `workers` registry heartbeat; given the
// claiming worker's id, resolve its URL. Falls back to the static single-worker
// configuration when the registry entry is missing/stale (backward compatible).
export async function liveUrlForJobRouted(jobId: string, workerId: string | undefined): Promise<string | null> {
    if (!liveDownloadsEnabled()) return null;
    let base = '';
    if (workerId) {
        try {
            const { cmd } = await import('@/lib/queue');
            const raw = await cmd('HGET', 'workers', workerId).catch(() => null);
            if (raw) {
                const entry = JSON.parse(String(raw));
                const fresh = Number(entry?.at ?? 0) > Date.now() - 90_000;
                const url = String(entry?.publicUrl ?? '').trim().replace(/\/+$/, '');
                if (fresh && /^https?:\/\//.test(url)) base = url;
            }
        } catch {}
    }
    if (!base) base = workerPublicBase();
    if (!base) return null;
    return `${base}/live/${jobId}?token=${liveTokenForJob(jobId)}`;
}

export function validLiveToken(jobId: string, token: string): boolean {
    const expected = liveTokenForJob(jobId);
    if (!expected || !token) return false;
    const a = Buffer.from(expected);
    const b = Buffer.from(String(token));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Server-side HEAD check on a worker live-artifact URL. Used ONLY for
// post-completion ephemeral (preview) delivery — the pre-completion hot
// handoff never probes, per the pipeline contract. Ephemeral artifacts are
// the worker lane's only copy: redirecting a browser navigation into a dead
// lane (worker restart wiped the staged file) would hand the user a useless
// error page, so the web confirms existence first. 'unknown' means the probe
// itself was inconclusive — callers should redirect optimistically rather
// than condemn a probably-alive artifact.
export async function probeLiveArtifact(url: string, timeoutMs = 4000): Promise<'ok' | 'gone' | 'unknown'> {
    try {
        const r = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(timeoutMs) });
        if (r.status >= 200 && r.status < 300) return 'ok';
        if (r.status === 410 || r.status === 404) return 'gone';
        // 202/429/5xx: saturated or not-ready — transient, not proof of absence.
        return 'unknown';
    } catch {
        return 'unknown';
    }
}
