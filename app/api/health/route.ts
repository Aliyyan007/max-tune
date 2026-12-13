import { NextResponse } from 'next/server';
import { queueEnabled, queueDepths, upstashPoolStatus } from '@/lib/queue';
import { cacheEnabled } from '@/lib/download-cache';
import { appleLaneInflightCap, genericLaneInflightCap } from '@/lib/apple-capacity';

export const runtime = 'nodejs';

// Cheap liveness endpoint for load balancers and uptime checks. No provider
// calls are made here — deep platform capability belongs to /api/platform-health.
// Render probes this route continuously. Queue depth freshness is therefore
// cached per process; otherwise the health check itself can consume a large
// share of the free Upstash command budget before any user downloads. Detailed
// fresh operational state remains available behind /api/metrics.
let depthSnapshot: { at: number; depths: Record<string, number> } | null = null;
const DEPTH_SNAPSHOT_TTL_MS = Math.max(60_000, Number(process.env.HEALTH_QUEUE_SNAPSHOT_TTL_MS ?? 5 * 60_000) || 5 * 60_000);

export async function GET() {
    let depths: Record<string, number> = {};
    if (queueEnabled()) {
        if (!depthSnapshot || Date.now() - depthSnapshot.at > DEPTH_SNAPSHOT_TTL_MS) {
            depths = await queueDepths().catch(() => depthSnapshot?.depths ?? {});
            depthSnapshot = { at: Date.now(), depths };
        } else {
            depths = depthSnapshot.depths;
        }
    }
    if (queueEnabled() && Object.keys(depths).length) {
        const [appleCap, genericCap] = await Promise.all([appleLaneInflightCap().catch(() => 0), genericLaneInflightCap().catch(() => 0)]);
        if (appleCap || genericCap) depths = { ...depths, capacity: (appleCap || 0) + (genericCap || 0) };
    }
    return NextResponse.json(
        {
            success: true,
            data: {
                ok: true,
                uptimeSec: Math.round(process.uptime()),
                mode: queueEnabled() ? 'queue' : 'local',
                queue: depths,
                queueSnapshotAt: depthSnapshot?.at,
                redisPool: upstashPoolStatus(),
                artifactStore: cacheEnabled() ? 'r2' : queueEnabled() ? 'inline-dev' : 'local-stream'
            }
        },
        { headers: { 'Cache-Control': 'no-store' } }
    );
}
