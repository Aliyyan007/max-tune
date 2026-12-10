import { NextRequest, NextResponse } from 'next/server';
import crypto from 'crypto';
import { clientIp, rateLimit } from '@/lib/rate-limit';
import { createUserReport } from '@/lib/reports';

export const runtime = 'nodejs';

const CATEGORIES = new Set(['bug', 'download', 'quality', 'account', 'feature', 'other']);
const PLATFORMS = new Set(['', 'qobuz', 'deezer', 'tidal', 'spotify', 'apple', 'amazon']);
const clean = (value: unknown, max: number) => String(value ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);

function json(body: any, status = 200) {
    return NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
}

export async function POST(request: NextRequest) {
    const ip = clientIp(request.headers);
    if (!(await rateLimit(`report:${ip}`, 6, 3600))) return json({ success: false, error: 'too many reports — please try again later' }, 429);

    const body = await request.json().catch(() => null);
    if (clean(body?.website, 200)) return json({ success: true, data: { received: true } });

    const category = clean(body?.category, 30).toLowerCase() || 'bug';
    const platform = clean(body?.platform, 30).toLowerCase();
    const subject = clean(body?.subject, 140);
    const details = clean(body?.details, 4000);
    const contact = clean(body?.contact, 180);
    const page = clean(body?.page, 300);

    if (!CATEGORIES.has(category)) return json({ success: false, error: 'choose a valid report type' }, 400);
    if (!PLATFORMS.has(platform)) return json({ success: false, error: 'choose a valid platform' }, 400);
    if (subject.length < 5) return json({ success: false, error: 'add a short subject for the report' }, 400);
    if (details.length < 20) return json({ success: false, error: 'describe what happened in at least 20 characters' }, 400);

    const record = await createUserReport({
        category,
        platform,
        subject,
        details,
        contact,
        page,
        userAgent: clean(request.headers.get('user-agent'), 220),
        ipHash: crypto.createHash('sha256').update(`${ip}:${process.env.JOB_PAYLOAD_ENCRYPTION_KEY ?? 'maxtune'}`).digest('hex').slice(0, 20)
    });

    return json({ success: true, data: { received: true, id: record.id } });
}
