// Server-side global recent-downloads registry.
//
// Unlike the old per-browser localStorage list, this store is shared by every
// visitor: whatever anyone downloads shows up for everyone. Entries are
// recorded server-side at the exact moment the finished artifact is handed to
// a browser, so the list reflects real deliveries — never speculative starts.
//
// Storage: Redis list when queue mode is configured (production), otherwise a
// JSON file under data/ so local development behaves the same way. Entries
// dedupe by `key` at read time; writes are LPUSH + a generous trim, which is
// race-tolerant enough for a display list and needs no Lua.

import fs from 'fs';
import path from 'path';
import { cmd, queueEnabled } from './queue';
import { isAllowedArtworkUrl, unproxyArtworkUrl } from './platforms/normalize';

export type GlobalRecentDownload = {
    key: string;
    source: string;
    trackId: string;
    title: string;
    artist: string;
    album?: string;
    artUrl?: string;
    ext?: string;
    duration?: number;
    size?: number;
    isPreview?: boolean;
    downloadedAt: number;
    // R2 object key of the finished artifact — lets the playback endpoint
    // re-presign a fresh stream URL long after the job hash itself expired.
    artifactKey?: string;
};

const REDIS_KEY = 'recent-downloads';
const MAX_ITEMS = 24;
// Keep raw headroom in the list so same-key duplicates get merged at read time
// without losing genuinely distinct recent entries.
const RAW_KEEP = MAX_ITEMS * 3;

const FILE = path.join(process.cwd(), 'data', 'recent-downloads.json');

function sanitize(entry: any): GlobalRecentDownload | null {
    if (!entry || typeof entry !== 'object') return null;
    const s = (v: any, max = 300) => (typeof v === 'string' ? v.slice(0, max) : undefined);
    const n = (v: any) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : undefined);
    const key = s(entry.key, 200);
    const title = s(entry.title);
    const artist = s(entry.artist);
    if (!key || !title || !artist) return null;
    const out: GlobalRecentDownload = {
        key,
        source: s(entry.source, 40) ?? 'unknown',
        trackId: s(entry.trackId, 120) ?? '',
        title,
        artist,
        downloadedAt: n(entry.downloadedAt) ?? Date.now()
    };
    const album = s(entry.album);
    const artUrl = unproxyArtworkUrl(s(entry.artUrl, 2000)).slice(0, 600);
    const ext = s(entry.ext, 12);
    const artifactKey = s(entry.artifactKey, 300);
    if (album) out.album = album;
    if (artUrl && isAllowedArtworkUrl(artUrl)) out.artUrl = artUrl;
    if (ext) out.ext = ext.replace(/[^a-z0-9]/gi, '').toLowerCase();
    if (n(entry.duration)) out.duration = n(entry.duration);
    if (n(entry.size)) out.size = n(entry.size);
    if (entry.isPreview === true) out.isPreview = true;
    // Artifact keys are generated server-side shapes only — never propagate
    // anything with URL-signatures or whitespace into the registry.
    if (artifactKey && /^[\w./+-]{8,300}$/.test(artifactKey) && !artifactKey.includes('..')) out.artifactKey = artifactKey;
    return out;
}

function dedupe(entries: GlobalRecentDownload[]): GlobalRecentDownload[] {
    const seen = new Set<string>();
    const out: GlobalRecentDownload[] = [];
    for (const e of entries) {
        if (!e || seen.has(e.key)) continue;
        seen.add(e.key);
        out.push(e);
        if (out.length >= MAX_ITEMS) break;
    }
    return out;
}

async function readRaw(): Promise<GlobalRecentDownload[]> {
    if (queueEnabled()) {
        try {
            const arr = await cmd('LRANGE', REDIS_KEY, 0, RAW_KEEP - 1);
            return (Array.isArray(arr) ? arr : []).map((x: string) => {
                try {
                    return sanitize(JSON.parse(x));
                } catch {
                    return null;
                }
            }).filter(Boolean) as GlobalRecentDownload[];
        } catch {
            return [];
        }
    }
    try {
        const parsed = JSON.parse(fs.readFileSync(FILE, 'utf8'));
        return (Array.isArray(parsed) ? parsed : []).map(sanitize).filter(Boolean) as GlobalRecentDownload[];
    } catch {
        return [];
    }
}

export async function listGlobalDownloads(): Promise<GlobalRecentDownload[]> {
    return dedupe(await readRaw());
}

// Build a registry entry from a finished job record (the shape jobGet returns).
// Shared by the web handoff route and the worker completion hook so both
// extraction paths can never drift apart.
export async function recordGlobalFromJob(j: any): Promise<void> {
    if (!j || (j.kind ?? 'track') === 'zip') return;
    let spec: any = j.payload;
    if (typeof spec === 'string') {
        try {
            spec = JSON.parse(spec);
        } catch {
            spec = null;
        }
    }
    const rm = j.resultJson && typeof j.resultJson === 'object' ? j.resultJson : {};
    await recordGlobalDownload({
        key: `${j.source ?? spec?.source ?? 'unknown'}:${spec?.id ?? j.id ?? ''}`,
        source: j.source ?? spec?.source,
        trackId: String(spec?.id ?? ''),
        title: spec?.title,
        artist: spec?.artist,
        album: spec?.album,
        artUrl: spec?.artUrl,
        ext: j.resultExt,
        duration: spec?.duration,
        size: Number(rm.size ?? rm.bytes ?? 0) || undefined,
        isPreview: rm.isPreview === true || rm.isPreview === '1' || rm.isPreview === 'true',
        artifactKey: rm.objectKey,
        downloadedAt: Date.now()
    });
}

// Backfill/repair a single registry entry's artwork. Entries written before the
// proxy-unwrapping fix may have valid metadata but no persisted art URL.
export async function updateGlobalDownloadArtwork(key: string, artUrl: string): Promise<boolean> {
    const canonical = unproxyArtworkUrl(artUrl).slice(0, 600);
    if (!key || !canonical || !isAllowedArtworkUrl(canonical)) return false;
    if (queueEnabled()) {
        try {
            const arr = await cmd('LRANGE', REDIS_KEY, 0, RAW_KEEP - 1);
            if (!Array.isArray(arr)) return false;
            for (let i = 0; i < arr.length; i++) {
                try {
                    const parsed = JSON.parse(arr[i]);
                    if (parsed?.key !== key) continue;
                    parsed.artUrl = canonical;
                    await cmd('LSET', REDIS_KEY, i, JSON.stringify(parsed));
                    return true;
                } catch {}
            }
        } catch {}
        return false;
    }
    try {
        const parsed = JSON.parse(fs.readFileSync(FILE, 'utf8'));
        if (!Array.isArray(parsed)) return false;
        const idx = parsed.findIndex((x: any) => x?.key === key);
        if (idx < 0) return false;
        parsed[idx].artUrl = canonical;
        fs.writeFileSync(FILE, JSON.stringify(parsed));
        return true;
    } catch {
        return false;
    }
}

export async function recordGlobalDownload(input: any): Promise<void> {
    const entry = sanitize(input);
    if (!entry) return;
    if (queueEnabled()) {
        try {
            await cmd('LPUSH', REDIS_KEY, JSON.stringify(entry));
            await cmd('LTRIM', REDIS_KEY, 0, RAW_KEEP - 1).catch(() => {});
        } catch {}
        return;
    }
    try {
        fs.mkdirSync(path.dirname(FILE), { recursive: true });
        const next = [entry, ...(await readRaw())].slice(0, RAW_KEEP);
        fs.writeFileSync(FILE, JSON.stringify(next));
    } catch {}
}
