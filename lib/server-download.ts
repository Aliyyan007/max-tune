// Server-side download pipeline: resolve platform audio → tag/mux → bytes the
// browser can take over natively.
//
// Architecture (post-refactor):
//   produceTrackStream — ONE resolver per source (was two parallel trees that
//     drifted). Returns a decrypted/plain Readable + size hints + decrypt key.
//     Downloads are strictly single-platform — the selected source serves the
//     true audio or the request fails honestly (region lock / entitlement /
//     preview-only). Metadata fallback stays inside the adapters.
//   Output paths:
//     A  passthrough          — no tags, no recode: stream upstream as-is (CL known)
//     B  flac/mp3 retagger    — metadata rewritten in-flight, no ffmpeg, EXACT size
//     D  staged file          — everything else (ogg/opus/webm/m4a/wav/encrypted):
//                               one ffmpeg pass to a temp file, then served with
//                               Content-Length + Range resume (stagedRegistry TTL)
import { spawn } from 'child_process';
import { Readable, Transform, pipeline } from 'stream';
import { pipeline as pipelineAsync } from 'stream/promises';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import axios from 'axios';
import { resolveDeezerTrack, resolveDeezerPreview, blowfishKey } from './platforms/deezer';
import { resolveTidalTrack, resolveTidalPreview } from './platforms/tidal';
import { getDownloadInfo } from './qobuz-dl-server';
import { downloadAppleNative, resolveAmazonStreams, streamSpotifyNative, ffmpegBin, downloadSpotifyViaSpotirip, spotiripUsable, downloadSpotifyViaWebSession, spotifyWebUsable } from './platforms/native-tools';
import { downloadTokenPlan, pickToken, reportDownloadFailure, reportDownloadSuccess } from './token-pool';
import {
    AccountCapacityError,
    accountCapacityPollMs,
    fleetRotationOffset,
    noteAccountFailure,
    tryAcquireAccountLease,
    type AccountLease
} from './account-scheduler';
import { Blowfish } from 'egoroof-blowfish';
import { FlacRetagger, Mp3Retagger, FormatMismatchError, buildFFMetadata, flacPictureBlockBytes, buildId3v2 } from './media-taggers';
import { DownloadError, type DownloadErrorKind, type PlatformSource, type RequestContext } from './platforms/types';
import { isAllowedArtworkUrl } from './platforms/normalize';
import { jobSet, queueEnabled } from './queue';
import { amazonSegmentRanges } from './amazon-ranges';
import { rmrfSafe } from './temp-cleanup';
import { scanFileDecode as scanFileDecodeShared, type DecodeScanVerdict } from './audio-decode-validation';
import { probeAudioStreamInfo, codecIsLossless, type AudioStreamInfo } from './audio-quality';
import { getAccountEvidence, hydrateAccountEvidence, noteAccountEvidence, SPOTIFY_VIRTUAL_ACCOUNT } from './account-evidence';

export interface DownloadSpec {
    source: PlatformSource | 'apple-preview' | 'spotify-native' | 'apple-native' | 'amazon-native';
    id: string;
    quality: string;
    title: string;
    artist: string;
    album: string;
    trackNum?: number;
    totalTracks?: number;
    discNum?: number;
    genre?: string;
    date?: string;
    year?: string;
    label?: string;
    copyright?: string;
    isrc?: string;
    upc?: string;
    artUrl?: string;
    filename: string;
    applyMeta: boolean;
    codec: string; // SOURCE | FLAC | WAV | ALAC | MP3 | AAC | OGG | OPUS
    bitrate?: number;
    tokens?: Record<string, string>;
    country?: string;
    duration?: number;
    albumArtSize?: number;
    albumArtQuality?: number;
    // Server-side execution correlation only (never part of the user-submitted
    // download recipe). Lease holders use it so admin fleet views can connect
    // account occupancy back to a queue job without storing provider tokens.
    jobId?: string;
}

const CODEC: Record<string, { ext: string; codec: string }> = {
    FLAC: { ext: 'flac', codec: 'flac' },
    WAV: { ext: 'wav', codec: 'pcm_s24le' },
    ALAC: { ext: 'm4a', codec: 'alac' },
    MP3: { ext: 'mp3', codec: 'libmp3lame' },
    AAC: { ext: 'm4a', codec: 'aac' },
    OGG: { ext: 'ogg', codec: 'libvorbis' },
    OPUS: { ext: 'opus', codec: 'libopus' }
};

const EXT_OF_FORMAT: Record<string, string> = {
    flac: 'flac',
    mp3: 'mp3',
    m4a: 'm4a',
    mp4: 'm4a',
    aac: 'm4a',
    alac: 'm4a',
    m4b: 'm4a',
    m4p: 'm4a',
    eac3: 'm4a',
    webm: 'webm',
    opus: 'webm',
    ogg: 'ogg',
    vorbis: 'ogg',
    wav: 'wav',
    aiff: 'aiff'
};

// Bump artwork to its largest fetchable size — iTunes uses /NxNbb.jpg in the
// path, qobuz uses _N.jpg. Other CDNs are passed through untouched.
export function normalizeArtUrl(url?: string): string | undefined {
    if (!url) return undefined;
    // unwrap our own image proxy — the inner URL is the real CDN artwork
    const proxyMatch = url.match(/\/api\/image-proxy\?url=([^&]+)/);
    if (proxyMatch) {
        try {
            url = decodeURIComponent(proxyMatch[1]);
        } catch {
            return undefined;
        }
    }
    if (!url.startsWith('http')) return undefined;
    // `artUrl` is request-controlled. Fetch only provider image CDNs; otherwise
    // a caller could use tagging artwork as an SSRF/exfiltration primitive.
    if (!isAllowedArtworkUrl(url)) return undefined;
    // per-host max-size rules — a generic /WxH→bb rewrite 404s on non-Apple CDNs
    if (/mzstatic\.com/.test(url)) return url.replace(/\/\d+x\d+(bb)?\./, '/1400x1400bb.');
    if (/resources\.tidal\.com/.test(url)) return url.replace(/\/\d+x\d+\./, '/1280x1280.');
    if (/images\.qobuz\.com|static\.qobuz\.com/.test(url) && /_\d+\.jpg$/.test(url)) return url.replace(/_\d+\.jpg$/, '_org.jpg');
    if (/cdn-images\.dzcdn\.net|e-cdns-images\.dzcdn\.net/.test(url)) return url.replace(/\/\d+x\d+-/, '/1200x1200-');
    return url;
}

// Vorbis-family containers can't carry a picture *stream* — the standard is a
// base64 FLAC picture block in a METADATA_BLOCK_PICTURE comment. (Kept for
// callers that embed via FFMETADATA.)
export function flacPictureBlock(art: Buffer, mime = 'image/jpeg'): string {
    return flacPictureBlockBytes(art, mime).toString('base64');
}
export { buildId3v2 };

// ---------------- error taxonomy ----------------
// DownloadError itself lives in platforms/types (adapters throw it without a
// circular import); here we classify untyped failures for the fallback chain.
export { DownloadError, type DownloadErrorKind };

const RE_REGION = /region.?lock|storefront|not available in|geo.?loc|geo.?block|WrongGeolocation|market.?restrict|restrictions?|no stream URL|did not return a track token|not streamable|unavailable|Cannot get alternative|no playable stream|no usable.*stream/i;
const RE_ENTITLE = /eligible|entitle|premium.?required|subscription|tier|license|expired|session|access token|no usable|unauthor|401|403|token|credential|BadCredentials|not connected/i;
const RE_PREVIEW = /preview|sample/i;
// Strong region evidence is a deterministic provider answer: it must outrank
// every transport heuristic. The Apple region-exhaustion error mentions the
// "wrapper storefront" — the bare /wrapper/ network test below otherwise
// misclassified it as transient, and the queue retried a permanently-failing
// job 5 times over minutes before the user was told.
const RE_REGION_STRONG = /region.?lock|storefront|not available in|geo.?loc|geo.?block|WrongGeolocation|market.?restr/i;

export function classifyDlError(e: any): DownloadErrorKind {
    if (e instanceof DownloadError) return e.kind;
    if (['region', 'entitlement', 'auth', 'unavailable', 'network', 'tool', 'capacity'].includes(e?.kind)) return e.kind;
    const msg = `${e?.message ?? ''} ${e?.kind ?? ''}`;
    if (/account.*(leased|cooling down)|capacity/i.test(msg) && /placed back in the queue|currently leased/i.test(msg)) return 'capacity';
    if (e instanceof FormatMismatchError) return 'tool';
    if (RE_REGION_STRONG.test(msg)) return 'region';
    // Wrapper-connectivity failures are transient infrastructure — never
    // entitlement, never preview-eligible. amdl's "Failed to get token" means
    // the lite-server is unreachable, not that the account lacks rights.
    // Classifying as network lets the queue auto-retry: jobs heal themselves
    // when the wrapper recovers instead of hard-failing into user-facing errors.
    if (/wrapper|lite-server|failed to get token|not reachable|actively refused|unreachable network|response timed out|read fragment|decode mdat|decode moof|decode validation/i.test(msg)) return 'network';
    if (RE_PREVIEW.test(msg) && RE_REGION.test(msg)) return 'region';
    if (RE_REGION.test(msg)) return 'region';
    if (RE_ENTITLE.test(msg)) return 'entitlement';
    if (RETRYABLE_NET.test(`${e?.code ?? ''} ${e?.message ?? ''}`)) return 'network';
    return 'unavailable';
}

// transient upstream hiccups (CDN mid-read ECONNRESET, edge 5xx) shouldn't kill
// a whole job — bounded retry with light backoff on every buffer fetch.
const RETRYABLE_NET = /ECONNRESET|ECONNABORTED|ETIMEDOUT|ECONNREFUSED|EHOSTUNREACH|EPIPE|ENETRESET|ENETUNREACH|ENOTFOUND|EAI_AGAIN|socket|terminated|fetch failed|network/i;
const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));
const retryBackoffMs = (attempt: number, base = 1000, cap = 15000) =>
    Math.min(cap, base * 2 ** Math.max(0, attempt - 1)) + Math.floor(Math.random() * 250);
const positiveIntEnv = (name: string, fallback: number) => Math.max(1, Number(process.env[name] ?? fallback) || fallback);
let spotifyEvidenceHydrated = false;
async function axiosBuf(url: string, headers: Record<string, string> = {}, timeout = 300000, tries = positiveIntEnv('UPSTREAM_BUFFER_RETRIES', 8)): Promise<Buffer> {
    let last: any;
    for (let i = 0; i < tries; i++) {
        try {
            const r = await axios.get(url, { responseType: 'arraybuffer', timeout, headers, maxRedirects: 5 });
            return Buffer.from(r.data);
        } catch (e: any) {
            last = e;
            const retriable = RETRYABLE_NET.test(String(e?.code ?? '') + ' ' + String(e?.message ?? '')) || [408, 429].includes(e?.response?.status) || (e?.response?.status ?? 0) >= 500;
            if (!retriable || i === tries - 1) throw e;
            await sleepMs(retryBackoffMs(i + 1));
        }
    }
    throw last;
}

// ---------------- bounded concurrency ----------------
// Every pipeline spawns ffmpeg/python children and holds upstream sockets — an
// unbounded fleet of concurrent jobs is what flattened small hosts. Cap the
// production stage globally; queue depth is still unbounded (cheap to hold).
class Semaphore {
    private waiting: (() => void)[] = [];
    private inUse = 0;
    constructor(private max: number) {}
    async acquire(): Promise<() => void> {
        if (this.inUse < this.max) {
            this.inUse++;
            return this.release.bind(this);
        }
        await new Promise<void>((r) => this.waiting.push(r));
        this.inUse++;
        return this.release.bind(this);
    }
    private release() {
        this.inUse--;
        const next = this.waiting.shift();
        if (next) next();
    }
    get active() {
        return this.inUse;
    }
}
export const pipelineSlots = new Semaphore(Math.max(1, Number(process.env.MAX_PARALLEL_DOWNLOADS ?? 3) || 3));

// ---------------- upstream producers ----------------

// Deezer stripes: every 3rd 2048-byte block is blowfish-CBC'd with a per-stripe
// IV reset — each stripe decrypts independently, safe as a chunk Transform.
function deezerDecryptStream(sngId: string): Transform {
    const bf = new Blowfish(blowfishKey(sngId), Blowfish.MODE.CBC, Blowfish.PADDING.NULL);
    const iv = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]);
    let carry = Buffer.alloc(0);
    let block = 0;
    return new Transform({
        transform(chunk: Buffer, _enc, cb) {
            carry = Buffer.concat([carry, chunk]);
            while (carry.length >= 2048) {
                const b = carry.subarray(0, 2048);
                carry = carry.subarray(2048);
                if (block % 3 === 0) {
                    bf.setIv(iv);
                    // PADDING.NULL strips trailing 0x00 — the bytes WERE zeros,
                    // re-pad or the stream shrinks and Content-Length lies
                    const dec = Buffer.from(bf.decode(new Uint8Array(b), Blowfish.TYPE.UINT8_ARRAY));
                    this.push(dec.length === 2048 ? dec : Buffer.concat([dec, Buffer.alloc(2048 - dec.length)]));
                } else {
                    this.push(b);
                }
                block++;
            }
            cb();
        },
        flush(cb) {
            if (carry.length) this.push(carry);
            cb();
        }
    });
}

export function artifactFilename(filename: string, ext: string, isPreview?: boolean): string {
    const suffix = `.${ext.toLowerCase()}`;
    const stem = filename.toLowerCase().endsWith(suffix) ? filename.slice(0, -suffix.length) : filename;
    return `${stem}${isPreview && !/preview/i.test(stem) ? ' (Preview)' : ''}.${ext}`;
}

export interface Upstream {
    stream?: Readable; // plain (decrypted) audio bytes
    file?: string; // file-producing natives (apple amdl) hand a path instead
    format: string; // real container format: flac|mp3|m4a|mp4|ogg|webm|opus
    contentLength?: number; // upstream bytes when known
    // true → contentLength is provider-claimed (deezer FILESIZE_* etc), good for
    // progress but NOT for a Content-Length header (observed small drift)
    lengthIsHint?: boolean;
    decryptKey?: string; // CENC key (amazon) — decrypt happens in the output stage
    servedBy?: string; // actual platform (set by the fallback layer)
    isPreview?: boolean; // ~30s asset — last resort only
    media?: AudioStreamInfo; // objectively probed native source stream when available
    cleanup?: () => void;
}

async function axiosStream(url: string, headers: Record<string, string> = {}, signal?: AbortSignal): Promise<{ stream: Readable; length: number; contentType: string; status: number }> {
    const r = await axios.get(url, { responseType: 'stream', timeout: 300000, headers, maxRedirects: 5, signal });
    return {
        stream: r.data as Readable,
        length: parseInt(String(r.headers['content-length'] ?? '0')) || 0,
        contentType: String(r.headers['content-type'] ?? ''),
        status: r.status
    };
}

// ---------------- resilient upstream ----------------
// CDN sockets die mid-transfer (deezer media hosts are notorious — a reset at
// ~40% previously surfaced as a truncated "successful" file / closed socket).
// This wraps a plain-URL source: on 'error' or premature 'end' it reissues the
// GET with a Range header and splices the bytes back in, so downstream stages
// (blowfish decrypt, taggers) see one contiguous stream.
async function resilientStream(
    fetchFrom: (from: number) => Promise<{ stream: Readable; length: number; contentType: string; status: number }>,
    opts: { total?: number; maxReconnects?: number; tailPad?: number; signal?: AbortSignal } = {}
): Promise<{ stream: Readable; length: number; contentType: string }> {
    const MAX_RECONNECTS = opts.maxReconnects ?? positiveIntEnv('UPSTREAM_MAX_RECONNECTS', 16);
    const IDLE_MS = positiveIntEnv('UPSTREAM_IDLE_MS', 120000);
    const out = new Readable({
        read() {
            cur?.resume();
        },
        destroy(_e, cb) {
            // tearing down the wrapper must also kill the live CDN socket —
            // otherwise a discarded upstream keeps downloading in background
            ended = true;
            stopIdle();
            if (reconnectTimer) clearTimeout(reconnectTimer);
            try {
                cur?.destroy();
            } catch {}
            cb(null);
        }
    });
    let cur: Readable | null = null;
    let received = 0;
    let total = opts.total ?? 0;
    let reconnects = 0;
    let ended = false;
    let connecting = false; // serialize connect() — a stalled connect + resume() mustn't double-open
    let skip = 0; // bytes to drop from the replayed stream (server ignored Range)
    let idle: NodeJS.Timeout | null = null;
    let reconnectTimer: NodeJS.Timeout | null = null;
    let contentType = '';

    const resetIdle = () => {
        if (idle) clearTimeout(idle);
        idle = setTimeout(() => {
            try {
                cur?.destroy(new Error('upstream stalled'));
            } catch {}
        }, IDLE_MS);
    };
    const stopIdle = () => {
        if (idle) clearTimeout(idle);
        idle = null;
    };

    const connect = async (from: number): Promise<void> => {
        if (connecting) return;
        connecting = true;
        stopIdle(); // a slow connect must not trip the idle watchdog into a parallel reconnect
        try {
            const r = await fetchFrom(from);
            if (ended) {
                r.stream.destroy();
                return;
            }
            contentType = r.contentType || contentType;
            // a 200 to a Range request means the server replays from byte 0 —
            // drop the already-received prefix instead of splicing duplicates
            skip = from > 0 && r.status === 200 ? from : 0;
            // content-length on a ranged response is the REMAINING bytes
            if (r.length) total = Math.max(total, received + r.length - skip);
            cur = r.stream;
            resetIdle();
            cur!.on('data', (chunk: Buffer) => {
                resetIdle();
                let b: Buffer = chunk;
                if (skip > 0) {
                    if (skip >= b.length) {
                        skip -= b.length;
                        return;
                    }
                    b = b.subarray(skip);
                    skip = 0;
                }
                received += b.length;
                if (!out.push(b)) cur!.pause();
                // Some CDNs deliver exactly Content-Length bytes but leave the
                // socket open instead of emitting end. Byte completeness is
                // sufficient — don't reconnect into a certain 416 and discard a
                // complete payload merely because EOF never arrived.
                if (total && received >= total) {
                    try {
                        cur?.destroy();
                    } catch {}
                    finish();
                }
            });
            cur!.on('end', () => {
                if (ended) return;
                if (total && received < total) return resume();
                ended = true;
                stopIdle();
                out.push(null);
            });
            cur!.on('error', (e: any) => {
                if (ended) return;
                resume(e);
            });
        } finally {
            connecting = false;
        }
    };

    const finish = () => {
        ended = true;
        stopIdle();
        if (reconnectTimer) clearTimeout(reconnectTimer);
        out.push(null);
    };

    const resume = (why?: any) => {
        if (ended) return;
        const shortfall = total ? total - received : 0;
        console.warn(`[upstream] reconnect at ${received}/${total}B (${why?.message ?? 'premature end'})`);
        // deezer's CL over-promises by a few bytes — the CDN 416s a Range past
        // the real EOF; a tiny zero tail is inaudible padding and keeps the
        // declared Content-Length honest
        if (opts.tailPad && shortfall > 0 && shortfall <= opts.tailPad) {
            out.push(Buffer.alloc(shortfall));
            received = total;
            return finish();
        }
        try {
            cur?.destroy();
        } catch {}
        if (reconnectTimer || connecting) return; // a delayed/in-flight reconnect is already armed
        if (opts.signal?.aborted || reconnects >= MAX_RECONNECTS) {
            ended = true;
            stopIdle();
            out.destroy(opts.signal?.aborted ? new Error('cancelled') : new Error(`upstream dropped — ${reconnects} reconnects exhausted${why?.message ? `: ${why.message}` : ''}`));
            return;
        }
        reconnects++;
        // A dropped client/server network often makes connect() fail instantly.
        // Without spacing, all reconnect budget was consumed in seconds — long
        // before a normal outage recovered. Back off and keep the job alive.
        const delay = retryBackoffMs(reconnects);
        console.warn(`[upstream] retry ${reconnects}/${MAX_RECONNECTS} in ${Math.round(delay / 100) / 10}s`);
        reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            connect(received).catch((e) => resume(e));
        }, delay);
    };

    // Initial connects get a smaller version of the same patience. Mid-stream
    // reconnects are cheaper because Range resume preserves prior bytes, but a
    // brief outage before the first byte should not immediately kill the job.
    const initialTries = Math.min(6, MAX_RECONNECTS);
    for (let attempt = 1; ; attempt++) {
        try {
            await connect(0);
            break;
        } catch (e: any) {
            const retriable = RETRYABLE_NET.test(String(e?.code ?? '') + ' ' + String(e?.message ?? '')) || [408, 429].includes(e?.response?.status) || (e?.response?.status ?? 0) >= 500;
            if (!retriable || attempt >= initialTries) throw e;
            await sleepMs(retryBackoffMs(attempt));
        }
    }
    return { stream: out, length: total, contentType };
}


// Content-Types and resolver claims both lie — the bytes don't. Sniff the
// real container from the first ~12 bytes before choosing an output ext.
function sniffExt(head: Buffer): string | null {
    if (head.length < 12) return null;
    if (head.toString('latin1', 0, 4) === 'fLaC') return 'flac';
    if (head.toString('latin1', 0, 3) === 'ID3') return 'mp3';
    if (head[0] === 0xff && (head[1] & 0xe0) === 0xe0) return 'mp3';
    if (head.toString('latin1', 0, 4) === 'OggS') return 'ogg';
    if (head.toString('latin1', 4, 8) === 'ftyp') return 'm4a';
    if (head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WAVE') return 'wav';
    if (head.readUInt32BE(0) === 0x1a45dfa3) return 'webm';
    return null;
}

// Declared formats lie (qobuz says flac for mp3 tiers) — upstream content-type is truth.
// Content-Type may carry parameters ('audio/mpeg; charset=binary') — normalize.
const ctBase = (ct: string) => ct.split(';')[0].trim().toLowerCase();
const CT_FORMAT: Record<string, string> = {
    'audio/mpeg': 'mp3',
    'audio/mp3': 'mp3',
    'audio/flac': 'flac',
    'audio/x-flac': 'flac',
    'audio/mp4': 'm4a',
    'audio/x-m4a': 'm4a',
    'audio/x-m4p': 'm4a',
    'audio/aac': 'm4a',
    'audio/ogg': 'ogg',
    'audio/webm': 'webm',
    'audio/wav': 'wav'
};

// Yield head chunks then delegate to the rest of a stream — used after peeking
// at magic bytes without losing data.
async function* chainStreams(head: Buffer[], rest: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
    yield* head;
    yield* rest;
}

// Pull the first `min` bytes off a paused stream for magic inspection; returns
// them plus a stream that still yields the complete byte sequence.
async function peekStream(stream: Readable, min: number): Promise<{ head: Buffer; rest: Readable }> {
    const head: Buffer[] = [];
    let got = 0;
    while (got < min) {
        const c = stream.read() as Buffer | null;
        if (!c) {
            const done = await Promise.race([
                new Promise<boolean>((r) => stream.once('readable', () => r(false))),
                new Promise<boolean>((r) => stream.once('end', () => r(true))),
                new Promise<boolean>((r) => stream.once('error', () => r(true)))
            ]);
            if (done) break;
            continue;
        }
        head.push(c);
        got += c.length;
    }
    return { head: Buffer.concat(head), rest: Readable.from(chainStreams(head, stream as any)) };
}

// ---------------- segmented sources ----------------

// Tidal DASH fMP4: init + numbered media segments, expanded from SegmentTimeline.
// A failed segment is a truncated track — THROW, never silently break (the old
// version delivered half-songs as "successful" downloads).
function dashSegmentUrls(mpd: string): { init: string; segs: string[] } {
    const initMatch = mpd.match(/initialization="([^"]+)"/);
    const mediaMatch = mpd.match(/media="([^"]+)"/);
    if (!initMatch || !mediaMatch) throw new Error('Unparseable Tidal DASH manifest');
    const init = initMatch[1].replace(/&amp;/g, '&');
    const mediaTemplate = mediaMatch[1].replace(/&amp;/g, '&');
    const tlDur = mpd.match(/<SegmentTimeline[^>]*>([\s\S]*?)<\/SegmentTimeline>/);
    const segs: string[] = [];
    if (tlDur) {
        const sEntries = [...tlDur[1].matchAll(/<S[^>]*d="(\d+)"[^>]*(?:r="(\d+)")?/g)];
        let idx = 1;
        for (const e of sEntries) {
            const rep = parseInt(e[2] ?? '0') + 1;
            for (let i = 0; i < rep; i++) segs.push(mediaTemplate.replace(/\$(?:Number|num)\$/g, String(idx++)));
        }
    } else {
        for (let i = 1; i <= 1000; i++) segs.push(mediaTemplate.replace(/\$(?:Number|num)\$/g, String(i)));
    }
    return { init, segs };
}

const SEG_TRIES = positiveIntEnv('DASH_SEGMENT_RETRIES', 8);

// Buffered DASH for the legacy stream-audio preview route — same generator,
// drained to memory (was a third hand-copied assembler with the same
// silent-truncation bug this fixes by throwing).
export async function dashBytes(mpd: string): Promise<Buffer> {
    const parts: Buffer[] = [];
    for await (const c of dashGen(mpd)) parts.push(c);
    return Buffer.concat(parts);
}

async function fetchSeg(url: string, tries = SEG_TRIES): Promise<Buffer> {
    let last: any;
    for (let i = 0; i < tries; i++) {
        try {
            return Buffer.from((await axios.get(url, { responseType: 'arraybuffer', timeout: 30000 })).data);
        } catch (e) {
            last = e;
            await sleepMs(retryBackoffMs(i + 1));
        }
    }
    throw last;
}

async function* dashGen(mpd: string): AsyncGenerator<Buffer> {
    const { init, segs } = dashSegmentUrls(mpd);
    yield await fetchSeg(init);
    if (!segs.length) return;
    // no SegmentTimeline → segments are numbered until the CDN 404s; a 404 at
    // the tail is normal EOF, a failure mid-list is corruption
    const hasTimeline = segs.length < 1000;
    const WIN = 4;
    for (let i = 0; i < segs.length; i += WIN) {
        const batch = segs.slice(i, i + WIN);
        const parts = await Promise.all(batch.map((u, j) => fetchSeg(u).catch((e) => ({ __err: e, idx: i + j }))));
        for (let j = 0; j < parts.length; j++) {
            const p: any = parts[j];
            if (p?.__err) {
                const status = p.__err?.response?.status;
                if (!hasTimeline && (status === 404 || status === 410)) return; // expected tail
                throw new DownloadError('network', `Tidal segment ${i + j} failed: ${p.__err?.message ?? 'fetch error'}`);
            }
            yield p as Buffer;
        }
    }
}

// Amazon fMP4: init + contiguous media ranges on one base URL. The windowed
// prefetch beats CloudFront's per-connection throttle while keeping order.
async function* amazonRangeGen(baseUrl: string, ranges: string[]): AsyncGenerator<Buffer> {
    const WIN = 4;
    for (let i = 0; i < ranges.length; i += WIN) {
        const batch = ranges.slice(i, i + WIN);
        const parts = await Promise.all(batch.map((r) => axiosBuf(baseUrl, { Range: `bytes=${r}` }, 120000)));
        for (const p of parts) yield p;
    }
}

export function amazonRanges(segments: { initialization_range?: string | null; media_range?: string | null }[] | undefined): string[] {
    return amazonSegmentRanges(segments);
}

const rangeEnd = (r: string) => parseInt(r.split('-')[1] ?? '0') || 0;

// ---------------- per-source resolvers ----------------

export async function itunesPreview(id: string): Promise<string> {
    const res = await axios.get('https://itunes.apple.com/lookup', { params: { id }, timeout: 15000 });
    const t = (res.data.results ?? []).find((r: any) => r.wrapperType === 'track');
    if (!t?.previewUrl) throw new Error('no preview available for this track');
    return t.previewUrl as string;
}

// Spotify has no documented anonymous preview endpoint, but its public embed
// player exposes the same provider-owned 30s MP3 in the embedded page state.
// Parse the JSON state rather than scraping player internals or substituting
// another provider's audio.
export async function spotifyPreview(id: string): Promise<string> {
    const res = await axios.get(`https://open.spotify.com/embed/track/${encodeURIComponent(id)}`, {
        timeout: 15000,
        headers: { 'User-Agent': 'Mozilla/5.0' }
    });
    const html = String(res.data ?? '');
    const jsonMatch = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
    if (jsonMatch) {
        try {
            const root = JSON.parse(jsonMatch[1]);
            const seen = new Set<any>();
            const walk = (x: any, depth = 0): string | null => {
                if (!x || typeof x !== 'object' || depth > 14 || seen.has(x)) return null;
                seen.add(x);
                if (typeof x.audioPreview?.url === 'string') return x.audioPreview.url;
                if (typeof x.preview_url === 'string') return x.preview_url;
                const values = Array.isArray(x) ? x : Object.values(x);
                for (const v of values) {
                    const found = walk(v, depth + 1);
                    if (found) return found;
                }
                return null;
            };
            const url = walk(root);
            if (url) return url;
        } catch {}
    }
    const raw = html.match(/"audioPreview"\s*:\s*\{[^{}]*"url"\s*:\s*"([^"]+)"/)?.[1];
    if (raw) {
        try {
            return JSON.parse(`"${raw}"`);
        } catch {
            return raw;
        }
    }
    throw new Error('no Spotify preview available for this track');
}

function isPreviewFallbackCause(e: any): boolean {
    // Only deterministic account-level answers may degrade to a marked preview.
    // Infrastructure failures (wrapper down, network loss, timeouts, tool
    // crashes) are transient — a 30s clip would masquerade as success while a
    // retry would have produced the full track. Region exhaustion is a
    // licensing answer, not a tier downgrade. Cancellation always stops work.
    if (/cancelled/i.test(`${e?.kind ?? ''} ${e?.message ?? ''}`)) return false;
    // Some auth failures are operator-actionable misconfiguration rather than
    // a legitimate account-tier limitation (notably a Tidal session minted by
    // a retired client). Hiding those behind a 30s preview would suppress the
    // exact reconnection action the user must take.
    if (e?.noPreviewFallback) return false;
    const kind = classifyDlError(e);
    return kind === 'entitlement' || kind === 'auth';
}

async function previewUpstream(source: string, trackId: string, signal?: AbortSignal): Promise<Upstream | null> {
    let url: string;
    let format: string;
    try {
        if (source === 'tidal') {
            url = (await resolveTidalPreview(trackId)).url;
            format = 'mp3';
        } else if (source === 'deezer') {
            url = await resolveDeezerPreview(trackId);
            format = 'mp3';
        } else if (source === 'spotify' || source === 'spotify-native') {
            url = await spotifyPreview(trackId);
            format = 'mp3';
        } else if (source === 'apple' || source === 'apple-native' || source === 'apple-preview') {
            url = await itunesPreview(trackId);
            format = 'm4a';
        } else {
            return null;
        }
        const up = await resilientStream(
            (from) => axiosStream(url, from ? { 'User-Agent': 'Mozilla/5.0', Range: `bytes=${from}-` } : { 'User-Agent': 'Mozilla/5.0' }, signal),
            { signal }
        );
        return { stream: up.stream, format, contentLength: up.length || undefined, isPreview: true };
    } catch {
        return null;
    }
}

// Qobuz format ladder — a 27-only account track denied by
// FormatRestrictedByFormatAvailability resolves at the next tier instead of dying.
async function resolveQobuz(id: string, quality: string, ctx: RequestContext) {
    const ladder = quality === '27' ? ['27', '7', '6', '5'] : quality === '7' ? ['7', '6', '5'] : [quality];
    let lastErr: any = null;
    for (const fmt of ladder) {
        try {
            const authToken = (ctx.tokens as any).qobuzAuthToken;
            return await getDownloadInfo(Number(id), fmt as any, { ...(ctx.country ? { country: ctx.country } : {}), ...(authToken ? { authToken } : {}) });
        } catch (e: any) {
            lastErr = e;
            // only ladder on a tier-entitlement rejection - a '400'/signature
            // error is a real failure, not a cue to try the next tier
            if (!/FormatRestricted|format.*(restricted|unavailable)|lower.*format/i.test(e?.message ?? '')) throw e;
        }
    }
    throw lastErr;
}

// Resolve the raw audio for ONE source — no fallback inside (the caller owns it).
async function rawProduce(source: string, trackId: string, spec: DownloadSpec, ctx: RequestContext, signal?: AbortSignal, onProgress?: (bytes: number) => void): Promise<Upstream> {
    const { quality } = spec;

    if (source === 'deezer') {
        const info = await resolveDeezerTrack(trackId, quality as any, ctx);
        // multiple CDN providers may be listed — resilientStream resumes Range
        // requests on mid-stream drops; the list covers initial connect failure
        let up: Awaited<ReturnType<typeof resilientStream>> | null = null;
        let lastErr: any = null;
        for (const url of info.urls ?? [info.url]) {
            try {
                up = await resilientStream((from) => axiosStream(url, from ? { Range: `bytes=${from}-` } : {}, signal), { signal, tailPad: 16 });
                break;
            } catch (e) {
                lastErr = e;
            }
        }
        if (!up) throw lastErr;
        if (signal?.aborted) {
            up.stream.destroy();
            throw new Error('cancelled');
        }
        return {
            // pipeline() (not .pipe()) — propagates errors+destroy BOTH ways;
            // bare pipe leaves the upstream socket alive on downstream destroy
            stream: pipeline(up.stream, deezerDecryptStream(String(info.sngId)), () => {}),
            format: CT_FORMAT[ctBase(up.contentType)] ?? info.format,
            // BF_CBC_STRIPE is length-preserving; the CDN Content-Length is
            // byte-exact, FILESIZE_* is provider-claimed (observed ~8B drift)
            contentLength: up.length || info.fileSize || undefined,
            lengthIsHint: !up.length
        };
    }

    if (source === 'tidal') {
        const info = await resolveTidalTrack(trackId, quality as any, ctx);
        if (info.dashManifest) return { stream: Readable.from(dashGen(info.dashManifest)), format: info.format ?? 'mp4' };
        const up = await resilientStream((from) => axiosStream(info.url!, from ? { 'User-Agent': 'Mozilla/5.0', Range: `bytes=${from}-` } : { 'User-Agent': 'Mozilla/5.0' }, signal), { signal });
        return { stream: up.stream, format: CT_FORMAT[ctBase(up.contentType)] ?? info.format ?? 'flac', contentLength: up.length || undefined };
    }

    if (source === 'qobuz') {
        const info = await resolveQobuz(trackId, quality, ctx);
        if (!/^https?:\/\//.test(String(info.url ?? ''))) {
            throw new DownloadError('region', `Qobuz returned an unusable stream URL (${String(info.url).slice(0, 80)})`);
        }
        // sample flags arrive in several shapes (true/1/"true") and sometimes
        // not at all — the returned track duration is the bulletproof check:
        // a ~30s sample's duration is a fraction of the real track's.
        const grantedDur = Number(info.duration) || 0;
        const isPreview =
            !!(info.sample as any) ||
            (info.restrictions ?? []).length > 0 ||
            (grantedDur > 0 && (spec.duration ?? 0) > 0 && grantedDur < spec.duration! * 0.6);
        // silent tier descent (format ladder fell below what was asked) —
        // still true qobuz audio, but log it so the surprise is visible
        if (info.format_id != null && String(info.format_id) !== '27' && spec.quality === '27') {
            console.warn(`[qobuz] "${spec.title}" granted format_id=${info.format_id} (asked 27) — account tier limits quality`);
        }
        const up = await resilientStream((from) => axiosStream(info.url, from ? { 'User-Agent': 'Mozilla/5.0', Range: `bytes=${from}-` } : { 'User-Agent': 'Mozilla/5.0' }, signal), { signal });
        const mime = String(info.mime_type ?? up.contentType ?? '');
        return {
            stream: up.stream,
            format: CT_FORMAT[ctBase(up.contentType)] ?? (mime.includes('mpeg') ? 'mp3' : mime.includes('mp4') ? 'm4a' : 'flac'),
            contentLength: up.length || undefined,
            isPreview
        };
    }

    if (source === 'spotify' || source === 'spotify-native') {
        // PlayPlay lane first: accounts migrated off the legacy audio-key
        // protocol are exactly what the newer PlayPlay license scheme serves —
        // the SpotiRip binary performs the same license flow the official
        // clients use. The lane is cheap to attempt (a few seconds, no python
        // daemon), and any failure falls through to the legacy ladder below,
        // which can still serve accounts Spotify has not migrated.
        if (!spotifyEvidenceHydrated) {
            // The verdict persists in Redis but each process starts memory-empty;
            // one lazy hydration per process keeps restarts from re-discovering
            // the migration state with a slow futile attempt.
            spotifyEvidenceHydrated = true;
            await hydrateAccountEvidence([{ platform: 'spotify', token: SPOTIFY_VIRTUAL_ACCOUNT }]).catch(() => {});
        }
        // Web-session Widevine lane first when provisioned: a real browser
        // session (sp_dc) mints web-player tokens that Spotify's license
        // service answers with REAL keys — every AP-class token (librespot,
        // keymaster, PlayPlay) is served decoys or refusals post-migration.
        // Premium sessions produce full 256k AAC. The attempt is cheap (one
        // registered play + one license call); any failure falls through to
        // the lanes below.
        let webSessionErr: any = null;
        const wsEvidence = getAccountEvidence('spotify', SPOTIFY_VIRTUAL_ACCOUNT);
        const wsBlocked =
            wsEvidence?.webSession === 'blocked' && Date.now() - Number(wsEvidence.webSessionAt ?? wsEvidence.at ?? 0) < 6 * 60 * 60 * 1000;
        if (spotifyWebUsable() && !wsBlocked) {
            try {
                const r = await downloadSpotifyViaWebSession(trackId);
                if (wsEvidence?.webSession !== 'capable') {
                    noteAccountEvidence('spotify', SPOTIFY_VIRTUAL_ACCOUNT, { webSession: 'capable', webSessionAt: Date.now() });
                }
                return {
                    stream: fs.createReadStream(r.file),
                    format: r.format,
                    contentLength: r.size || undefined,
                    cleanup: r.cleanup
                };
            } catch (e: any) {
                webSessionErr = e;
                // Dead sp_dc / decoy regression is deterministic until an
                // operator imports a fresh session — skip the lane for a
                // while rather than paying the attempt on every download.
                if (/spotify_web_auth/i.test(e?.message ?? '')) {
                    noteAccountEvidence('spotify', SPOTIFY_VIRTUAL_ACCOUNT, { webSession: 'blocked', webSessionAt: Date.now() });
                }
            }
        }
        let playPlayErr: any = null;
        // License refusals are per-account server-side enforcement — but unlike
        // the immutable legacy migration they flap in waves, so a blocked
        // verdict skips the lane for a shorter window (6h) and re-tests after.
        // Success or a new session always re-marks the lane capable.
        const ppEvidence = getAccountEvidence('spotify', SPOTIFY_VIRTUAL_ACCOUNT);
        const ppBlocked =
            ppEvidence?.playPlay === 'blocked' && Date.now() - Number(ppEvidence.playPlayAt ?? ppEvidence.at ?? 0) < 6 * 60 * 60 * 1000;
        if (spotiripUsable() && !ppBlocked) {
            try {
                const r = await downloadSpotifyViaSpotirip(trackId);
                if (ppEvidence?.playPlay !== 'capable') {
                    noteAccountEvidence('spotify', SPOTIFY_VIRTUAL_ACCOUNT, { playPlay: 'capable', playPlayAt: Date.now() });
                }
                return {
                    stream: fs.createReadStream(r.file),
                    format: r.format,
                    contentLength: r.size || undefined,
                    cleanup: r.cleanup
                };
            } catch (e: any) {
                playPlayErr = e;
                if (/drm_license_refused/i.test(e?.message ?? '')) {
                    noteAccountEvidence('spotify', SPOTIFY_VIRTUAL_ACCOUNT, { playPlay: 'blocked', playPlayAt: Date.now() });
                }
            }
        }
        // Spotify's key refusal is server-side and immutable per migrated
        // account — re-discovering it costs a daemon spawn plus the accesspoint
        // key dance (10-30s) on every single download. A fresh blocked verdict
        // therefore skips straight to the honest preview path. It is revalidated
        // after a quiet period in case the session was reconnected with an
        // unmigrated account, and a successful full download always re-marks
        // the session capable. (Hydration happened above, before the PlayPlay
        // lane check.)
        const spotifyEvidence = getAccountEvidence('spotify', SPOTIFY_VIRTUAL_ACCOUNT);
        if (spotifyEvidence?.fullAudio === 'blocked' && Date.now() - Number(spotifyEvidence.at ?? 0) < 24 * 60 * 60 * 1000) {
            throw new DownloadError('entitlement', 'drm_migrated: Spotify refuses audio keys to this account server-side (PlayPlay DRM migration) — full audio is unavailable for the connected account');
        }
        const qMap: Record<string, 'normal' | 'high' | 'very_high' | 'lossless'> = { '27': 'very_high', '7': 'very_high', '6': 'high', '5': 'normal' };
        // '27'→lossless is a dead end upstream (keys need PlayPlay) — cap at Vorbis 320
        const ladder: ('normal' | 'high' | 'very_high' | 'lossless')[] = [qMap[quality] ?? 'very_high', 'high', 'normal'];
        let lastErr: any = null;
        for (const q of [...new Set(ladder)]) {
            try {
                const r = await streamSpotifyNative(trackId, q, signal);
                return { stream: r.stream, format: 'ogg', contentLength: r.size || undefined, cleanup: r.cleanup };
            } catch (e: any) {
                lastErr = e;
                if (/drm_migrated/i.test(e?.message ?? '')) {
                    noteAccountEvidence('spotify', SPOTIFY_VIRTUAL_ACCOUNT, { fullAudio: 'blocked' });
                }
                if (/premium_required|drm_migrated/i.test(e?.message ?? '')) throw e;
            }
        }
        // When both lanes fail, prefer the deterministic verdict: a PlayPlay
        // license refusal/auth rejection is a precise per-account answer,
        // while a plain legacy-lane failure (dead session, metadata hiccup)
        // says nothing about what the account could actually serve. Swallowing
        // the precise error would misclassify the job and mask the honest
        // preview fallback the entitlement verdict entitles the user to.
        if (lastErr && !(lastErr instanceof DownloadError)) {
            if (playPlayErr instanceof DownloadError) throw playPlayErr;
            if (webSessionErr instanceof DownloadError) throw webSessionErr;
        }
        throw lastErr ?? playPlayErr ?? webSessionErr ?? new Error('spotify download failed');
    }

    if (source === 'apple-preview') {
        const url = await itunesPreview(trackId);
        const up = await resilientStream((from) => axiosStream(url, from ? { 'User-Agent': 'Mozilla/5.0', Range: `bytes=${from}-` } : { 'User-Agent': 'Mozilla/5.0' }, signal), { signal });
        return { stream: up.stream, format: 'm4a', contentLength: up.length || undefined, isPreview: true };
    }

    if (source === 'apple' || source === 'apple-native') {
        // No media-user-token → cannot decrypt full tracks. Fail honestly rather
        // than silently shipping a 30s preview under the 'apple' source (the
        // explicit 'apple-preview' source still serves the clip).
        const hasAppleAuth = !!(spec.tokens?.appleMediaToken || process.env.APPLE_MEDIA_USER_TOKEN || pickToken('apple'));
        if (!hasAppleAuth) {
            throw new DownloadError('entitlement', 'Apple Music requires a media-user-token — configure one in the admin panel');
        }
        const aQ = quality === '27' ? 'alac-hi' : quality === '5' ? 'aac' : 'alac';
        // Transient wrapper/CDN stalls are the dominant Apple failure mode and
        // they recover on a fresh run — retry the whole native resolution once
        // before the caller even considers a preview fallback. Deterministic
        // failures (region locks, entitlement, missing auth) never retry.
        let r: Awaited<ReturnType<typeof downloadAppleNative>> | null = null;
        let appleErr: any = null;
        for (let nativeAttempt = 0; nativeAttempt < 2; nativeAttempt++) {
            try {
                r = await serializeAppleNative(() =>
                    downloadAppleNative(trackId, aQ, {
                        appleMediaToken: spec.tokens?.appleMediaToken,
                        isrc: spec.isrc,
                        title: spec.title,
                        artist: spec.artist,
                        signal,
                        onProgress,
                        jobId: spec.jobId
                    })
                );
                break;
            } catch (e: any) {
                appleErr = e;
                const msg = String(e?.message ?? e);
                const deterministic = /region|storefront|entitlement|media-user-token|not available|cancelled/i.test(msg);
                const transient = /amdl failed|response timed out|read fragment|decode mdat|wsarecv|ECONNRESET|ETIMEDOUT|unexpected EOF|fetch failed|timed out|TLS handshake|broken pipe/i.test(msg);
                if (deterministic || !transient || nativeAttempt >= 1 || signal?.aborted) throw e;
                console.warn(`[apple] native resolution failed transiently — one full retry before any preview fallback: ${msg.slice(0, 140)}`);
                await new Promise((res) => setTimeout(res, 1500));
            }
        }
        if (!r) throw appleErr ?? new Error('apple native resolution failed');
        const st = fs.statSync(r.file);
        // Native Apple output is always ALAC/AAC in .m4a — never trust a
        // mislabeled extension from the tool (and never announce mp3).
        return { file: r.file, format: 'm4a', contentLength: st.size, media: r.media };
    }

    if (source === 'amazon' || source === 'amazon-native') {
        const zQ = quality === '27' ? 'Max' : quality === '7' ? 'Master' : quality === '6' ? 'High' : 'Normal';
        const { picked, keyP } = await resolveAmazonStreams(trackId, zQ as any, { amazonToken: spec.tokens?.amazonToken });
        // prime the first segment batch; the Widevine license was proven during resolution
        const ranges = amazonRanges(picked.segments);
        const it = (ranges.length > 1 ? amazonRangeGen(picked.base_url!, ranges) : singleGetGen(picked.base_url!))[Symbol.asyncIterator]();
        const first = it.next();
        const key = await keyP;
        const gen = (async function* () {
            const f = await first;
            if (!f.done) yield f.value;
            while (true) {
                const n = await it.next();
                if (n.done) return;
                yield n.value;
            }
        })();
        const total = ranges.length ? rangeEnd(ranges[ranges.length - 1]) + 1 : 0;
        return { stream: Readable.from(gen), format: 'mp4', contentLength: total || undefined, decryptKey: key };
    }

    throw new Error(`unsupported source: ${source}`);
}

async function* singleGetGen(url: string): AsyncGenerator<Buffer> {
    const up = await axiosStream(url);
    yield* up.stream as any;
}

// Bound native Apple resolutions within this worker process: parallel amdl
// decrypt sessions on a weak worker CPU multiply memory and fragment
// round-trips. Cross-worker correctness is enforced by atomic decryptor
// leases and queue lane capacity; this local limit is memory/process
// protection only, so fleet-capable decryptors are not forced down to one
// job per worker.
const APPLE_NATIVE_LOCAL_CONCURRENCY = Math.max(1, Math.min(8, Number(process.env.APPLE_NATIVE_LOCAL_CONCURRENCY ?? 3) || 3));
const appleNativeSlots = new Semaphore(APPLE_NATIVE_LOCAL_CONCURRENCY);
async function serializeAppleNative<T>(fn: () => Promise<T>): Promise<T> {
    const release = await appleNativeSlots.acquire();
    try {
        return await fn();
    } finally {
        release();
    }
}

// ---------------- single-source produce ----------------

// A "track" that came back preview-length is NOT the song. Min plausible
// full-track size ≈ duration×64kbps×0.5.
function looksLikePreview(up: Upstream, spec: DownloadSpec): boolean {
    if (!spec.duration) return false;
    // 30s previews sneak past flag checks; a real track can't be smaller than
    // ~64kbps×duration. (A 30s MP3-320 sample is ~1.2MB — under this floor for
    // every track longer than ~2.5 min.)
    if (up.contentLength) return up.contentLength < spec.duration * 8000;
    return false;
}

// Credential-pool rotation is meaningful only where the credential represents
// an actual playback account. Spotify's clientId:secret entries are metadata
// app credentials (not librespot accounts), and Qobuz tokens are currently
// operator env credentials rather than admin-pool playback accounts.
const ACCOUNT_ROTATION: Record<string, { tokenField: 'deezerArl' | 'tidalToken' | 'appleMediaToken' | 'amazonToken' | 'qobuzAuthToken'; envVar?: string; label: string }> = {
    qobuz: { tokenField: 'qobuzAuthToken', envVar: 'QOBUZ_AUTH_TOKENS', label: 'Qobuz' },
    deezer: { tokenField: 'deezerArl', envVar: 'DEEZER_ARL', label: 'Deezer' },
    tidal: { tokenField: 'tidalToken', envVar: 'TIDAL_ACCESS_TOKEN', label: 'Tidal' },
    apple: { tokenField: 'appleMediaToken', envVar: 'APPLE_MEDIA_USER_TOKEN', label: 'Apple Music' },
    'apple-native': { tokenField: 'appleMediaToken', envVar: 'APPLE_MEDIA_USER_TOKEN', label: 'Apple Music' },
    amazon: { tokenField: 'amazonToken', envVar: 'AMAZON_MUSIC_TOKEN', label: 'Amazon Music' },
    'amazon-native': { tokenField: 'amazonToken', envVar: 'AMAZON_MUSIC_TOKEN', label: 'Amazon Music' }
};

function exhaustionError(source: string, failures: { kind: DownloadErrorKind; message: string }[], accountsTried: number): DownloadError | null {
    const label = ACCOUNT_ROTATION[source]?.label ?? source;
    const regions = failures.filter((f) => f.kind === 'region').length;
    const entitlements = failures.filter((f) => f.kind === 'entitlement').length;
    const tried = `${accountsTried} account${accountsTried === 1 ? '' : 's'}`;
    if (regions) {
        const mixed = entitlements ? ` ${entitlements} other account${entitlements === 1 ? '' : 's'} also lacked full-track entitlement.` : '';
        const regionDetail =
            regions === accountsTried
                ? 'every candidate reported a region or availability restriction'
                : `${regions} of ${accountsTried} candidates reported a region or availability restriction`;
        return new DownloadError(
            'region',
            `No active ${label} account in the server pool can offer this download because of region limitations. Tried ${tried}; ${regionDetail}.${mixed}`
        );
    }
    if (entitlements) {
        return new DownloadError(
            'entitlement',
            `All active ${label} accounts in the server pool are free-tier or not entitled to full-track audio. Tried ${tried}; using ${label}'s own clearly marked preview when available.`
        );
    }
    return null;
}

/** Rotate candidates fleet-wide without changing priority semantics. User
 * credentials remain first because they are explicit per-request intent;
 * premium/unknown/env candidates rotate as one group and last-resort free or
 * recently blocked accounts rotate only within their own trailing group. */
async function fleetOrderedCandidates(poolPlatform: string, candidates: import('./token-pool').DownloadTokenCandidate[]) {
    const rotate = async <T>(arr: T[]): Promise<T[]> => {
        if (arr.length <= 1) return arr;
        const offset = await fleetRotationOffset(poolPlatform, arr.length);
        return [...arr.slice(offset), ...arr.slice(0, offset)];
    };
    const user = candidates.filter((c) => c.origin === 'user');
    const primary = candidates.filter((c) => c.origin !== 'user' && !c.deprioritized);
    const lastResort = candidates.filter((c) => c.origin !== 'user' && c.deprioritized);
    return [...user, ...(await rotate(primary)), ...(await rotate(lastResort))];
}

/** Resolve full audio by trying every eligible playback account for the selected
 * platform. Account selection is coordinated through Redis leases, so horizontally
 * scaled workers cannot independently pick the same account at the same moment.
 * If every untried account is busy/cooling down the job is deferred as capacity
 * work instead of falling back to a lower-quality preview prematurely. */
async function rawProduceAccountAware(source: string, trackId: string, spec: DownloadSpec, ctx: RequestContext, signal?: AbortSignal, onProgress?: (bytes: number) => void): Promise<Upstream> {
    const rotation = ACCOUNT_ROTATION[source];
    if (!rotation) {
        // Spotify full audio uses one connected librespot/OAuth session rather
        // than a rotating pool. Model that session as one virtual fleet account
        // so two workers cannot start parallel librespot streams even though
        // each worker process also has local serialization.
        if (source === 'spotify' || source === 'spotify-native') {
            const holder = `${process.env.WORKER_ID ?? os.hostname()}:${spec.jobId ?? 'direct'}:${crypto.randomBytes(4).toString('hex')}`;
            const acquired = await tryAcquireAccountLease({
                platform: 'spotify',
                token: 'connected-oauth-session',
                label: 'connected OAuth/native session',
                holder,
                maxConcurrency: Math.max(1, Number(process.env.SPOTIFY_ACCOUNT_CONCURRENCY ?? 1) || 1)
            }).catch((e) => {
                throw new DownloadError('network', `Spotify fleet scheduler unavailable: ${e?.message ?? e}`);
            });
            if (acquired.status !== 'acquired') throw new AccountCapacityError('Spotify connected OAuth/native session', accountCapacityPollMs(acquired.retryAfterMs));
            try {
                const upstream = await rawProduce(source, trackId, spec, ctx, signal, onProgress);
                if (!upstream.isPreview && !looksLikePreview(upstream, spec)) {
                    noteAccountEvidence('spotify', SPOTIFY_VIRTUAL_ACCOUNT, { fullAudio: 'capable', invalid: false });
                }
                if (!upstream.stream) {
                    await acquired.lease.release().catch(() => false);
                    return upstream;
                }
                let released = false;
                const release = () => {
                    if (released) return;
                    released = true;
                    void acquired.lease.release().catch(() => false);
                };
                const priorCleanup = upstream.cleanup;
                upstream.cleanup = () => {
                    try {
                        priorCleanup?.();
                    } finally {
                        release();
                    }
                };
                upstream.stream.once('close', release);
                return upstream;
            } catch (e) {
                await acquired.lease.release().catch(() => false);
                throw e;
            }
        }
        return rawProduce(source, trackId, spec, ctx, signal, onProgress);
    }

    const userToken = spec.tokens?.[rotation.tokenField];
    const poolPlatform = source === 'apple-native' ? 'apple' : source === 'amazon-native' ? 'amazon' : source;
    const plan = downloadTokenPlan(poolPlatform, rotation.envVar, userToken);
    if (!plan.candidates.length) {
        if (plan.blockedAccounts) {
            throw new DownloadError(
                'entitlement',
                `All active ${rotation.label} accounts in the server pool are currently marked free-tier or unable to produce full-track audio. A clearly marked ${rotation.label} preview will be used only if ${rotation.label} itself provides one.`
            );
        }
        return rawProduce(source, trackId, spec, ctx, signal, onProgress);
    }

    const candidates = await fleetOrderedCandidates(poolPlatform, plan.candidates);
    const failures: { kind: DownloadErrorKind; message: string }[] = [];
    let lastErr: any = null;
    let savedPreview: Upstream | null = null;
    let capacitySkips = 0;
    let capacityWaitMs = 0;
    let accountsTried = 0;
    const discardUpstream = (upstream: Upstream) => {
        upstream.stream?.destroy();
        if (upstream.file) fs.unlink(upstream.file, () => {});
        upstream.cleanup?.();
    };
    const bindLeaseToUpstream = (upstream: Upstream, lease: AccountLease): Upstream => {
        // File-producing native paths (notably Apple/amdl) have completed the
        // account-heavy work before returning. Stream-producing providers are
        // still using the session/CDN transfer after resolution, so ownership
        // remains bound until the stream closes. Renewal inside AccountLease
        // covers long transfers; close/release is idempotent.
        if (!upstream.stream) {
            void lease.release().catch(() => false);
            return upstream;
        }
        let released = false;
        const release = () => {
            if (released) return;
            released = true;
            void lease.release().catch(() => false);
        };
        const priorCleanup = upstream.cleanup;
        upstream.cleanup = () => {
            try {
                priorCleanup?.();
            } finally {
                release();
            }
        };
        upstream.stream.once('close', release);
        return upstream;
    };

    for (let index = 0; index < candidates.length; index++) {
        const candidate = candidates[index];
        if (signal?.aborted) throw new Error('cancelled');
        const leaseLost = new AbortController();
        const attemptSignal = AbortSignal.any([...(signal ? [signal] : []), leaseLost.signal]);
        const holder = `acct:${spec.jobId ?? 'direct'}:${crypto.randomBytes(6).toString('hex')}`;
        let lease: AccountLease | null = null;
        try {
            const acquired = await tryAcquireAccountLease({
                platform: poolPlatform,
                token: candidate.token,
                holder,
                label: candidate.label,
                origin: candidate.origin,
                onLeaseLost: () => leaseLost.abort(new Error('playback account lease lost during resolution'))
            }).catch((e: any) => {
                throw new DownloadError('network', `account scheduler unavailable for ${rotation.label}: ${e?.message ?? e}`);
            });
            if (acquired.status !== 'acquired') {
                capacitySkips++;
                capacityWaitMs = capacityWaitMs ? Math.min(capacityWaitMs, acquired.retryAfterMs) : acquired.retryAfterMs;
                continue;
            }
            lease = acquired.lease;
            accountsTried++;

            const pinnedTokens = { ...(spec.tokens ?? {}), [rotation.tokenField]: candidate.token } as Record<string, string>;
            const pinnedSpec: DownloadSpec = { ...spec, tokens: pinnedTokens };
            const pinnedCtx: RequestContext = { ...ctx, tokens: { ...(ctx.tokens as any), [rotation.tokenField]: candidate.token } };
            const produced = await rawProduce(source, trackId, pinnedSpec, pinnedCtx, attemptSignal, onProgress);
            const upstream = bindLeaseToUpstream(produced, lease);
            lease = null;
            const previewOnly = !!upstream.isPreview || looksLikePreview(upstream, pinnedSpec);
            // A preview-length response is not proof that every account is
            // preview-only. Keep walking the pool so a premium/capable account
            // can serve the full track; the final candidate may still return
            // the same provider's explicitly labeled preview.
            if (previewOnly && index < candidates.length - 1) {
                if (!savedPreview) savedPreview = upstream;
                else discardUpstream(upstream);
                const message = `${rotation.label} returned only a preview-length asset for this account`;
                failures.push({ kind: 'entitlement', message });
                noteAccountEvidence(poolPlatform, candidate.token, { fullAudio: 'blocked' });
                if (candidate.origin === 'pool') reportDownloadFailure(poolPlatform, candidate.token, 'entitlement', message);
                await noteAccountFailure({ platform: poolPlatform, token: candidate.token, kind: 'entitlement', message, label: candidate.label, origin: candidate.origin }).catch(() => {});
                continue;
            }
            if (!previewOnly) {
                // Env credentials are legitimate playback accounts too. Their
                // capability evidence must be shared even though immutable env
                // credentials are intentionally not copied into the mutable pool.
                noteAccountEvidence(poolPlatform, candidate.token, { fullAudio: 'capable', invalid: false });
                if (candidate.origin === 'pool') reportDownloadSuccess(poolPlatform, candidate.token);
            }
            if (savedPreview && savedPreview !== upstream) discardUpstream(savedPreview);
            return upstream;
        } catch (e: any) {
            // Capacity skips are control-flow, not provider failures. Anything
            // else teaches both the legacy pool health model and the fleet
            // scheduler's cooldown model.
            if (!(e instanceof DownloadError && e.kind === 'network' && String(e.message).startsWith('account scheduler unavailable'))) {
                lastErr = e;
                const leaseWasLost = lease?.isLost() || leaseLost.signal.aborted;
                const kind: DownloadErrorKind = leaseWasLost ? 'network' : classifyDlError(e);
                const message = (leaseWasLost ? 'playback account lease was lost while the provider resolution was active' : String(e?.message ?? 'download failed')).slice(0, 240);
                failures.push({ kind, message });
                if (!leaseWasLost) {
                    if (kind === 'auth') noteAccountEvidence(poolPlatform, candidate.token, { invalid: true });
                    else if (kind === 'entitlement') noteAccountEvidence(poolPlatform, candidate.token, { fullAudio: 'blocked' });
                    if (candidate.origin === 'pool') reportDownloadFailure(poolPlatform, candidate.token, kind, message);
                    await noteAccountFailure({ platform: poolPlatform, token: candidate.token, kind, message, label: candidate.label, origin: candidate.origin }).catch(() => {});
                }
            } else {
                throw e;
            }
        } finally {
            if (lease) await lease.release().catch(() => false);
        }
    }

    // Busy accounts are untried capacity, not evidence of region/entitlement
    // exhaustion. Defer the job even when another account already failed: the
    // busy account may be the one that can serve full audio correctly.
    if (capacitySkips) {
        if (savedPreview) discardUpstream(savedPreview);
        throw new AccountCapacityError(rotation.label, accountCapacityPollMs(capacityWaitMs));
    }

    const regionFailures = failures.some((f) => f.kind === 'region');
    const entitlementFailures = failures.some((f) => f.kind === 'entitlement');
    const exhausted = exhaustionError(source, failures, accountsTried || candidates.length);
    if (!regionFailures && entitlementFailures && savedPreview) return savedPreview;
    if (savedPreview) discardUpstream(savedPreview);
    if (exhausted) throw exhausted;
    throw lastErr ?? new DownloadError('unavailable', `${rotation.label} returned no playable stream from any configured account`);
}

// Resolve audio STRICTLY from the spec's platform — downloads are never
// silently substituted with another platform's audio. When a free/anonymous
// tier cannot unlock the full recording, use that same provider's authorized
// preview asset and mark it explicitly. Hidden/truncated previews are still
// rejected; they must never be mistaken for complete tracks.
export async function produceTrackStream(spec: DownloadSpec, signal?: AbortSignal, onProgress?: (bytes: number) => void): Promise<Upstream> {
    const ctx: RequestContext = { tokens: (spec.tokens ?? {}) as any, country: spec.country };
    if (signal?.aborted) throw new Error('cancelled');
    // per-source budget — a wedged RESOLVE (dead wrapper, hanging CDN) mustn't
    // hang the request forever. Scope it to the produce call only: once the
    // upstream exists, transfer liveness is the streams' own job (idle
    // watchdogs) — a >240s transfer must not be killed mid-flight.
    const srcCtrl = new AbortController();
    const resolveTimeout = setTimeout(() => srcCtrl.abort(new Error('resolve timed out')), 240_000);
    const srcSig = AbortSignal.any([...(signal ? [signal] : []), srcCtrl.signal]);
    let up: Upstream;
    try {
        try {
            up = await rawProduceAccountAware(String(spec.source), String(spec.id), spec, ctx, srcSig, onProgress);
        } catch (e: any) {
            // The source-resolution timeout aborts srcSig. Preview fallback must
            // not inherit that aborted signal — it is a fresh degraded resolve,
            // still bounded by the caller's own cancellation and HTTP timeouts.
            const preview = !signal?.aborted && isPreviewFallbackCause(e) ? await previewUpstream(String(spec.source), String(spec.id), signal) : null;
            if (!preview) throw e;
            up = preview;
        }
    } finally {
        clearTimeout(resolveTimeout);
    }
    // If the upstream length itself proves the provider only granted a short
    // asset, label it before delivery. That is different from disguising it:
    // filename, cache namespace, status metadata, and UI all expose it as a
    // preview. Mid-transfer truncations still fail validation later.
    if (!up.isPreview && looksLikePreview(up, spec)) up.isPreview = true;
    return up;
}

// ---------------- ffmpeg ----------------

// ffmpeg-static's exported path can point into .next/vendor-chunks when bundled —
// the canonical resolver lives in native-tools (imported above).
function runFfmpeg(args: string[], timeoutMs = 300000, childRef?: { p?: any }): Promise<void> {
    return new Promise((resolve, reject) => {
        const p = spawn(ffmpegBin(), args, { windowsHide: true });
        if (childRef) childRef.p = p;
        let err = '';
        const kill = setTimeout(() => {
            p.kill('SIGKILL');
            reject(new Error('ffmpeg timed out'));
        }, timeoutMs);
        p.stderr.on('data', (d) => (err = (err + d.toString()).slice(-4000)));
        p.on('error', (e) => {
            clearTimeout(kill);
            reject(e);
        });
        p.on('close', (code) => {
            clearTimeout(kill);
            if (code === 0) resolve();
            else reject(new Error(`ffmpeg exit ${code}: ${err.slice(-800)}`));
        });
    });
}

// ffmpeg reads these containers fine from stdin — they can feed the encode
// live instead of paying a full drain-then-encode serial pass.
// (mp4/m4a are excluded: moov placement makes them seek-dependent on input.)
const STREAMABLE_IN = new Set(['flac', 'mp3', 'ogg', 'wav', 'webm']);

// Same as runFfmpeg but the INPUT is a live stream on stdin ('-i pipe:0').
export function runFfmpegStream(args: string[], input: Readable, childRef?: { p?: any }, timeoutMs = 300000): Promise<void> {
    return new Promise((resolve, reject) => {
        const p = spawn(ffmpegBin(), args, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
        if (childRef) childRef.p = p;
        let err = '';
        let settled = false;
        const finish = (e?: Error) => {
            if (settled) return;
            settled = true;
            clearTimeout(kill);
            if (e) reject(e);
            else resolve();
        };
        const kill = setTimeout(() => {
            try {
                p.kill('SIGKILL');
            } catch {}
            finish(new Error('ffmpeg timed out'));
        }, timeoutMs);
        p.stderr.on('data', (d) => (err = (err + d.toString()).slice(-4000)));
        // EPIPE on stdin happens when ffmpeg dies early — the close handler
        // reports the real error; swallowing it here avoids a second uncaught.
        p.stdin.on('error', () => {});
        pipeline(input, p.stdin, (inputErr) => {
            if (!inputErr) return;
            // A provider/CDN reset must never become a "successful" truncated
            // encode. Kill ffmpeg and fail the job with the upstream cause.
            try {
                p.kill('SIGKILL');
            } catch {}
            finish(new DownloadError('network', `upstream stream failed while feeding ffmpeg: ${inputErr.message}`));
        });
        p.on('error', (e) => finish(e));
        p.on('close', (code) => {
            if (code === 0) finish();
            else finish(new Error(`ffmpeg exit ${code}: ${err.slice(-800)}`));
        });
    });
}

// ffprobe-style duration probe — guards against silent 30s previews.
export function probeDuration(buf: Buffer): Promise<number> {
    return new Promise((resolve) => {
        const tmp = path.join(os.tmpdir(), `dur-${crypto.randomBytes(6).toString('hex')}.bin`);
        try {
            fs.writeFileSync(tmp, buf);
        } catch {
            return resolve(0);
        }
        const p = spawn(ffmpegBin(), ['-hide_banner', '-i', tmp], { windowsHide: true });
        let err = '';
        p.stderr.on('data', (d) => (err += d.toString()));
        const fin = () => {
            fs.unlink(tmp, () => {});
            const m = err.match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
            resolve(m ? parseInt(m[1]) * 3600 + parseInt(m[2]) * 60 + parseFloat(m[3]) : 0);
        };
        p.on('close', fin);
        setTimeout(() => {
            try {
                p.kill('SIGKILL');
            } catch {}
            resolve(0);
        }, 20000);
    });
}

// File variant of probeDuration — used by workers so validation never needs a
// whole artifact buffered in memory.
export function probeFileDuration(file: string): Promise<number> {
    return new Promise((resolve) => {
        const p = spawn(ffmpegBin(), ['-hide_banner', '-i', file], { windowsHide: true });
        let err = '';
        p.stderr.on('data', (d) => (err += d.toString()));
        const finish = () => {
            const m = err.match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
            resolve(m ? parseInt(m[1]) * 3600 + parseInt(m[2]) * 60 + parseFloat(m[3]) : 0);
        };
        p.on('close', finish);
        setTimeout(() => {
            try {
                p.kill('SIGKILL');
            } catch {}
            resolve(0);
        }, 20000);
    });
}

// ---------------- post-production integrity validation ----------------
// Bitstream damage can survive production without tripping any hard error:
// Apple's amdl fragment-decrypt pipeline can mux wrongly-decrypted frames
// into a container that parses fine yet degrades into static mid-track
// (observed on a full-length 5:16 ALAC: "[alac] invalid samples per frame"
// deep into an otherwise valid-looking m4a — transient wrapper/network damage
// during fragment decryption). Tagging then copies those damaged frames
// verbatim (codec copy) and the poisoned artifact gets published to the cache,
// so every later download serves the same corruption. A full decode pass is
// the honest check: ffmpeg parses every frame and reports bitstream damage on
// stderr at error level. Note `-xerror` does NOT make such mid-stream decode
// errors fatal (exit stays 0) — stderr content is the detection signal.
//
// Known limitation, deliberate: frames that are grammatically valid but
// acoustically wrong (noise-filled PCM / Rice-coded payloads) decode cleanly,
// and ffmpeg's FLAC error concealment absorbs some damaged frames silently.
// This gate catches bitstream/container damage — the observed failure mode —
// not semantic audio corruption.
//
// The check is best-effort hardening, NEVER a new failure mode: when ffmpeg
// cannot run, times out, or the scan is environmentally inconclusive the
// artifact passes. Genuine decode errors raise a retryable 'network'-class
// failure so the queue regenerates the artifact from scratch instead of
// publishing poison.
export type { DecodeScanVerdict };

// Keep the historical server-download API while sharing the implementation
// with native producers (notably Apple, which must reject a corrupt ALAC
// before deciding whether AAC is the best valid rendition).
export function scanFileDecode(
    file: string,
    opts: { timeoutMs?: number; childRef?: { p?: any } } = {}
): Promise<{ verdict: DecodeScanVerdict; detail?: string }> {
    return scanFileDecodeShared(file, ffmpegBin(), opts);
}

// Validate a completed artifact file. Throws a retryable DownloadError when
// the bitstream is provably damaged; returns silently when the file is clean
// or the scan was inconclusive. Escape hatch: DECODE_VALIDATE=0.
export async function validateProducedAudio(file: string, childRef?: { p?: any }): Promise<void> {
    if (process.env.DECODE_VALIDATE === '0') return;
    const scan = await scanFileDecode(file, { childRef });
    if (scan.verdict === 'corrupt') {
        // 'network' class is deliberate: the damage origin is transient
        // transport/decrypt flake, the error must route into the queue's
        // retry path (worker retriableFailure) — never into a terminal state
        // that would cache-poison or hard-fail a reproducible artifact.
        throw new DownloadError('network', `produced artifact failed decode validation (${scan.detail ?? 'bitstream damage'}) — the artifact is corrupt and must be re-produced`);
    }
    if (scan.verdict === 'inconclusive' && scan.detail) {
        console.warn(`[validate] decode scan inconclusive for ${path.basename(file)} — accepting artifact unverified: ${scan.detail}`);
    }
}

// Verify the produced artifact itself against the requested output recipe.
// Container extensions and provider metadata are not proof. Probe failures are
// inconclusive and never fail a job; positive codec mismatches are fatal because
// serving them would be an explicit quality/format lie.
async function assertProducedOutputHonesty(file: string, spec: DownloadSpec, inputMedia?: AudioStreamInfo): Promise<void> {
    if (process.env.AUDIO_OUTPUT_VALIDATE === '0') return;
    const requested = String(spec.codec ?? 'SOURCE').toUpperCase();
    if (requested === 'SOURCE') return;
    const expected: Record<string, RegExp> = {
        FLAC: /^flac$/,
        WAV: /^pcm_/,
        ALAC: /^alac$/,
        MP3: /^mp3$/,
        AAC: /^aac$/,
        OGG: /^vorbis$/,
        OPUS: /^opus$/
    };
    const rule = expected[requested];
    if (!rule) return;
    const media = await probeAudioStreamInfo(file, ffmpegBin(), { timeoutMs: 10_000 });
    if (!media?.codec) {
        console.warn(`[validate] output codec probe inconclusive for ${path.basename(file)} — accepting artifact unverified`);
        return;
    }
    if (!rule.test(media.codec)) {
        throw new Error(`produced artifact codec mismatch: requested ${requested} but output contains ${media.codec}`);
    }
    if (LOSSLESS_RECIPE.has(requested) && codecIsLossless(media.codec) === false) {
        throw new Error(`produced artifact is lossy ${media.codec} inside a requested lossless ${requested} output`);
    }
    if (inputMedia?.sampleRate && media.sampleRate) {
        if (LOSSLESS_RECIPE.has(requested) && media.sampleRate !== inputMedia.sampleRate) {
            throw new Error(`lossless conversion changed sample rate ${inputMedia.sampleRate}Hz -> ${media.sampleRate}Hz; refusing quality-altering output`);
        }
        if (requested !== 'OPUS' && media.sampleRate > inputMedia.sampleRate) {
            throw new Error(`output sample rate was raised ${inputMedia.sampleRate}Hz -> ${media.sampleRate}Hz; refusing upsampled audio`);
        }
    }
}

// Probe a file's real audio codec (container extensions alone cannot distinguish
// AAC from ALAC inside m4a). Used only when an explicit lossless recipe needs
// proof that it is not dressing lossy audio in a lossless container.
function probeAudioCodec(file: string, decryptKey?: string): Promise<string> {
    return new Promise((resolve) => {
        const args = ['-hide_banner'];
        if (decryptKey) args.push('-decryption_key', decryptKey);
        args.push('-i', file);
        const p = spawn(ffmpegBin(), args, { windowsHide: true });
        let err = '';
        p.stderr.on('data', (d) => (err += d.toString()));
        p.on('close', () => resolve(err.match(/Audio:\s*([a-zA-Z0-9_]+)/)?.[1]?.toLowerCase() ?? ''));
        p.on('error', () => resolve(''));
        setTimeout(() => {
            try {
                p.kill('SIGKILL');
            } catch {}
        }, 15000).unref?.();
    });
}

// ONE ffmpeg pass that does decrypt + metadata + art + optional transcode.
// Replaces the old probe → encode → tag → art sequence of up to 4 spawns.
export function buildTagArgs(opts: {
    inFile: string;
    outFile: string;
    spec: DownloadSpec;
    outExt: string;
    skipRecode: boolean;
    decryptKey?: string;
    metaFile?: string;
    artFile?: string;
}): string[] {
    const { inFile, outFile, spec, outExt, skipRecode, decryptKey, metaFile, artFile } = opts;
    const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error'];
    if (decryptKey) args.push('-decryption_key', decryptKey);
    args.push('-i', inFile);
    let idx = 1;
    let metaInput = -1;
    let artInput = -1;
    if (metaFile) {
        args.push('-i', metaFile);
        metaInput = idx++;
    }
    if (artFile) {
        args.push('-i', artFile);
        artInput = idx++;
    }
    if (metaInput >= 0) args.push('-map_metadata', String(metaInput));
    args.push('-map', '0:a');
    if (artInput >= 0) args.push('-map', String(artInput), '-c:v', 'copy', '-disposition:v:0', 'attached_pic');
    if (skipRecode) args.push('-c:a', 'copy');
    else {
        args.push('-c:a', CODEC[spec.codec]?.codec ?? 'copy');
        const lossyDefaultBitrate: Record<string, number> = { MP3: 320, AAC: 320, OGG: 320, OPUS: 256 };
        const bitrate = spec.bitrate ?? lossyDefaultBitrate[spec.codec];
        if (bitrate) args.push('-b:a', `${bitrate}k`);
        if (spec.codec === 'OPUS') args.push('-vbr', 'on');
    }
    if (outExt === 'mp3') args.push('-id3v2_version', '3');
    args.push(outFile);
    return args;
}

// Album art repeats per track — a zip of N tracks used to fetch the same 2MB
// image N+1 times (and serially block tagger construction). Cache per URL.
const artCache = new Map<string, { at: number; p: Promise<Buffer | null> }>();
const ART_TTL = 10 * 60 * 1000;

const ARTWORK_MAX_BYTES = 20 * 1024 * 1024;

export async function fetchArtworkBuf(url: string): Promise<Buffer> {
    let current = url;
    for (let redirects = 0; redirects <= 5; redirects++) {
        const r = await axios.get(current, {
            responseType: 'stream',
            timeout: 20000,
            maxRedirects: 0,
            validateStatus: (s) => s >= 200 && s < 400,
            headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'image/avif,image/webp,image/png,image/jpeg,*/*' }
        });
        if (r.status >= 300) {
            const loc = r.headers.location;
            try { r.data.destroy(); } catch {}
            if (!loc) throw new Error(`artwork redirect without location (${r.status})`);
            current = new URL(loc, current).toString();
            // Redirects are user-influenceable input even when the original CDN
            // is trusted; every hop must stay on the provider-artwork allowlist.
            if (!isAllowedArtworkUrl(current)) throw new Error('artwork redirect left the allowed image CDN set');
            continue;
        }
        const type = String(r.headers['content-type'] ?? '').toLowerCase();
        if (type && !type.startsWith('image/')) throw new Error(`artwork response was ${type}, not an image`);
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of r.data) {
            const b = chunk as Buffer;
            size += b.length;
            if (size > ARTWORK_MAX_BYTES) {
                try { r.data.destroy(); } catch {}
                throw new Error('artwork exceeds 20MB safety limit');
            }
            chunks.push(b);
        }
        return Buffer.concat(chunks);
    }
    throw new Error('artwork redirected too many times');
}

export async function processArtworkBuf(input: Buffer, opts: { albumArtSize?: number; albumArtQuality?: number } = {}): Promise<Buffer> {
    const maxSize = opts.albumArtSize;
    const quality = opts.albumArtQuality;
    if (!maxSize && quality === undefined) return input;
    try {
        const sharp = (await import('sharp')).default;
        let image = sharp(input).rotate();
        const meta = await image.metadata();
        const resizeNeeded = !!maxSize && ((meta.width ?? 0) > maxSize || (meta.height ?? 0) > maxSize);
        const compressNeeded = quality !== undefined && quality < 1;
        if (!resizeNeeded && !compressNeeded) return input;
        if (resizeNeeded) image = image.resize({ width: maxSize, height: maxSize, fit: 'inside', withoutEnlargement: true });
        return await image.flatten({ background: '#ffffff' }).jpeg({ quality: Math.max(10, Math.min(100, Math.round((quality ?? 1) * 100))), mozjpeg: true }).toBuffer();
    } catch {
        // Artwork transformation is presentation metadata, not audio integrity:
        // a sharp/platform failure must not cost the user the download itself.
        return input;
    }
}

async function fetchArt(spec: DownloadSpec, outExt: string, doTags: boolean): Promise<Buffer | null> {
    if (!doTags || !spec.artUrl || ['wav', 'webm'].includes(outExt)) return null;
    const url = normalizeArtUrl(spec.artUrl);
    if (!url) return null;
    const artKey = `${url}|${spec.albumArtSize ?? ''}|${spec.albumArtQuality ?? ''}`;
    const hit = artCache.get(artKey);
    if (hit && Date.now() - hit.at < ART_TTL) return hit.p;
    const p = Promise.race([
        fetchArtworkBuf(url).then((buf) => processArtworkBuf(buf, spec)),
        // a slow art CDN must not stall the headers path — proceed untagged-art
        new Promise<Buffer>((_, rej) => setTimeout(() => rej(new Error('art timeout')), 20000))
    ]).catch(() => null);
    artCache.set(artKey, { at: Date.now(), p });
    if (artCache.size > 200) {
        const cutoff = Date.now() - ART_TTL;
        for (const [k, v] of artCache) if (v.at < cutoff) artCache.delete(k);
    }
    return p;
}

function pickOutput(spec: DownloadSpec, inExt: string) {
    const sourceMode = spec.codec === 'SOURCE';
    const outExt = sourceMode ? inExt : (CODEC[spec.codec]?.ext ?? inExt);
    // Container equality is not codec equality (m4a can be AAC or ALAC; ogg can
    // be Vorbis or Opus), and an explicit lossy bitrate is a user-requested
    // transcode even when the input is already mp3 — otherwise a 128kbps source
    // would be silently passed off as the requested 320kbps output.
    const skipRecode =
        sourceMode ||
        (inExt === 'flac' && spec.codec === 'FLAC') ||
        (inExt === 'mp3' && spec.codec === 'MP3' && !spec.bitrate);
    const doTags = spec.applyMeta && outExt !== 'wav';
    return { sourceMode, outExt, skipRecode, doTags };
}

const LOSSLESS_RECIPE = new Set(['FLAC', 'WAV', 'ALAC']);
const LOSSY_EXT = new Set(['mp3', 'ogg', 'opus', 'webm']);
const LOSSY_CODEC = new Set(['mp3', 'aac', 'vorbis', 'opus', 'ac3', 'eac3', 'wma', 'amr_nb', 'amr_wb']);

// A lossless extension must never be used as cosmetic packaging for lossy
// audio. Conversion for interoperability is valid only when the user keeps the
// native SOURCE format or converts between honestly lossy formats.
function assertHonestLosslessOutput(spec: DownloadSpec, inExt: string, actualCodec = '') {
    if (!LOSSLESS_RECIPE.has(String(spec.codec))) return;
    const lossy = LOSSY_EXT.has(inExt) || LOSSY_CODEC.has(actualCodec);
    if (!lossy) return;
    throw new Error(
        `refusing lossy-to-lossless repackaging: the platform supplied ${actualCodec || inExt} audio, so ${spec.codec} output would misrepresent the quality. Use SOURCE/native output or choose an honestly lossless platform rendition.`
    );
}

// ---------------- staged-file production ----------------
// For containers that can't stream (m4a needs its moov atom, wav needs a sized
// header, CENC needs decrypt+remux): produce to a temp file in ONE pass, then
// serve it — exact Content-Length, Range/resume support, low memory.
export interface StagedResult {
    file: string;
    ext: string;
    size: number;
    dir: string;
    servedBy?: string;
    isPreview?: boolean;
}

export async function stageToFile(spec: DownloadSpec, jobId: string | undefined, signal?: AbortSignal, upstream?: Upstream): Promise<StagedResult> {
    const prog = (patch: Partial<JobProgress>) => jobId && setProgress(jobId, patch);
    const artP = spec.applyMeta ? fetchArt(spec, 'm4a', true).catch(() => null) : Promise.resolve(null);
    let up: Upstream | null = null;
    let dir = '';
    try {
        up = upstream ??
            (await produceTrackStream(spec, signal, (bytes) => {
                prog({ stage: 'downloading', received: bytes, unit: 'bytes' });
            }));
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-'));
    } catch (e) {
        // never leak a resolved upstream on setup failure
        try {
            up?.cleanup?.();
        } catch {}
        try {
            (up?.stream as any)?.destroy?.();
        } catch {}
        throw e;
    }
    let inExt = up.file ? (path.extname(up.file).slice(1) || EXT_OF_FORMAT[up.format] || 'm4a') : (EXT_OF_FORMAT[up.format] ?? 'mp4');
    let abortFn: (() => void) | null = null;
    const ffRef: { p?: any } = {};
    const cleanup = () => {
        try {
            ffRef.p?.kill?.('SIGKILL');
        } catch {}
        try {
            up!.cleanup?.();
        } catch {}
        try {
            (up!.stream as any)?.destroy?.();
        } catch {}
        rmrfSafe(dir);
    };
    const disarmAbort = () => {
        if (abortFn) {
            try {
                signal?.removeEventListener('abort', abortFn);
            } catch {}
            abortFn = null;
        }
    };
    try {
        abortFn = () => cleanup();
        signal?.addEventListener('abort', abortFn, { once: true });
        if (signal?.aborted) abortFn();

        // resolver/container labels lie — sniff the stream head up-front so the
        // output decision is byte-true (mp3-declared-m4a remuxes into a fake)
        if (!up.file && up.stream && !up.decryptKey) {
            const peek = await peekStream(up.stream, 16).catch(() => null);
            if (peek) {
                up.stream = peek.rest;
                const s = sniffExt(peek.head);
                if (s && s !== inExt) {
                    console.warn(`[stage] relabeled '${inExt}' → '${s}' by magic bytes ("${spec.title}")`);
                    inExt = s;
                }
            }
        }

        assertHonestLosslessOutput(spec, inExt);
        const { outExt, skipRecode: initialSkipRecode, doTags } = pickOutput(spec, inExt);
        let skipRecode = initialSkipRecode;
        const vorbisArt = ['ogg', 'opus'].includes(outExt);
        const artBuf = await artP;
        let metaFile: string | undefined;
        if (doTags) {
            metaFile = path.join(dir, 'meta.txt');
            fs.writeFileSync(metaFile, buildFFMetadata(spec, artBuf && vorbisArt ? flacPictureBlock(artBuf) : undefined), 'utf-8');
        }
        let artFile: string | undefined;
        if (artBuf && !vorbisArt && outExt !== 'mp3') {
            artFile = path.join(dir, 'art.jpg');
            fs.writeFileSync(artFile, artBuf);
        }
        const outFile = path.join(dir, `out.${outExt}`);
        prog({ stage: 'processing' });
        const noWork = skipRecode && !doTags && !up.decryptKey;

        // streamable inputs feed ffmpeg live (stdin) — skips the drain-then-
        // encode serial pass; production time ≈ max(download, encode) not sum
        const streamableIn = !noWork && !up.file && !!up.stream && !up.decryptKey && STREAMABLE_IN.has(inExt);
        if (streamableIn && !(outExt === 'mp3' && doTags)) {
            // The encode consumes the provider stream directly, so this is both
            // the download meter and the production meter. Without this tap the
            // user sat on a static "processing" message for the entire transfer.
            prog({ stage: 'downloading', total: up.contentLength, unit: 'bytes', received: 0 });
            let received = 0;
            let lastMirrored = 0;
            const meter = new Transform({
                transform(chunk: Buffer, _enc, cb) {
                    received += chunk.length;
                    if (jobId && received - lastMirrored >= 262144) {
                        lastMirrored = received;
                        setProgress(jobId, { received, total: up.contentLength, unit: 'bytes' });
                    }
                    this.push(chunk);
                    cb();
                },
                flush(cb) {
                    if (jobId) setProgress(jobId, { received, stage: 'processing', total: up.contentLength, unit: 'bytes' });
                    cb();
                }
            });
            const meteredInput = pipeline(up.stream!, meter, () => {}) as Readable;
            await runFfmpegStream(
                buildTagArgs({ inFile: 'pipe:0', outFile, spec, outExt, skipRecode, metaFile, artFile }),
                meteredInput,
                ffRef
            );
            const st = fs.statSync(outFile);
            // Decode-gate BEFORE anything can publish/serve this file — once per
            // produced artifact, while the abort wiring still owns child procs.
            await validateProducedAudio(outFile, ffRef);
            await assertProducedOutputHonesty(outFile, spec, up.media);
            disarmAbort();
            return { file: outFile, ext: outExt, size: st.size, dir, servedBy: up.servedBy, isPreview: up.isPreview };
        }

        // drain upstream → temp file (streams; progress = received/total)
        let src = path.join(dir, `in.${inExt}`);
        prog({ stage: 'downloading', total: up.contentLength, unit: 'bytes' });
        let received = 0;
        if (up.file) {
            // already-materialized native output — move into the stage dir
            fs.renameSync(up.file, src);
            received = fs.statSync(src).size;
        } else {
            // Stream through a meter into the file instead of fs.writeSync in a
            // hot loop; synchronous writes serialize all three worker jobs on
            // the event loop exactly when concurrency matters most.
            let lastMirrored = 0;
            const meter = new Transform({
                transform(chunk: Buffer, _enc, cb) {
                    if (signal?.aborted) {
                        cb(new Error('cancelled'));
                        return;
                    }
                    received += chunk.length;
                    if (jobId && received - lastMirrored > 262144) {
                        lastMirrored = received;
                        setProgress(jobId, { received });
                    }
                    this.push(chunk);
                    cb();
                }
            });
            const abortUpstream = () => up.stream?.destroy(new Error('cancelled'));
            signal?.addEventListener('abort', abortUpstream, { once: true });
            try {
                await pipelineAsync(up.stream!, meter, fs.createWriteStream(src));
            } finally {
                signal?.removeEventListener('abort', abortUpstream);
            }
        }
        if (jobId) setProgress(jobId, { received });

        // file inputs couldn't be peeked — verify the drained container
        if (up.file) {
            const headBuf = Buffer.alloc(16);
            let hfd: number | null = null;
            try {
                hfd = fs.openSync(src, 'r');
                fs.readSync(hfd, headBuf, 0, 16, 0);
            } catch {
            } finally {
                try {
                    if (hfd != null) fs.closeSync(hfd);
                } catch {}
            }
            const sniffed = sniffExt(headBuf);
            if (sniffed && sniffed !== inExt) {
                const fixed = path.join(dir, `in.${sniffed}`);
                fs.renameSync(src, fixed);
                console.warn(`[stage] relabeled '${inExt}' → '${sniffed}' by magic bytes ("${spec.title}")`);
                inExt = sniffed;
                src = fixed;
            }
        }

        // m4a/mp4 is a container, not a codec: Apple/Amazon can put AAC, ALAC,
        // or EC3 in the same extension. Probe before an explicit lossless recipe
        // is allowed to transcode it.
        if (inExt === 'm4a' || inExt === 'mp4') {
            const needsCodecProof = LOSSLESS_RECIPE.has(String(spec.codec)) || spec.codec === 'ALAC' || spec.codec === 'AAC';
            if (needsCodecProof) {
                const actualCodec = await probeAudioCodec(src, up.decryptKey);
                assertHonestLosslessOutput(spec, inExt, actualCodec);
                // Container equality cannot represent codec equality. Avoid a
                // pointless same-codec generation pass for explicit ALAC/AAC
                // recipes when the provider already supplied that exact codec.
                if ((spec.codec === 'ALAC' && actualCodec === 'alac') || (spec.codec === 'AAC' && actualCodec === 'aac' && !spec.bitrate)) skipRecode = true;
            }
        }

        if (noWork && outExt === inExt) {
            // nothing to do — serve the drained file directly. Passthrough is
            // NOT exempt from the decode gate: a passthrough artifact is the
            // provider/decryptor output byte-for-byte, exactly the shape the
            // Apple fragment-corruption incident shipped in.
            await validateProducedAudio(src, ffRef);
            await assertProducedOutputHonesty(src, spec, up.media);
            disarmAbort();
            return { file: src, ext: outExt, size: fs.statSync(src).size, dir, servedBy: up.servedBy, isPreview: up.isPreview };
        }
        if (outExt === 'mp3' && doTags) {
            // staged mp3 → prepend our ID3v2 the same way the streaming path does,
            // but on files: strip source tags via ffmpeg then prepend ours.
            const stripped = path.join(dir, 'stripped.mp3');
            await runFfmpeg(['-y', '-hide_banner', '-loglevel', 'error', '-i', src, '-map_metadata', '-1', '-id3v2_version', '0', '-c', 'copy', stripped], 300000, ffRef);
            const tagged = buildId3v2(spec, artBuf);
            const out = fs.openSync(outFile, 'w');
            try {
                fs.writeSync(out, tagged);
                const sfd = fs.openSync(stripped, 'r');
                try {
                    const buf = Buffer.alloc(1 << 20);
                    let n: number;
                    while ((n = fs.readSync(sfd, buf, 0, buf.length, null)) > 0) fs.writeSync(out, buf, 0, n);
                } finally {
                    fs.closeSync(sfd);
                }
            } finally {
                fs.closeSync(out);
            }
        } else {
            await runFfmpeg(
                buildTagArgs({
                    inFile: src,
                    outFile,
                    spec,
                    outExt,
                    skipRecode,
                    decryptKey: up.decryptKey,
                    metaFile,
                    artFile
                }),
                300000,
                ffRef
            );
        }
        const st = fs.statSync(outFile);
        await validateProducedAudio(outFile, ffRef);
        await assertProducedOutputHonesty(outFile, spec, up.media);
        disarmAbort();
        return { file: outFile, ext: outExt, size: st.size, dir, servedBy: up.servedBy, isPreview: up.isPreview };
    } catch (e) {
        cleanup();
        throw e;
    }
}

// ---------------- live pipeline (GET path) ----------------

export interface TaggedStream {
    body: Readable;
    ext: string;
    contentLength?: number;
    stagedFile?: string; // when set, the route may honor Range on this file
    stagedDir?: string;
    servedBy?: string;
    isPreview?: boolean;
    cleanup?: () => void;
}

// Upstream → tag → response. Chooses the lightest correct path per container.
export async function streamTaggedTrack(spec: DownloadSpec, jobId?: string, signal?: AbortSignal): Promise<TaggedStream> {
    const prog = (patch: Partial<JobProgress>) => jobId && setProgress(jobId, patch);
    prog({ stage: 'resolving' });

    const artP = spec.applyMeta ? fetchArt(spec, 'x', true).catch(() => null) : Promise.resolve(null);
    const slot = await pipelineSlots.acquire();
    let released = false;
    const release = () => {
        if (!released) {
            released = true;
            slot();
        }
    };
    let up: Upstream | null = null;
    try {
        up = await produceTrackStream(spec, signal, (bytes) => prog({ stage: 'downloading', received: bytes, unit: 'bytes' }));
    } catch (e) {
        release();
        throw e;
    }
    const wrapCleanup = (extra?: () => void) => () => {
        try {
            up?.cleanup?.();
        } catch {}
        try {
            (up?.stream as any)?.destroy?.();
        } catch {}
        try {
            extra?.();
        } catch {}
        release();
    };
    const finish = () => {
        setTimeout(release, 0);
        if (jobId) prog({ stage: 'done' });
    };
    // Tee a streaming body to a staged file as it serves — when the send
    // completes the file is registered for Range-resume. Adds one append-only
    // disk write per download (the same cost the staged path already pays).
    const teeToStaged = (input: Readable, ext: string) => {
        if (!jobId) return { body: input, onDone: null as null | (() => void) };
        const teeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-'));
        const teeFile = path.join(teeDir, `out.${ext}`);
        const tee = fs.createWriteStream(teeFile);
        let teeFailed = false;
        const kill = () => {
            teeFailed = true;
            try {
                tee.destroy();
            } catch {}
            rmrfSafe(teeDir);
        };
        tee.on('error', kill);
        // Backpressure-safe tee: copying with a 'data' listener puts the source
        // into flowing mode and bypasses the response reader. Keeping the copy
        // inside the pipeline preserves backpressure end-to-end.
        const tap = new Transform({
            transform(chunk: Buffer, _enc, cb) {
                this.push(chunk);
                if (teeFailed) return cb();
                try {
                    if (tee.write(chunk)) cb();
                    else tee.once('drain', () => cb());
                } catch {
                    teeFailed = true;
                    cb();
                }
            }
        });
        const body = pipeline(input, tap, (err) => {
            if (err) kill();
        }) as Readable;
        body.on('close', kill);
        return {
            body,
            onDone: () => {
                body.removeListener('close', kill);
                if (teeFailed) return;
                tee.end(() => {
                    try {
                        registerStaged(jobId, teeFile, teeDir, fs.statSync(teeFile).size);
                    } catch {
                        kill();
                    }
                });
            }
        };
    };
    signal?.addEventListener(
        'abort',
        () => {
            try {
                (up?.stream as any)?.destroy?.();
            } catch {}
            try {
                up?.cleanup?.();
            } catch {}
        },
        { once: true }
    );
    if (signal?.aborted) {
        // fired during produce — the listener above is dead; clean up now
        try {
            (up?.stream as any)?.destroy?.();
        } catch {}
        release();
        throw new Error('cancelled');
    }

    // Resolver labels lie — sniff the real container once, up front, so every
    // downstream path (passthrough ext, tagger pick, staged input name) works
    // off byte truth rather than the declared format.
    let sniffed: string | null = null;
    if (up.stream && !up.decryptKey) {
        const peek = await peekStream(up.stream, 16).catch(() => null);
        if (peek) {
            sniffed = sniffExt(peek.head);
            up.stream = peek.rest;
        }
    }
    const inExt = up.file
        ? path.extname(up.file).slice(1) || EXT_OF_FORMAT[up.format] || 'm4a'
        : sniffed ?? EXT_OF_FORMAT[up.format] ?? 'flac';
    if (sniffed && EXT_OF_FORMAT[up.format] && sniffed !== EXT_OF_FORMAT[up.format]) {
        console.warn(`[produce] "${spec.title}" declared '${up.format}' but bytes are '${sniffed}'`);
    }
    const { outExt, skipRecode: skip, doTags: tags } = pickOutput(spec, inExt);
    const decrypt = !!up.decryptKey;
    const counted = (s: Readable, field: 'received' | 'sent', stage?: JobProgress['stage']) =>
        jobId ? pipeline(s, countingTransform(jobId, field, stage), () => {}) : s;

    // ---- A: pure passthrough — no tags, no recode, no decrypt ----
    if (!decrypt && skip && !tags && up.stream) {
        if (jobId && up.contentLength) prog({ total: up.contentLength });
        const countedBody = counted(up.stream, 'sent', 'sending');
        const tee = teeToStaged(countedBody, outExt);
        const body = tee.body;
        body.on('end', () => {
            tee.onDone?.();
            finish();
        });
        body.on('close', release); // destroy() without 'end' must still free the slot
        body.on('error', (e: any) => {
            release();
            prog({ stage: 'error', error: e?.message ?? 'stream error' });
        });
        return { body, ext: outExt, contentLength: up.lengthIsHint ? undefined : up.contentLength, servedBy: up.servedBy, isPreview: up.isPreview, cleanup: wrapCleanup() };
    }

    // ---- D: everything that isn't pure-passthrough or flac/mp3-tag-in-place
    // is STAGED to disk then served with exact Content-Length + Range — the
    // browser gets a real total and can resume, no more anonymous-size downloads.
    // The slot stays held through production — that IS the expensive work.
    const tagInPlace = !!(up.stream && !decrypt && skip && tags && inExt === outExt && (inExt === 'flac' || inExt === 'mp3'));
    if (!tagInPlace) {
        let st: Awaited<ReturnType<typeof stageToFile>>;
        try {
            st = await stageToFile(spec, jobId, signal, up);
            release(); // production is done — the slot bounds produces, not sends
        } catch (e) {
            wrapCleanup()();
            throw e;
        }
        const body = counted(fs.createReadStream(st.file), 'sent', 'sending');
        // The staged file is COMPLETE on disk — register it so a client that
        // loses the connection can Range-resume instead of replaying the whole
        // pipeline; the registry TTL sweeps it afterwards.
        const done = () => {
            registerStaged(jobId, st.file, st.dir, st.size);
            finish();
        };
        body.on('end', done);
        body.on('error', (e: any) => {
            registerStaged(jobId, st.file, st.dir, st.size);
            release();
            prog({ stage: 'error', error: e?.message ?? 'send failed' });
        });
        signal?.addEventListener('abort', done, { once: true });
        return {
            body,
            ext: st.ext,
            contentLength: st.size,
            stagedFile: st.file,
            stagedDir: st.dir,
            servedBy: st.servedBy,
            isPreview: st.isPreview,
            // no rm here — the staged file belongs to the registry until its TTL
            cleanup: wrapCleanup()
        };
    }

    // ---- B: flac→flac / mp3→mp3 tag-only — exact size, zero ffmpeg ----
    if (up.stream && !decrypt && skip && tags && inExt === outExt && (inExt === 'flac' || inExt === 'mp3')) {
        try {
            const peek = await peekStream(up.stream, 4);
            const magicOk = inExt === 'flac' ? peek.head.subarray(0, 4).toString('latin1') === 'fLaC' : true; // mp3 check inside retagger
            if (!magicOk) throw new FormatMismatchError();
            const tagger = inExt === 'flac' ? new FlacRetagger(spec, await artP, true) : new Mp3Retagger(spec, await artP, true);
            const outBody = pipeline(peek.rest, tagger, () => {});
            // tagger parses header bytes inside _transform regardless of its
            // output buffering — 'header-done' fires as soon as it has consumed
            // the source metadata (first chunks), then outSize() is exact.
            await new Promise<void>((resolve, reject) => {
                const to = setTimeout(() => reject(new Error('tagger header timeout')), 30000);
                tagger.once('header-done', () => {
                    clearTimeout(to);
                    resolve();
                });
                tagger.once('error', (e) => {
                    clearTimeout(to);
                    reject(e);
                });
                peek.rest.once('error', (e) => {
                    clearTimeout(to);
                    reject(e);
                });
            });
            // provider-claimed lengths can drift a few bytes — don't promise
            // them as Content-Length or the client sees a truncated transfer
            const outLen = up.contentLength && !up.lengthIsHint ? tagger.outSize(up.contentLength) : undefined;
            if (jobId) prog({ stage: 'sending', total: outLen ?? up.contentLength, received: up.contentLength });
            const countedBody = counted(outBody, 'sent', 'sending');
            const tee = teeToStaged(countedBody, outExt);
            const body = tee.body;
            body.on('end', () => {
                tee.onDone?.();
                finish();
            });
            body.on('close', release);
            body.on('error', (e: any) => {
                release();
                prog({ stage: 'error', error: e?.message ?? 'tagger error' });
            });
            return { body, ext: outExt, contentLength: outLen, servedBy: up.servedBy, isPreview: up.isPreview, cleanup: wrapCleanup() };
        } catch (e) {
            // header inspection says this isn't really flac/mp3 (declared format lied)
            // → drop to the staged ffmpeg path rather than failing the download
            if (!(e instanceof FormatMismatchError) && !/not a (FLAC|MP3) stream/.test((e as Error)?.message ?? '')) {
                wrapCleanup()();
                prog({ stage: 'error', error: (e as Error)?.message ?? 'tagger failed' });
                throw e;
            }
            let st: Awaited<ReturnType<typeof stageToFile>>;
            try {
                // up.stream is poisoned (peek consumed it) — stageToFile
                // re-resolves fresh when no upstream is passed
                up.cleanup?.();
                st = await stageToFile(spec, jobId, signal);
                release(); // production done — slot bounds produces, not sends
            } catch (e2) {
                wrapCleanup()();
                throw e2;
            }
            const body = counted(fs.createReadStream(st.file), 'sent', 'sending');
            // identical staged semantics as branch D — register for Range resume
            const done = () => {
                registerStaged(jobId, st.file, st.dir, st.size);
                finish();
            };
            body.on('end', done);
            body.on('error', () => {
                registerStaged(jobId, st.file, st.dir, st.size);
                release();
            });
            signal?.addEventListener('abort', done, { once: true });
            return {
                body,
                ext: st.ext,
                contentLength: st.size,
                stagedFile: st.file,
                stagedDir: st.dir,
                servedBy: st.servedBy,
                isPreview: st.isPreview,
                cleanup: wrapCleanup()
            };
        }
    }

    // tagInPlace covered above; every other case is staged in branch D — the
    // ffmpeg-pipe path was removed: chunked/unknown-size responses are exactly
    // the anonymous-file UX the pipeline was rebuilt to kill.
    up.cleanup?.();
    release();
    throw new Error('unreachable pipeline state');
}

// ------------------ job progress ------------------
export interface JobProgress {
    stage: 'queued' | 'resolving' | 'downloading' | 'processing' | 'uploading' | 'sending' | 'done' | 'error';
    received: number;
    sent: number;
    total?: number;
    unit?: 'bytes' | 'tracks';
    label?: string;
    error?: string;
    cancelled?: boolean;
    servedBy?: string;
    at: number;
}

declare global {
    var __dlProgress: Map<string, JobProgress> | undefined;
}
const progressMap: Map<string, JobProgress> = (globalThis.__dlProgress ??= new Map());

const PROGRESS_TTL = 5 * 60 * 1000;
let sweepCounter = 0;
const remoteProgressAt = new Map<string, number>();
function mirrorProgressRemote(id: string, p: JobProgress, stageChanged: boolean) {
    if (!id || !queueEnabled()) return;
    const now = Date.now();
    const last = remoteProgressAt.get(id) ?? 0;
    const terminal = p.stage === 'done' || p.stage === 'error';
    // Chunk-level production can fire hundreds of updates per second. Mirror
    // stage transitions immediately but byte counters at most ~1/sec/job.
    if (!stageChanged && !terminal && now - last < Math.max(1_000, Number(process.env.PROGRESS_MIRROR_MS ?? 3_000) || 3_000)) return;
    remoteProgressAt.set(id, now);
    jobSet(id, {
        stage: p.stage,
        received: p.received,
        sent: p.sent,
        total: p.total,
        unit: p.unit,
        label: p.label,
        error: p.error,
        cancelled: p.cancelled ? '1' : undefined,
        servedBy: p.servedBy
    }).catch(() => {});
}

export function setProgress(id: string, patch: Partial<JobProgress>) {
    if (!id) return;
    const p = progressMap.get(id) ?? { stage: 'queued', received: 0, sent: 0, at: Date.now() };
    // terminal stages are sticky in BOTH directions — a client disconnect just
    // after the last byte mustn't flip a delivered 'done' into 'error', and a
    // late 'close' mustn't regress anything either
    if ((p.stage === 'done' || p.stage === 'error') && patch.stage) {
        const { stage: _stage, ...rest } = patch;
        patch = rest;
    }
    const oldStage = p.stage;
    Object.assign(p, patch);
    p.at = Date.now();
    progressMap.set(id, p);
    mirrorProgressRemote(id, p, oldStage !== p.stage);
    // periodic sweep — terminal entries older than the TTL get evicted even when
    // the map is small (the old >200 check leaked them indefinitely)
    if (++sweepCounter % 40 === 0 || progressMap.size > 200) {
        for (const [k, v] of progressMap) if (Date.now() - v.at > PROGRESS_TTL) progressMap.delete(k);
    }
}
export function getProgress(id: string): JobProgress | null {
    const p = progressMap.get(id);
    if (!p) return null;
    if ((p.stage === 'done' || p.stage === 'error') && Date.now() - p.at > PROGRESS_TTL) return null;
    return p;
}

function countingTransform(id: string, field: 'received' | 'sent', stage?: JobProgress['stage']) {
    return new Transform({
        transform(chunk: Buffer, _enc, cb) {
            const p = progressMap.get(id);
            if (p?.cancelled) {
                cb(new Error('cancelled'));
                return;
            }
            if (p) {
                p[field] += chunk.length;
                if (stage && p.stage !== 'done' && p.stage !== 'error') p.stage = stage;
                p.at = Date.now();
            }
            this.push(chunk);
            cb();
        }
    });
}

// ------------------ download job handoff ------------------
export interface StoredJob {
    spec: DownloadSpec;
    at: number;
    claimed?: boolean;
    used?: boolean;
}

const JOB_TTL = 15 * 60 * 1000;
declare global {
    var __dlJobs: Map<string, StoredJob> | undefined;
}
const jobs: Map<string, StoredJob> = (globalThis.__dlJobs ??= new Map());

export function createJob(spec: DownloadSpec): string {
    const id = crypto.randomBytes(16).toString('hex');
    jobs.set(id, { spec, at: Date.now() });
    for (const [k, v] of jobs) if (Date.now() - v.at > JOB_TTL) jobs.delete(k);
    return id;
}

// First GET claims a job but KEEPS it — a browser that loses its connection can
// retry with a Range request and get the staged file back (stagedRegistry).
export function claimJob(id: string): StoredJob | null {
    const j = jobs.get(id) ?? null;
    if (!j || j.claimed) return null;
    if (Date.now() - j.at > JOB_TTL) {
        jobs.delete(id);
        return null;
    }
    j.claimed = true;
    return j;
}

// completed staged outputs live a short while past delivery so Range resumes work
const STAGED_TTL_MS = 10 * 60 * 1000;
const stagedRegistry = new Map<string, { file: string; dir: string; size: number; at: number }>();
export function stagedFileFor(id: string): { file: string; size: number } | null {
    const s = stagedRegistry.get(id);
    return s ? { file: s.file, size: s.size } : null;
}
export function registerStaged(id: string | undefined, file: string, dir: string, size: number) {
    if (!id) return;
    const prev = stagedRegistry.get(id);
    if (prev && prev.dir !== dir) {
        try {
            rmrfSafe(prev.dir);
        } catch {}
    }
    stagedRegistry.set(id, { file, dir, size, at: Date.now() });
    setTimeout(() => {
        if (stagedRegistry.get(id)?.file === file) {
            stagedRegistry.delete(id);
            try {
                rmrfSafe(dir);
            } catch {}
        }
    }, STAGED_TTL_MS).unref();
}


export function jobStats() {
    let active = 0;
    for (const p of progressMap.values()) if (p.stage !== 'done' && p.stage !== 'error' && !p.cancelled) active++;
    return { active, total: progressMap.size, queued: jobs.size, slots: pipelineSlots.active };
}

// Build a DownloadSpec from a normalized track (+ its album).
export function specFromTrack(track: any, base: Omit<DownloadSpec, 'id' | 'title' | 'artist' | 'album' | 'filename'> & { trackNamePattern?: string }): DownloadSpec {
    const album = track.album ?? track;
    const artists = album?.artists?.length ? album.artists.map((a: any) => a.name).join(', ') : track.performer?.name || 'Various Artists';
    const title = `${track.title ?? ''}${track.version ? ` (${track.version})` : ''}`.trim();
    const albumTitle = `${album?.title ?? title}${album?.version ? ` (${album.version})` : ''}`.trim();
    const year = album?.release_date_original ? String(new Date(album.release_date_original).getFullYear()) : album?.released_at ? String(new Date(album.released_at * 1000).getFullYear()) : undefined;
    const pattern = base.trackNamePattern ?? '{artists} - {name}';
    const filename = pattern
        .replaceAll('{artists}', artists)
        .replaceAll('{name}', title)
        .replaceAll('{year}', year ?? '')
        .replaceAll('{duration}', String(track.duration ?? ''))
        .replace(/[\/\\?:"*<>|]/g, '_')
        .trim();
    const art = album?.image?.large ?? track.image?.large;
    const artUrl = normalizeArtUrl(typeof art === 'string' ? art : undefined);
    return {
        ...base,
        id: String(track.id),
        title,
        artist: artists,
        album: albumTitle,
        trackNum: track.track_number,
        totalTracks: album?.tracks_count ?? undefined,
        discNum: track.media_number,
        genre: album?.genre?.name,
        date: album?.release_date_original,
        year,
        label: album?.label?.name,
        copyright: track.copyright,
        isrc: track.isrc,
        upc: album?.upc,
        artUrl,
        filename: filename || title
    };
}
