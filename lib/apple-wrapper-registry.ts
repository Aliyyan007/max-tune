// Apple decryptor fleet registry and distributed wrapper leases.
import crypto from 'crypto';
import { cmd, queueEnabled } from '@/lib/queue';

export type RegisteredWrapper = {
    url: string;
    regions: string[];
    at: number;
    version?: string;
    host?: string;
    authRequired?: boolean;
    transport?: string;
    tlsFingerprint?: string;
    maxConcurrency?: number;
    stale?: boolean;
};

const REGISTRY_KEY = 'applewrappers';
const FRESH_MS = 120_000;
const leaseKeyFor = (url: string) => `wrapperlease2:${crypto.createHash('sha1').update(url).digest('hex').slice(0, 16)}`;

export function wrapperLeaseMs(): number {
    return Math.max(60_000, Number(process.env.WRAPPER_LEASE_MS ?? 10 * 60 * 1000) || 10 * 60 * 1000);
}

function parseList(raw: string | undefined): string[] {
    const value = String(raw ?? '').trim();
    if (!value) return [];
    try {
        const parsed = JSON.parse(value);
        if (Array.isArray(parsed)) return parsed.map((v) => String(v).trim()).filter(Boolean);
    } catch {}
    return value.split(',').map((v) => v.trim()).filter(Boolean);
}

function validWrapperUrl(url: string): boolean {
    try {
        const u = new URL(url);
        return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password;
    } catch {
        return false;
    }
}

/** Statically configured wrapper endpoints. Comma/JSON list compatibility is
 * retained, and numbered variables make multi-decryptor env files readable:
 * APPLE_WRAPPER_URL_1…16 or APPLE_DECRYPTOR_URL_1…16. Admin appleWrapperUrl,
 * when present, keeps its historical precedence over env configuration. */
export function configuredAppleWrapperUrls(adminSetting?: string): string[] {
    const values: string[] = [];
    const admin = parseList(adminSetting);
    if (admin.length) values.push(...admin);
    else {
        values.push(...parseList(process.env.APPLE_WRAPPER_URL));
        values.push(...parseList(process.env.APPLE_WRAPPER_URLS));
        for (let i = 1; i <= 16; i++) {
            values.push(...parseList(process.env[`APPLE_WRAPPER_URL_${i}`]));
            values.push(...parseList(process.env[`APPLE_DECRYPTOR_URL_${i}`]));
        }
    }
    if (!values.length && process.env.NODE_ENV !== 'production') values.push('http://127.0.0.1:12340');
    return [...new Set(values.map((u) => u.replace(/\/+$/, '')).filter(validWrapperUrl))];
}

export async function listRegisteredWrappers(opts: { includeStale?: boolean } = {}): Promise<RegisteredWrapper[]> {
    if (!queueEnabled()) return [];
    try {
        const raw = await cmd('HGETALL', REGISTRY_KEY).catch(() => null);
        const arr = Array.isArray(raw) ? raw : [];
        const now = Date.now();
        const out: RegisteredWrapper[] = [];
        for (let i = 0; i + 1 < arr.length; i += 2) {
            try {
                const entry = JSON.parse(String(arr[i + 1]));
                const url = String(entry?.url ?? arr[i]).trim().replace(/\/+$/, '');
                if (!validWrapperUrl(url)) continue;
                const at = Number(entry?.at ?? 0) || 0;
                const stale = now - at > FRESH_MS;
                if (stale && !opts.includeStale) continue;
                out.push({
                    url,
                    regions: Array.isArray(entry?.regions) ? entry.regions.map((r: any) => String(r).toLowerCase()).filter(Boolean) : [],
                    at,
                    version: entry?.version ? String(entry.version) : undefined,
                    host: entry?.host ? String(entry.host) : undefined,
                    authRequired: entry?.authRequired !== false,
                    transport: entry?.transport ? String(entry.transport) : undefined,
                    tlsFingerprint: entry?.tlsFingerprint ? String(entry.tlsFingerprint) : undefined,
                    maxConcurrency: Math.max(1, Math.min(8, Number(entry?.maxConcurrency ?? 1) || 1)),
                    stale
                });
            } catch {}
        }
        return out;
    } catch {
        return [];
    }
}

// ---------------- distributed leases ----------------
const ACQUIRE_LUA = `
local key = KEYS[1]
local holder = ARGV[1]
local now = tonumber(ARGV[2])
local ttl = tonumber(ARGV[3])
local maxc = tonumber(ARGV[4])
redis.call('ZREMRANGEBYSCORE', key, '-inf', now)
local count = redis.call('ZCARD', key)
if count >= maxc then
  local head = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local wait = 1000
  if head and head[2] then wait = math.max(250, tonumber(head[2]) - now) end
  return {0, wait}
end
redis.call('ZADD', key, now + ttl, holder)
redis.call('PEXPIRE', key, ttl + 120000)
return {1, 0}
`;
const RENEW_LUA = `
local key = KEYS[1]
local holder = ARGV[1]
local now = tonumber(ARGV[2])
local ttl = tonumber(ARGV[3])
if redis.call('ZSCORE', key, holder) == false then return 0 end
redis.call('ZADD', key, now + ttl, holder)
redis.call('PEXPIRE', key, ttl + 120000)
return 1
`;

type MemoryLeases = Map<string, Map<string, number>>;
const memoryLeases = ((globalThis as any).__appleWrapperLeases ??= new Map()) as MemoryLeases;

export type WrapperLease = {
    url: string;
    holder: string;
    release: () => Promise<boolean>;
    renew: () => Promise<boolean>;
    isLost: () => boolean;
};

export type WrapperAcquireOutcome =
    | { status: 'acquired'; lease: WrapperLease }
    | { status: 'busy'; retryAfterMs: number };

function makeWrapperLease(url: string, holder: string, ttl: number, backend: { renew: () => Promise<boolean>; release: () => Promise<boolean> }, onLeaseLost?: () => void): WrapperLease {
    let released = false;
    let lost = false;
    const timer = setInterval(() => {
        if (released) return;
        void backend.renew().then((ok) => {
            if (!ok && !lost) {
                lost = true;
                onLeaseLost?.();
            }
        }).catch(() => {});
    }, Math.max(15_000, Math.floor(ttl / 4)));
    timer.unref?.();
    return {
        url,
        holder,
        isLost: () => lost,
        renew: backend.renew,
        release: async () => {
            if (released) return false;
            released = true;
            clearInterval(timer);
            return backend.release().catch(() => false);
        }
    };
}

/** Atomically acquire a decryption slot on one wrapper. In queue mode Redis
 * errors are intentionally NOT fail-open: silently sharing a wrapper was the
 * old race this scheduler exists to remove. */
export async function tryAcquireWrapperLease(args: {
    url: string;
    holder: string;
    maxConcurrency?: number;
    leaseMs?: number;
    onLeaseLost?: () => void;
}): Promise<WrapperAcquireOutcome> {
    const ttl = args.leaseMs ?? wrapperLeaseMs();
    const maxc = Math.max(1, Math.min(8, args.maxConcurrency ?? 1));
    const now = Date.now();
    if (!queueEnabled()) {
        let leases = memoryLeases.get(args.url);
        if (!leases) memoryLeases.set(args.url, (leases = new Map()));
        for (const [holder, expiry] of leases) if (expiry <= now) leases.delete(holder);
        if (leases.size >= maxc) {
            return { status: 'busy', retryAfterMs: Math.max(250, Math.min(...leases.values()) - now) };
        }
        leases.set(args.holder, now + ttl);
        const backend = {
            renew: async () => {
                if (!leases!.has(args.holder)) return false;
                leases!.set(args.holder, Date.now() + ttl);
                return true;
            },
            release: async () => leases!.delete(args.holder)
        };
        return { status: 'acquired', lease: makeWrapperLease(args.url, args.holder, ttl, backend, args.onLeaseLost) };
    }

    const key = leaseKeyFor(args.url);
    const res = await cmd('EVAL', ACQUIRE_LUA, 1, key, args.holder, now, ttl, maxc);
    const arr = Array.isArray(res) ? res : [];
    if (Number(arr[0]) !== 1) return { status: 'busy', retryAfterMs: Math.max(250, Number(arr[1]) || 1000) };
    const backend = {
        renew: async () => Number(await cmd('EVAL', RENEW_LUA, 1, key, args.holder, Date.now(), ttl)) === 1,
        release: async () => {
            const current = await cmd('ZSCORE', key, args.holder).catch(() => null);
            if (current === null || current === false) return false;
            await cmd('ZREM', key, args.holder).catch(() => {});
            return true;
        }
    };
    return { status: 'acquired', lease: makeWrapperLease(args.url, args.holder, ttl, backend, args.onLeaseLost) };
}

export async function wrapperLeaseState(url: string): Promise<{ activeLeases: number; holders: { holder: string; expiresAt: number }[] }> {
    const now = Date.now();
    if (!queueEnabled()) {
        const leases = memoryLeases.get(url) ?? new Map<string, number>();
        for (const [holder, expiry] of leases) if (expiry <= now) leases.delete(holder);
        return { activeLeases: leases.size, holders: [...leases].map(([holder, expiresAt]) => ({ holder, expiresAt })) };
    }
    const arr = await cmd('ZRANGE', leaseKeyFor(url), 0, -1, 'WITHSCORES').catch(() => []);
    const holders: { holder: string; expiresAt: number }[] = [];
    if (Array.isArray(arr)) {
        for (let i = 0; i + 1 < arr.length; i += 2) {
            const expiresAt = Number(arr[i + 1]) || 0;
            if (expiresAt > now) holders.push({ holder: String(arr[i]), expiresAt });
        }
    }
    return { activeLeases: holders.length, holders };
}

export async function annotateWrapperLoad<T extends { url: string; maxConcurrency?: number }>(wrappers: T[]): Promise<(T & { busy: boolean; activeLeases: number })[]> {
    return Promise.all(
        wrappers.map(async (w) => {
            const state = await wrapperLeaseState(w.url).catch(() => ({ activeLeases: 0, holders: [] }));
            const max = Math.max(1, Number(w.maxConcurrency ?? 1) || 1);
            return { ...w, activeLeases: state.activeLeases, busy: state.activeLeases >= max };
        })
    );
}

/** Admin snapshot of registered/static wrappers plus live lease occupancy. */
export async function wrapperFleetSnapshot(staticUrls: string[] = configuredAppleWrapperUrls()): Promise<any[]> {
    const registered = await listRegisteredWrappers({ includeStale: true });
    const byUrl = new Map<string, any>();
    for (const url of staticUrls) byUrl.set(url, { url, source: 'static', regions: [], maxConcurrency: 1 });
    for (const w of registered) byUrl.set(w.url, { ...w, source: byUrl.has(w.url) ? 'static+registered' : 'registered' });
    return Promise.all(
        [...byUrl.values()].map(async (w) => {
            const state = await wrapperLeaseState(w.url).catch(() => ({ activeLeases: 0, holders: [] }));
            const maxConcurrency = Math.max(1, Number(w.maxConcurrency ?? 1) || 1);
            return {
                ...w,
                maxConcurrency,
                activeLeases: state.activeLeases,
                busy: state.activeLeases >= maxConcurrency,
                holders: state.holders.map((h) => ({ holder: h.holder.slice(0, 48), expiresAt: h.expiresAt })),
                tlsFingerprint: w.tlsFingerprint ? String(w.tlsFingerprint).slice(0, 32) : undefined
            };
        })
    );
}
