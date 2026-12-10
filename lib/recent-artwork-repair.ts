// Opportunistic artwork backfill for older recent-download entries.
//
// New entries persist canonical provider artwork URLs directly. Entries written
// before that fix may only have title/artist/duration, so rebuild their cover URL
// from metadata once, persist it back to the registry, and cache negative lookups
// in-process so the polling feed does not repeatedly search providers.

import { adapters } from '@/lib/platforms';
import type { PlatformSource } from '@/lib/platforms/types';
import { isAllowedArtworkUrl, mapLimit, unproxyArtworkUrl } from '@/lib/platforms/normalize';
import { firstArtist, stripTestNoise, trackMatchScore } from '@/lib/track-match';
import { updateGlobalDownloadArtwork, type GlobalRecentDownload } from '@/lib/recent-downloads-server';

const REPAIR_TTL = 6 * 60 * 60 * 1000;
const repairCache = new Map<string, { at: number; url: string | null }>();
const pending = new Map<string, Promise<string | null>>();

function sourceOrder(item: GlobalRecentDownload): PlatformSource[] {
    const valid = new Set(['deezer', 'qobuz', 'apple', 'spotify', 'tidal', 'amazon']);
    const preferred = valid.has(item.source) ? [item.source as PlatformSource] : [];
    // Deezer/Qobuz are the broadest low-friction metadata catalogs. Keep the
    // search bounded: this is artwork repair, not a browsing endpoint.
    return [...new Set([...preferred, 'deezer', 'qobuz'] as PlatformSource[])].slice(0, 3);
}

function artworkFromTrack(t: any): string {
    const raw = t?.album?.image?.large ?? t?.album?.image?.small ?? t?.image?.large ?? t?.image ?? '';
    const canonical = unproxyArtworkUrl(typeof raw === 'string' ? raw : '');
    return canonical && isAllowedArtworkUrl(canonical) ? canonical : '';
}

async function findArtwork(item: GlobalRecentDownload): Promise<string | null> {
    const artist = firstArtist(item.artist);
    const query = `${stripTestNoise(item.title)} ${artist && !/^unknown$/i.test(artist) ? artist : ''}`.trim();
    if (!query) return null;
    for (const source of sourceOrder(item)) {
        try {
            const results = await adapters[source].search(query, 4, 0, { tokens: {} }, true);
            let best: { score: number; art: string } | null = null;
            for (const t of results?.tracks?.items ?? []) {
                const score = trackMatchScore(item, t);
                const art = artworkFromTrack(t);
                const minimumScore = /^unknown$/i.test(item.artist.trim()) ? 11 : 8;
                if (score >= minimumScore && art && (!best || score > best.score)) best = { score, art };
            }
            if (best) return best.art;
        } catch {}
    }
    return null;
}

async function repairOne(item: GlobalRecentDownload): Promise<string | null> {
    const hit = repairCache.get(item.key);
    if (hit && Date.now() - hit.at < REPAIR_TTL) return hit.url;
    const running = pending.get(item.key);
    if (running) return running;

    const p = findArtwork(item)
        .then(async (url) => {
            if (url) await updateGlobalDownloadArtwork(item.key, url).catch(() => {});
            repairCache.set(item.key, { at: Date.now(), url });
            return url;
        })
        .catch(() => {
            repairCache.set(item.key, { at: Date.now(), url: null });
            return null;
        })
        .finally(() => pending.delete(item.key));
    pending.set(item.key, p);
    return p;
}

export async function withRepairedRecentArtwork(items: GlobalRecentDownload[]): Promise<GlobalRecentDownload[]> {
    const missing = items.filter((x) => !x.artUrl).slice(0, 8);
    if (!missing.length) return items;

    // Bound the request-time cost. Slow provider searches finish in the
    // background through the shared pending promise and are visible on the next
    // poll; the public feed must never hang because a metadata provider is slow.
    await mapLimit(missing, 3, async (item) => {
        const url = await Promise.race([
            repairOne(item),
            new Promise<string | null>((resolve) => setTimeout(() => resolve(null), 4500))
        ]);
        if (url) item.artUrl = url;
    });
    return items;
}
