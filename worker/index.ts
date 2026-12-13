// Queue worker — polls Upstash, produces artifacts to local temp files, verifies
// them, uploads them to R2, and only then marks jobs complete. The web process
// orchestrates and redirects; it never buffers or transcodes queue-mode media.
//
//   WORKER_CAPS=generic          poll only the generic queue
//   WORKER_CAPS=generic,apple    also poll apple (needs APPLE_WRAPPER_URL reachable)
//   WORKER_CONCURRENCY=3         jobs per worker process; Redis still enforces the global cap
//
// Bundled to worker.mjs via `npm run build:worker` — no runtime dependency on next.
import http from 'http';
import https from 'https';
import crypto from 'crypto';
import os from 'os';
import fs from 'fs';
import { pipeline } from 'stream';
import axios from 'axios';
import {
    dequeueJob, jobDone, jobGet, jobSet, queueEnabled, touchInflight, retryJob, deferJobForCapacity,
    cancelRequested, QUEUE_APPLE, QUEUE_GENERIC, queueDepths, jobCounters, cmd, LEASE_MS, publicErrorMessage, upstashPoolStatus, workerConfigVersion
} from '../lib/queue';
import { effectiveWorkerSecret } from '../lib/fleet-config';
import { cacheEnabled, cachePutFile, presignGet, cacheKeyFor, objectKey, zipCacheKeyFor, previewZipCacheKeyFor } from '../lib/download-cache';
import { stageToFile, probeFileDuration, classifyDlError, pipelineSlots, artifactFilename, setProgress, type DownloadSpec } from '../lib/server-download';
import { produceAlbumZipFile, type AlbumZipSpec } from '../lib/album-zip-produce';
import { hydrateSessionsFromRedis } from '../lib/platforms/native-tools';
import { hydrateTokenPoolFromRedis, hydrateSettingsFromRedis } from '../lib/token-pool';
import { liveDownloadsEnabled, validLiveToken } from '../lib/live-download';
import { recordGlobalFromJob } from '../lib/recent-downloads-server';
import { rmrfSafe } from '../lib/temp-cleanup';
import { appleLaneInflightCap, genericLaneInflightCap } from '../lib/apple-capacity';
import { contentDispositionAttachment } from '../lib/content-disposition';

// NOTE: the bundle never imports lib/platforms/index (the module that sets
// axios keep-alive) — without this every upstream call pays a fresh TCP+TLS.
axios.defaults.httpAgent = new http.Agent({ keepAlive: true, maxSockets: 64 });
axios.defaults.httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 64 });

const CAPS = (process.env.WORKER_CAPS ?? 'generic').split(',').map((s) => s.trim()).filter(Boolean);
const QUEUES = [...(CAPS.includes('apple') ? [QUEUE_APPLE] : []), ...(CAPS.includes('generic') ? [QUEUE_GENERIC] : [])];
const POLL_MS = Number(process.env.WORKER_POLL_MS ?? 500);
const IDLE_POLL_MAX_MS = Math.max(2_000, Number(process.env.WORKER_IDLE_POLL_MAX_MS ?? 60_000) || 60_000);
const CONFIG_SYNC_INTERVAL_MS = Math.max(60_000, Number(process.env.WORKER_CONFIG_SYNC_INTERVAL_MS ?? 5 * 60_000) || 5 * 60_000);
const REGISTRY_HEARTBEAT_MS = Math.max(15_000, Number(process.env.WORKER_REGISTRY_HEARTBEAT_MS ?? 45_000) || 45_000);
const CONCURRENCY = Math.max(1, Number(process.env.WORKER_CONCURRENCY ?? 3) || 3);
const MAX_ATTEMPTS = Math.max(1, Number(process.env.JOB_MAX_ATTEMPTS ?? 5));
const INLINE_RESULT_MAX = 8 * 1024 * 1024;
const WORKER_ID = `${os.hostname()}-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let stopping = false;
let active = 0;
let wakePending = false;
const wakeWaiters = new Set<() => void>();

function signalWake() {
    wakePending = true;
    for (const finish of [...wakeWaiters]) finish();
}

function waitForWake(ms: number): Promise<void> {
    if (wakePending) {
        wakePending = false;
        return Promise.resolve();
    }
    return new Promise((resolve) => {
        let done = false;
        const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            wakeWaiters.delete(finish);
            resolve();
        };
        const timer = setTimeout(finish, ms);
        timer.unref?.();
        wakeWaiters.add(finish);
    });
}

let lastConfigVersion = '';
let configSyncInFlight: Promise<void> | null = null;
async function syncSharedConfig(force = false): Promise<void> {
    let version: string | null | undefined;
    try {
        version = await workerConfigVersion();
    } catch {
        version = undefined;
    }
    if (version === undefined && !force) return;
    const marker = version ?? '<absent>';
    if (!force && version !== undefined && marker === lastConfigVersion) return;
    if (configSyncInFlight) return configSyncInFlight;
    configSyncInFlight = (async () => {
        await Promise.allSettled([
            hydrateSessionsFromRedis(true),
            hydrateTokenPoolFromRedis(),
            hydrateSettingsFromRedis()
        ]);
        if (version !== undefined) lastConfigVersion = marker;
    })().finally(() => {
        configSyncInFlight = null;
    });
    return configSyncInFlight;
}
const metrics = {
    claimed: 0,
    completed: 0,
    failed: 0,
    retried: 0,
    capacityDeferred: 0,
    cancelled: 0,
    bytesProduced: 0,
    lastError: '',
    lastJobAt: 0
};

// Terminal-state writes must survive transient Redis blips — otherwise a job
// remains leased as processing and users see a false "stuck" download.
async function finishJob(id: string, ok: boolean, patch: Record<string, any>, token: string, tries = 6): Promise<boolean> {
    let lastErr: any;
    for (let i = 0; i < tries; i++) {
        try {
            await jobDone(id, ok, patch, token);
            return true;
        } catch (e: any) {
            lastErr = e;
            if (/lease lost/i.test(String(e?.message ?? e))) break;
            await sleep(1000 * (i + 1));
        }
    }
    console.error(`[worker] ${id.slice(0, 8)} terminal write failed: ${lastErr?.message ?? lastErr}`);
    return false;
}

function retriableFailure(e: any): boolean {
    const kind = classifyDlError(e);
    const msg = `${e?.message ?? e} ${e?.code ?? ''}`;
    if (/cancelled|abort/i.test(msg)) return false;
    if (kind === 'network') return true;
    if (kind === 'tool' && /ffmpeg timed out|timed out|spawn|enoent|socket|econnreset|epipe/i.test(msg)) return true;
    return /r2 put|verification failed|fetch failed|ECONNRESET|ETIMEDOUT|ENETRESET|EPIPE|429|5\d\d/i.test(msg);
}

function validateTrackSpec(spec: any): asserts spec is DownloadSpec {
    if (!spec || typeof spec !== 'object') throw new Error('invalid job payload');
    if (!spec.source || !spec.id || !spec.filename) throw new Error('job payload missing source/id/filename');
    if (typeof spec.title !== 'string' || typeof spec.artist !== 'string') throw new Error('job payload missing track metadata');
}

function validateZipSpec(spec: any): asserts spec is AlbumZipSpec {
    if (!spec || typeof spec !== 'object') throw new Error('invalid zip payload');
    if (!spec.source || !spec.albumId || !spec.zipName) throw new Error('zip payload missing source/albumId/zipName');
}

// Complete-artifact live sessions: once validation has produced a real file,
// the browser can read that file directly while the normal R2 upload runs in
// parallel. This preserves final-size/integrity guarantees without exposing a
// partially produced object.
type LiveSession = {
    id: string;
    file: string;
    dir: string;
    ext: string;
    filename: string;
    size: number;
    expiresAt: number;
    activeStreams: number;
    uploadDone: boolean;
    // Ephemeral sessions (preview artifacts) never upload anywhere — the
    // staged file is the only copy. Their cleanup is purely TTL-driven and
    // must be re-armed after every stream ends; a stream starting clears the
    // pending timer, so without re-arming the session would leak forever.
    ephemeral?: boolean;
    cleanupTimer?: NodeJS.Timeout;
};
const liveSessions = new Map<string, LiveSession>();
const LIVE_SESSION_TTL_MS = Number(process.env.LIVE_SESSION_TTL_MS ?? 10 * 60 * 1000);
const LIVE_IDLE_CLEANUP_MS = Number(process.env.LIVE_IDLE_CLEANUP_MS ?? 5 * 60 * 1000);
const LIVE_STREAM_IDLE_TIMEOUT_MS = Number(process.env.LIVE_STREAM_IDLE_TIMEOUT_MS ?? 10 * 60 * 1000);
const LIVE_STREAM_MAX_DURATION_MS = Number(process.env.LIVE_STREAM_MAX_DURATION_MS ?? 2 * 60 * 60 * 1000);
const LIVE_MAX_STREAMS = Math.max(1, Number(process.env.LIVE_MAX_STREAMS ?? 6));

function activeLiveStreams(): number {
    let n = 0;
    for (const session of liveSessions.values()) n += session.activeStreams;
    return n;
}

function clearLiveTimer(session: LiveSession) {
    if (session.cleanupTimer) clearTimeout(session.cleanupTimer);
    session.cleanupTimer = undefined;
}

function destroyLiveSession(session: LiveSession) {
    if (liveSessions.get(session.id) === session) liveSessions.delete(session.id);
    clearLiveTimer(session);
    rmrfSafe(session.dir);
}

function scheduleLiveCleanup(session: LiveSession, delay = LIVE_IDLE_CLEANUP_MS) {
    clearLiveTimer(session);
    session.cleanupTimer = setTimeout(() => {
        if (session.activeStreams > 0) return;
        destroyLiveSession(session);
    }, delay);
    session.cleanupTimer.unref?.();
}

function registerLiveSession(args: { id: string; file: string; dir: string; ext: string; filename: string; size: number }): LiveSession {
    const previous = liveSessions.get(args.id);
    if (previous) destroyLiveSession(previous);
    const session: LiveSession = {
        ...args,
        expiresAt: Date.now() + LIVE_SESSION_TTL_MS,
        activeStreams: 0,
        uploadDone: false
    };
    liveSessions.set(args.id, session);
    // Backstop cleanup independent of upload completion. A stalled object-store
    // upload must not pin the staged directory until process exit; normal upload
    // completion still schedules the much shorter post-publication grace period.
    scheduleLiveCleanup(session, Math.max(1_000, session.expiresAt - Date.now() + 5_000));
    return session;
}

function finishLiveArtifact(session: LiveSession) {
    session.uploadDone = true;
    if (session.activeStreams === 0) scheduleLiveCleanup(session);
}

function releaseLiveStream(session: LiveSession) {
    session.activeStreams = Math.max(0, session.activeStreams - 1);
    if (session.uploadDone || Date.now() >= session.expiresAt) scheduleLiveCleanup(session, 1000);
    else if (session.ephemeral) {
        // No upload completion will ever re-schedule cleanup for a preview
        // session, and starting this stream cleared the TTL timer — re-arm it
        // so the artifact still dies at session expiry even after serving
        // earlier Range requests.
        scheduleLiveCleanup(session, Math.max(1_000, session.expiresAt - Date.now() + 5_000));
    }
}

const LIVE_MIME: Record<string, string> = {
    flac: 'audio/flac', mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'audio/mp4',
    webm: 'audio/webm', opus: 'audio/ogg', ogg: 'audio/ogg', wav: 'audio/wav'
};

function liveCorsHeaders(): Record<string, string> {
    return {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
        'Access-Control-Allow-Headers': 'Range',
        'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Content-Disposition',
        'Cache-Control': 'no-store'
    };
}

function sendLiveJson(res: http.ServerResponse, status: number, body: Record<string, any>) {
    res.writeHead(status, { ...liveCorsHeaders(), 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
}

async function handleLiveRequest(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<void> {
    if (req.method === 'OPTIONS') {
        res.writeHead(204, liveCorsHeaders());
        res.end();
        return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendLiveJson(res, 405, { ok: false, error: 'method not allowed' });
        return;
    }
    const id = decodeURIComponent(url.pathname.split('/')[2] ?? '');
    if (!liveDownloadsEnabled() || !validLiveToken(id, url.searchParams.get('token') ?? '')) {
        sendLiveJson(res, 403, { ok: false, error: 'invalid live download token' });
        return;
    }
    const session = liveSessions.get(id);
    if (!session || Date.now() >= session.expiresAt || !fs.existsSync(session.file)) {
        // An expired unread session must not leave its staged directory behind.
        // Active streams are never killed just because new handoffs expired;
        // their release path performs the cleanup instead.
        if (session && session.activeStreams === 0) destroyLiveSession(session);
        const j = await jobGet(id).catch(() => null);
        // Browser download managers retry the ORIGINAL worker URL after a
        // network drop. The staged lane may already have been cleaned once R2
        // publication finished; instead of condemning that retry with 410,
        // redirect it to the durable published object. Range is re-sent across
        // the redirect by the browser, so an interrupted download can resume.
        if (j?.stage === 'done') {
            const objectKey = j.resultJson && typeof j.resultJson === 'object' ? String((j.resultJson as any).objectKey ?? '') : '';
            const published = objectKey && j.resultName
                ? presignGet(objectKey, String(j.resultName), 6 * 3600)
                : typeof j.resultUrl === 'string' ? j.resultUrl : '';
            if (published) {
                res.writeHead(302, { ...liveCorsHeaders(), Location: published, 'X-Live-Artifact': 'published-fallback' });
                res.end();
                return;
            }
        }
        const terminal = j?.stage === 'done' || j?.stage === 'error';
        sendLiveJson(res, terminal ? 410 : 202, {
            ok: false,
            error: terminal ? 'live artifact expired — use the published artifact' : 'live artifact is not ready yet'
        });
        return;
    }

    if (activeLiveStreams() >= LIVE_MAX_STREAMS) {
        sendLiveJson(res, 429, { ok: false, error: 'too many live artifact streams — use the published artifact when ready' });
        return;
    }

    const total = session.size;
    let start = 0;
    let end = total - 1;
    let status = 200;
    const range = typeof req.headers.range === 'string' ? req.headers.range : '';
    if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
        if (!m || (!m[1] && !m[2])) {
            res.writeHead(416, { ...liveCorsHeaders(), 'Content-Range': `bytes */${total}` });
            res.end();
            return;
        }
        if (!m[1]) {
            const suffix = Number(m[2]);
            start = Math.max(0, total - suffix);
            end = total - 1;
        } else {
            start = Number(m[1]);
            end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
        }
        if (!Number.isFinite(start) || !Number.isFinite(end) || start >= total || end < start) {
            res.writeHead(416, { ...liveCorsHeaders(), 'Content-Range': `bytes */${total}` });
            res.end();
            return;
        }
        status = 206;
    }

    const headers: Record<string, string | number> = {
        ...liveCorsHeaders(),
        'Content-Type': LIVE_MIME[session.ext] ?? 'application/octet-stream',
        'Content-Disposition': contentDispositionAttachment(session.filename),
        'Content-Length': end - start + 1,
        'Accept-Ranges': 'bytes',
        'X-Live-Artifact': 'worker'
    };
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${total}`;
    if (req.method === 'HEAD') {
        res.writeHead(status, headers);
        res.end();
        return;
    }

    session.activeStreams++;
    clearLiveTimer(session);
    let released = false;
    const startedAt = Date.now();
    let lastProgressAt = startedAt;
    const noteProgress = () => {
        lastProgressAt = Date.now();
    };
    const watchdog = setInterval(() => {
        const now = Date.now();
        if (now - lastProgressAt >= LIVE_STREAM_IDLE_TIMEOUT_MS || now - startedAt >= LIVE_STREAM_MAX_DURATION_MS) {
            res.destroy(new Error('live stream timeout'));
        }
    }, Math.min(30_000, Math.max(1_000, Math.floor(LIVE_STREAM_IDLE_TIMEOUT_MS / 3))));
    watchdog.unref?.();
    const release = () => {
        if (released) return;
        released = true;
        clearInterval(watchdog);
        releaseLiveStream(session);
    };
    res.on('close', release);
    res.on('drain', noteProgress);
    const body = fs.createReadStream(session.file, { start, end, highWaterMark: 1 << 20 });
    body.on('data', noteProgress);
    body.on('error', () => res.destroy());
    res.writeHead(status, headers);
    pipeline(body, res, () => {});
}

async function uploadArtifact(args: {
    id: string;
    file: string;
    ext: string;
    filename: string;
    cacheKey: string;
    extra?: Record<string, any>;
}): Promise<Record<string, any>> {
    const size = fs.statSync(args.file).size;
    if (!size) throw new Error('produced artifact is empty');
    if (cacheEnabled()) {
        const key = objectKey(args.cacheKey, args.ext);
        setProgress(args.id, { stage: 'uploading', label: 'Uploading artifact', sent: 0, total: size });
        let maxUploaded = 0;
        let verifying = false;
        const uploaded = await cachePutFile(key, args.file, size, (bytes, total) => {
            maxUploaded = Math.max(maxUploaded, bytes);
            // The disk-side counter reaches 100% before R2 has acknowledged the
            // object — after that point the remaining work is verification +
            // cache accounting, not upload. Say so instead of looking frozen.
            if (maxUploaded >= total && !verifying) {
                verifying = true;
                setProgress(args.id, { stage: 'uploading', label: 'Verifying artifact', sent: total, total });
            } else if (!verifying) {
                setProgress(args.id, { stage: 'uploading', sent: maxUploaded, total });
            }
        });
        return {
            sent: size,
            total: size,
            resultUrl: presignGet(key, args.filename, 6 * 3600),
            resultExt: args.ext,
            resultName: args.filename,
            resultJson: {
                objectKey: key,
                size: uploaded.size,
                sha256: uploaded.sha256,
                etag: uploaded.etag,
                ...args.extra
            }
        };
    }

    // Development fallback only. Redis inline values are deliberately capped;
    // production must configure R2 rather than pushing media through the broker.
    if (process.env.NODE_ENV === 'production' && process.env.ALLOW_INLINE_RESULTS !== '1') {
        throw new Error('R2 artifact storage is required in production queue mode');
    }
    if (size > INLINE_RESULT_MAX) throw new Error('R2 bucket not configured — cannot deliver >8MB result');
    const buf = fs.readFileSync(args.file);
    return {
        sent: size,
        total: size,
        resultB64: buf.toString('base64'),
        resultExt: args.ext,
        resultName: args.filename,
        resultJson: { size, inline: true, ...args.extra }
    };
}

// Ephemeral preview completion. Preview artifacts are deliberately NEVER
// written to the R2 cache nor registered in `cache:index`:
//   - a preview is a per-request degraded artifact (entitlement/transient
//     fallback), so reuse is wrong by design — and the old per-job key shape
//     (`…/preview/job-<id>.<ext>`) could never even be a cache hit for another
//     job, making those objects pure waste that polluted the durable artifact
//     store and the LRU byte accounting;
//   - delivery does not depend on the cache write: the waiting browser
//     receives the file through the live worker lane (the staged file, kept
//     for the session TTL), exactly the handoff it would have used anyway.
// After the live session expires the artifact is simply gone — repeat
// downloads re-produce (dedupe never captures terminal preview jobs).
// When no live lane exists in this deployment, small previews fall back to
// the same inline Redis delivery non-R2 artifacts already use.
async function previewArtifactResult(args: {
    id: string;
    file: string;
    ext: string;
    filename: string;
    liveSession: LiveSession | null;
    extra?: Record<string, any>;
}): Promise<Record<string, any>> {
    const size = fs.statSync(args.file).size;
    if (!size) throw new Error('produced artifact is empty');
    if (args.liveSession) {
        // Primary path: the live lane IS the artifact store for a preview.
        // `liveReady` must survive job completion (the completion patch below
        // carries it through) so late handoffs — resumer re-entry, the
        // done-race where production finished before the browser's next poll —
        // can still redirect onto the worker lane within the session TTL.
        return {
            sent: size,
            total: size,
            resultExt: args.ext,
            resultName: args.filename,
            liveReady: '1',
            liveExpiresAt: args.liveSession.expiresAt,
            resultJson: { size, ephemeral: true, ...args.extra }
        };
    }
    // No live lane in this deployment: the only non-R2 channel left is the
    // broker itself. Bounded-small previews fit the existing inline delivery
    // contract; anything larger is a configuration the operator must fix —
    // silently reintroducing the R2 write is NOT an acceptable fallback.
    if (process.env.NODE_ENV === 'production' && process.env.ALLOW_INLINE_RESULTS !== '1') {
        throw new Error('ephemeral preview delivery needs the live download lane (WORKER_PUBLIC_URL) or ALLOW_INLINE_RESULTS=1 — previews are never written to the R2 cache');
    }
    if (size > INLINE_RESULT_MAX) {
        throw new Error('preview artifact exceeds the inline delivery cap — enable the live download lane (WORKER_PUBLIC_URL) for ephemeral preview delivery');
    }
    const buf = fs.readFileSync(args.file);
    return {
        sent: size,
        total: size,
        resultB64: buf.toString('base64'),
        resultExt: args.ext,
        resultName: args.filename,
        resultJson: { size, inline: true, ephemeral: true, ...args.extra }
    };
}

async function processTrack(id: string, spec: DownloadSpec, signal: AbortSignal): Promise<Record<string, any>> {
    validateTrackSpec(spec);
    spec.jobId = id;
    await jobSet(id, { stage: 'resolving', label: `${spec.title} — ${spec.artist}` }).catch(() => {});
    const release = await pipelineSlots.acquire();
    let staged: Awaited<ReturnType<typeof stageToFile>> | null = null;
    try {
        staged = await stageToFile(spec, id, signal);
    } finally {
        release();
    }
    let liveSession: LiveSession | null = null;
    try {
        if (!fs.existsSync(staged.file) || fs.statSync(staged.file).size !== staged.size || staged.size <= 0) {
            throw new Error('produced track artifact failed size validation');
        }

        // Explicit provider previews are legitimate degraded artifacts. Hidden
        // short files are still rejected — only a resolver that proved and
        // labeled the provider-owned preview may take this path.
        const gotDuration = await probeFileDuration(staged.file);
        if (gotDuration <= 0) throw new Error('produced track artifact is not a valid/audio-parseable media file');
        if (!staged.isPreview && spec.duration && gotDuration < spec.duration * 0.6) {
            throw new Error(`${spec.source} only served a ${Math.round(gotDuration)}s clip of a ${spec.duration}s track — refusing to deliver`);
        }

        const filename = artifactFilename(spec.filename, staged.ext, staged.isPreview);
        if (liveDownloadsEnabled()) {
            liveSession = registerLiveSession({ id, file: staged.file, dir: staged.dir, ext: staged.ext, filename, size: staged.size });
            liveSession.ephemeral = !!staged.isPreview;
            await jobSet(id, { liveReady: '1', liveExpiresAt: liveSession.expiresAt }).catch(() => {});
        }
        try {
            if (staged.isPreview) {
                return await previewArtifactResult({
                    id,
                    file: staged.file,
                    ext: staged.ext,
                    filename,
                    liveSession,
                    extra: {
                        kind: 'track',
                        source: spec.source,
                        trackId: spec.id,
                        servedBy: staged.servedBy,
                        isPreview: true,
                        previewDuration: Math.round(gotDuration * 10) / 10
                    }
                });
            }
            return await uploadArtifact({
                id,
                file: staged.file,
                ext: staged.ext,
                filename,
                cacheKey: cacheKeyFor(spec),
                extra: {
                    kind: 'track',
                    source: spec.source,
                    trackId: spec.id,
                    servedBy: staged.servedBy,
                    isPreview: false
                }
            });
        } finally {
            if (liveSession) {
                if (staged.isPreview) {
                    // Previews have no R2 publication to race: the staged file
                    // is the ONLY copy of the artifact, so it must survive for
                    // the whole live-session TTL rather than the short
                    // post-upload grace full tracks use. Range-resume downloads
                    // open several sequential connections, so the file must
                    // also persist BETWEEN streams, not just during them.
                    scheduleLiveCleanup(liveSession, Math.max(1_000, liveSession.expiresAt - Date.now() + 5_000));
                } else {
                    finishLiveArtifact(liveSession);
                }
            }
        }
    } finally {
        // A registered live session owns the staged directory until the direct
        // browser stream and/or grace period finishes. Non-live jobs keep the
        // original immediate cleanup behavior.
        if (!liveSession) rmrfSafe(staged.dir);
    }
}

async function processZip(id: string, spec: AlbumZipSpec, isCancelled: () => boolean): Promise<Record<string, any>> {
    validateZipSpec(spec);
    const produced = await produceAlbumZipFile(spec, id, isCancelled);
    try {
        const zipName = spec.zipName.toLowerCase().endsWith('.zip') ? spec.zipName : `${spec.zipName}.zip`;
        return await uploadArtifact({
            id,
            file: produced.file,
            ext: 'zip',
            filename: zipName,
            cacheKey: produced.previewCount ? `${previewZipCacheKeyFor(spec)}/job-${id}` : zipCacheKeyFor(spec),
            extra: { kind: 'zip', source: spec.source, albumId: spec.albumId, trackCount: produced.trackCount, failedCount: produced.failedCount, previewCount: produced.previewCount, containsPreviews: produced.previewCount > 0 }
        });
    } finally {
        rmrfSafe(produced.dir);
    }
}

async function processClaim(claim: NonNullable<Awaited<ReturnType<typeof dequeueJob>>>): Promise<void> {
    const { id, payload, kind, attempt, token } = claim;
    await syncSharedConfig(false).catch(() => {});
    metrics.claimed++;
    metrics.lastJobAt = Date.now();
    const short = id.slice(0, 8);
    const ac = new AbortController();
    let sawCancel = false;
    const cancelPoll = setInterval(() => {
        jobGet(id)
            .then((j) => {
                if (cancelRequested(j)) {
                    sawCancel = true;
                    ac.abort();
                }
            })
            .catch(() => {});
    }, Math.max(1_000, Number(process.env.WORKER_CANCEL_POLL_MS ?? 5_000) || 5_000));
    const hb = setInterval(() => {
        touchInflight(id, WORKER_ID, LEASE_MS, token).then((ok) => {
            // If the lease was lost, another worker may legitimately own the job
            // now. Abort local work instead of racing a duplicate terminal write.
            if (!ok) ac.abort();
        }).catch(() => {});
    }, Math.max(10_000, Math.floor(LEASE_MS / 4)));

    try {
        console.log(`[worker] ${short} ${kind} attempt=${attempt} ${payload?.source ?? ''} ${payload?.title ?? payload?.zipName ?? ''}`);
        const result = kind === 'zip'
            ? await processZip(id, payload, () => sawCancel)
            : await processTrack(id, payload as DownloadSpec, ac.signal);
        if (sawCancel || ac.signal.aborted) throw new Error('cancelled');
        // Spread order matters: ephemeral preview results carry liveReady: '1'
        // deliberately (the worker lane is their only artifact store, so late
        // handoffs must keep redirecting within the session TTL). Full-track
        // and zip results never carry liveReady and get the historical '0' —
        // the published R2 artifact takes over delivery for them.
        const terminalWritten = await finishJob(id, true, { liveReady: '0', ...result }, token);
        if (!terminalWritten) {
            console.log(`[worker] ${short} terminal ownership lost — completion side effects skipped`);
            return;
        }
        if (kind !== 'zip') {
            // Global recent-downloads feed — recorded once per produced track at
            // the authoritative completion point, covering live-handoff jobs the
            // web redirect never sees. Fire-and-forget: a display list must never
            // block or fail the job pipeline.
            void (async () => {
                try {
                    const j = await jobGet(id);
                    if (j) await recordGlobalFromJob(j);
                } catch {}
            })();
        }
        // Download-ready push doorbell. Fire-and-forget: web-push must never
        // block or fail the job pipeline, and delivery is optional by design —
        // the artifact is durable in R2 regardless.
        void (async () => {
            try {
                // Keep VAPID private material confined to the web service. The
                // worker only relays a completion signal through the already
                // authenticated fleet control plane; the web service verifies
                // terminal job state before fanning anything out.
                const { relayJobCompletionPush } = await import('../lib/fleet-config');
                const trackName = [payload?.title, payload?.artist].filter(Boolean).join(' — ') || payload?.zipName || 'Your download';
                await relayJobCompletionPush(id, 'Download ready', `${trackName} is ready — tap to download it.`);
            } catch {}
        })();
        metrics.completed++;
        metrics.bytesProduced += Number(result.sent ?? 0);
        console.log(`[worker] ${short} done (${result.sent ?? 0}B)`);
    } catch (e: any) {
        const msg = String(e?.message ?? e).slice(0, 500);
        const cancelled = sawCancel || /cancelled/i.test(msg);
        const errorKind = classifyDlError(e);
        if (cancelled) {
            metrics.cancelled++;
            await finishJob(id, false, { error: 'cancelled', errorKind: 'cancelled' }, token);
            console.log(`[worker] ${short} cancelled`);
        } else if (errorKind === 'capacity') {
            const delay = Math.max(1000, Number((e as any)?.retryAfterMs ?? 5000) || 5000);
            const retryWake = setTimeout(signalWake, Math.min(delay + 250, 60_000));
            retryWake.unref?.();
            const deferred = await deferJobForCapacity(id, msg, delay, token).catch(() => 'lost' as const);
            if (deferred === 'deferred') {
                metrics.capacityDeferred++;
                console.log(`[worker] ${short} waiting for account/wrapper capacity in ${delay}ms`);
            } else if (deferred === 'terminal') {
                metrics.failed++;
                metrics.lastError = publicErrorMessage(msg) ?? '';
                console.log(`[worker] ${short} failed: waited too long for account/wrapper capacity`);
            } else {
                console.log(`[worker] ${short} lease lost while deferring for capacity`);
            }
        } else if (attempt < MAX_ATTEMPTS && retriableFailure(e)) {
            metrics.retried++;
            const backoff = Math.min(90_000, 2000 * 2 ** Math.max(0, attempt - 1));
            const retryWake = setTimeout(signalWake, Math.min(backoff + 250, 60_000));
            retryWake.unref?.();
            await retryJob(id, msg, backoff, token).catch(async () => {
                await finishJob(id, false, { error: msg, errorKind }, token);
            });
            console.log(`[worker] ${short} retrying in ${backoff}ms: ${msg.slice(0, 160)}`);
        } else {
            metrics.failed++;
            metrics.lastError = publicErrorMessage(msg) ?? '';
            await finishJob(id, false, { error: msg, errorKind }, token);
            console.log(`[worker] ${short} failed (${errorKind}): ${msg.slice(0, 200)}`);
        }
    } finally {
        clearInterval(cancelPoll);
        clearInterval(hb);
    }
}

const REGISTRY_STALE_MS = Math.max(90_000, Number(process.env.WORKER_REGISTRY_HEARTBEAT_MS ?? 45_000) * 2.5 || 112_500);
const REGISTRY_CLEANUP_LUA = `
local now = tonumber(ARGV[1])
local staleMs = tonumber(ARGV[2])
local removed = 0
for _, id in ipairs(redis.call('HKEYS', KEYS[1])) do
  local raw = redis.call('HGET', KEYS[1], id)
  local at = 0
  if raw then
    local ok, decoded = pcall(cjson.decode, raw)
    if ok and decoded and decoded.at then at = tonumber(decoded.at) or 0 end
  end
  if at <= 0 or now - at > staleMs then
    redis.call('HDEL', KEYS[1], id)
    removed = removed + 1
  end
end
return removed
`;
let lastRegistryCleanup = 0;

async function workerRegistryHeartbeat() {
    await cmd('HSET', 'workers', WORKER_ID, JSON.stringify({
        id: WORKER_ID,
        host: os.hostname(),
        pid: process.pid,
        caps: CAPS,
        active,
        concurrency: CONCURRENCY,
        uptime: Math.floor(process.uptime()),
        metrics,
        // The live-artifact fast lane serves bytes straight from the producing
        // worker. Fleets have many workers, so each one advertises its own
        // public base URL here and the web routes each job's handoff to the
        // worker that actually holds the file.
        publicUrl: (process.env.WORKER_SELF_URL ?? process.env.WORKER_PUBLIC_URL ?? '').trim().replace(/\/+$/, '') || undefined,
        at: Date.now()
    })).catch(() => {});
    if (Date.now() - lastRegistryCleanup > 5 * 60_000) {
        lastRegistryCleanup = Date.now();
        const removed = await cmd('EVAL', REGISTRY_CLEANUP_LUA, 1, 'workers', Date.now(), REGISTRY_STALE_MS).catch(() => 0);
        if (Number(removed) > 0) console.log(`[worker] registry cleanup removed ${Number(removed)} stale entr${Number(removed) === 1 ? 'y' : 'ies'}`);
    }
}

// Render free tier only offers web services — the worker must bind a port or
// the platform kills it after the port-scan timeout. The listener doubles as
// liveness/readiness/metrics for operators and external pingers.
const PORT = Number(process.env.PORT ?? 3101);
function bearerAuthorized(header: string | undefined, expected: string): boolean {
    const got = /^Bearer\s+(.+)$/i.exec(header ?? '')?.[1]?.trim() ?? '';
    if (!expected || !got) return false;
    return crypto.timingSafeEqual(
        crypto.createHash('sha256').update(got).digest(),
        crypto.createHash('sha256').update(expected).digest()
    );
}
let readyRedisProbe: { at: number; ok: boolean } | null = null;
const READY_REDIS_PROBE_TTL_MS = Math.max(60_000, Number(process.env.READY_REDIS_PROBE_TTL_MS ?? 5 * 60_000) || 5 * 60_000);
async function readyRedisReachable(): Promise<boolean> {
    if (readyRedisProbe && Date.now() - readyRedisProbe.at < READY_REDIS_PROBE_TTL_MS) return readyRedisProbe.ok;
    try {
        // PING can remain answered after an Upstash counted-request budget is
        // exhausted; this normally-absent key proves counted reads still work.
        await cmd('GET', 'ready:probe');
        readyRedisProbe = { at: Date.now(), ok: true };
    } catch {
        readyRedisProbe = { at: Date.now(), ok: false };
    }
    return readyRedisProbe.ok;
}

const server = http.createServer(async (req, res) => {
    try {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (url.pathname.startsWith('/live/')) {
            await handleLiveRequest(req, res, url);
            return;
        }
        if (url.pathname === '/wake') {
            const expected = effectiveWorkerSecret() ?? '';
            if (req.method !== 'POST') {
                res.writeHead(405, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
                res.end(JSON.stringify({ ok: false, error: 'POST required' }));
                return;
            }
            if (!expected || !bearerAuthorized(req.headers.authorization, expected)) {
                res.writeHead(expected ? 401 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
                res.end(JSON.stringify({ ok: false, error: expected ? 'unauthorized' : 'worker wake secret is not configured' }));
                return;
            }
            signalWake();
            void syncSharedConfig(false).catch(() => {});
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ ok: true }));
            return;
        }
        if (url.pathname === '/metrics') {
            const expected = (process.env.METRICS_TOKEN ?? '').trim();
            const authorized = bearerAuthorized(req.headers.authorization, expected);
            if (!expected || !authorized) {
                res.writeHead(expected ? 401 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
                res.end(JSON.stringify({ ok: false, error: expected ? 'unauthorized' : 'metrics token is not configured' }));
                return;
            }
            const [depths, counters] = await Promise.all([queueDepths().catch(() => ({})), jobCounters().catch(() => ({}))]);
            res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ ok: true, worker: WORKER_ID, caps: CAPS, active, concurrency: CONCURRENCY, live: { sessions: liveSessions.size, streams: activeLiveStreams(), maxStreams: LIVE_MAX_STREAMS }, up: Math.floor(process.uptime()), metrics, queue: depths, counters }));
            return;
        }
        if (url.pathname === '/ready') {
            const artifactsOk = cacheEnabled() || process.env.NODE_ENV !== 'production' || process.env.ALLOW_INLINE_RESULTS === '1';
            const redisOk = await readyRedisReachable();
            const ok = queueEnabled() && QUEUES.length > 0 && artifactsOk && redisOk && !stopping;
            res.writeHead(ok ? 200 : 503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ ok, queueEnabled: queueEnabled(), queues: QUEUES, redis: redisOk, redisCheckedAt: readyRedisProbe?.at, redisPool: upstashPoolStatus(), cache: cacheEnabled() ? 'r2' : 'inline-dev', artifactsOk }));
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, worker: WORKER_ID, caps: CAPS, active, up: Math.floor(process.uptime()) }));
    } catch (e: any) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e?.message ?? 'worker health error' }));
    }
});

async function main() {
    if (!queueEnabled()) {
        console.error('UPSTASH_REDIS_URL/UPSTASH_REDIS_TOKEN (or a standby/indexed Upstash pool) not set — worker cannot start');
        process.exit(1);
    }
    if (!QUEUES.length) {
        console.error(`WORKER_CAPS=${CAPS.join(',')} does not include generic or apple`);
        process.exit(1);
    }
    server.listen(PORT, () => console.log(`[worker] health on :${PORT}`));
    // Pull provider sessions written by the web process's connect flows — the
    // two disks don't share storage, Redis is the bridge. Afterwards one tiny
    // version-key read detects config generations instead of polling every
    // credential and settings key on a fixed timer.
    await syncSharedConfig(true).catch(() => {});
    setInterval(() => {
        void syncSharedConfig(false).catch(() => {});
    }, CONFIG_SYNC_INTERVAL_MS).unref();
    await workerRegistryHeartbeat();
    setInterval(workerRegistryHeartbeat, REGISTRY_HEARTBEAT_MS).unref();
    console.log(`[worker] up — id=${WORKER_ID} caps=${CAPS.join('+')} queues=${QUEUES.join('+')} concurrency=${CONCURRENCY} cache=${cacheEnabled() ? 'r2' : 'inline-dev'}`);

    let idle = 0;
    let errorStreak = 0;
    while (!stopping) {
        try {
            if (active >= CONCURRENCY) {
                await sleep(150);
                continue;
            }
            const capOverrides: Record<string, number> = {};
            const [appleCap, genericCap] = await Promise.all([
                QUEUES.includes(QUEUE_APPLE) ? appleLaneInflightCap().catch(() => null) : Promise.resolve(null),
                QUEUES.includes(QUEUE_GENERIC) ? genericLaneInflightCap().catch(() => null) : Promise.resolve(null)
            ]);
            if (appleCap) capOverrides[QUEUE_APPLE] = appleCap;
            if (genericCap) capOverrides[QUEUE_GENERIC] = genericCap;
            const claim = await dequeueJob(QUEUES, WORKER_ID, LEASE_MS, capOverrides);
            errorStreak = 0;
            if (!claim) {
                idle++;
                await waitForWake(Math.min(POLL_MS * Math.ceil(idle / 4), IDLE_POLL_MAX_MS));
                continue;
            }
            idle = 0;
            active++;
            void processClaim(claim).finally(() => active--);
        } catch (e: any) {
            errorStreak++;
            metrics.lastError = publicErrorMessage(String(e?.message ?? e)) ?? '';
            console.log(`[worker] poll error: ${metrics.lastError}${e?.cause?.code ? ` cause=${e.cause.code}` : ''}`);
            await waitForWake(Math.min(5_000 * errorStreak, 60_000));
        }
    }

    const drainDeadline = Date.now() + 30_000;
    while (active && Date.now() < drainDeadline) await sleep(250);
    await cmd('HDEL', 'workers', WORKER_ID).catch(() => 0);
    server.close();
    console.log(`[worker] stopped — active=${active}`);
    process.exit(active ? 1 : 0);
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
        if (!stopping) console.log(`[worker] ${sig} received — draining`);
        stopping = true;
        signalWake();
    });
}

main().catch((e) => {
    console.error(`[worker] fatal: ${e?.message ?? e}`);
    process.exit(1);
});
