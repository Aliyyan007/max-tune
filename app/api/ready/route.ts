import { NextResponse } from 'next/server';
import { queueEnabled, cmd } from '@/lib/queue';
import { cacheEnabled } from '@/lib/download-cache';

export const runtime = 'nodejs';

// Readiness is stricter than liveness: in queue mode the web must be able to
// reach Redis, and production artifact delivery should have object storage.
// Inline Redis results are accepted only when explicitly enabled for development.
// Do not infer reachability from queueDepths(): that helper deliberately
// degrades empty/failed depth reads to zero for lightweight status surfaces.
// Readiness must prove at least one real Redis round-trip, while the short
// cache keeps operator polling from itself becoming a meaningful command cost.
let redisProbe: { at: number; ok: boolean } | null = null;
const REDIS_PROBE_TTL_MS = Math.max(15_000, Number(process.env.READY_REDIS_PROBE_TTL_MS ?? 60_000) || 60_000);
async function redisReachable(): Promise<boolean> {
    if (redisProbe && Date.now() - redisProbe.at < REDIS_PROBE_TTL_MS) return redisProbe.ok;
    try {
        // PING is not a reliable quota/reachability probe on Upstash because it
        // can remain answered after the database's counted request budget is
        // exhausted. A read of a normally-absent key proves counted reads work.
        await cmd('GET', 'ready:probe');
        redisProbe = { at: Date.now(), ok: true };
    } catch {
        redisProbe = { at: Date.now(), ok: false };
    }
    return redisProbe.ok;
}

export async function GET() {
    const q = queueEnabled();
    const redisOk = !q || await redisReachable();
    const inlineOk = process.env.ALLOW_INLINE_RESULTS === '1' || process.env.NODE_ENV !== 'production';
    const artifactsOk = !q || cacheEnabled() || inlineOk;
    const ok = redisOk && artifactsOk;
    return NextResponse.json(
        {
            success: ok,
            data: {
                ok,
                redis: redisOk,
                redisCheckedAt: redisProbe?.at,
                artifactStore: cacheEnabled() ? 'r2' : q ? (inlineOk ? 'inline-dev' : 'missing') : 'local-stream',
                mode: q ? 'queue' : 'local'
            }
        },
        { status: ok ? 200 : 503, headers: { 'Cache-Control': 'no-store' } }
    );
}
