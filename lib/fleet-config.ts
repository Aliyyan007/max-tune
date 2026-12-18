// Shared fleet bootstrap configuration.
//
// This module is intentionally free of queue/Redis imports: worker.mjs must be
// able to bootstrap environment variables BEFORE lib/queue.ts computes its
// Redis endpoint and encryption-key constants.
export const FLEET_API_PATH = '/api/fleet';

const INFRASTRUCTURE_KEYS = [
    'UPSTASH_REDIS_URL',
    'UPSTASH_REDIS_TOKEN',
    'UPSTASH_REDIS_ACCOUNTS',
    'JOB_PAYLOAD_ENCRYPTION_KEY',
    'R2_ENDPOINT',
    'R2_BUCKET',
    'R2_ACCESS_KEY_ID',
    'R2_SECRET_ACCESS_KEY',
    'R2_CACHE_MAX_BYTES',
    'GLOBAL_MAX_INFLIGHT',
    'GLOBAL_MAX_INFLIGHT_GENERIC',
    'GLOBAL_MAX_INFLIGHT_APPLE',
    'JOB_MAX_ATTEMPTS',
    'JOB_LEASE_MS',
    'MAX_PARALLEL_DOWNLOADS',
    'LIVE_SESSION_TTL_MS',
    'LIVE_STREAM_IDLE_TIMEOUT_MS',
    'LIVE_STREAM_MAX_DURATION_MS',
    'LIVE_MAX_STREAMS',
    'DECODE_VALIDATE',
    'DECODE_VALIDATE_TIMEOUT_MS',
    'AMDL_MAX_MEMORY_LIMIT_MB',
    'CORS_PROXY',
    'SOCKS5_PROXY',
    'APPLE_DECRYPTOR_SHARED_KEY'
] as const;

const PROVIDER_KEYS = [
    'QOBUZ_API_BASE',
    'QOBUZ_APP_ID',
    'QOBUZ_SECRET',
    'QOBUZ_AUTH_TOKENS',
    'DEEZER_ARL',
    'TIDAL_ACCESS_TOKEN',
    'TIDAL_REFRESH_TOKEN',
    'TIDAL_CLIENT_ID',
    'TIDAL_CLIENT_SECRET',
    'TIDAL_SESSION_JSON',
    'SPOTIFY_CLIENT_ID',
    'SPOTIFY_CLIENT_SECRET',
    'SPOTIFY_SESSION_JSON',
    'SPOTIFY_WEB_SESSION_JSON',
    'SPOTIFY_DEVICE_WVD_B64',
    'APPLE_MEDIA_USER_TOKEN',
    'APPLE_STOREFRONT',
    'AMAZON_MUSIC_TOKEN',
    'AMAZON_SESSION_JSON',
    'AMAZON_DEVICE_WVD_B64'
] as const;

const BOOTSTRAP_KEYS = new Set<string>([...INFRASTRUCTURE_KEYS, ...PROVIDER_KEYS]);
for (let i = 2; i <= 16; i++) {
    BOOTSTRAP_KEYS.add(`UPSTASH_REDIS_URL_${i}`);
    BOOTSTRAP_KEYS.add(`UPSTASH_REDIS_TOKEN_${i}`);
}

const PROVIDER_KEY_SET = new Set<string>(PROVIDER_KEYS);
const indexedRedisKey = /^UPSTASH_REDIS_(?:URL|TOKEN)_(?:[2-9]|1[0-6])$/;

function nonEmpty(value: unknown): string | undefined {
    const s = typeof value === 'string' ? value.trim() : '';
    return s ? s : undefined;
}

/** Environment values a worker needs from the main deployment. The response is
 * deliberately an allowlist — ADMIN_PASSWORD, METRICS_TOKEN and other
 * operator/control secrets are never bootstrapable. */
export function collectWorkerBootstrapEnv(includeProviderSecrets = process.env.WORKER_BOOTSTRAP_INCLUDE_PROVIDER_SECRETS !== '0'): Record<string, string> {
    const out: Record<string, string> = {};
    for (const key of BOOTSTRAP_KEYS) {
        if (!includeProviderSecrets && PROVIDER_KEY_SET.has(key)) continue;
        const value = nonEmpty(process.env[key]);
        if (value) out[key] = value;
    }
    // Upstash's dashboard calls these REST_URL/REST_TOKEN. Workers consume the
    // canonical names, so normalize them rather than forcing operators to copy
    // two naming conventions.
    if (!out.UPSTASH_REDIS_URL) {
        const v = nonEmpty(process.env.UPSTASH_REDIS_REST_URL);
        if (v) out.UPSTASH_REDIS_URL = v;
    }
    if (!out.UPSTASH_REDIS_TOKEN) {
        const v = nonEmpty(process.env.UPSTASH_REDIS_REST_TOKEN);
        if (v) out.UPSTASH_REDIS_TOKEN = v;
    }
    for (let i = 2; i <= 16; i++) {
        if (!out[`UPSTASH_REDIS_URL_${i}`]) {
            const v = nonEmpty(process.env[`UPSTASH_REDIS_REST_URL_${i}`]);
            if (v) out[`UPSTASH_REDIS_URL_${i}`] = v;
        }
        if (!out[`UPSTASH_REDIS_TOKEN_${i}`]) {
            const v = nonEmpty(process.env[`UPSTASH_REDIS_REST_TOKEN_${i}`]);
            if (v) out[`UPSTASH_REDIS_TOKEN_${i}`] = v;
        }
    }
    // Workers need the decryptor access secret even when the operator chose a
    // separate worker-bootstrap secret. In the simple one-secret deployment
    // this is the same value the worker already knows; in split-secret
    // deployments it avoids a third manually copied key.
    if (!out.APPLE_DECRYPTOR_SHARED_KEY) {
        const effective = nonEmpty(process.env.APPLE_DECRYPTOR_SHARED_KEY) ?? nonEmpty(process.env.FLEET_SHARED_KEY);
        if (effective) out.APPLE_DECRYPTOR_SHARED_KEY = effective;
    }
    return out;
}

export function sanitizeBootstrapEnv(input: unknown): Record<string, string> {
    const out: Record<string, string> = {};
    if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
    for (const [key, raw] of Object.entries(input as Record<string, unknown>)) {
        if (!BOOTSTRAP_KEYS.has(key) && !indexedRedisKey.test(key)) continue;
        const value = nonEmpty(raw);
        if (value) out[key] = value;
    }
    return out;
}

export function applyBootstrapEnv(values: Record<string, string>): string[] {
    const applied: string[] = [];
    for (const [key, value] of Object.entries(sanitizeBootstrapEnv(values))) {
        // Explicit service-level environment always wins. Bootstrap fills gaps;
        // it never silently overrides an operator's worker-specific setting.
        if (nonEmpty(process.env[key])) continue;
        process.env[key] = value;
        applied.push(key);
    }
    return applied;
}

function loopbackHost(hostname: string): boolean {
    const h = hostname.toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost');
}

function fleetEndpointFromEnv(): string | null {
    const raw = nonEmpty(process.env.MAXTUNE_MAIN_URL) ?? nonEmpty(process.env.WORKER_BOOTSTRAP_URL);
    if (!raw) return null;
    const clean = raw.replace(/\/+$/, '');
    return clean.endsWith(FLEET_API_PATH) ? clean : `${clean}${FLEET_API_PATH}`;
}

export type WorkerBootstrapResult =
    | { bootstrapped: true; appliedKeys: string[]; endpoint: string }
    | { bootstrapped: false; reason: string };

/** Fetch worker configuration from the main web service using the shared fleet
 * secret. Existing direct env configuration remains a compatibility fallback;
 * bootstrap only fills variables that are absent on the worker. */
export async function bootstrapWorkerEnvironment(): Promise<WorkerBootstrapResult> {
    const endpoint = fleetEndpointFromEnv();
    const secret = nonEmpty(process.env.WORKER_SHARED_KEY) ?? nonEmpty(process.env.FLEET_SHARED_KEY);
    if (!endpoint || !secret) return { bootstrapped: false, reason: 'MAXTUNE_MAIN_URL or fleet secret not configured' };
    if (secret.length < 32) return { bootstrapped: false, reason: 'fleet secret is too short — use a 32-byte (64 hex character) random secret' };

    let parsed: URL;
    try {
        parsed = new URL(endpoint);
    } catch {
        return { bootstrapped: false, reason: 'MAXTUNE_MAIN_URL is not a valid URL' };
    }
    if (parsed.protocol !== 'https:' && !loopbackHost(parsed.hostname) && process.env.ALLOW_INSECURE_FLEET_BOOTSTRAP !== '1') {
        return { bootstrapped: false, reason: 'fleet bootstrap requires HTTPS outside localhost' };
    }

    let lastError = 'bootstrap unavailable';
    for (let attempt = 0; attempt < 6; attempt++) {
        try {
            const res = await fetch(parsed, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
                body: JSON.stringify({ action: 'worker-bootstrap' }),
                signal: AbortSignal.timeout(15_000)
            });
            const json = await res.json().catch(() => null);
            if (res.status === 401 || res.status === 403) {
                return { bootstrapped: false, reason: 'fleet secret rejected by the main service' };
            }
            if (!res.ok || !json?.success) {
                lastError = json?.error ?? `main service returned HTTP ${res.status}`;
            } else {
                const appliedKeys = applyBootstrapEnv(json?.data?.env ?? {});
                return { bootstrapped: true, appliedKeys, endpoint: parsed.origin };
            }
        } catch (e: any) {
            lastError = e?.message ?? 'network error';
        }
        if (attempt < 5) await new Promise((r) => setTimeout(r, 3000 + attempt * 1500));
    }
    return { bootstrapped: false, reason: lastError };
}

/** Ask the main web service to fan out a completion push for a job. VAPID's
 * private key intentionally never enters worker bootstrap; it remains confined
 * to the web service, while workers use their existing machine credential only
 * to report that an already-terminal job is ready. */
export async function relayJobCompletionPush(jobId: string, title: string, body: string): Promise<boolean> {
    const endpoint = fleetEndpointFromEnv();
    const secret = effectiveWorkerSecret();
    if (!endpoint || !secret || secret.length < 32) return false;
    try {
        const res = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${secret}` },
            body: JSON.stringify({ action: 'push-complete', jobId, title, body }),
            signal: AbortSignal.timeout(10_000)
        });
        return res.ok;
    } catch {
        return false;
    }
}

export function effectiveWorkerSecret(): string | undefined {
    return nonEmpty(process.env.WORKER_SHARED_KEY) ?? nonEmpty(process.env.FLEET_SHARED_KEY);
}

export function effectiveDecryptorSecret(): string | undefined {
    return nonEmpty(process.env.APPLE_DECRYPTOR_SHARED_KEY) ?? nonEmpty(process.env.FLEET_SHARED_KEY);
}
