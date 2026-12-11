// Fleet-wide playback-account scheduler.
//
// Provider accounts are shared infrastructure, but workers previously selected
// them independently. Two workers could therefore start using the same account
// at the same moment even though the pool looked "rotated" in each process.
// This module makes account occupancy a Redis-coordinated resource:
//
//   - leases are atomic (one Lua script), expire automatically, and renew while
//     a long resolution/decryption is active;
//   - per-account concurrency is configurable and defaults to one;
//   - rate-limit/auth failures can put the account into a short cooldown;
//   - lease state is observable without storing the credential itself;
//   - local non-queue development falls back to the same semantics in memory.
//
// Redis never receives the raw account token. Account identity is an HMAC when
// JOB_PAYLOAD_ENCRYPTION_KEY is configured (SHA-256 otherwise), which is enough
// for stable scheduling without turning Redis into a credential lookup table.
import crypto from 'crypto';
import { cmd, publicErrorMessage, queueEnabled } from './queue';
import { DownloadError, type DownloadErrorKind } from './platforms/types';

const INDEX_KEY = 'acctsched:v1:accounts';
const ROTATION_PREFIX = 'acctsched:v1:rr:';
const leaseKey = (id: string) => `acctsched:v1:lease:${id}`;
const cooldownKey = (id: string) => `acctsched:v1:cool:${id}`;
const metaKey = (id: string) => `acctsched:v1:meta:${id}`;
const META_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function envMs(name: string, fallback: number, minimum = 1000): number {
    return Math.max(minimum, Number(process.env[name] ?? fallback) || fallback);
}

export function accountLeaseMs(): number {
    // Apple native resolution can legitimately take several minutes. The lease
    // is renewed while work is healthy; this TTL is the crash-recovery bound,
    // not the expected duration of a normal download.
    return envMs('ACCOUNT_LEASE_MS', 10 * 60 * 1000, 60_000);
}

export function accountMaxConcurrency(platform: string): number {
    const suffix = platform.toUpperCase().replace(/[^A-Z0-9]/g, '_');
    const raw = process.env[`ACCOUNT_MAX_CONCURRENCY_${suffix}`] ?? process.env.ACCOUNT_MAX_CONCURRENCY ?? (suffix === 'APPLE' ? '3' : '1');
    return Math.max(1, Number(raw) || 1);
}

export function accountHashFor(platform: string, token: string): string {
    const material = `${platform}\n${token}`;
    const secret = process.env.JOB_PAYLOAD_ENCRYPTION_KEY;
    if (secret) return crypto.createHmac('sha256', secret).update(`account-v1\n${material}`).digest('hex').slice(0, 32);
    return crypto.createHash('sha256').update(`account-v1\n${material}`).digest('hex').slice(0, 32);
}

const accountIdFor = (platform: string, hash: string) => `${platform}:${hash}`;

export class AccountCapacityError extends DownloadError {
    retryAfterMs: number;
    constructor(label: string, retryAfterMs: number) {
        super(
            'capacity',
            `All eligible ${label} playback accounts are currently leased or cooling down. The job has been placed back in the queue and will continue automatically when an account becomes available.`
        );
        this.name = 'AccountCapacityError';
        this.retryAfterMs = retryAfterMs;
    }
}

export type AccountLease = {
    platform: string;
    accountHash: string;
    holder: string;
    renew: () => Promise<boolean>;
    release: () => Promise<boolean>;
    isLost: () => boolean;
};

export type AccountAcquireOutcome =
    | { status: 'acquired'; lease: AccountLease }
    | { status: 'busy' | 'cooldown'; retryAfterMs: number };

type MemoryAccountState = {
    leases: Map<string, number>;
    cooldownUntil: number;
    cooldownReason: string;
    meta: Record<string, string>;
};

const memoryStore = ((globalThis as any).__accountSchedulerMemory ??= {
    accounts: new Map<string, MemoryAccountState>(),
    rotation: new Map<string, number>()
}) as {
    accounts: Map<string, MemoryAccountState>;
    rotation: Map<string, number>;
};

function memoryState(id: string): MemoryAccountState {
    let state = memoryStore.accounts.get(id);
    if (!state) {
        state = { leases: new Map(), cooldownUntil: 0, cooldownReason: '', meta: {} };
        memoryStore.accounts.set(id, state);
    }
    return state;
}

function pruneMemoryState(state: MemoryAccountState, now = Date.now()) {
    for (const [holder, expiresAt] of state.leases) {
        if (expiresAt <= now) state.leases.delete(holder);
    }
    if (state.cooldownUntil <= now) {
        state.cooldownUntil = 0;
        state.cooldownReason = '';
    }
}

const ACQUIRE_LUA = `
local leaseKey = KEYS[1]
local coolKey = KEYS[2]
local indexKey = KEYS[3]
local metaKey = KEYS[4]
local holder = ARGV[1]
local now = tonumber(ARGV[2])
local leaseMs = tonumber(ARGV[3])
local maxConcurrency = tonumber(ARGV[4])
local id = ARGV[5]
local platform = ARGV[6]
local accountHash = ARGV[7]
local label = ARGV[8]
local origin = ARGV[9]
redis.call('ZREMRANGEBYSCORE', leaseKey, '-inf', now)
if redis.call('EXISTS', coolKey) == 1 then
  return {0, 'cooldown', redis.call('PTTL', coolKey)}
end
local count = redis.call('ZCARD', leaseKey)
if count >= maxConcurrency then
  local head = redis.call('ZRANGE', leaseKey, 0, 0, 'WITHSCORES')
  local wait = 1000
  if head and head[2] then wait = math.max(250, tonumber(head[2]) - now) end
  return {0, 'busy', wait}
end
redis.call('ZADD', leaseKey, now + leaseMs, holder)
redis.call('PEXPIRE', leaseKey, leaseMs + 120000)
redis.call('SADD', indexKey, id)
redis.call('HSET', metaKey,
  'platform', platform,
  'accountHash', accountHash,
  'label', label,
  'origin', origin,
  'maxConcurrency', maxConcurrency,
  'lastAcquireAt', now,
  'at', now
)
redis.call('PEXPIRE', metaKey, ${META_TTL_MS})
return {1, 'acquired', 0}
`;

const RENEW_LUA = `
local leaseKey = KEYS[1]
local metaKey = KEYS[2]
local holder = ARGV[1]
local now = tonumber(ARGV[2])
local leaseMs = tonumber(ARGV[3])
if redis.call('ZSCORE', leaseKey, holder) == false then return 0 end
redis.call('ZADD', leaseKey, now + leaseMs, holder)
redis.call('PEXPIRE', leaseKey, leaseMs + 120000)
redis.call('HSET', metaKey, 'lastRenewAt', now, 'at', now)
return 1
`;

const RELEASE_LUA = `
local leaseKey = KEYS[1]
local metaKey = KEYS[2]
local holder = ARGV[1]
local now = tonumber(ARGV[2])
local removed = redis.call('ZREM', leaseKey, holder)
if removed == 1 then
  redis.call('HSET', metaKey, 'lastReleaseAt', now, 'at', now)
end
if redis.call('ZCARD', leaseKey) == 0 then redis.call('DEL', leaseKey) end
return removed
`;

type RawLeaseBackend = {
    renew: () => Promise<boolean>;
    release: () => Promise<boolean>;
};

function makeLease(args: {
    platform: string;
    accountHash: string;
    holder: string;
    leaseMs: number;
    backend: RawLeaseBackend;
    onLeaseLost?: () => void;
}): AccountLease {
    let released = false;
    let lost = false;
    const renewalMs = Math.max(15_000, Math.floor(args.leaseMs / 4));
    const timer = setInterval(() => {
        if (released) return;
        void args.backend
            .renew()
            .then((ok) => {
                if (!ok && !lost) {
                    lost = true;
                    args.onLeaseLost?.();
                }
            })
            .catch(() => {
                // Transient Redis failures are not proof of loss. The next
                // renewal can still succeed well inside the long crash TTL.
            });
    }, renewalMs);
    timer.unref?.();
    return {
        platform: args.platform,
        accountHash: args.accountHash,
        holder: args.holder,
        isLost: () => lost,
        renew: async () => {
            if (released) return false;
            const ok = await args.backend.renew();
            if (!ok) lost = true;
            return ok;
        },
        release: async () => {
            if (released) return false;
            released = true;
            clearInterval(timer);
            return args.backend.release().catch(() => false);
        }
    };
}

/** Try to acquire one account lease atomically. `busy` means the account is at
 * its configured concurrency budget; `cooldown` means a recent rate-limit/auth
 * failure made it temporarily ineligible. No outcome silently shares a lease. */
export async function tryAcquireAccountLease(args: {
    platform: string;
    token: string;
    holder: string;
    label?: string;
    origin?: string;
    maxConcurrency?: number;
    leaseMs?: number;
    onLeaseLost?: () => void;
}): Promise<AccountAcquireOutcome> {
    const platform = args.platform;
    const accountHash = accountHashFor(platform, args.token);
    const id = accountIdFor(platform, accountHash);
    const leaseMs = args.leaseMs ?? accountLeaseMs();
    const maxConcurrency = Math.max(1, args.maxConcurrency ?? accountMaxConcurrency(platform));
    const label = (args.label ?? '').slice(0, 120);
    const origin = (args.origin ?? '').slice(0, 24);
    const now = Date.now();

    if (!queueEnabled()) {
        const state = memoryState(id);
        pruneMemoryState(state, now);
        if (state.cooldownUntil > now) return { status: 'cooldown', retryAfterMs: state.cooldownUntil - now };
        if (state.leases.size >= maxConcurrency) {
            const firstExpiry = Math.min(...state.leases.values());
            return { status: 'busy', retryAfterMs: Math.max(250, firstExpiry - now) };
        }
        state.leases.set(args.holder, now + leaseMs);
        state.meta = { platform, accountHash, label, origin, maxConcurrency: String(maxConcurrency), lastAcquireAt: String(now), at: String(now) };
        const backend: RawLeaseBackend = {
            renew: async () => {
                pruneMemoryState(state);
                if (!state.leases.has(args.holder)) return false;
                state.leases.set(args.holder, Date.now() + leaseMs);
                state.meta.lastRenewAt = String(Date.now());
                return true;
            },
            release: async () => state.leases.delete(args.holder)
        };
        return { status: 'acquired', lease: makeLease({ platform, accountHash, holder: args.holder, leaseMs, backend, onLeaseLost: args.onLeaseLost }) };
    }

    const res = await cmd(
        'EVAL',
        ACQUIRE_LUA,
        4,
        leaseKey(id),
        cooldownKey(id),
        INDEX_KEY,
        metaKey(id),
        args.holder,
        now,
        leaseMs,
        maxConcurrency,
        id,
        platform,
        accountHash,
        label,
        origin
    );
    const arr = Array.isArray(res) ? res : [];
    if (Number(arr[0]) !== 1) {
        return {
            status: String(arr[1]) === 'cooldown' ? 'cooldown' : 'busy',
            retryAfterMs: Math.max(250, Number(arr[2]) || 1000)
        };
    }

    const backend: RawLeaseBackend = {
        renew: async () => Number(await cmd('EVAL', RENEW_LUA, 2, leaseKey(id), metaKey(id), args.holder, Date.now(), leaseMs)) === 1,
        release: async () => Number(await cmd('EVAL', RELEASE_LUA, 2, leaseKey(id), metaKey(id), args.holder, Date.now())) === 1
    };
    return { status: 'acquired', lease: makeLease({ platform, accountHash, holder: args.holder, leaseMs, backend, onLeaseLost: args.onLeaseLost }) };
}

export function accountCooldownMsForFailure(kind: DownloadErrorKind, message: string): number {
    const msg = message || '';
    if (/429|rate.?limit|too many requests|throttl/i.test(msg)) return envMs('ACCOUNT_RATE_LIMIT_COOLDOWN_MS', 10 * 60 * 1000, 10_000);
    if (kind === 'auth') return envMs('ACCOUNT_AUTH_COOLDOWN_MS', 5 * 60 * 1000, 10_000);
    if (kind === 'network' && /5\d\d|bad gateway|service unavailable|gateway timeout|timeout|timed out|reset/i.test(msg)) {
        return envMs('ACCOUNT_TRANSIENT_COOLDOWN_MS', 20_000, 1000);
    }
    return 0;
}

/** Record account failure evidence in the scheduler. Only rate-limit/auth or
 * provider-transport classes create a cooldown; region and entitlement answers
 * are often track-specific and must not poison the whole account. */
export async function noteAccountFailure(args: {
    platform: string;
    token: string;
    kind: DownloadErrorKind;
    message: string;
    label?: string;
    origin?: string;
}): Promise<void> {
    const platform = args.platform;
    const accountHash = accountHashFor(platform, args.token);
    const id = accountIdFor(platform, accountHash);
    const now = Date.now();
    const cooldownMs = accountCooldownMsForFailure(args.kind, args.message);
    const safeMessage = (publicErrorMessage(args.message) ?? args.message).slice(0, 180);
    const until = cooldownMs ? now + cooldownMs : 0;

    if (!queueEnabled()) {
        const state = memoryState(id);
        state.meta = {
            ...state.meta,
            platform,
            accountHash,
            label: args.label ?? state.meta.label ?? '',
            origin: args.origin ?? state.meta.origin ?? '',
            lastFailureAt: String(now),
            lastFailureKind: args.kind,
            lastFailureReason: safeMessage
        };
        if (until) {
            state.cooldownUntil = until;
            state.cooldownReason = safeMessage;
        }
        return;
    }

    const fields: (string | number)[] = [
        'platform', platform,
        'accountHash', accountHash,
        'lastFailureAt', now,
        'lastFailureKind', args.kind,
        'lastFailureReason', safeMessage,
        'at', now
    ];
    if (args.label) fields.push('label', args.label.slice(0, 120));
    if (args.origin) fields.push('origin', args.origin.slice(0, 24));
    if (until) fields.push('cooldownUntil', until, 'cooldownReason', safeMessage);
    await Promise.all([
        cmd('SADD', INDEX_KEY, id).catch(() => {}),
        cmd('HSET', metaKey(id), ...fields).catch(() => {}),
        cmd('PEXPIRE', metaKey(id), META_TTL_MS).catch(() => {}),
        until ? cmd('SET', cooldownKey(id), JSON.stringify({ until, kind: args.kind, reason: safeMessage }), 'PX', cooldownMs).catch(() => {}) : Promise.resolve()
    ]);
}

function hashArrayToObject(arr: any): Record<string, any> {
    const out: Record<string, any> = {};
    if (Array.isArray(arr)) {
        for (let i = 0; i + 1 < arr.length; i += 2) out[String(arr[i])] = arr[i + 1];
    } else if (arr && typeof arr === 'object') {
        Object.assign(out, arr);
    }
    return out;
}

export type AccountScheduleEntry = {
    id: string;
    platform: string;
    accountHash: string;
    label: string;
    origin: string;
    activeLeases: number;
    maxConcurrency: number;
    holders: { holder: string; expiresAt: number }[];
    cooldownUntil: number;
    cooldownReason: string;
    lastAcquireAt?: number;
    lastReleaseAt?: number;
    lastFailureAt?: number;
    lastFailureKind?: string;
    lastFailureReason?: string;
};

/** Admin/observability snapshot. Contains credential hashes and labels only —
 * never raw provider tokens. */
export async function accountSchedulerSnapshot(): Promise<AccountScheduleEntry[]> {
    const now = Date.now();
    if (!queueEnabled()) {
        const out: AccountScheduleEntry[] = [];
        for (const [id, state] of memoryStore.accounts) {
            pruneMemoryState(state, now);
            const [platform, accountHash] = id.split(':', 2);
            out.push({
                id,
                platform: state.meta.platform ?? platform,
                accountHash: state.meta.accountHash ?? accountHash,
                label: state.meta.label ?? '',
                origin: state.meta.origin ?? '',
                activeLeases: state.leases.size,
                maxConcurrency: Number(state.meta.maxConcurrency ?? accountMaxConcurrency(platform)) || 1,
                holders: [...state.leases].map(([holder, expiresAt]) => ({ holder, expiresAt })),
                cooldownUntil: state.cooldownUntil,
                cooldownReason: state.cooldownReason,
                lastAcquireAt: Number(state.meta.lastAcquireAt ?? 0) || undefined,
                lastReleaseAt: Number(state.meta.lastReleaseAt ?? 0) || undefined,
                lastFailureAt: Number(state.meta.lastFailureAt ?? 0) || undefined,
                lastFailureKind: state.meta.lastFailureKind,
                lastFailureReason: state.meta.lastFailureReason
            });
        }
        return out.sort((a, b) => a.platform.localeCompare(b.platform) || a.accountHash.localeCompare(b.accountHash));
    }

    const idsRaw = await cmd('SMEMBERS', INDEX_KEY).catch(() => []);
    const ids = (Array.isArray(idsRaw) ? idsRaw : []).map(String).slice(0, 500);
    const entries = await Promise.all(
        ids.map(async (id): Promise<AccountScheduleEntry | null> => {
            const [leaseArr, coolRaw, metaArr] = await Promise.all([
                cmd('ZRANGE', leaseKey(id), 0, -1, 'WITHSCORES').catch(() => []),
                cmd('GET', cooldownKey(id)).catch(() => null),
                cmd('HGETALL', metaKey(id)).catch(() => [])
            ]);
            const meta = hashArrayToObject(metaArr);
            const holders: { holder: string; expiresAt: number }[] = [];
            if (Array.isArray(leaseArr)) {
                for (let i = 0; i + 1 < leaseArr.length; i += 2) {
                    const expiresAt = Number(leaseArr[i + 1]) || 0;
                    if (expiresAt > now) holders.push({ holder: String(leaseArr[i]), expiresAt });
                }
            }
            let cooldownUntil = 0;
            let cooldownReason = '';
            if (coolRaw) {
                try {
                    const parsed = JSON.parse(String(coolRaw));
                    cooldownUntil = Number(parsed?.until ?? 0) || 0;
                    cooldownReason = String(parsed?.reason ?? '');
                } catch {
                    cooldownUntil = now + 1000;
                    cooldownReason = String(coolRaw).slice(0, 180);
                }
            }
            if (!Object.keys(meta).length && !holders.length && !cooldownUntil) {
                await cmd('SREM', INDEX_KEY, id).catch(() => {});
                return null;
            }
            const [platform = '', accountHash = ''] = id.split(':', 2);
            return {
                id,
                platform: String(meta.platform ?? platform),
                accountHash: String(meta.accountHash ?? accountHash),
                label: String(meta.label ?? ''),
                origin: String(meta.origin ?? ''),
                activeLeases: holders.length,
                maxConcurrency: Number(meta.maxConcurrency ?? accountMaxConcurrency(platform)) || 1,
                holders,
                cooldownUntil,
                cooldownReason,
                lastAcquireAt: Number(meta.lastAcquireAt ?? 0) || undefined,
                lastReleaseAt: Number(meta.lastReleaseAt ?? 0) || undefined,
                lastFailureAt: Number(meta.lastFailureAt ?? 0) || undefined,
                lastFailureKind: meta.lastFailureKind ? String(meta.lastFailureKind) : undefined,
                lastFailureReason: meta.lastFailureReason ? String(meta.lastFailureReason) : undefined
            };
        })
    );
    return entries.filter((e): e is AccountScheduleEntry => !!e).sort((a, b) => a.platform.localeCompare(b.platform) || a.accountHash.localeCompare(b.accountHash));
}

/** Fleet-wide rotation offset. This is fairness, not correctness — correctness
 * comes from the atomic leases — so Redis failure falls back to process-local
 * rotation rather than blocking downloads. */
export async function fleetRotationOffset(platform: string, count: number): Promise<number> {
    if (count <= 1) return 0;
    if (queueEnabled()) {
        try {
            const key = `${ROTATION_PREFIX}${platform}`;
            const n = Number(await cmd('INCR', key));
            await cmd('EXPIRE', key, 24 * 3600).catch(() => {});
            if (Number.isFinite(n) && n > 0) return n % count;
        } catch {}
    }
    const n = (memoryStore.rotation.get(platform) ?? 0) + 1;
    memoryStore.rotation.set(platform, n);
    return n % count;
}

/** Bounded polling delay for capacity deferrals. Lease expiry is deliberately
 * much longer than this because active leases renew; polling a little earlier
 * is cheaper than waiting for the theoretical lease TTL. */
export function accountCapacityPollMs(waitHintMs = 0): number {
    const base = Math.max(4_000, Math.min(15_000, waitHintMs || 5_000));
    return base + Math.floor(Math.random() * 1500);
}
