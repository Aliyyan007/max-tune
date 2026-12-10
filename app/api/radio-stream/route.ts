import { NextRequest, NextResponse } from 'next/server';
import axios from 'axios';
import { PassThrough, Transform, pipeline } from 'node:stream';
import { Blowfish } from 'egoroof-blowfish';
import { adapters } from '@/lib/platforms';
import { resolveDeezerTrack, blowfishKey, warmDeezerSession } from '@/lib/platforms/deezer';
import { resolveTidalTrack } from '@/lib/platforms/tidal';
import { listGlobalDownloads, type GlobalRecentDownload } from '@/lib/recent-downloads-server';
import { cacheEnabled, presignGet } from '@/lib/download-cache';
import { rateLimit, clientIp } from '@/lib/rate-limit';
import type { PlatformSource } from '@/lib/platforms/types';
import { firstArtist, stripTestNoise, trackMatchScore } from '@/lib/track-match';

export const runtime = 'nodejs';
export const maxDuration = 300;

// Radio playback resolver. The exact downloaded artifact remains the first
// choice when it is already full-length: it is the lightest and most reliable
// path because the browser streams directly from R2. For preview artifacts we
// resolve the same recording again through configured metadata providers and
// prefer a lightweight full-length stream (currently Deezer/Qobuz direct-stream
// capable adapters). This is radio playback only — download jobs remain
// strictly single-platform and never use this cross-platform resolution.

const MIME: Record<string, string> = {
    flac: 'audio/flac',
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    mp4: 'audio/mp4',
    webm: 'audio/webm',
    opus: 'audio/webm',
    ogg: 'audio/ogg'
};

type RadioCandidate = {
    source: PlatformSource;
    id: string;
    title: string;
    artist: string;
    duration?: number;
    score: number;
};

const resolutionCache = new Map<string, { at: number; candidate: RadioCandidate | null }>();
const RESOLUTION_TTL = 30 * 60 * 1000;
const deezerInfoCache = new Map<string, { at: number; info: any }>();
const deezerInfoPending = new Map<string, Promise<any>>();
const DEEZER_INFO_TTL = 5 * 60 * 1000;

function radioSources(): PlatformSource[] {
    const supported = new Set<PlatformSource>(['deezer', 'tidal', 'qobuz']);
    const raw = (process.env.RADIO_SOURCES || 'deezer,tidal,qobuz')
        .split(',')
        .map((x) => x.trim().toLowerCase())
        .filter(Boolean);
    return raw.filter((x): x is PlatformSource => supported.has(x as PlatformSource));
}

async function resolveCandidateForSource(item: GlobalRecentDownload, source: PlatformSource): Promise<RadioCandidate | null> {
    const cacheKey = `${item.key}\0${source}`;
    const hit = resolutionCache.get(cacheKey);
    if (hit && Date.now() - hit.at < RESOLUTION_TTL) return hit.candidate;

    const artist = firstArtist(item.artist);
    const query = `${stripTestNoise(item.title)} ${artist && !/^unknown$/i.test(artist) ? artist : ''}`.trim();
    let best: RadioCandidate | null = null;
    try {
        if (source === 'deezer') warmDeezerSession({ tokens: {} });
        const results = await adapters[source].search(query, 6, 0, { tokens: {} }, true);
        const minimumScore = /^unknown$/i.test(item.artist.trim()) ? 11 : 8;
        for (const t of results?.tracks?.items ?? []) {
            const score = trackMatchScore(item, t);
            if (score < minimumScore) continue;
            const cand: RadioCandidate = {
                source,
                id: String(t.id),
                title: t.title ?? item.title,
                artist: (((t as any).artists?.[0]?.name) ?? t.performer?.name ?? item.artist),
                duration: t.duration,
                score
            };
            if (!best || cand.score > best.score) best = cand;
        }
    } catch {}
    resolutionCache.set(cacheKey, { at: Date.now(), candidate: best });
    if (resolutionCache.size > 200) {
        const cutoff = Date.now() - RESOLUTION_TTL;
        for (const [k, v] of resolutionCache) if (v.at < cutoff) resolutionCache.delete(k);
    }
    return best;
}

class DeezerDecryptStream extends Transform {
    private pending = Buffer.alloc(0);
    private blockIndex = 0;
    private bf: Blowfish;
    private iv = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]);

    constructor(sngId: string) {
        super();
        this.bf = new Blowfish(blowfishKey(sngId), Blowfish.MODE.CBC, Blowfish.PADDING.NULL);
    }

    override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
        try {
            this.pending = Buffer.concat([this.pending, chunk]);
            while (this.pending.length >= 2048) {
                const block = this.pending.subarray(0, 2048);
                this.pending = this.pending.subarray(2048);
                this.push(this.decodeBlock(block));
                this.blockIndex++;
            }
            callback();
        } catch (e: any) {
            callback(e);
        }
    }

    override _flush(callback: (error?: Error | null) => void) {
        try {
            if (this.pending.length) {
                // Deezer's final partial block is not encrypted by the stripe cipher.
                this.push(this.pending);
                this.pending = Buffer.alloc(0);
            }
            callback();
        } catch (e: any) {
            callback(e);
        }
    }

    private decodeBlock(block: Buffer): Buffer {
        if (this.blockIndex % 3 !== 0) return block;
        this.bf.setIv(this.iv);
        const dec = this.bf.decode(new Uint8Array(block), Blowfish.TYPE.UINT8_ARRAY);
        return Buffer.from(dec);
    }
}

function artifactRedirect(item: GlobalRecentDownload): NextResponse | null {
    if (!item.artifactKey || !cacheEnabled()) return null;
    const url = presignGet(item.artifactKey, undefined, 3600);
    return url ? NextResponse.redirect(url, 302) : null;
}

function plausibleFullAudioSize(size: number, duration?: number): boolean {
    if (!duration || duration <= 0) return true;
    // 64kbps-equivalent floor. Previews are roughly 30s regardless of the full
    // duration, while even the lightest legitimate full MP3 streams clear this.
    return size >= duration * 8_000;
}

async function resolveDeezerRadioInfo(trackId: string): Promise<any> {
    const hit = deezerInfoCache.get(trackId);
    if (hit && Date.now() - hit.at < DEEZER_INFO_TTL) return hit.info;
    const running = deezerInfoPending.get(trackId);
    if (running) return running;
    const p = resolveDeezerTrack(trackId, '5', { tokens: {} })
        .then((info) => {
            deezerInfoCache.set(trackId, { at: Date.now(), info });
            if (deezerInfoCache.size > 100) {
                const cutoff = Date.now() - DEEZER_INFO_TTL;
                for (const [k, v] of deezerInfoCache) if (v.at < cutoff) deezerInfoCache.delete(k);
            }
            return info;
        })
        .finally(() => deezerInfoPending.delete(trackId));
    deezerInfoPending.set(trackId, p);
    return p;
}

async function deezerRadioStream(candidate: RadioCandidate): Promise<NextResponse> {
    // Quality 5 deliberately chooses MP3 rather than FLAC. Radio playback should
    // start quickly and stay lightweight; download jobs remain the max-quality path.
    const info = await resolveDeezerRadioInfo(candidate.id);
    if (info.fileSize && !plausibleFullAudioSize(info.fileSize, candidate.duration)) {
        throw new Error('Deezer returned a below-full-length stream size');
    }
    const urls = Array.isArray((info as any).urls) && (info as any).urls.length ? (info as any).urls : [info.url];
    let lastErr: any = null;
    for (const url of urls.filter(Boolean)) {
        try {
            const upstream = await axios.get(url, {
                responseType: 'stream',
                timeout: 45000,
                maxRedirects: 5,
                headers: { 'User-Agent': 'Mozilla/5.0' }
            });
            const headers: Record<string, string> = {
                'Content-Type': MIME[info.format] ?? 'audio/mpeg',
                'X-Audio-Format': info.format,
                'X-Radio-Source': candidate.source,
                'Cache-Control': 'no-store',
                'Access-Control-Allow-Origin': '*'
            };
            const size = Number(upstream.headers['content-length'] ?? info.fileSize ?? 0);
            if (size > 0 && !plausibleFullAudioSize(size, candidate.duration)) {
                (upstream.data as any)?.destroy?.();
                throw new Error('Deezer CDN returned a below-full-length stream size');
            }
            if (size > 0) headers['Content-Length'] = String(size);
            const out = new PassThrough();
            pipeline(upstream.data as any, new DeezerDecryptStream(String((info as any).sngId ?? candidate.id)), out, (err) => {
                if (err) out.destroy();
            });
            return new NextResponse(out as any, { status: 200, headers });
        } catch (e: any) {
            lastErr = e;
        }
    }
    deezerInfoCache.delete(candidate.id);
    throw lastErr ?? new Error('Deezer radio stream unavailable');
}

async function tidalRadioStream(candidate: RadioCandidate): Promise<NextResponse> {
    const info = await resolveTidalTrack(candidate.id, '5', { tokens: {} });
    if (!(info as any).direct || !(info as any).url) throw new Error('Tidal did not return a direct full stream');
    // resolveTidalTrack explicitly rejects non-FULL/preview assets, so this is
    // entitlement-verified. Redirecting keeps radio playback off web bandwidth.
    return NextResponse.redirect((info as any).url, 302);
}

async function probeRemoteSize(url: string): Promise<number> {
    try {
        const head = await axios.head(url, { timeout: 15000, maxRedirects: 5, validateStatus: () => true });
        const size = Number(head.headers['content-length'] ?? 0);
        if (head.status < 400 && size > 0) return size;
    } catch {}
    try {
        const probe = await axios.get(url, {
            timeout: 15000,
            maxRedirects: 5,
            responseType: 'stream',
            headers: { Range: 'bytes=0-0' },
            validateStatus: () => true
        });
        const range = String(probe.headers['content-range'] ?? '');
        const total = Number(range.match(/\/(\d+)$/)?.[1] ?? 0);
        const size = total || Number(probe.headers['content-length'] ?? 0);
        (probe.data as any)?.destroy?.();
        return probe.status < 400 ? size : 0;
    } catch {
        return 0;
    }
}

async function qobuzRadioStream(candidate: RadioCandidate): Promise<NextResponse> {
    const info = await adapters.qobuz.getDownloadURL(candidate.id, '5', { tokens: {} }, {
        title: candidate.title,
        artist: candidate.artist,
        duration: candidate.duration
    });
    if (!info?.url || !/^https:\/\//.test(info.url)) throw new Error('Qobuz did not return a playable stream URL');
    // Qobuz can return a 30s sample on restricted accounts even when the API
    // call itself succeeds. Verify the signed object's size before calling this
    // a full-track radio stream; otherwise fall back to the honest artifact.
    const size = await probeRemoteSize(info.url);
    if (!size || !plausibleFullAudioSize(size, candidate.duration)) {
        throw new Error('Qobuz stream is not full-length for this account');
    }
    // Qobuz URLs are already signed CDN URLs. Redirect rather than proxying so
    // radio playback does not consume web-service bandwidth.
    return NextResponse.redirect(info.url, 302);
}

async function fullStreamFor(item: GlobalRecentDownload): Promise<NextResponse | null> {
    // Resolve lazily in provider-priority order. A working Deezer match should
    // not wait for unnecessary Tidal/Qobuz searches; fallback providers are only
    // queried when the preferred provider cannot actually play a full stream.
    for (const source of radioSources()) {
        const candidate = await resolveCandidateForSource(item, source);
        if (!candidate) continue;
        try {
            if (candidate.source === 'deezer') return await deezerRadioStream(candidate);
            if (candidate.source === 'tidal') return await tidalRadioStream(candidate);
            if (candidate.source === 'qobuz') return await qobuzRadioStream(candidate);
        } catch {}
    }
    return null;
}

export async function GET(request: NextRequest) {
    if (!(await rateLimit(`radio:${clientIp(request.headers)}`, 12, 60))) {
        return NextResponse.json({ success: false, error: 'too many radio requests — slow down' }, { status: 429 });
    }
    const key = new URL(request.url).searchParams.get('key') ?? '';
    if (!key || key.length > 220) return NextResponse.json({ success: false, error: 'radio item missing' }, { status: 404 });
    const item = (await listGlobalDownloads()).find((x) => x.key === key);
    if (!item) return NextResponse.json({ success: false, error: 'radio item missing' }, { status: 404 });

    // MP3 artifacts are universally browser-playable and cheapest, so serve
    // those directly. M4A is intentionally not preferred: Apple SOURCE artifacts
    // are often ALAC-in-MP4, which Chromium cannot decode even though they are
    // excellent download masters. Radio therefore resolves those recordings
    // through a lightweight MP3/AAC streaming provider instead.
    if (!item.isPreview && item.ext === 'mp3') {
        const direct = artifactRedirect(item);
        if (direct) return direct;
    }

    // Resolve the same recording through configured playback-capable providers.
    // This applies both to preview artifacts and to full masters in containers
    // browsers cannot reliably decode. Download jobs themselves never use this
    // cross-platform substitution.
    const full = await fullStreamFor(item).catch(() => null);
    if (full) return full;

    // Last-resort playback remains the exact artifact rather than silence.
    const fallback = artifactRedirect(item);
    if (fallback) return fallback;
    return NextResponse.json({ success: false, error: 'radio stream unavailable' }, { status: 404 });
}
