import { cmd, queueEnabled } from './queue';
import { effectiveWorkerSecret } from './fleet-config';

const REGISTRY_CACHE_MS = 10_000;
const WORKER_HEARTBEAT_FRESH_MS = 120_000;

let registryCache: { at: number; urls: string[] } | null = null;

function normalizeHttpUrl(raw: unknown): string | null {
    const value = String(raw ?? '').trim();
    if (!value) return null;
    try {
        const url = new URL(value);
        if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
        return url.origin;
    } catch {
        return null;
    }
}

function staticWorkerUrls(): string[] {
    const values = [
        ...(process.env.WORKER_WAKE_URLS ?? '').split(','),
        process.env.WORKER_PUBLIC_URL ?? ''
    ];
    return [...new Set(values.map(normalizeHttpUrl).filter((u): u is string => !!u))];
}

function hashToObject(raw: unknown): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (Array.isArray(raw)) {
        for (let i = 0; i + 1 < raw.length; i += 2) out[String(raw[i])] = raw[i + 1];
    } else if (raw && typeof raw === 'object') {
        Object.assign(out, raw);
    }
    return out;
}

async function registeredWorkerUrls(): Promise<string[]> {
    if (!queueEnabled()) return [];
    if (registryCache && Date.now() - registryCache.at < REGISTRY_CACHE_MS) return registryCache.urls;
    const raw = await cmd('HGETALL', 'workers').catch(() => null);
    const rows = hashToObject(raw);
    const now = Date.now();
    const urls: string[] = [];
    for (const value of Object.values(rows)) {
        try {
            const worker = typeof value === 'string' ? JSON.parse(value) : value;
            const url = normalizeHttpUrl(worker?.publicUrl);
            if (url && now - Number(worker?.at ?? 0) < WORKER_HEARTBEAT_FRESH_MS) urls.push(url);
        } catch {}
    }
    const unique = [...new Set(urls)];
    registryCache = { at: now, urls: unique };
    return unique;
}

export async function notifyWorkersWake(): Promise<number> {
    const secret = effectiveWorkerSecret();
    if (!secret || secret.length < 32) return 0;
    const urls = [...new Set([...staticWorkerUrls(), ...(await registeredWorkerUrls().catch(() => []))])];
    if (!urls.length) return 0;
    const results = await Promise.allSettled(urls.map(async (base) => {
        const res = await fetch(`${base}/wake`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${secret}` },
            redirect: 'manual',
            signal: AbortSignal.timeout(8_000)
        });
        return res.ok;
    }));
    return results.filter((r) => r.status === 'fulfilled' && r.value).length;
}
