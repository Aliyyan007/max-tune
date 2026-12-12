import { NextResponse } from 'next/server';
import { queueEnabled, queueDepths, upstashPoolStatus } from '@/lib/queue';
import { cacheEnabled } from '@/lib/download-cache';

export const runtime = 'nodejs';

// Cheap liveness endpoint for load balancers and uptime checks. No provider
// calls are made here — deep platform capability belongs to /api/platform-health.
// Render probes this route continuously. Queue depth freshness is therefore
// cached briefly per process; otherwise the health check itself can consume a
// large share of the free Upstash command budget before any user downloads.
let depthSnapshot: { at: number; depths: Record<string, number> } | null = null;
const DEPTH_SNAPSHOT_TTL_MS = 60_000;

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
    return NextResponse.json(
        {
            success: true,
            data: {
                ok: true,
                uptimeSec: Math.round(process.uptime()),
                mode: queueEnabled() ? 'queue' : 'local',
                queue: depths,
                redisPool: upstashPoolStatus(),
                artifactStore: cacheEnabled() ? 'r2' : queueEnabled() ? 'inline-dev' : 'local-stream'
            }
        },
        { headers: { 'Cache-Control': 'no-store' } }
    );
}
