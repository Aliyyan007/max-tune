import { NextResponse } from 'next/server';
import { listGlobalDownloads } from '@/lib/recent-downloads-server';
import { withRepairedRecentArtwork } from '@/lib/recent-artwork-repair';

export const runtime = 'nodejs';

// Public, read-only view of the global recent-downloads registry. Whatever
// anyone actually downloaded shows up here for every visitor — the list is
// intentionally not clearable from the client.
export async function GET() {
    const items = await withRepairedRecentArtwork(await listGlobalDownloads());
    return NextResponse.json(
        { success: true, data: items },
        { headers: { 'Cache-Control': 'no-store' } }
    );
}
