import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { queueEnabled, cmd } from '@/lib/queue';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Browser push subscriptions are stored in the shared Redis registry keyed by
// a hash of the endpoint (endpoints are bearer secrets — never log them, and
// the hash keeps the registry key stable without storing it as a key).
// Each entry: {endpoint, keys, titles?...} with a 30-day rolling TTL; the
// client re-subscribes on every visit which refreshes it.
const TTL = 30 * 24 * 3600;
const keyFor = (endpoint: string) => `pushsub:${crypto.createHash('sha256').update(endpoint).digest('hex').slice(0, 24)}`;

// The client needs the VAPID public key to subscribe; exposing it is safe
// (it is public by design — the private key never leaves server/worker env).
export async function GET() {
    const publicKey = process.env.VAPID_PUBLIC_KEY ?? '';
    return NextResponse.json({ enabled: queueEnabled() && !!publicKey && !!(process.env.VAPID_PRIVATE_KEY ?? ''), publicKey });
}

export async function POST(req: NextRequest) {
    if (!queueEnabled()) return NextResponse.json({ ok: false, error: 'push requires redis queue mode' }, { status: 503 });
    let body: any = null;
    try {
        body = await req.json();
    } catch {}
    const endpoint = String(body?.endpoint ?? '');
    const keys = body?.keys;
    if (!/^https:\/\//.test(endpoint) || typeof keys?.p256dh !== 'string' || typeof keys?.auth !== 'string') {
        return NextResponse.json({ ok: false, error: 'invalid subscription' }, { status: 400 });
    }
    // Track metadata the user was downloading when they subscribed — lets the
    // worker-side completion hook target this device/browser.
    const entry = JSON.stringify({
        endpoint,
        keys: { p256dh: keys.p256dh, auth: keys.auth },
        jobs: Array.isArray(body?.jobs) ? body.jobs.slice(0, 20).map(String) : [],
        ua: req.headers.get('user-agent')?.slice(0, 120) ?? '',
        at: Date.now()
    });
    await cmd('SET', keyFor(endpoint), entry, 'EX', TTL).catch(() => {});
    // Index of all subscription keys so the worker can fan out without SCAN.
    await cmd('SADD', 'pushsubs:index', keyFor(endpoint)).catch(() => {});
    return NextResponse.json({ ok: true });
}

export async function DELETE(req: NextRequest) {
    if (!queueEnabled()) return NextResponse.json({ ok: false }, { status: 200 });
    let body: any = null;
    try {
        body = await req.json();
    } catch {}
    const endpoint = String(body?.endpoint ?? '');
    if (endpoint) {
        await cmd('DEL', keyFor(endpoint)).catch(() => {});
        await cmd('SREM', 'pushsubs:index', keyFor(endpoint)).catch(() => {});
    }
    return NextResponse.json({ ok: true });
}
