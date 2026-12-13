// Upstash/Redis-backed durable job queue.
//
// Design notes:
// - job state lives in `job:<id>` hashes; queues contain only ids
// - claiming and stale recovery are Lua scripts so a worker crash cannot strand
//   or duplicate the same state transition (at-least-once delivery remains, but
//   concurrent processors cannot both claim one queued id)
// - workers hold short leases in `q:dl:inflight`; heartbeats extend them and
//   expired leases are atomically requeued
// - payloads/results may be AES-GCM encrypted at rest when
//   JOB_PAYLOAD_ENCRYPTION_KEY is configured (provider tokens are carried in
//   DownloadSpec.tokens for compatibility, so this matters operationally)
import crypto from 'crypto';

type UpstashEndpoint = {
    url: string;
    token: string;
    label: string;
};

// Multiple independent Upstash accounts can be configured as a failover pool.
// The primary variables remain supported; indexed variables and/or a JSON pool
// add standby accounts:
//   UPSTASH_REDIS_URL_2 / UPSTASH_REDIS_TOKEN_2
//   UPSTASH_REDIS_ACCOUNTS='[{"url":"https://...","token":"..."}]'
// REST_URL/REST_TOKEN aliases are accepted because Upstash's own dashboard uses
// those names. Tokens are never logged.
function upstashEndpoints(): UpstashEndpoint[] {
    const out: UpstashEndpoint[] = [];
    const seen = new Set<string>();
    const add = (urlRaw: unknown, tokenRaw: unknown, label: string) => {
        const url = String(urlRaw ?? '').trim().replace(/\/$/, '');
        const token = String(tokenRaw ?? '').trim();
        const identity = `${url}\0${token}`;
        if (!url || !token || seen.has(identity)) return;
        seen.add(identity);
        out.push({ url, token, label });
    };

    add(
        process.env.UPSTASH_REDIS_URL || process.env.UPSTASH_REDIS_REST_URL,
        process.env.UPSTASH_REDIS_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN,
        'primary'
    );
    for (let i = 2; i <= 16; i++) {
        add(
            process.env[`UPSTASH_REDIS_URL_${i}`] || process.env[`UPSTASH_REDIS_REST_URL_${i}`],
            process.env[`UPSTASH_REDIS_TOKEN_${i}`] || process.env[`UPSTASH_REDIS_REST_TOKEN_${i}`],
            `standby-${i}`
        );
    }

    const rawPool = String(process.env.UPSTASH_REDIS_ACCOUNTS ?? '').trim();
    if (rawPool) {
        try {
            const parsed = JSON.parse(rawPool);
            const arr = Array.isArray(parsed) ? parsed : [parsed];
            for (const [i, item] of arr.entries()) {
                add(item?.url ?? item?.rest_url ?? item?.restUrl, item?.token ?? item?.rest_token ?? item?.restToken, `pool-${i + 1}`);
            }
        } catch {
            // Malformed optional pool JSON must not disable the primary backend.
        }
    }
    return out;
}

const UPSTASH_ENDPOINTS = upstashEndpoints();
let activeEndpointIndex = 0;
const endpointCooldownUntil = new Array(UPSTASH_ENDPOINTS.length).fill(0);
const UPSTASH_FAILOVER_COOLDOWN_MS = Math.max(60_000, Number(process.env.UPSTASH_FAILOVER_COOLDOWN_MS ?? 6 * 60 * 60 * 1000) || 6 * 60 * 60 * 1000);
const UPSTASH_RATE_LIMIT_COOLDOWN_MS = Math.max(10_000, Number(process.env.UPSTASH_RATE_LIMIT_COOLDOWN_MS ?? 2 * 60 * 1000) || 2 * 60 * 1000);

export const QUEUE_GENERIC = 'q:dl:generic';
export const QUEUE_APPLE = 'q:dl:apple';
export const INFLIGHT = 'q:dl:inflight';
export const DELAYED = 'q:dl:delayed';
export const LEASE_MS = Number(process.env.JOB_LEASE_MS ?? 120_000);
// Static cold-start production concurrency fallback across EVERY worker process.
// Workers normally pass measured lane capacities discovered from live worker
// and decryptor registries; the Redis claim script enforces the supplied caps
// atomically regardless of which process calculated them.
export const GLOBAL_MAX_INFLIGHT = Math.max(1, Number(process.env.GLOBAL_MAX_INFLIGHT ?? 3) || 3);

// Per-capability inflight caps. A single global number is the correct default
// for one worker, but horizontally scaled fleets need independent lanes:
// apple jobs serialize per wrapper/account, so without a separate cap a burst
// of apple jobs could occupy every global slot and starve generic platforms.
// Both default to the static global fallback when registries are cold or the
// operator explicitly configures fleet-specific variables.
export function inflightCapFor(queue: string): number {
    const fallback = GLOBAL_MAX_INFLIGHT;
    const raw = queue === QUEUE_APPLE ? process.env.GLOBAL_MAX_INFLIGHT_APPLE : process.env.GLOBAL_MAX_INFLIGHT_GENERIC;
    return Math.max(1, Number(raw ?? fallback) || fallback);
}

export function totalInflightCapacity(): number {
    return inflightCapFor(QUEUE_GENERIC) + inflightCapFor(QUEUE_APPLE);
}

export function queueEnabled() {
    return UPSTASH_ENDPOINTS.length > 0;
}

export function upstashPoolStatus() {
    return {
        endpoints: UPSTASH_ENDPOINTS.length,
        active: UPSTASH_ENDPOINTS.length ? activeEndpointIndex + 1 : 0,
        activeLabel: UPSTASH_ENDPOINTS[activeEndpointIndex]?.label
    };
}

function selectUpstashEndpoint(): number {
    if (!UPSTASH_ENDPOINTS.length) return -1;
    const now = Date.now();
    if (endpointCooldownUntil[activeEndpointIndex] <= now) return activeEndpointIndex;
    for (let step = 1; step <= UPSTASH_ENDPOINTS.length; step++) {
        const idx = (activeEndpointIndex + step) % UPSTASH_ENDPOINTS.length;
        if (endpointCooldownUntil[idx] <= now) {
            activeEndpointIndex = idx;
            return idx;
        }
    }
    return activeEndpointIndex;
}

function failoverReason(e: any): string | null {
    const status = Number(e?.status ?? 0);
    const msg = String(e?.message ?? '').toLowerCase();
    if (/max requests limit|request limit|quota|usage limit/.test(msg)) return 'request quota exhausted';
    if ([401, 403].includes(status) || /unauthorized|forbidden|invalid token|authentication|wrong password|noauth/.test(msg)) return 'authentication rejected';
    if (status === 429 || /too many requests|rate limit/.test(msg)) return 'transient rate limit';
    return null;
}

function noteEndpointFailure(idx: number, reason: string) {
    if (!UPSTASH_ENDPOINTS.length) return;
    const cooldownMs = reason === 'transient rate limit' ? UPSTASH_RATE_LIMIT_COOLDOWN_MS : UPSTASH_FAILOVER_COOLDOWN_MS;
    endpointCooldownUntil[idx] = Date.now() + cooldownMs;
    const before = activeEndpointIndex;
    const after = selectUpstashEndpoint();
    if (after !== idx && after !== before) {
        console.warn(`[queue] Upstash ${UPSTASH_ENDPOINTS[idx]?.label ?? `endpoint-${idx + 1}`} unavailable (${reason}); failing over to ${UPSTASH_ENDPOINTS[after]?.label ?? `endpoint-${after + 1}`}`);
    } else if (after === idx) {
        console.warn(`[queue] Upstash ${UPSTASH_ENDPOINTS[idx]?.label ?? `endpoint-${idx + 1}`} unavailable (${reason}); no healthy standby endpoint is currently configured`);
    }
}

export function queueFor(source: string): string {
    return source === 'apple' || source === 'apple-native' ? QUEUE_APPLE : QUEUE_GENERIC;
}

async function commandOnce(endpoint: UpstashEndpoint, args: (string | number)[], transport: 'post' | 'get'): Promise<any> {
    const headers: Record<string, string> = { Authorization: `Bearer ${endpoint.token}` };
    let res: Response;
    if (transport === 'post') {
        headers['Content-Type'] = 'application/json';
        res = await fetch(endpoint.url, { method: 'POST', headers, body: JSON.stringify(args.map(String)) });
    } else {
        const path = args.map((a) => encodeURIComponent(String(a))).join('/');
        res = await fetch(`${endpoint.url}/${path}`, { headers });
    }
    const text = await res.text();
    let data: any = null;
    try {
        data = text ? JSON.parse(text) : null;
    } catch {
        data = null;
    }
    if (!res.ok) {
        const err: any = new Error(data?.error ?? `upstash ${res.status}: ${text.slice(0, 160)}`);
        err.status = res.status;
        throw err;
    }
    if (data?.error) throw new Error(data.error);
    return data?.result;
}

// Low-level command helper. POST keeps long Lua scripts/payloads out of URLs;
// GET is retained as a compatibility fallback for older REST proxies.
//
// Failover is deliberately limited to deterministic rejection errors (quota,
// rate-limit or authentication). Network ambiguity does NOT fail over: a write
// may have committed before a dropped response, and blindly replaying it into
// another independent Redis database would create split-brain job state. A
// deterministic Upstash rejection means the command did not execute, so the
// same command can be retried on the standby endpoint. Multi-command logical
// operations should therefore be Lua-atomic wherever their consistency matters.
export async function cmd(...args: (string | number)[]): Promise<any> {
    if (!queueEnabled()) throw new Error('queue not configured');
    let last: any;
    let endpointIndex = selectUpstashEndpoint();
    let failovers = 0;
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            try {
                return await commandOnce(UPSTASH_ENDPOINTS[endpointIndex], args, 'post');
            } catch (e: any) {
                if (![404, 405, 414].includes(Number(e?.status))) throw e;
                return await commandOnce(UPSTASH_ENDPOINTS[endpointIndex], args, 'get');
            }
        } catch (e: any) {
            last = e;
            const reason = failoverReason(e);
            if (reason && UPSTASH_ENDPOINTS.length > 1 && failovers < UPSTASH_ENDPOINTS.length - 1) {
                noteEndpointFailure(endpointIndex, reason);
                const next = selectUpstashEndpoint();
                if (next !== endpointIndex) {
                    endpointIndex = next;
                    failovers++;
                    attempt = -1;
                    continue;
                }
            }
            const status = Number(e?.status ?? 0);
            const retriable = !status || status >= 500 || /ECONNRESET|ETIMEDOUT|fetch failed|socket/i.test(String(e?.message ?? ''));
            if (!retriable || attempt === 2) throw e;
            await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
        }
    }
    throw last;
}

// ---------------- optional payload encryption ----------------
const ENC_KEY = process.env.JOB_PAYLOAD_ENCRYPTION_KEY
    ? crypto.createHash('sha256').update(String(process.env.JOB_PAYLOAD_ENCRYPTION_KEY)).digest()
    : null;

function encryptText(s: string): string {
    if (!ENC_KEY) return s;
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', ENC_KEY, iv);
    const data = Buffer.concat([cipher.update(s, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `enc1:${iv.toString('base64')}:${tag.toString('base64')}:${data.toString('base64')}`;
}

function decryptText(s: string): string {
    if (!s.startsWith('enc1:')) return s;
    if (!ENC_KEY) throw new Error('encrypted job payload present but JOB_PAYLOAD_ENCRYPTION_KEY is not configured');
    const [, ivb, tagb, datab] = s.split(':');
    const decipher = crypto.createDecipheriv('aes-256-gcm', ENC_KEY, Buffer.from(ivb, 'base64'));
    decipher.setAuthTag(Buffer.from(tagb, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(datab, 'base64')), decipher.final()]).toString('utf8');
}

const SENSITIVE_FIELDS = new Set(['payload', 'resultJson', 'resultUrl']);
function encodeField(key: string, value: any): string {
    const raw = typeof value === 'string' ? value : JSON.stringify(value);
    // Errors are public diagnostics after credential/URL scrubbing. Keeping them
    // unencrypted lets users see an actionable configuration error even when a
    // deployment accidentally runs web and worker with mismatched payload keys.
    if (key === 'error') return publicErrorMessage(raw) ?? '';
    return ENC_KEY && SENSITIVE_FIELDS.has(key) ? encryptText(raw) : raw;
}
function decodeField(key: string, value: string): any {
    const raw = SENSITIVE_FIELDS.has(key) ? decryptText(value) : value;
    if ((raw.startsWith('{') && raw.endsWith('}')) || (raw.startsWith('[') && raw.endsWith(']'))) {
        try {
            return JSON.parse(raw);
        } catch {}
    }
    return raw;
}

function flattenFields(fields: Record<string, any>): (string | number)[] {
    const flat: (string | number)[] = [];
    for (const [k, v] of Object.entries(fields)) {
        if (v === undefined || v === null) continue;
        flat.push(k, encodeField(k, v));
    }
    return flat;
}

// ---------------- job state ----------------
export async function jobSet(id: string, fields: Record<string, any>): Promise<void> {
    if (!queueEnabled()) return;
    const flat = flattenFields(fields);
    flat.push('at', Date.now());
    if (flat.length) await cmd('HSET', `job:${id}`, ...flat);
}

// Jobs normally receive their TTL in enqueueJob. Cache-hit jobs are born in a
// terminal state through jobSet instead, so routes must still expire them —
// otherwise every cache hit leaves a permanent Redis hash.
export async function jobExpire(id: string, seconds = 24 * 3600): Promise<void> {
    if (!queueEnabled()) return;
    await cmd('EXPIRE', `job:${id}`, seconds).catch(() => {});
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

export async function jobGet(id: string): Promise<Record<string, any> | null> {
    if (!queueEnabled()) return null;
    const arr = await cmd('HGETALL', `job:${id}`);
    const raw = hashArrayToObject(arr);
    if (!Object.keys(raw).length) return null;
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(raw)) {
        if (typeof v !== 'string') {
            out[k] = v;
            continue;
        }
        try {
            out[k] = decodeField(k, v);
        } catch (e: any) {
            out[k] = `<undecodable:${e?.message ?? 'error'}>`;
        }
    }
    return out;
}

// Public queue-status views must not leak payloads, tokens, signed URLs, or
// credential-adjacent errors back to arbitrary browsers.
export function publicErrorMessage(error: unknown): string | undefined {
    if (error == null) return undefined;
    return String(error)
        .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer <redacted>')
        .replace(/(media-user-token|access_token|refresh_token|id_token|client_secret|password|authorization|deviceId|customerId|requestId|request-id)["'\s:=]+[^,\s}\]"']+/gi, '$1=<redacted>')
        .replace(/(https?:\/\/[^\s?)]+)\?[^\s)]+/gi, '$1?<redacted>')
        .replace(/\b[A-Za-z0-9_-]{48,}\b/g, '<redacted>')
        .slice(0, 300);
}

export function publicJobView(j: Record<string, any>): Record<string, any> {
    const {
        payload: _payload,
        resultJson: _resultJson,
        resultUrl: _resultUrl,
        resultB64: _resultB64,
        worker,
        ...safe
    } = j;
    const total = Number(safe.total ?? 0);
    const received = Number(safe.received ?? 0);
    if (total > 0 && received > total) safe.received = total;
    return { ...safe, error: publicErrorMessage(safe.error), worker: worker ? String(worker).slice(0, 12) : undefined };
}

const ENQUEUE_LUA = `
local jobkey = KEYS[1]
local queue = KEYS[2]
local id = ARGV[1]
local ttl = tonumber(ARGV[2]) or 86400
for i = 3, #ARGV, 2 do
  redis.call('HSET', jobkey, ARGV[i], ARGV[i + 1])
end
redis.call('LPUSH', queue, id)
redis.call('HINCRBY', 'stats:jobs', 'enqueued', 1)
redis.call('EXPIRE', jobkey, ttl)
return 1
`;

export async function enqueueJob(id: string, payload: string | object, source: string, kind: 'track' | 'zip' = 'track'): Promise<string> {
    const queue = queueFor(source);
    const rawPayload = typeof payload === 'string' ? payload : JSON.stringify(payload);
    // Enqueue is one atomic script. Besides eliminating the old HSET-then-LPUSH
    // crash window, this makes endpoint failover safe: a quota rejection means
    // no half-created job exists in the exhausted Redis account.
    const flat = flattenFields({
        state: 'queued',
        stage: 'queued',
        kind,
        source,
        queue,
        payload: rawPayload,
        createdAt: Date.now(),
        at: Date.now(),
        attempt: 0,
        received: 0,
        sent: 0
    });
    await cmd('EVAL', ENQUEUE_LUA, 2, `job:${id}`, queue, id, 24 * 3600, ...flat);
    return queue;
}

const CLAIM_LUA = `
local qcount = #KEYS - 2
local inflight = KEYS[#KEYS - 1]
local delayed = KEYS[#KEYS]
local worker = ARGV[1]
local now = tonumber(ARGV[2])
local lease = tonumber(ARGV[3])
local maxAttempts = tonumber(ARGV[4 + qcount]) or 3

-- Delayed retries/capacity waits are re-armed inside the claim script itself.
-- REST billing counts one EVAL as one request; folding this maintenance into
-- the claim prevents idle workers from spending several extra requests on
-- every otherwise-empty poll.
local due = redis.call('ZRANGEBYSCORE', delayed, '-inf', now, 'LIMIT', 0, 50)
for _, did in ipairs(due) do
  local dkey = 'job:' .. did
  local dstate = redis.call('HGET', dkey, 'state') or ''
  local dq = redis.call('HGET', dkey, 'queue') or 'q:dl:generic'
  redis.call('ZREM', delayed, did)
  if dstate == 'queued' then
    redis.call('LPUSH', dq, did)
  end
end

-- Per-capability caps: ARGV[3 + qi] is the inflight cap for KEYS[qi]. Counting
-- the small inflight set once per claim is far cheaper than starving a whole
-- platform lane behind serialized jobs (apple/spotify) or over-admitting them.
-- The same scan performs stale-lease recovery atomically, so crashed workers
-- do not strand jobs even though idle polling is deliberately infrequent.
local counts = {}
local members = redis.call('ZRANGE', inflight, 0, -1)
for _, mid in ipairs(members) do
  local mkey = 'job:' .. mid
  local mq = redis.call('HGET', mkey, 'queue') or ''
  local mstate = redis.call('HGET', mkey, 'state') or ''
  local mlease = tonumber(redis.call('HGET', mkey, 'leaseUntil') or '0') or 0
  if mstate ~= 'processing' then
    redis.call('ZREM', inflight, mid)
  elseif mlease <= now then
    local cancelled = redis.call('HGET', mkey, 'cancelRequested') or ''
    local attempt = tonumber(redis.call('HGET', mkey, 'attempt') or '1') or 1
    if cancelled == '1' or cancelled == 'true' then
      redis.call('HSET', mkey,
        'state', 'error',
        'stage', 'error',
        'error', 'cancelled',
        'errorKind', 'cancelled',
        'worker', '',
        'leaseUntil', 0,
        'finishedAt', now,
        'at', now
      )
      redis.call('ZREM', inflight, mid)
      redis.call('HINCRBY', 'stats:jobs', 'failed', 1)
    elseif attempt >= maxAttempts then
      redis.call('HSET', mkey,
        'state', 'error',
        'stage', 'error',
        'error', 'worker stopped repeatedly before producing the artifact',
        'errorKind', 'tool',
        'worker', '',
        'leaseUntil', 0,
        'finishedAt', now,
        'at', now
      )
      redis.call('ZREM', inflight, mid)
      redis.call('HINCRBY', 'stats:jobs', 'failed', 1)
    else
      redis.call('HSET', mkey,
        'state', 'queued',
        'stage', 'queued',
        'worker', '',
        'leaseUntil', 0,
        'requeuedAt', now,
        'at', now
      )
      redis.call('HINCRBY', mkey, 'requeueCount', 1)
      redis.call('ZREM', inflight, mid)
      redis.call('LPUSH', mq ~= '' and mq or 'q:dl:generic', mid)
      redis.call('HINCRBY', 'stats:jobs', 'requeued', 1)
    end
  else
    counts[mq] = (counts[mq] or 0) + 1
  end
end
-- Capability queues exist only so specialized workers can subscribe to subsets.
-- A worker with multiple capabilities must not priority-starve one platform:
-- choose the oldest queued head across all of its queues in this same atomic
-- claim operation, skipping lanes already at their cap.
local bestq = nil
local bestid = nil
local bestcreated = nil
for qi = 1, qcount do
  local q = KEYS[qi]
  local cap = tonumber(ARGV[3 + qi]) or 3
  local heads = redis.call('LRANGE', q, -1, -1)
  local head = heads[1]
  if head and (counts[q] or 0) < cap then
    local created = tonumber(redis.call('HGET', 'job:' .. head, 'createdAt') or '0') or 0
    if (not bestcreated) or created < bestcreated or (created == bestcreated and tostring(head) < tostring(bestid)) then
      bestq = q
      bestid = head
      bestcreated = created
    end
  end
end
if not bestid then return nil end
local id = redis.call('RPOP', bestq)
if not id then return nil end
local key = 'job:' .. id
if redis.call('EXISTS', key) == 0 then
  redis.call('ZREM', inflight, id)
  return {id, 'missing'}
end
local state = redis.call('HGET', key, 'state') or ''
if state ~= 'queued' then
  return {id, 'skipped'}
end
local notbefore = tonumber(redis.call('HGET', key, 'retryNotBefore') or '0') or 0
if notbefore > now then
  redis.call('ZADD', delayed, notbefore, id)
  return {id, 'delayed'}
end
local seq = redis.call('INCR', 'q:dl:claimseq')
local token = worker .. ':' .. seq
redis.call('HSET', key,
  'state', 'processing',
  'stage', 'resolving',
  'worker', worker,
  'claimToken', token,
  'startedAt', now,
  'leaseUntil', now + lease,
  'at', now
)
redis.call('HINCRBY', key, 'attempt', 1)
redis.call('ZADD', inflight, now, id)
redis.call('HINCRBY', 'stats:jobs', 'claimed', 1)
return {id, 'claimed', token}
`;

async function evalScript(script: string, keys: (string | number)[], args: (string | number)[]): Promise<any> {
    return cmd('EVAL', script, keys.length, ...keys, ...args);
}

const RECOVER_LUA = `
local q = KEYS[1]
local inflight = KEYS[2]
local now = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local ids = redis.call('ZRANGEBYSCORE', inflight, '-inf', now, 'LIMIT', 0, limit)
local recovered = 0
for _, id in ipairs(ids) do
  local key = 'job:' .. id
  local state = redis.call('HGET', key, 'state') or ''
  local lease = tonumber(redis.call('HGET', key, 'leaseUntil') or '0') or 0
  if state == 'processing' and lease <= now then
    local cancelled = redis.call('HGET', key, 'cancelRequested') or ''
    local attempt = tonumber(redis.call('HGET', key, 'attempt') or '1') or 1
    local maxAttempts = tonumber(ARGV[3]) or 3
    if cancelled == '1' or cancelled == 'true' then
      redis.call('HSET', key,
        'state', 'error',
        'stage', 'error',
        'error', 'cancelled',
        'errorKind', 'cancelled',
        'worker', '',
        'leaseUntil', 0,
        'finishedAt', now,
        'at', now
      )
      redis.call('ZREM', inflight, id)
      redis.call('HINCRBY', 'stats:jobs', 'failed', 1)
    elseif attempt >= maxAttempts then
      redis.call('HSET', key,
        'state', 'error',
        'stage', 'error',
        'error', 'worker stopped repeatedly before producing the artifact',
        'errorKind', 'tool',
        'worker', '',
        'leaseUntil', 0,
        'finishedAt', now,
        'at', now
      )
      redis.call('ZREM', inflight, id)
      redis.call('HINCRBY', 'stats:jobs', 'failed', 1)
    else
      redis.call('HSET', key,
        'state', 'queued',
        'stage', 'queued',
        'worker', '',
        'leaseUntil', 0,
        'requeuedAt', now,
        'at', now
      )
      redis.call('HINCRBY', key, 'requeueCount', 1)
      local jobq = redis.call('HGET', key, 'queue') or q
      redis.call('ZREM', inflight, id)
      redis.call('LPUSH', jobq, id)
      redis.call('HINCRBY', 'stats:jobs', 'requeued', 1)
    end
    recovered = recovered + 1
  elseif state ~= 'processing' then
    redis.call('ZREM', inflight, id)
  end
end
return recovered
`;

export async function recoverStaleJobs(queue: string, limit = 20, maxAttempts = Number(process.env.JOB_MAX_ATTEMPTS ?? 5)): Promise<number> {
    if (!queueEnabled()) return 0;
    return Number((await evalScript(RECOVER_LUA, [queue, INFLIGHT], [Date.now(), limit, maxAttempts])) ?? 0);
}

const RECOVER_DELAYED_LUA = `
local delayed = KEYS[1]
local now = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local ids = redis.call('ZRANGEBYSCORE', delayed, '-inf', now, 'LIMIT', 0, limit)
local moved = 0
for _, id in ipairs(ids) do
  local key = 'job:' .. id
  local state = redis.call('HGET', key, 'state') or ''
  local q = redis.call('HGET', key, 'queue') or 'q:dl:generic'
  redis.call('ZREM', delayed, id)
  if state == 'queued' then
    redis.call('LPUSH', q, id)
    moved = moved + 1
  end
end
return moved
`;

export async function recoverDelayedJobs(limit = 50): Promise<number> {
    if (!queueEnabled()) return 0;
    return Number((await evalScript(RECOVER_DELAYED_LUA, [DELAYED], [Date.now(), limit]).catch(() => 0)) ?? 0);
}

// Claim the oldest eligible job across the worker's capability queues. Returns
// the decrypted payload plus claim metadata.
export type JobClaim = { id: string; payload: any; kind: string; attempt: number; queue: string; token: string };

export async function dequeueJob(queues: string[], workerId: string, leaseMs = LEASE_MS, capOverrides: Record<string, number> = {}): Promise<JobClaim | null> {
    if (!queueEnabled() || !queues.length) return null;
    const maxAttempts = Math.max(1, Number(process.env.JOB_MAX_ATTEMPTS ?? 5) || 5);
    // A skipped/missing id can sit ahead of valid work after a previous crash —
    // keep popping until the queues are empty or a real claim is made.
    for (let spins = 0; spins < 20; spins++) {
        const caps = queues.map((q) => {
            const override = Number(capOverrides[q] ?? 0);
            return Number.isFinite(override) && override > 0 ? Math.max(1, Math.floor(override)) : inflightCapFor(q);
        });
        const res = await evalScript(CLAIM_LUA, [...queues, INFLIGHT, DELAYED], [workerId, Date.now(), leaseMs, ...caps, maxAttempts]);
        if (!res) break;
        const [id, status, token] = res as [string, string, string?];
        if (status !== 'claimed') continue;
        const j = await jobGet(id);
        if (!j?.payload) {
            await jobDone(id, false, { error: 'claimed job payload missing' }, token);
            continue;
        }
        let payload = j.payload;
        if (typeof payload === 'string' && payload.startsWith('<undecodable:')) {
            await jobDone(id, false, {
                error: 'deployment configuration error: the web service and worker are using different JOB_PAYLOAD_ENCRYPTION_KEY values. Remove service-level overrides or copy the exact shared key to both services, redeploy them, and retry with a new download.'
            }, token);
            continue;
        }
        if (typeof payload === 'string') {
            try {
                payload = JSON.parse(payload);
            } catch {
                await jobDone(id, false, { error: 'job payload is not valid JSON' }, token);
                continue;
            }
        }
        return { id, payload, kind: String(j.kind ?? 'track'), attempt: Number(j.attempt ?? 1), queue: String(j.queue ?? queues[0]), token: String(token ?? '') };
    }
    return null;
}

const TOUCH_LUA = `
local inflight = KEYS[1]
local id = ARGV[1]
local worker = ARGV[2]
local now = tonumber(ARGV[3])
local lease = tonumber(ARGV[4])
local key = 'job:' .. id
local token = ARGV[5]
local state = redis.call('HGET', key, 'state') or ''
if state ~= 'processing' then return 0 end
if redis.call('ZSCORE', inflight, id) == false then return 0 end
if redis.call('HGET', key, 'worker') ~= worker then return 0 end
if token ~= '' and redis.call('HGET', key, 'claimToken') ~= token then return 0 end
redis.call('ZADD', inflight, now, id)
redis.call('HSET', key, 'leaseUntil', now + lease, 'heartbeatAt', now, 'at', now)
return 1
`;

export async function touchInflight(id: string, workerId: string, leaseMs = LEASE_MS, token = ''): Promise<boolean> {
    if (!queueEnabled()) return false;
    return Number(await evalScript(TOUCH_LUA, [INFLIGHT], [id, workerId, Date.now(), leaseMs, token])) === 1;
}

const TERMINAL_LUA = `
local inflight = KEYS[1]
local id = ARGV[1]
local token = ARGV[2]
local ok = ARGV[3]
local key = 'job:' .. id
if redis.call('HGET', key, 'claimToken') ~= token then return 0 end
for i = 5, #ARGV, 2 do
  redis.call('HSET', key, ARGV[i], ARGV[i + 1])
end
redis.call('ZREM', inflight, id)
if ok == '1' then
  redis.call('HINCRBY', 'stats:jobs', 'completed', 1)
else
  redis.call('HINCRBY', 'stats:jobs', 'failed', 1)
end
redis.call('EXPIRE', key, 86400)
return 1
`;

export async function jobDone(id: string, ok: boolean, fields: Record<string, any> = {}, token?: string): Promise<void> {
    if (!queueEnabled()) return;
    const now = Date.now();
    const flat = flattenFields({
        ...fields,
        state: ok ? 'done' : 'error',
        stage: ok ? 'done' : 'error',
        finishedAt: now,
        leaseUntil: 0,
        at: now
    });
    if (token) {
        const wrote = Number(await evalScript(TERMINAL_LUA, [INFLIGHT], [id, token, ok ? '1' : '0', now, ...flat]));
        if (wrote !== 1) throw new Error('job lease lost before terminal write');
        return;
    }
    // Compatibility path for administrative/test writers that do not own a claim.
    // Workers always pass the fencing token; this branch is not used for leased jobs.
    await cmd('HSET', `job:${id}`, ...flat);
    await cmd('ZREM', INFLIGHT, id).catch(() => {});
    await cmd('HINCRBY', 'stats:jobs', ok ? 'completed' : 'failed', 1).catch(() => {});
    await cmd('EXPIRE', `job:${id}`, 24 * 3600).catch(() => {});
}

const CANCEL_LUA = `
local id = ARGV[1]
local now = tonumber(ARGV[2])
local key = 'job:' .. id
local state = redis.call('HGET', key, 'state') or ''
if state == 'queued' then
  local q = redis.call('HGET', key, 'queue') or 'q:dl:generic'
  redis.call('LREM', q, 1, id)
  redis.call('ZREM', 'q:dl:delayed', id)
  redis.call('ZREM', 'q:dl:inflight', id)
  redis.call('HSET', key,
    'cancelRequested', '1', 'cancelled', '1',
    'state', 'error', 'stage', 'error', 'error', 'cancelled', 'errorKind', 'cancelled',
    'finishedAt', now, 'leaseUntil', 0, 'at', now
  )
  redis.call('HINCRBY', 'stats:jobs', 'failed', 1)
  redis.call('HINCRBY', 'stats:jobs', 'cancelled', 1)
  return 1
elseif state == 'processing' then
  redis.call('HSET', key, 'cancelRequested', '1', 'cancelled', '1', 'at', now)
  redis.call('HINCRBY', 'stats:jobs', 'cancelRequests', 1)
  return 2
end
return 0
`;

export async function requestCancel(id: string): Promise<void> {
    if (!queueEnabled()) return;
    await evalScript(CANCEL_LUA, [], [id, Date.now()]).catch(() => {});
}

export function cancelRequested(j: Record<string, any> | null | undefined): boolean {
    return j?.cancelRequested === '1' || j?.cancelRequested === 'true' || j?.cancelled === '1' || j?.cancelled === 'true';
}

const RETRY_LUA = `
local inflight = KEYS[1]
local delayed = KEYS[2]
local id = ARGV[1]
local token = ARGV[2]
local err = ARGV[3]
local now = tonumber(ARGV[4])
local notbefore = tonumber(ARGV[5])
local delay = tonumber(ARGV[6])
local key = 'job:' .. id
if redis.call('HGET', key, 'claimToken') ~= token then return 0 end
local q = redis.call('HGET', key, 'queue') or 'q:dl:generic'
redis.call('HSET', key,
  'state', 'queued', 'stage', 'queued', 'error', err,
  'retryNotBefore', notbefore, 'leaseUntil', 0, 'worker', '', 'at', now
)
redis.call('ZREM', inflight, id)
redis.call('ZREM', delayed, id)
if delay > 0 then
  redis.call('ZADD', delayed, notbefore, id)
else
  redis.call('LPUSH', q, id)
end
redis.call('HINCRBY', 'stats:jobs', 'retried', 1)
return 1
`;

export async function retryJob(id: string, error: string, delayMs = 0, token?: string): Promise<void> {
    // Delayed retry is represented as a normal requeue plus retryNotBefore; the
    // worker polls frequently enough that sub-minute precision is not critical.
    const now = Date.now();
    if (token) {
        const wrote = Number(await evalScript(
            RETRY_LUA,
            [INFLIGHT, DELAYED],
            [id, token, encodeField('error', error), now, now + delayMs, delayMs]
        ));
        if (wrote !== 1) throw new Error('job lease lost before retry write');
        return;
    }
    await jobSet(id, {
        state: 'queued',
        stage: 'queued',
        error,
        retryNotBefore: now + delayMs,
        leaseUntil: 0,
        worker: ''
    });
    await cmd('ZREM', INFLIGHT, id).catch(() => {});
    const j = await jobGet(id).catch(() => null);
    if (delayMs > 0) await cmd('ZADD', DELAYED, now + delayMs, id).catch(() => {});
    else await cmd('LPUSH', String(j?.queue ?? QUEUE_GENERIC), id).catch(() => {});
    await cmd('HINCRBY', 'stats:jobs', 'retried', 1).catch(() => {});
}

const CAPACITY_DEFER_LUA = `
local inflight = KEYS[1]
local delayed = KEYS[2]
local id = ARGV[1]
local token = ARGV[2]
local err = ARGV[3]
local now = tonumber(ARGV[4])
local notbefore = tonumber(ARGV[5])
local maxDefers = tonumber(ARGV[6])
local key = 'job:' .. id
if redis.call('HGET', key, 'claimToken') ~= token then return 0 end
local defers = redis.call('HINCRBY', key, 'capacityDefers', 1)
if defers > maxDefers then
  redis.call('HSET', key,
    'state', 'error', 'stage', 'error', 'error', err, 'errorKind', 'capacity',
    'finishedAt', now, 'leaseUntil', 0, 'worker', '', 'at', now
  )
  redis.call('ZREM', inflight, id)
  redis.call('HINCRBY', 'stats:jobs', 'failed', 1)
  redis.call('EXPIRE', key, 86400)
  return -1
end
local attempt = tonumber(redis.call('HGET', key, 'attempt') or '0') or 0
if attempt > 0 then redis.call('HINCRBY', key, 'attempt', -1) end
redis.call('HSET', key,
  'state', 'queued', 'stage', 'queued', 'error', err,
  'retryNotBefore', notbefore, 'leaseUntil', 0, 'worker', '',
  'capacityDeferredAt', now, 'at', now
)
redis.call('ZREM', inflight, id)
redis.call('ZREM', delayed, id)
redis.call('ZADD', delayed, notbefore, id)
redis.call('HINCRBY', 'stats:jobs', 'capacityDeferred', 1)
return defers
`;

export type CapacityDeferResult = 'deferred' | 'terminal' | 'lost';

/** Requeue a job whose platform accounts are all leased/cooling down without
 * consuming its provider-failure retry budget. A capacity wait is scheduling
 * backpressure, not a download attempt failure. The defer count is still
 * bounded so a misconfigured pool cannot loop a job forever. */
export async function deferJobForCapacity(
    id: string,
    error: string,
    delayMs: number,
    token: string,
    maxDefers = Math.max(1, Number(process.env.ACCOUNT_CAPACITY_MAX_DEFERS ?? 240) || 240)
): Promise<CapacityDeferResult> {
    const now = Date.now();
    const wrote = Number(await evalScript(
        CAPACITY_DEFER_LUA,
        [INFLIGHT, DELAYED],
        [id, token, encodeField('error', error), now, now + delayMs, maxDefers]
    ));
    if (wrote === 0) return 'lost';
    return wrote === -1 ? 'terminal' : 'deferred';
}

const QUEUE_POSITION_LUA = `
local q = KEYS[1]
local id = ARGV[1]
local idx = redis.call('LPOS', q, id)
if not idx then return nil end
local len = redis.call('LLEN', q)
return len - idx
`;

const queuePositionCache = new Map<string, { at: number; value?: number }>();
const QUEUE_POSITION_CACHE_MS = Math.max(500, Number(process.env.QUEUE_POSITION_CACHE_MS ?? 3000) || 3000);
export async function queuePosition(id: string, queue: string): Promise<number | undefined> {
    if (!queueEnabled() || !queue) return undefined;
    const cacheKey = `${queue}:${id}`;
    const cached = queuePositionCache.get(cacheKey);
    if (cached && Date.now() - cached.at < QUEUE_POSITION_CACHE_MS) return cached.value;
    const n = await evalScript(QUEUE_POSITION_LUA, [queue], [id]).catch(() => null);
    const value = n == null ? undefined : Number(n);
    queuePositionCache.set(cacheKey, { at: Date.now(), value });
    if (queuePositionCache.size > 500) {
        for (const [key, row] of queuePositionCache) if (Date.now() - row.at > 10 * 60 * 1000) queuePositionCache.delete(key);
    }
    return value;
}

export async function queueDepths(): Promise<Record<string, number>> {
    if (!queueEnabled()) return {};
    const [generic, apple, inflight] = await Promise.all([
        cmd('LLEN', QUEUE_GENERIC).catch(() => 0),
        cmd('LLEN', QUEUE_APPLE).catch(() => 0),
        cmd('ZCARD', INFLIGHT).catch(() => 0)
    ]);
    return {
        generic: Number(generic ?? 0),
        apple: Number(apple ?? 0),
        inflight: Number(inflight ?? 0),
        active: Number(inflight ?? 0),
        waiting: Number(generic ?? 0) + Number(apple ?? 0),
        capacity: totalInflightCapacity()
    };
}

let capacityCache: { at: number; value: { active: number; waiting: number; capacity: number; highPressure: boolean } } | null = null;
let capacityCacheKey = '';
const QUEUE_CAPACITY_CACHE_MS = Math.max(750, Number(process.env.QUEUE_CAPACITY_CACHE_MS ?? 5000) || 5000);
export async function queueCapacitySnapshot(opts: { appleCap?: number; genericCap?: number } = {}): Promise<{ active: number; waiting: number; capacity: number; highPressure: boolean }> {
    // Status polling is frequent; fleet pressure metadata does not need
    // sub-second freshness, especially when every refresh costs three requests.
    const cacheKey = `${opts.genericCap ?? ""}:${opts.appleCap ?? ""}`;
    if (capacityCache && capacityCacheKey === cacheKey && Date.now() - capacityCache.at < QUEUE_CAPACITY_CACHE_MS) return capacityCache.value;
    const d = await queueDepths();
    const active = Number(d.inflight ?? 0);
    const waiting = Number(d.generic ?? 0) + Number(d.apple ?? 0);
    const genericCap = Number.isFinite(opts.genericCap ?? NaN) && Number(opts.genericCap) > 0 ? Math.floor(Number(opts.genericCap)) : inflightCapFor(QUEUE_GENERIC);
    const appleCap = Number.isFinite(opts.appleCap ?? NaN) && Number(opts.appleCap) > 0 ? Math.floor(Number(opts.appleCap)) : inflightCapFor(QUEUE_APPLE);
    const cap = genericCap + appleCap;
    const value = { active, waiting, capacity: cap, highPressure: active >= cap };
    capacityCache = { at: Date.now(), value };
    capacityCacheKey = cacheKey;
    return value;
}

export async function jobCounters(): Promise<Record<string, number>> {
    if (!queueEnabled()) return {};
    const raw = hashArrayToObject(await cmd('HGETALL', 'stats:jobs').catch(() => []));
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(raw)) out[k] = Number(v ?? 0) || 0;
    return out;
}

// ---------------- generic server-side KV bridge ----------------
// Settings/session data use these keys so web and worker processes share state
// even though their local disks are private and ephemeral.
export async function kvGet(key: string): Promise<string | null> {
    if (!queueEnabled()) return null;
    const v = await cmd('GET', key);
    if (typeof v !== 'string') return v == null ? null : String(v);
    try {
        return decryptText(v);
    } catch {
        return null;
    }
}

const WORKER_CONFIG_VERSION_KEY = 'worker:configVersion';
const WORKER_CONFIG_SHARED_KEY = /^(?:pool:tokenPool|session:.+|setting:.+)$/;
const KV_SET_SHARED_LUA = `
redis.call('SET', KEYS[1], ARGV[1])
redis.call('INCR', KEYS[2])
return 1
`;
const KV_DEL_SHARED_LUA = `
redis.call('DEL', KEYS[1])
redis.call('INCR', KEYS[2])
return 1
`;

export async function kvSet(key: string, value: string): Promise<void> {
    if (!queueEnabled()) return;
    const encoded = encryptText(value);
    if (WORKER_CONFIG_SHARED_KEY.test(key)) await evalScript(KV_SET_SHARED_LUA, [key, WORKER_CONFIG_VERSION_KEY], [encoded]);
    else await cmd('SET', key, encoded);
}

export async function kvDel(key: string): Promise<void> {
    if (!queueEnabled()) return;
    if (WORKER_CONFIG_SHARED_KEY.test(key)) await evalScript(KV_DEL_SHARED_LUA, [key, WORKER_CONFIG_VERSION_KEY], []);
    else await cmd('DEL', key);
}

export async function workerConfigVersion(): Promise<string | null> {
    if (!queueEnabled()) return null;
    const v = await cmd('GET', WORKER_CONFIG_VERSION_KEY);
    return v == null ? null : String(v);
}

// ---------------- cache index helpers ----------------
const CACHE_INDEX = 'cache:index';
const CACHE_TOTAL = 'cache:total';
const CACHE_META = (key: string) => `cache:meta:${key}`;

export async function cacheTouch(objectKey: string): Promise<void> {
    if (!queueEnabled()) return;
    await cmd('ZADD', CACHE_INDEX, Date.now(), objectKey);
}

export async function cacheOldest(n: number): Promise<string[]> {
    if (!queueEnabled()) return [];
    return (await cmd('ZRANGE', CACHE_INDEX, 0, n - 1)) ?? [];
}

export async function cacheIndexDel(objectKey: string): Promise<void> {
    if (!queueEnabled()) return;
    await cmd('ZREM', CACHE_INDEX, objectKey);
}

export async function cacheMetaSet(objectKey: string, size: number, extra: Record<string, string | number> = {}): Promise<void> {
    if (!queueEnabled()) return;
    const flat: (string | number)[] = ['size', size, 'createdAt', Date.now()];
    for (const [k, v] of Object.entries(extra)) flat.push(k, v);
    await cmd('HSET', CACHE_META(objectKey), ...flat);
    // Metadata intentionally has no TTL: cache:index already retains the object
    // for LRU purposes, and expiring only the size half made cache:total drift
    // upward when the same object was later re-registered.
}

// Atomically reserve the accounting entry for an object. Only the first
// concurrent uploader receives true, preventing duplicate byte accounting when
// two workers race to produce the same cache key.
export async function cacheMetaReserve(objectKey: string, size: number, extra: Record<string, string | number> = {}): Promise<boolean> {
    if (!queueEnabled()) return false;
    const key = CACHE_META(objectKey);
    const created = Number(await cmd('HSETNX', key, 'size', size)) === 1;
    const flat: (string | number)[] = [];
    if (created) flat.push('createdAt', Date.now());
    for (const [k, v] of Object.entries(extra)) flat.push(k, v);
    if (flat.length) await cmd('HSET', key, ...flat);
    // No TTL here either — see cacheMetaSet. The index and size metadata must
    // share the same lifetime or cache byte accounting becomes non-monotonic.
    return created;
}

export async function cacheMetaGet(objectKey: string): Promise<number> {
    if (!queueEnabled()) return 0;
    return Number((await cmd('HGET', CACHE_META(objectKey), 'size')) ?? 0);
}

export async function cacheMetaDel(objectKey: string): Promise<void> {
    if (!queueEnabled()) return;
    await cmd('DEL', CACHE_META(objectKey));
}

export async function cacheAddBytes(n: number): Promise<void> {
    if (!queueEnabled()) return;
    await cmd('INCRBY', CACHE_TOTAL, n);
}

export async function cacheSubBytes(n: number): Promise<void> {
    if (!queueEnabled()) return;
    await cmd('DECRBY', CACHE_TOTAL, n);
}

export async function cacheTotal(): Promise<number> {
    if (!queueEnabled()) return 0;
    return Number((await cmd('GET', CACHE_TOTAL)) ?? 0);
}
