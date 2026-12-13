// Apple decryptor capacity discovery shared by the web status endpoints and
// queue workers. Registered decryptors report their own maxConcurrency; static
// endpoints use the operator's APPLE_WRAPPER_MAX_CONCURRENCY. The atomic wrapper
// leases remain the correctness boundary — this value only determines how many
// Apple jobs the queue admits concurrently, avoiding useless claim/defer churn.
import { configuredAppleWrapperUrls, listRegisteredWrappers } from './apple-wrapper-registry';
import { fetchWrapperJson } from './apple-wrapper-client';
import { getSetting } from './token-pool';
import { cmd, queueCapacitySnapshot } from './queue';

let cached: { at: number; capacity: number } | null = null;
let workerCapacityCached: { at: number; generic: number; apple: number } | null = null;


function hashObject(raw: any): Record<string, any> {
    const out: Record<string, any> = {};
    if (Array.isArray(raw)) {
        for (let i = 0; i + 1 < raw.length; i += 2) out[String(raw[i])] = raw[i + 1];
    } else if (raw && typeof raw === 'object') Object.assign(out, raw);
    return out;
}

/** Sum the live registered worker concurrency for one capability. The worker
 * registry is heartbeat-based; dead entries age out instead of inflating the
 * fleet cap forever. Returns 0 when no fresh worker is visible. */
export async function registeredWorkerCapacity(capability: 'generic' | 'apple'): Promise<number> {
    const cacheMs = Math.max(10_000, Number(process.env.WORKER_CAPACITY_CACHE_MS ?? 30_000) || 30_000);
    if (workerCapacityCached && Date.now() - workerCapacityCached.at < cacheMs) {
        return workerCapacityCached[capability];
    }
    const raw = hashObject(await cmd('HGETALL', 'workers').catch(() => ({})));
    const freshMs = Math.max(90_000, Number(process.env.WORKER_REGISTRY_HEARTBEAT_MS ?? 45_000) * 2.5 || 112_500);
    const now = Date.now();
    let generic = 0;
    let apple = 0;
    for (const value of Object.values(raw)) {
        try {
            const worker = JSON.parse(String(value));
            if (!worker || now - Number(worker.at ?? 0) > freshMs) continue;
            const caps = Array.isArray(worker.caps) ? worker.caps.map(String) : [];
            const concurrency = Math.max(0, Math.min(16, Number(worker.concurrency ?? 0) || 0));
            if (caps.includes('generic')) generic += concurrency;
            if (caps.includes('apple')) apple += concurrency;
        } catch {}
    }
    workerCapacityCached = { at: now, generic, apple };
    return capability === 'generic' ? generic : apple;
}

/** Generic work scales horizontally with registered workers. An explicit
 * GLOBAL_MAX_INFLIGHT_GENERIC remains authoritative for operators who want a
 * hard fleet ceiling; otherwise GLOBAL_MAX_INFLIGHT is only the cold-start
 * fallback before worker heartbeats are visible. */
export async function genericLaneInflightCap(): Promise<number> {
    const explicit = Number(process.env.GLOBAL_MAX_INFLIGHT_GENERIC ?? 0);
    if (Number.isFinite(explicit) && explicit > 0) return Math.max(1, Math.min(64, Math.floor(explicit)));
    const discovered = await registeredWorkerCapacity('generic').catch(() => 0);
    if (discovered > 0) return Math.max(1, Math.min(64, discovered));
    return Math.max(1, Number(process.env.GLOBAL_MAX_INFLIGHT ?? 3) || 3);
}

export function explicitAppleInflightCap(): number | null {
    const raw = process.env.GLOBAL_MAX_INFLIGHT_APPLE;
    if (raw === undefined || raw === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.max(1, Math.min(32, Math.floor(n))) : null;
}

export async function appleLaneInflightCap(): Promise<number> {
    const explicit = explicitAppleInflightCap();
    if (explicit) return explicit;
    const cacheMs = Math.max(15_000, Number(process.env.APPLE_CAPACITY_CACHE_MS ?? 60_000) || 60_000);
    if (cached && Date.now() - cached.at < cacheMs) return cached.capacity;

    let capacity = 0;
    const registered = await listRegisteredWrappers().catch(() => []);
    const registeredUrls = new Set(registered.map((w) => w.url));
    for (const wrapper of registered) capacity += Math.max(1, Math.min(8, Number(wrapper.maxConcurrency ?? 1) || 1));

    const staticMax = Math.max(1, Math.min(8, Number(process.env.APPLE_WRAPPER_MAX_CONCURRENCY ?? 1) || 1));
    const staticUrls = configuredAppleWrapperUrls(getSetting('appleWrapperUrl')).filter((url) => !registeredUrls.has(url));
    // Configured does not mean usable: operators often share one env file
    // between development and production, leaving a loopback wrapper in the
    // deployed configuration even though no decryptor runs inside the worker
    // container. Probe static endpoints in parallel before counting them.
    // Registered decryptors above are already self-describing fleet members;
    // this reachability gate only applies to the compatibility static path.
    const reachableStatic = await Promise.all(
        staticUrls.map(async (url) => {
            try {
                const probeTimeout = Math.max(750, Number(process.env.APPLE_CAPACITY_PROBE_TIMEOUT_MS ?? 2500) || 2500);
                const probe = await fetchWrapperJson({ url }, '/status', probeTimeout);
                return probe.status > 0 && probe.status < 400 ? url : null;
            } catch {
                return null;
            }
        })
    );
    for (const url of reachableStatic) if (url) capacity += staticMax;

    // Keep a floor of one. A temporarily unregistered/cold decryptor must not
    // deadlock the lane; the per-wrapper atomic lease will defer work honestly
    // until capacity returns. When live workers are visible, do not admit more
    // Apple jobs than apple-capable worker slots even if decryptor capacity is
    // higher; conversely extra workers cannot exceed decryptor capacity.
    let normalized = Math.max(1, Math.min(32, capacity || 1));
    const appleWorkers = await registeredWorkerCapacity('apple').catch(() => 0);
    if (appleWorkers > 0) normalized = Math.max(1, Math.min(normalized, appleWorkers));
    cached = { at: Date.now(), capacity: normalized };
    return normalized;
}

/** User-facing capacity snapshot using measured Apple decryptor capacity rather
 * than the static upper bound. Cached in both layers; costs no extra Redis
 * command on hot polling paths. */
export async function queueCapacitySnapshotLive() {
    const appleCap = await appleLaneInflightCap().catch(() => undefined);
    const genericCap = await genericLaneInflightCap().catch(() => undefined);
    return queueCapacitySnapshot({ appleCap, genericCap });
}
