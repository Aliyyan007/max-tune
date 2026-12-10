import { NextRequest, NextResponse } from 'next/server';
import { cacheEnabled, presignGet } from '@/lib/download-cache';

export const runtime = 'nodejs';

// Lightweight playback redirector: re-presigns a fresh R2 URL for a finished
// artifact so the browser player can stream it directly from storage — no
// server bandwidth in the audio path. Keys are the unguessable object keys
// already issued by completed jobs; the registry only carries valid shapes.
export async function GET(request: NextRequest) {
    const key = new URL(request.url).searchParams.get('key') ?? '';
    if (!cacheEnabled() || !/^[\w./+-]{8,300}$/.test(key) || key.includes('..')) {
        return NextResponse.json({ success: false, error: 'stream unavailable' }, { status: 404 });
    }
    // Streaming (not attachment) — no download filename forced, so the browser
    // player treats it as a media resource.
    const url = presignGet(key, undefined, 3600);
    if (!url) return NextResponse.json({ success: false, error: 'stream unavailable' }, { status: 404 });
    return NextResponse.redirect(url, 302);
}
