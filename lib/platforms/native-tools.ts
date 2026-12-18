import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { annotateToken, pickToken } from '@/lib/token-pool';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import os from 'os';
import ffmpegPath from 'ffmpeg-static';
import { amazonSegmentRanges } from '@/lib/amazon-ranges';
import { scanFileDecode } from '@/lib/audio-decode-validation';
import { probeAudioStreamInfo, appleQualityLabel, type AudioStreamInfo } from '@/lib/audio-quality';
import { tryAcquireWrapperLease, type WrapperLease } from '@/lib/apple-wrapper-registry';
import { fetchWrapperJson, openWrapperProxy, type AppleWrapperEndpoint, type WrapperProxyHandle } from '@/lib/apple-wrapper-client';
import { AccountCapacityError, accountCapacityPollMs } from '@/lib/account-scheduler';
import { applySpotiripClientOverride } from '@/lib/spotirip-client-meta';
import { DownloadError } from '@/lib/platforms/types';

export type NativeResult = { file: string; size: number; format: string; media?: AudioStreamInfo };

const TIMEOUT_MS = 600000; // 10 min — slow downloads and transient network recovery
const AMDL_MAX_MEMORY_LIMIT_MB = Math.max(1, Number(process.env.AMDL_MAX_MEMORY_LIMIT_MB ?? 1) || 1);

function sanitizeToolLog(s: string): string {
    return s
        .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer <redacted>')
        .replace(/(media-user-token|access_token|refresh_token|id_token|client_secret|password|authorization)["'\s:=]+[^,\s}\]"']+/gi, '$1=<redacted>')
        .replace(/(https?:\/\/[^\s?)]+)\?[^\s)]+/gi, '$1?<redacted>')
        .replace(/\b[A-Za-z0-9_-]{48,}\b/g, '<redacted>')
        .slice(-300);
}

export function credFilePath(kind: string, key: string): string {
    const dir = path.join(process.cwd(), 'data');
    fs.mkdirSync(dir, { recursive: true });
    const hash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 12);
    return path.join(dir, `${kind}-${hash}.json`);
}

// Spawn a process, capture stdout (last line = JSON result) and stderr (for errors)
export function runNativeTool(cmd: string, args: string[], env: Record<string, string> = {}, timeoutMs = TIMEOUT_MS): Promise<string> {
    return new Promise((resolve, reject) => {
        const proc = spawn(cmd, args, { env: { ...process.env, ...env }, windowsHide: true });
        let out = '';
        let err = '';
        const kill = setTimeout(() => {
            proc.kill('SIGKILL');
            reject(new Error(`${path.basename(cmd)} timed out after ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);
        proc.stdout.on('data', (d) => (out += d.toString()));
        proc.stderr.on('data', (d) => (err += d.toString()));
        proc.on('error', (e) => {
            clearTimeout(kill);
            reject(new Error(`${path.basename(cmd)} failed to start: ${e.message}`));
        });
        proc.on('close', (code) => {
            clearTimeout(kill);
            if (code === 0) {
                // last non-empty line should be JSON
                const lines = out.trim().split(/\r?\n/).filter(Boolean);
                resolve(lines[lines.length - 1] ?? out.trim());
            } else {
                reject(new Error((err.trim() || out.trim() || `exit code ${code}`).slice(-1400)));
            }
        });
    });
}

// amdl prints progress lines + a trailing JSON array — last-line truncation
// loses the real failure reason, so it gets full-output capture.
export function runNativeToolFull(
    cmd: string,
    args: string[],
    env: Record<string, string> = {},
    timeoutMs = TIMEOUT_MS,
    childRef?: { p?: any }
): Promise<{ out: string; err: string; code: number | null }> {
    return new Promise((resolve, reject) => {
        const proc = spawn(cmd, args, { env: { ...process.env, ...env }, windowsHide: true });
        if (childRef) childRef.p = proc;
        let out = '';
        let err = '';
        let timedOut = false;
        const kill = setTimeout(() => {
            timedOut = true;
            proc.kill('SIGKILL');
        }, timeoutMs);
        // Long amdl runs can emit one progress line per fragment. Keep enough
        // trailing output for the JSON result/error, but never let a chatty
        // child grow the worker heap without bound.
        const capLog = (cur: string, d: any) => (cur + d.toString()).slice(-262144);
        proc.stdout.on('data', (d) => (out = capLog(out, d)));
        proc.stderr.on('data', (d) => (err = capLog(err, d)));
        proc.on('error', (e) => {
            clearTimeout(kill);
            reject(new Error(`${path.basename(cmd)} failed to start: ${e.message}`));
        });
        proc.on('close', (code) => {
            clearTimeout(kill);
            if (timedOut) err = `${err}\n${path.basename(cmd)} timed out after ${Math.round(timeoutMs / 1000)}s`.trim();
            resolve({ out, err, code });
        });
    });
}

export function parseNativeResult(line: string): NativeResult {
    let obj: any;
    try {
        obj = JSON.parse(line);
    } catch {
        throw new Error(`tool returned non-JSON output: ${line.slice(0, 200)}`);
    }
    if (obj.error) throw new Error(obj.error);
    if (!obj.file || !obj.size) throw new Error('tool produced no file');
    return obj as NativeResult;
}

export function tmpOutPath(prefix: string, ext: string): string {
    return path.join(os.tmpdir(), `${prefix}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`);
}

// True when real-audio downloads are possible: a stored OAuth session exists
// (written by Settings → Connect Spotify / tools/spotify-login.py).
export function hasSpotifyNativeCreds(): boolean {
    return spotifyCredFile() !== null;
}

// Most recent stored credentials file: our data/ dir, then zotify's default location
function spotifyCredFile(): string | null {
    materializeSessions();
    const dirs = [path.join(process.cwd(), 'data'), path.join(process.env.APPDATA ?? '', 'Zotify')];
    const found: string[] = [];
    for (const dir of dirs) {
        try {
            for (const f of fs.readdirSync(dir)) {
                const full = path.join(dir, f);
                if (f === 'credentials.json' || /^spotify-(?!oauth-|pkce-).*\.json$/.test(f)) found.push(full);
            }
        } catch {}
    }
    return found.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0] ?? null;
}

// ---------------------------------------------------------------------------
// SpotiRip (PlayPlay) lane — mcbabel/SpotiRip-Lossless, provisioned into bin/.
// Spotify's newer PlayPlay DRM is the license scheme migrated accounts are
// actually served through, so this lane is tried before the legacy librespot
// daemon whose audio-key requests migrated accounts now refuse (code 1).
// Deliberately named without a `spotify-` prefix: the librespot session scan
// would otherwise match the file and the daemon would crash parsing it.
const SPOTIRIP_CREDS_NAME = 'playplay-creds.json';
const SPOTIRIP_TIMEOUT_MS = Math.max(30_000, Number(process.env.SPOTIRIP_TIMEOUT_MS ?? 150_000) || 150_000);

export function spotiripBin(): string | null {
    if (process.env.SPOTIRIP === '0' || process.env.SPOTIRIP_DISABLED) return null;
    const envBin = process.env.SPOTIRIP_BIN?.trim();
    if (envBin) return fs.existsSync(envBin) ? envBin : null;
    const name = process.platform === 'win32' ? 'spotirip-lossless.exe' : 'spotirip-lossless';
    for (const p of [path.join(process.cwd(), 'bin', name), path.join('/app/bin', name)]) {
        if (fs.existsSync(p)) return p;
    }
    return null;
}

// The release binary hard-requires glibc 2.38+ symbols; hosts with older
// glibc (Render native = Ubuntu 22.04/2.35) cannot exec it directly. When
// provisioning detected that, it installed a pinned glibc runtime into
// bin/spotirip-rt/ with a READY marker — the binary must then be invoked
// through the bundled loader. Loader + libc versions are a matched pair from
// the same deb; mixing system loader with newer libc would crash.
function spotiripInvocation(bin: string): { cmd: string; preArgs: string[] } {
    if (process.platform === 'linux') {
        for (const base of [path.join(process.cwd(), 'bin'), '/app/bin']) {
            const rt = path.join(base, 'spotirip-rt');
            const libdir = path.join(rt, 'usr', 'lib', 'x86_64-linux-gnu');
            const loader = path.join(libdir, 'ld-linux-x86-64.so.2');
            if (fs.existsSync(path.join(rt, 'READY')) && fs.existsSync(loader)) {
                return { cmd: loader, preArgs: ['--library-path', libdir, bin] };
            }
        }
    }
    return { cmd: bin, preArgs: [] };
}

// The tool's credential file is go-librespot's stored-credentials shape
// ({username, data:<b64>, device_id}) — `data` is the same reusable-credentials
// byte string the librespot-python session blob carries under `credentials`.
function deriveSpotiripCreds(sessionBlobJson: string): string | null {
    try {
        const blob = JSON.parse(sessionBlobJson);
        const username = typeof blob?.username === 'string' ? blob.username : '';
        const creds = typeof blob?.credentials === 'string' ? blob.credentials : '';
        if (!username || !creds) return null;
        const deviceId = crypto.createHash('sha256').update(`spotirip:${username}`).digest('hex').slice(0, 40);
        return JSON.stringify({ username, data: creds, device_id: deviceId });
    } catch {
        return null;
    }
}

// PlayPlay credentials file — explicit import (data/playplay-creds.json written
// by hydration from session:spotify-playplay) wins; otherwise derive lazily
// from the newest librespot session blob so the already-connected account
// needs no second sign-in.
export function spotiripCredsFile(): string | null {
    materializeSessions();
    const p = path.join(process.cwd(), 'data', SPOTIRIP_CREDS_NAME);
    if (fs.existsSync(p)) return p;
    const blob = spotifyCredFile();
    if (!blob) return null;
    const derived = deriveSpotiripCreds(fs.readFileSync(blob, 'utf-8'));
    if (!derived) return null;
    try {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        const tmp = `${p}.tmp`;
        fs.writeFileSync(tmp, derived, { mode: 0o600 });
        fs.renameSync(tmp, p);
        return p;
    } catch {
        return null;
    }
}

export function spotiripUsable(): boolean {
    return spotiripBin() !== null && spotiripCredsFile() !== null;
}

export type SpotiripResult = { file: string; format: string; size: number; cleanup: () => void };

// PlayPlay scoped-token proxy: migrated accounts refuse the raw login5
// access token SpotiRip sends to spclient (bare 403 on playplay/v1/key)
// while a keymaster `streaming`-scoped token — minted by librespot on a live
// AP session — gets real 200 licenses. tools/spotify-km-token.py mints that
// token and tools/spotify-pp-proxy.py TLS-terminates *-spclient.spotify.com
// CONNECTs (local CA + *.spotify.com leaf) to swap the Authorization header.
// Verified 2026-12-18: rewrote auth → real 8.8MB OGG_VORBIS_320 with cover.
// Returns null when the scoped token cannot be minted — the plain run still
// covers accounts whose login5 token class is accepted.
async function playplayProxyEnv(): Promise<{ env: Record<string, string>; cleanup: () => void } | null> {
    const sessionBlob = spotifyCredFile();
    if (!sessionBlob) return null;
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ppproxy-'));
    const tokenFile = path.join(workDir, 'km.token');
    try {
        await runNativeTool(PY_BIN, [
            path.join(process.cwd(), 'tools', 'spotify-km-token.py'),
            '--creds', sessionBlob, '--out', tokenFile,
        ], PY_ENV, 90_000);
    } catch {
        fs.rmSync(workDir, { recursive: true, force: true });
        return null;
    }
    const certDir = path.join(process.cwd(), 'data', 'pp-proxy');
    const child = spawn(PY_BIN, [
        path.join(process.cwd(), 'tools', 'spotify-pp-proxy.py'),
        '--token-file', tokenFile, '--cert-dir', certDir,
    ], { env: { ...process.env, ...PY_ENV }, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const ready = await new Promise<{ port: number; ca: string; bundle: string } | null>((resolve) => {
        let buf = '';
        const done = (v: { port: number; ca: string; bundle: string } | null) => {
            clearTimeout(t);
            resolve(v);
        };
        const t = setTimeout(() => done(null), 30_000);
        child.stdout.on('data', (d) => {
            buf += d.toString();
            const line = buf.split(/\r?\n/)[0];
            if (line.startsWith('{')) {
                try {
                    done(JSON.parse(line));
                } catch {
                    done(null);
                }
            }
        });
        child.on('exit', () => done(null));
        child.on('error', () => done(null));
    });
    if (!ready) {
        child.kill('SIGKILL');
        fs.rmSync(workDir, { recursive: true, force: true });
        return null;
    }
    if (process.platform === 'win32') {
        // Go reads the Windows root store; CurrentUser\\Root needs no admin.
        // Idempotent — re-adding the same cert is a no-op.
        try {
            execFileSync('certutil', ['-user', '-addstore', 'Root', ready.ca], { stdio: 'ignore' });
        } catch {}
    }
    const proxy = `http://127.0.0.1:${ready.port}`;
    const cleanup = () => {
        try {
            child.kill('SIGKILL');
        } catch {}
        try {
            fs.rmSync(workDir, { recursive: true, force: true });
        } catch {}
    };
    // SSL_CERT_FILE is honored by Go on every OS since ~1.18 — but on Windows
    // the bundle contains only our CA (there are no /etc/ssl roots to merge),
    // which would break verification of every real server through the raw
    // tunnels. Windows trust is handled by the CurrentUser\Root install
    // above; only unix needs the merged bundle.
    const env: Record<string, string> = {
        HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy,
    };
    if (process.platform !== 'win32') {
        env.SSL_CERT_FILE = ready.bundle;
    }
    return { env, cleanup };
}

// One full-track download via the PlayPlay lane. Errors are prefixed so the
// caller can classify: spotify_rate_limited (transient, retry later),
// drm_license_refused (deterministic per-account refusal → honest preview),
// playplay_auth (session rejected — reconnect), anything else tool failure.
export async function downloadSpotifyViaSpotirip(trackId: string): Promise<SpotiripResult> {
    const bin = spotiripBin();
    if (!bin) throw new Error('spotirip_not_provisioned: bin/spotirip-lossless missing — run tools/provision-spotirip.mjs');
    const creds = spotiripCredsFile();
    if (!creds) throw new Error('no_credentials: no Spotify session available for the PlayPlay lane');
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spotirip-'));
    const cleanup = () => {
        try {
            fs.rmSync(outDir, { recursive: true, force: true });
        } catch {}
    };
    let ffmpegDir: string | null = null;
    try {
        ffmpegDir = path.dirname(ffmpegBin());
    } catch {}
    const env: Record<string, string> = ffmpegDir ? { PATH: `${ffmpegDir}${path.delimiter}${process.env.PATH ?? ''}` } : {};
    const url = `https://open.spotify.com/track/${trackId}`;
    // Serialized with the legacy lane: parallel jobs sharing one account fire
    // parallel PlayPlay license requests, which is exactly the pattern
    // Spotify's per-account rate limiting (429) punishes. One download at a
    // time per process keeps the lane under the enforcement radar.
    const invocation = spotiripInvocation(bin);
    const { out, err, code } = await withLibrespotLock(async () => {
        // A data/playplay-client.json override rewrites the embedded
        // (version, token) pair inside the binary before it runs — this is how
        // a fresh pair ships when Spotify burns the embedded one, without
        // waiting for an upstream release. Runs inside the lane lock so no
        // concurrent spawn can observe the binary mid-patch.
        const override = applySpotiripClientOverride(process.cwd(), bin);
        if (override === 'applied') {
            console.log('[spotirip] applied client.json override from data/playplay-client.json');
        }
        const proxy = await playplayProxyEnv();
        if (proxy) {
            console.log('[spotirip] playplay auth proxy active — Authorization rewritten to keymaster streaming token');
        }
        try {
            return await runNativeToolFull(
                invocation.cmd,
                [
                    ...invocation.preArgs,
                    '--credentials', creds,
                    '-o', outDir,
                    '--output-template', 'audio.{ext}',
                    '--audio-quality', 'best',
                    '--concurrent', '1',
                    '--on-duplicate', 'replace',
                    url
                ],
                { ...env, ...(proxy?.env ?? {}) },
                SPOTIRIP_TIMEOUT_MS
            );
        } finally {
            proxy?.cleanup();
        }
    });
    let produced: string | null = null;
    try {
        produced = fs.readdirSync(outDir).find((f) => /^audio\.(flac|ogg|mp4|m4a)$/i.test(f)) ?? null;
    } catch {}
    if (code !== 0 || !produced) {
        cleanup();
        // Classify against the RAW output — the sanitized surface text is
        // truncated hard, and the decisive phrase ("refused the license")
        // sits at the start of the tool's failure summary, long before the
        // format list that fills the tail. Only the sanitized version may
        // reach the user-facing message. Explicit kinds matter because regex
        // classification cannot tell a transient rate limit (queue should
        // retry later) apart from a deterministic license refusal (terminal,
        // honest preview fallback).
        const probe = `${err}\n${out}`.slice(-2400);
        const tail = sanitizeToolLog(probe);
        // Network transport errors must match before the auth/license buckets:
        // the tool prefixes every failure with the failing phase ("Spotify
        // login: …"), so a DNS/TCP hiccup otherwise masquerades as an auth
        // rejection and terminal-masks a job that would succeed on retry.
        if (/dial tcp|no such host|lookup .* on |i\/o timeout|connection refused|connection reset|EOF|tls handshake|network is unreachable|temporary failure/i.test(probe)) {
            throw new DownloadError('network', `spotify_transport: ${tail}`);
        }
        if (/rate.?limit|429|too many requests/i.test(probe)) {
            throw new DownloadError('network', `spotify_rate_limited: Spotify is rate limiting this account — try again later. ${tail}`);
        }
        if (/refused the license|refused.*for this track|no supported audio format/i.test(probe)) {
            throw new DownloadError('entitlement', `drm_license_refused: ${tail || 'Spotify refused the PlayPlay license for every format'}`);
        }
        if (/login|credential|authenticat|unauthorized|bad credentials/i.test(probe)) {
            throw new DownloadError('auth', `playplay_auth: ${tail || 'Spotify rejected the PlayPlay session — reconnect'}`);
        }
        throw new Error(`spotirip failed (exit ${code ?? '?'}): ${tail || 'no output'}`);
    }
    const file = path.join(outDir, produced);
    const ext = produced.split('.').pop()!.toLowerCase();
    return { file, format: ext === 'mp4' ? 'm4a' : ext, size: fs.statSync(file).size, cleanup };
}

// ---------------------------------------------------------------------------
// Web-session Widevine lane — tools/spotify-widevine.py. Spotify's license
// service keys its answer on session class: tokens minted from a real browser
// session (sp_dc cookie → open.spotify.com/api/token) receive REAL Widevine
// keys, while AP/librespot-class tokens receive decoy keys that decode to
// garbage. The tool registers the play over the dealer WebSocket (the
// web-player's own registration — populates file_ids and keeps the account
// off the enforcement radar), then licenses + decrypts + decode-validates
// with pywidevine and data/spotify-device.wvd. Premium sessions serve fmt 11
// (256k AAC); free sessions serve fmt 10 (128k) — either way a real full
// track, never a preview.
const SPOTIFY_WV_TIMEOUT_MS = Math.max(30_000, Number(process.env.SPOTIFY_WV_TIMEOUT_MS ?? 180_000) || 180_000);

export function spotifyWebSessionFile(): string | null {
    materializeSessions();
    const p = path.join(process.cwd(), 'data', 'spdc-web-session.json');
    try {
        if (!fs.existsSync(p)) return null;
        const parsed = JSON.parse(fs.readFileSync(p, 'utf-8'));
        return typeof parsed?.sp_dc === 'string' && parsed.sp_dc.length > 16 ? p : null;
    } catch {
        return null;
    }
}

export function spotifyWebUsable(): boolean {
    if (process.env.SPOTIFY_WV === '0' || process.env.SPOTIFY_WV_DISABLED) return false;
    if (!spotifyWebSessionFile()) return false;
    const wvd = path.join(process.cwd(), 'data', 'spotify-device.wvd');
    if (!fs.existsSync(wvd)) return false;
    return fs.existsSync(path.join(process.cwd(), 'tools', 'spotify-widevine.py'));
}

// One full-track download through the real web session. Errors carry the
// same taxonomy as the SpotiRip lane: spotify_transport (retry),
// spotify_rate_limited (retry later), drm_license_refused (entitlement —
// deterministic), spotify_web_auth (sp_dc dead — operator must re-login).
export async function downloadSpotifyViaWebSession(trackId: string): Promise<SpotiripResult> {
    let session = spotifyWebSessionFile();
    if (!session) {
        await hydrateSessionsFromRedis();
        session = spotifyWebSessionFile();
    }
    if (!session) throw new Error('no_credentials: no Spotify web session — set SPOTIFY_WEB_SESSION_JSON or import session:spotify-web');
    // Base path — the tool appends the extension matching what it actually
    // produced (.flac when an L1 device licenses lossless, .m4a otherwise).
    const outBase = path.join(os.tmpdir(), `spotify-wv-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
    let producedPath: string | null = null;
    const cleanup = () => {
        try {
            if (producedPath) fs.rmSync(producedPath, { force: true });
        } catch {}
    };
    let ffmpegDir: string | null = null;
    try {
        ffmpegDir = path.dirname(ffmpegBin());
    } catch {}
    const env: Record<string, string> = { ...PY_ENV };
    if (ffmpegDir) env.PATH = `${ffmpegDir}${path.delimiter}${process.env.PATH ?? ''}`;
    // Same serialization as every Spotify lane: the registered play and the
    // license call share one account — parallel bursts invite rate limiting.
    const { out, err, code } = await withLibrespotLock(() =>
        runNativeToolFull(
            PY_BIN,
            [path.join(process.cwd(), 'tools', 'spotify-widevine.py'), '--track', trackId, '--out', outBase],
            env,
            SPOTIFY_WV_TIMEOUT_MS
        )
    );
    let produced: { file: string; size: number; format: string; note?: string | null } | null = null;
    try {
        const lines = out.trim().split(/\r?\n/).filter(Boolean);
        const parsed = JSON.parse(lines[lines.length - 1] ?? '');
        if (parsed?.file && parsed?.size && fs.existsSync(parsed.file)) produced = parsed;
    } catch {}
    if (code !== 0 || !produced) {
        cleanup();
        const probe = `${err}\n${out}`.slice(-2400);
        const tail = sanitizeToolLog(probe);
        if (/timed out after|dial tcp|no such host|name or service|i\/o timeout|connection refused|connection reset|EOF|tls handshake|network is unreachable|temporary failure|RemoteDisconnected/i.test(probe)) {
            throw new DownloadError('network', `spotify_transport: ${tail}`);
        }
        if (/rate.?limit|429|too many requests/i.test(probe)) {
            throw new DownloadError('network', `spotify_rate_limited: Spotify is rate limiting this account — try again later. ${tail}`);
        }
        // A 4xx minting the web token means the sp_dc itself is dead —
        // deterministic until an operator re-imports a session, so it gets
        // its own class. A license 4xx is per-track/per-tier entitlement.
        if (/(api\/token|clienttoken): 4\d\d|no_credentials|web-session/i.test(probe)) {
            throw new DownloadError('auth', `spotify_web_auth: ${tail || 'Spotify web session expired — re-import session:spotify-web'}`);
        }
        if (/widevine-license: 4\d\d|premium formats require/i.test(probe)) {
            throw new DownloadError('entitlement', `drm_license_refused: ${tail || 'Spotify refused the license for this session class'}`);
        }
        // Garbage decode after a successful license means the session was
        // served decoy keys — observed when a web session regresses to the
        // AP-token class. Treated as auth so the job terminal-fails instead
        // of retrying poison forever.
        if (/invalid audio/i.test(probe)) {
            throw new DownloadError('auth', `spotify_web_auth: ${tail || 'decoy keys served — the web session regressed'}`);
        }
        throw new Error(`spotify-widevine failed (exit ${code ?? '?'}): ${tail || 'no output'}`);
    }
    producedPath = produced.file;
    if (produced.note) console.log(`[spotify-wv] ${produced.note}`);
    return { file: produced.file, format: produced.format === 'flac' ? 'flac' : 'm4a', size: produced.size, cleanup };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// protobuf 6.x (pywidevine dep) rejects librespot's old generated _pb2 files —
// the pure-python impl accepts both generations.
export const PY_ENV = { PROTOCOL_BUFFERS_PYTHON_IMPLEMENTATION: 'python' };
// Docker images install the tools into their own venv (dependency conflicts) —
// NATIVE_PYTHON points at it; falls back to system python. The env var is
// validated against the filesystem: operators share env files between Windows
// dev and Linux production, and a stale Windows venv path copied into the
// shared env otherwise overrides the image's correct baked-in value, killing
// every python spawn with ENOENT (observed: Spotify OAuth connect failing in
// production while local dev worked).
function resolvePythonBin(): string {
    const envValue = process.env.NATIVE_PYTHON?.trim();
    const isBareName = (p: string) => !/[\\/]/.test(p) && !/^[a-zA-Z]:/.test(p);
    const usable = (p: string | undefined): p is string => {
        if (!p) return false;
        if (isBareName(p)) return true; // PATH lookup — can't preflight, trust it
        try {
            return fs.existsSync(p);
        } catch {
            return false;
        }
    };
    if (usable(envValue)) return envValue!;
    if (envValue) console.warn(`[native-tools] NATIVE_PYTHON=${envValue} does not exist here — falling back to probing`);
    const candidates = [
        '/app/.venv-worker/bin/python', // Docker/Render baked-in venv
        '.venv-worker/bin/python', // local linux venv
        '.venv-worker/Scripts/python.exe', // local Windows venv
        'python3',
        'python'
    ];
    for (const candidate of candidates) {
        if (usable(candidate)) {
            if (candidate !== envValue) console.warn(`[native-tools] using python: ${candidate}`);
            return candidate;
        }
    }
    return 'python';
}
export const PY_BIN = resolvePythonBin();

// data/ is gitignored/dockerignored — hosted deployments ship credentials as env
// vars instead. Materialize them into data/ once so every tool sees real files.
let sessionsMaterialized = false;
export function materializeSessions() {
    if (sessionsMaterialized) return;
    sessionsMaterialized = true;
    const dir = path.join(process.cwd(), 'data');
    const write = (name: string, content: string | undefined, b64 = false) => {
        if (!content) return;
        try {
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, name), b64 ? Buffer.from(content, 'base64') : content, { mode: 0o600 });
        } catch {}
    };
    const validJson = (content: string | undefined) => {
        if (!content) return undefined;
        try {
            const parsed = JSON.parse(content);
            return parsed && typeof parsed === 'object' ? content : undefined;
        } catch {
            return undefined;
        }
    };
    write('spotify-env-session.json', process.env.SPOTIFY_SESSION_JSON);
    write('amazon-session.json', validJson(process.env.AMAZON_SESSION_JSON));
    write('amazon-device.wvd', process.env.AMAZON_DEVICE_WVD_B64, true);
    write('spdc-web-session.json', validJson(process.env.SPOTIFY_WEB_SESSION_JSON));
    write('spotify-device.wvd', process.env.SPOTIFY_DEVICE_WVD_B64, true);
}

// Durable session material on ephemeral hosts: the connect flows run on the web
// process and write to its private disk — Redis is the shared store. The worker
// hydrates at boot, periodically, and lazily when a cred file is absent.
let sessionsHydratedAt = 0;
export async function hydrateSessionsFromRedis(force = false): Promise<void> {
    if (!force && Date.now() - sessionsHydratedAt < 30_000) return;
    sessionsHydratedAt = Date.now();
    try {
        const dir = path.join(process.cwd(), 'data');
        const { kvGet, queueEnabled } = await import('../queue');
        const redisAuthoritative = queueEnabled();
        const writeIfChanged = async (name: string, key: string) => {
            const p = path.join(dir, name);
            const v = await kvGet(key);
            if (!v) {
                // Redis is authoritative in queue mode: when the shared key is
                // gone (admin disconnect), the materialized copy must die too —
                // otherwise the file zombie-feeds downloads long after the
                // session was disconnected. `spotify-redis.json` is only ever
                // written by this hydration path, so removal is provenance-safe.
                // In non-queue mode kvGet is null by definition — files rule there.
                if (redisAuthoritative) {
                    try {
                        if (fs.existsSync(p)) fs.rmSync(p, { force: true });
                    } catch {}
                }
                return;
            }
            if (fs.existsSync(p) && fs.readFileSync(p, 'utf-8') === v) return;
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(p, v, { mode: 0o600 });
        };
        await writeIfChanged('spotify-redis.json', 'session:spotify');
        // SpotiRip (PlayPlay) credentials. An explicit import
        // (`session:spotify-playplay` — the tool's own device-code sign-in
        // output) wins; otherwise the librespot session blob is reshaped into
        // the go-librespot stored-credentials file — same reusable-credential
        // bytes, different envelope. Verified end-to-end: a transplanted blob
        // authenticates and receives PlayPlay licenses.
        const playplayPath = path.join(dir, SPOTIRIP_CREDS_NAME);
        const playplayShared = await kvGet('session:spotify-playplay');
        const spotifyShared = playplayShared ? null : await kvGet('session:spotify');
        const playplayContent =
            playplayShared ?? (spotifyShared ? deriveSpotiripCreds(spotifyShared) : null);
        if (playplayContent) {
            if (!fs.existsSync(playplayPath) || fs.readFileSync(playplayPath, 'utf-8') !== playplayContent) {
                fs.mkdirSync(dir, { recursive: true });
                fs.writeFileSync(playplayPath, playplayContent, { mode: 0o600 });
            }
        } else if (redisAuthoritative && fs.existsSync(playplayPath)) {
            try {
                fs.rmSync(playplayPath, { force: true });
            } catch {}
        }
        // PlayPlay client-identity override ((version, token) pair) — shipped
        // through kv so it propagates to both services; the lane patches the
        // binary's embedded client.json on next run.
        try {
            const metaShared = await kvGet('session:spotify-playplay-client');
            if (metaShared) {
                const metaPath = path.join(dir, 'playplay-client.json');
                if (!fs.existsSync(metaPath) || fs.readFileSync(metaPath, 'utf-8') !== metaShared) {
                    fs.mkdirSync(dir, { recursive: true });
                    fs.writeFileSync(metaPath, metaShared, { mode: 0o600 });
                }
            }
        } catch {}
        // Web-session (Widevine) lane: the sp_dc-carrying browser session is
        // what Spotify's license service answers with real keys — AP/librespot
        // tokens get decoys. Shared through kv like every other session; the
        // WVD travels as base64 text.
        // Named without a `spotify-` prefix so the librespot session scan
        // never picks it up (same convention as playplay-creds.json).
        await writeIfChanged('spdc-web-session.json', 'session:spotify-web');
        try {
            const wvdShared = await kvGet('session:spotify-wvd');
            const wvdPath = path.join(dir, 'spotify-device.wvd');
            if (!wvdShared) {
                if (redisAuthoritative && fs.existsSync(wvdPath)) {
                    try {
                        fs.rmSync(wvdPath, { force: true });
                    } catch {}
                }
            } else {
                const decoded = Buffer.from(wvdShared, 'base64');
                if (!fs.existsSync(wvdPath) || !fs.readFileSync(wvdPath).equals(decoded)) {
                    fs.mkdirSync(dir, { recursive: true });
                    fs.writeFileSync(wvdPath, decoded, { mode: 0o600 });
                }
            }
        } catch {}
        const amazonPath = path.join(dir, 'amazon-session.json');
        const amazonShared = await kvGet('session:amazon');
        if (amazonShared) {
            const mobileMaterial = (raw: string) => {
                try {
                    const parsed = JSON.parse(raw);
                    return !!(parsed?.adp_token && parsed?.device_private_key_pem);
                } catch {
                    return false;
                }
            };
            const existing = fs.existsSync(amazonPath) ? fs.readFileSync(amazonPath, 'utf-8') : null;
            // A website-cookie-only export can refresh gateway JWTs, but it cannot
            // sign Widevine license requests. Prefer the shared full mobile session
            // whenever the local file is absent or merely partial; otherwise the
            // shared copy is authoritative when it changes.
            if (!existing || (existing !== amazonShared && (mobileMaterial(amazonShared) || !mobileMaterial(existing)))) {
                fs.mkdirSync(dir, { recursive: true });
                fs.writeFileSync(amazonPath, amazonShared, { mode: 0o600 });
            }
        }
    } catch {}
}

// Serialize every librespot-session spawn — Spotify's AP drops concurrent sessions on
// the same account (RemoteDisconnected), so parallel python calls kill each other.
// Kept for external callers; the daemon below serializes internally.
let librespotQueue: Promise<void> = Promise.resolve();
export function withLibrespotLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = librespotQueue;
    let release: () => void;
    librespotQueue = new Promise((r) => (release = r));
    return prev.then(() => fn()).finally(() => release!());
}

// Shared ffmpeg location — was copy-pasted between server-download + here.
export function ffmpegBin(): string {
    const bundled = ffmpegPath as unknown as string;
    if (bundled && fs.existsSync(bundled)) return bundled;
    const direct = path.join(process.cwd(), 'node_modules', 'ffmpeg-static', 'ffmpeg.exe');
    if (fs.existsSync(direct)) return direct;
    const linux = path.join(process.cwd(), 'node_modules', 'ffmpeg-static', 'ffmpeg');
    if (fs.existsSync(linux)) return linux;
    if (bundled) return bundled;
    throw new Error('ffmpeg binary not found — run npm install');
}

// ---------------- librespot daemon ----------------
// tools/spotify-native.py --daemon: one python process holding ONE librespot
// Session. Session creation (apresolve + Shannon handshake + auth + login5)
// costs several seconds per track when spawned per download — the warm daemon
// makes each track cost only its CDN fetch. Jobs are JSON lines on stdin;
// results are framed on stdout (file mode: one result line; stream mode:
// header line → {"n":len}\n<bytes> chunks → {"done"}/{"error"} trailer).
// The daemon serializes jobs internally — one session, one stream at a time.

const DAEMON_IDLE_MS = 5 * 60 * 1000;

type Waiter = { kind: 'line' } | { kind: 'bytes'; n: number };
class SpotifyDaemon {
    private proc: ChildProcessWithoutNullStreams | null = null;
    private buf = Buffer.alloc(0);
    private queue: { w: Waiter; resolve: (v: any) => void; reject: (e: any) => void }[] = [];
    private tail: Promise<void> = Promise.resolve();
    private ready = false;
    private errTail = '';
    private idleTimer: NodeJS.Timeout | null = null;
    private starting: Promise<void> | null = null;

    private async credFile(): Promise<string> {
        let stored = spotifyCredFile();
        if (!stored) {
            await hydrateSessionsFromRedis();
            stored = spotifyCredFile();
        }
        if (!stored) throw new Error('Spotify account not connected — use Settings → Connect Spotify to link one');
        return stored;
    }

    private poke() {
        if (this.idleTimer) clearTimeout(this.idleTimer);
        this.idleTimer = setTimeout(() => this.kill(), DAEMON_IDLE_MS);
    }

    private onData(d: Buffer) {
        this.buf = Buffer.concat([this.buf, d]);
        this.drain();
    }

    private drain() {
        while (this.queue.length) {
            const { w, resolve } = this.queue[0];
            if (w.kind === 'line') {
                const i = this.buf.indexOf(10);
                if (i < 0) return;
                const line = this.buf.subarray(0, i).toString('utf8');
                this.buf = this.buf.subarray(i + 1);
                this.queue.shift();
                resolve(line);
            } else {
                if (this.buf.length < w.n) return;
                const b = this.buf.subarray(0, w.n);
                this.buf = this.buf.subarray(w.n);
                this.queue.shift();
                resolve(b);
            }
        }
    }

    private line(): Promise<string> {
        return new Promise((resolve, reject) => {
            this.queue.push({ w: { kind: 'line' }, resolve, reject });
            this.drain();
        });
    }
    private bytes(n: number): Promise<Buffer> {
        return new Promise((resolve, reject) => {
            this.queue.push({ w: { kind: 'bytes', n }, resolve, reject });
            this.drain();
        });
    }

    private kill() {
        this.ready = false;
        const p = this.proc;
        this.proc = null;
        if (p) {
            try {
                p.kill('SIGKILL');
            } catch {}
        }
        const err = new Error('spotify daemon stopped');
        for (const q of this.queue.splice(0)) q.reject(err);
    }

    private async ensure(): Promise<void> {
        if (this.proc && this.ready) return this.poke();
        if (this.starting) return this.starting;
        this.starting = (async () => {
            const creds = await this.credFile();
            const proc = spawn(PY_BIN, [path.join(process.cwd(), 'tools', 'spotify-native.py'), '--daemon', '--creds', creds], {
                env: { ...process.env, ...PY_ENV },
                windowsHide: true
            });
            this.proc = proc;
            this.buf = Buffer.alloc(0);
            this.errTail = '';
            proc.stdout.on('data', (d: Buffer) => this.onData(d));
            proc.stderr.on('data', (d) => (this.errTail = (this.errTail + d.toString()).slice(-2000)));
            proc.on('close', () => {
                const err = new Error(`spotify daemon exited${this.errTail ? `: ${this.errTail.slice(-300)}` : ''}`);
                this.ready = false;
                this.proc = null;
                for (const q of this.queue.splice(0)) q.reject(err);
            });
            proc.on('error', () => this.kill());
            try {
                const head = JSON.parse(await this.line());
                if (!head.ready) throw new Error(head.error ?? 'spotify daemon failed to start');
            } catch (e) {
                this.kill(); // failed handshake — don't leave a zombie python running
                throw e;
            }
            this.ready = true;
            this.poke();
        })().finally(() => {
            this.starting = null;
        });
        return this.starting;
    }

    // Serialize: one job on the wire at a time (single session, single stream).
    private enqueue<T>(fn: () => Promise<T>): Promise<T> {
        const run = this.tail.then(fn, fn);
        this.tail = run.then(
            () => undefined,
            () => undefined
        );
        return run;
    }

    async requestFile(track: string, quality: string): Promise<NativeResult> {
        return this.enqueue(async () => {
            await this.ensure();
            this.poke();
            const out = tmpOutPath('spotify-native', 'ogg');
            this.proc!.stdin.write(JSON.stringify({ track, quality, mode: 'file', out }) + '\n');
            const res = JSON.parse(await this.line());
            if (res.error) throw new Error(res.error);
            if (!res.file || !fs.existsSync(res.file)) throw new Error('tool produced no file');
            return res as NativeResult;
        });
    }

    // Streams decrypted OGG frames straight from librespot — first byte lands
    // ~when the CDN starts serving (session already warm), size known upfront.
    async requestStream(track: string, quality: string, signal?: AbortSignal): Promise<{ stream: Readable; size: number; cleanup: () => void }> {
        let settle!: (v: { stream: Readable; size: number; cleanup: () => void }) => void;
        let fail!: (e: any) => void;
        const out = new Promise<{ stream: Readable; size: number; cleanup: () => void }>((res, rej) => {
            settle = res;
            fail = rej;
        });
        // The tail link must stay held until the consumer has drained the body —
        // the daemon's stdout is ours for the whole stream duration.
        this.tail = this.tail.then(async () => {
            try {
                await this.ensure();
                this.poke();
                this.proc!.stdin.write(JSON.stringify({ track, quality, mode: 'stream' }) + '\n');
                const head = JSON.parse(await this.line());
                if (head.error) throw new Error(head.error);
                // a 5-min idle kill during an active stream murders healthy
                // transfers — disarm while a job is on the wire, re-arm after
                if (this.idleTimer) {
                    clearTimeout(this.idleTimer);
                    this.idleTimer = null;
                }
                if (head.file) {
                    // size unknown → daemon produced a temp file instead
                    const st = fs.statSync(head.file);
                    settle({ stream: fs.createReadStream(head.file), size: st.size, cleanup: () => fs.unlink(head.file, () => {}) });
                    return;
                }
                const body = new Readable({
                    read() {
                        (this as any)._drainCb?.();
                    }
                });
                let drainCb: (() => void) | null = null;
                // a destroyed body never calls read() again — release any
                // pending drain wait so the pump can finish draining the wire
                body.once('close', () => {
                    drainCb?.();
                    drainCb = null;
                });
                const pumpDone = (async () => {
                    try {
                        for (;;) {
                            const l = JSON.parse(await this.line());
                            if (l.n) {
                                const c = await this.bytes(l.n);
                                // consumer destroyed the body (cancel/abort) —
                                // keep draining the wire anyway or the next job's
                                // frames desync; just stop pushing
                                if (body.destroyed) continue;
                                if (!body.push(c)) {
                                    await new Promise<void>((r) => {
                                        drainCb = r;
                                        (body as any)._drainCb = r;
                                    });
                                    drainCb = null;
                                    (body as any)._drainCb = null;
                                }
                            } else if (l.done) {
                                body.push(null);
                                return;
                            } else if (l.error) {
                                body.destroy(new Error(l.error));
                                return;
                            } else {
                                body.destroy(new Error('bad daemon frame'));
                                return;
                            }
                        }
                    } catch (e) {
                        body.destroy(e as Error);
                    }
                })();
                const cleanup = () => {
                    try {
                        body.destroy();
                    } catch {}
                };
                signal?.addEventListener('abort', cleanup, { once: true });
                settle({ stream: body, size: head.size ?? 0, cleanup });
                try {
                    await pumpDone; // hold the session slot until the bytes are consumed
                } finally {
                    this.poke(); // idle again — re-arm the kill timer
                }
            } catch (e) {
                fail(e);
                return; // free the tail link
            }
        });
        this.tail = this.tail.then(
            () => undefined,
            () => undefined
        );
        return out;
    }
}

const spotifyDaemon = new SpotifyDaemon();

// A dead AP socket kills a session — the daemon rebuilds once inside python;
// one outer retry covers a poisoned process.
const SPOTIFY_ATTEMPTS = 2;

// Download a Spotify track via the warm librespot daemon. Returns path to the .ogg file.
// Auth comes from the stored OAuth session written by the Settings → Connect Spotify flow.
export async function downloadSpotifyNative(trackId: string, quality: 'normal' | 'high' | 'very_high' | 'lossless'): Promise<NativeResult> {
    let lastErr: any = null;
    for (let attempt = 1; attempt <= SPOTIFY_ATTEMPTS; attempt++) {
        try {
            return await spotifyDaemon.requestFile(trackId, quality);
        } catch (e: any) {
            lastErr = e;
            console.warn(`[spotify-daemon] attempt ${attempt} quality=${quality}: ${e?.message ?? e}`);
            if (/BadCredentials|no_credentials|premium_required|drm_migrated|bad_track_id|not connected/i.test(e?.message ?? '')) throw e;
            if (attempt < SPOTIFY_ATTEMPTS) await sleep(2000 * attempt);
        }
    }
    throw lastErr;
}

// Stream a Spotify track's decrypted OGG straight from the daemon — the live
// pipeline consumes bytes as librespot pulls them off the CDN.
export async function streamSpotifyNative(
    trackId: string,
    quality: 'normal' | 'high' | 'very_high' | 'lossless',
    signal?: AbortSignal
): Promise<{ stream: Readable; size: number; cleanup: () => void }> {
    let lastErr: any = null;
    for (let attempt = 1; attempt <= SPOTIFY_ATTEMPTS; attempt++) {
        try {
            return await spotifyDaemon.requestStream(trackId, quality, signal);
        } catch (e: any) {
            lastErr = e;
            if (/BadCredentials|no_credentials|premium_required|drm_migrated|bad_track_id|not connected/i.test(e?.message ?? '')) throw e;
            if (attempt < SPOTIFY_ATTEMPTS) await sleep(1500 * attempt);
        }
    }
    throw lastErr;
}

function largestFileSize(dir: string): number {
    let best = 0;
    const walk = (d: string, depth = 0) => {
        if (depth > 4) return;
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, e.name);
            try {
                if (e.isDirectory()) walk(p, depth + 1);
                else best = Math.max(best, fs.statSync(p).size);
            } catch {}
        }
    };
    try {
        walk(dir);
    } catch {}
    return best;
}

function findAudioFile(dir: string): { file: string; size: number } | null {
    const candidates: string[] = [];
    const walk = (d: string) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) walk(p);
            else if (/\.(m4a|mp4|flac|ogg|opus|mp3|wav)$/i.test(e.name)) candidates.push(p);
        }
    };
    walk(dir);
    if (!candidates.length) return null;
    candidates.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
    return { file: candidates[0], size: fs.statSync(candidates[0]).size };
}

// Resolve the account's storefront so download URLs match the account's region
// (a `us` URL can 404 on region-locked tracks). Dev JWT is scraped from music.apple.com's JS.
let devJwtCache: { token: string; at: number } | null = null;
async function appleDevToken(): Promise<string> {
    if (devJwtCache && Date.now() - devJwtCache.at < 50 * 60 * 1000) return devJwtCache.token;
    const page = await fetch('https://music.apple.com', { headers: { 'User-Agent': 'Mozilla/5.0' } }).then((r) => r.text());
    // Apple renamed the bundle index-*.js → index~*.js — accept both separators
    const js = page.match(/\/assets\/index[~_-][\w~.-]+\.js/)?.[0];
    if (!js) throw new Error('dev token: no index js');
    const code = await fetch(`https://music.apple.com${js}`, { headers: { 'User-Agent': 'Mozilla/5.0' } }).then((r) => r.text());
    // the bundle embeds several JWTs — the Music API dev token is the one whose
    // payload claims iss starts with "AMP" (the web player's WebPlay credential)
    let token: string | null = null;
    for (const m of code.matchAll(/eyJ[A-Za-z0-9_.-]{50,}/g)) {
        try {
            const payload = JSON.parse(Buffer.from(m[0].split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString());
            if (String(payload?.iss ?? '').startsWith('AMP')) {
                token = m[0];
                break;
            }
            token ??= m[0];
        } catch {}
    }
    if (!token) throw new Error('dev token not found in js');
    devJwtCache = { token, at: Date.now() };
    return token;
}

async function appleStorefront(mediaToken: string): Promise<string> {
    const jwt = await appleDevToken();
    const res = await fetch('https://amp-api.music.apple.com/v1/me/storefront', {
        headers: { Authorization: `Bearer ${jwt}`, 'Media-User-Token': mediaToken, 'User-Agent': 'Mozilla/5.0', Origin: 'https://music.apple.com' },
        signal: AbortSignal.timeout(8000)
    });
    const data = await res.json();
    return data?.data?.[0]?.id ?? 'us';
}

// amp-api exposes delivery traits that the public catalog endpoint omits
// (lossless / hi-res-lossless / lossy-stereo). They tell us which renditions
// Apple advertises, but not whether the emitted bitstream is undamaged — decode
// validation remains mandatory. Null means unknown, never proof of lossy-only.
async function appleAudioTraits(id: string, storefront: string, mediaToken: string): Promise<Set<string> | null> {
    try {
        const jwt = await appleDevToken();
        const res = await fetch(`https://amp-api.music.apple.com/v1/catalog/${storefront}/songs/${id}`, {
            headers: { Authorization: `Bearer ${jwt}`, 'Media-User-Token': mediaToken, 'User-Agent': 'Mozilla/5.0', Origin: 'https://music.apple.com' },
            signal: AbortSignal.timeout(8000)
        });
        if (!res.ok) return null;
        const data = await res.json().catch(() => null);
        const traits = (data?.data?.[0]?.attributes?.audioTraits ?? []).map((x: any) => String(x).toLowerCase());
        return traits.length ? new Set(traits) : null;
    } catch {
        return null;
    }
}

// True when the file head is an ISO-BMFF audio container (ALAC/AAC .m4a/.mp4).
function isM4aMagic(file: string): boolean {
    try {
        const fd = fs.openSync(file, 'r');
        const head = Buffer.alloc(12);
        fs.readSync(fd, head, 0, 12, 0);
        fs.closeSync(fd);
        return head.toString('latin1', 4, 8) === 'ftyp';
    } catch {
        return false;
    }
}

function probeAlacSampleRate(file: string): Promise<number> {
    return new Promise((resolve) => {
        const p = spawn(ffmpegBin(), ['-hide_banner', '-i', file], { windowsHide: true });
        let err = '';
        p.stderr.on('data', (d) => (err += d.toString()));
        p.on('close', () => resolve(Number(err.match(/Audio:\s*alac[^,\n]*,\s*(\d+)\s*Hz/i)?.[1] ?? 0)));
        p.on('error', () => resolve(0));
        setTimeout(() => {
            try {
                p.kill('SIGKILL');
            } catch {}
        }, 10000).unref?.();
    });
}

// Proven-corrupt Apple renditions are remembered for a bounded period. Without
// this, every repeat of a track like Indila — Love Story pays for two complete
// 30MB+ ALAC downloads and two full decode scans before the AAC fallback. The
// marker is intentionally per adamId+quality and expires; it is corruption
// evidence, not a permanent quality entitlement decision.
const APPLE_BAD_RENDITION_TTL_S = 24 * 3600;
const appleBadRenditionMem = new Map<string, number>();
const appleBadRenditionKey = (adamId: string, quality: string) => `apple:badrendition:${adamId}:${quality}`;

async function isAppleRenditionBad(adamId: string, quality: string): Promise<boolean> {
    const key = appleBadRenditionKey(adamId, quality);
    const memAt = appleBadRenditionMem.get(key) ?? 0;
    if (memAt && Date.now() - memAt < APPLE_BAD_RENDITION_TTL_S * 1000) return true;
    try {
        const { cmd, queueEnabled } = await import('@/lib/queue');
        return queueEnabled() ? !!(await cmd('GET', key).catch(() => null)) : false;
    } catch {
        return false;
    }
}

async function markAppleRenditionBad(adamId: string, quality: string): Promise<void> {
    const key = appleBadRenditionKey(adamId, quality);
    appleBadRenditionMem.set(key, Date.now());
    try {
        const { cmd, queueEnabled } = await import('@/lib/queue');
        if (queueEnabled()) await cmd('SET', key, String(Date.now()), 'EX', APPLE_BAD_RENDITION_TTL_S).catch(() => null);
    } catch {}
}

// Apple Music via amdl.exe — needs a reachable fleet decryptor serving the
// wrapper API (the native-lite decryptor service), plus a media-user-token
// (fetched fresh from the decryptor when no configured token exists).
// Produces ALAC/AAC from Apple's own CDN.
// Never crosses to another platform: region misses are remapped to the decryptor's
// storefront adamId (equivalents → ISRC → title), and CDN flake falls back ALAC→AAC
// (still Apple .m4a).
export async function downloadAppleNative(
    adamId: string,
    quality: 'alac-hi' | 'alac' | 'aac',
    tokens: { appleMediaToken?: string; isrc?: string; title?: string; artist?: string; signal?: AbortSignal; onProgress?: (bytes: number) => void; jobId?: string }
): Promise<NativeResult> {
    // Media-token resolution is deferred until wrapper health is known:
    // explicit job/pool tokens win, then a fresh token served live by the
    // decryptor fleet (wrapper sessions rotate tokens continuously, so what
    // /token answers right now is always fresher than a copied snapshot),
    // then the static env copy as last-resort fallback.
    const configuredMediaToken = tokens.appleMediaToken || pickToken('apple') || undefined;
    // Windows dev uses amdl.exe; Render/Linux workers carry the ELF build as bin/amdl
    const amdl = [path.join(process.cwd(), 'bin', 'amdl.exe'), path.join(process.cwd(), 'bin', 'amdl')].find((p) => fs.existsSync(p));
    if (!amdl) throw new Error('bin/amdl[.exe] missing');
    // Decryptors come exclusively from the authenticated fleet registry. The
    // legacy static-endpoint path (APPLE_WRAPPER_URL et al.) is gone: dead
    // static entries burned their full probe timeout inside every download's
    // preparation phase, and registered decryptors are strictly superior —
    // self-describing regions/concurrency, authenticated transport, atomic
    // capacity. Verify reachability from this worker once; registry freshness
    // alone does not prove this network path works.
    type Wrapper = AppleWrapperEndpoint & { url: string; regions: string[]; source?: string };
    const wrappers: Wrapper[] = [];
    try {
        const { listRegisteredWrappers } = await import('@/lib/apple-wrapper-registry');
        const registered = await listRegisteredWrappers();
        // Probe in parallel — a dead/sleeping decryptor must not serialize its
        // full timeout into the preparation phase of every download.
        const probed = await Promise.all(
            registered.map(async (r) => {
                const endpoint: Wrapper = {
                    url: r.url,
                    regions: r.regions,
                    authRequired: r.authRequired,
                    tlsFingerprint: r.tlsFingerprint,
                    maxConcurrency: r.maxConcurrency ?? 1,
                    source: 'registered'
                };
                try {
                    const probe = await fetchWrapperJson(endpoint, '/status', 15000);
                    if (probe.status >= 400) return null;
                    const regions = (probe.json?.data?.regions ?? endpoint.regions ?? []).map((x: string) => String(x).toLowerCase());
                    return { ...endpoint, regions: regions.length ? regions : endpoint.regions } as Wrapper;
                } catch {
                    return null;
                }
            })
        );
        for (const w of probed) if (w) wrappers.push(w);
    } catch {}
    if (!wrappers.length) throw new Error('no Apple decryptor is reachable — register a decryptor service first, then retry');

    // Idle wrappers probe first. Correctness still comes from the atomic lease
    // acquisition below; this ordering merely avoids obvious contention.
    let busyUrls = new Set<string>();
    try {
        const { annotateWrapperLoad } = await import('@/lib/apple-wrapper-registry');
        busyUrls = new Set((await annotateWrapperLoad(wrappers)).filter((w) => w.busy).map((w) => w.url));
    } catch {}
    const byLoadOrder = [...wrappers].sort((a, b) => {
        const ab = busyUrls.has(a.url) ? 1 : 0;
        const bb = busyUrls.has(b.url) ? 1 : 0;
        return ab - bb || wrappers.indexOf(a) - wrappers.indexOf(b);
    });

    // Fresh media token straight from the fleet: one bounded best-effort fetch
    // from the first responsive healthy wrapper. Only attempted when no
    // explicit operator token exists — deliberate configuration always wins;
    // a failed fetch never breaks the download.
    let freshWrapperToken: string | undefined;
    if (!configuredMediaToken) {
        for (const w of byLoadOrder.slice(0, 2)) {
            try {
                const t = await fetchWrapperJson(w, '/token', 10000);
                const tok = t.json?.data?.music_token;
                if (typeof tok === 'string' && tok.length > 40) {
                    freshWrapperToken = tok;
                    break;
                }
            } catch {}
        }
    }
    const mediaToken = configuredMediaToken || freshWrapperToken || process.env.APPLE_MEDIA_USER_TOKEN;
    if (!mediaToken) throw new Error('Apple Music requires a media-user-token — configure one in the admin panel or register a decryptor');

    // Probe serveability. The probe itself is lightweight; the heavyweight
    // decryption slot is leased atomically after candidates are known. A healthy
    // decryptor answers in 1-2s — the timeout exists for hung connections, so
    // it stays well clear of the per-job latency budget.
    const probeWrapperFor = async (id: string): Promise<{ serving: Wrapper[]; inconclusive: Wrapper[]; definitiveNo: number }> => {
        const results = await Promise.all(
            byLoadOrder.map(async (w) => {
                try {
                    const probe = await fetchWrapperJson(w, `/m3u8?adamId=${encodeURIComponent(id)}`, 12000);
                    return { w, ok: probe.json?.code === 0, inconclusive: !probe.json };
                } catch {
                    return { w, ok: false, inconclusive: true };
                }
            })
        );
        return {
            serving: results.filter((r) => r.ok).map((r) => r.w),
            inconclusive: results.filter((r) => !r.ok && r.inconclusive).map((r) => r.w),
            definitiveNo: results.filter((r) => !r.ok && !r.inconclusive).length
        };
    };

    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amdl-'));
    let wrapperLease: WrapperLease | null = null;
    let wrapperProxy: WrapperProxyHandle | null = null;
    const releaseLease = () => {
        const lease = wrapperLease;
        wrapperLease = null;
        if (lease) void lease.release().catch(() => false);
    };
    const cleanupWork = () => {
        try {
            releaseLease();
        } catch {}
        try {
            const proxy = wrapperProxy;
            wrapperProxy = null;
            if (proxy) void proxy.close().catch(() => {});
        } catch {}
        try {
            fs.rmSync(workDir, { recursive: true, force: true });
        } catch {}
    };

    // region-correct storefront: /v1/me/storefront (dev JWT + media-user-token); 'us' fallback
    const storefront = await appleStorefront(mediaToken).catch(() => 'us');
    const wrapperStorefronts = [...new Set(wrappers.flatMap((w) => w.regions).filter(Boolean))];
    // Always prefer the serving wrapper's regions first — a us adamId is useless
    // against a pk-only wrapper; equivalents/ISRC must be resolved in pk.
    const searchStorefronts = [...wrapperStorefronts, storefront, 'us'].filter((v, i, a) => v && a.indexOf(v) === i);

    const itunesSearch = (term: string, country: string) =>
        fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(term)}&entity=song&country=${country}&limit=15`, { signal: AbortSignal.timeout(10000) })
            .then((r) => r.json())
            .catch(() => null);

    // Collect every plausible same-recording adamId in the wrapper's regions.
    const collectRegionCandidates = async (seedId: string): Promise<string[]> => {
        const ordered: string[] = [];
        const seen = new Set<string>([String(seedId)]);
        const push = (id: string | number | undefined | null) => {
            const s = String(id ?? '').trim();
            if (!s || seen.has(s)) return;
            seen.add(s);
            ordered.push(s);
        };
        let jwt = '';
        try {
            jwt = await appleDevToken();
        } catch {}

        // Every lookup below is independent — fire them all in parallel. The
        // serial original put 8+ network round-trips on the critical path of
        // what is usually a deterministic "no", multiplying the time until the
        // user is told a track is region-locked. Results are still processed in
        // the original priority order: equivalents → ISRC → title search.
        const isrc = tokens.isrc?.trim();
        const q = [tokens.title, tokens.artist].filter(Boolean).join(' ');
        const equivKeys: { sf: string; restrict: string }[] = [];
        if (jwt) for (const sf of searchStorefronts) for (const restrict of ['', 'explicit']) equivKeys.push({ sf, restrict });
        const [equivResults, isrcResults, itunesResults] = await Promise.all([
            Promise.all(
                equivKeys.map(({ sf, restrict }) => {
                    const qs = new URLSearchParams({ 'filter[equivalents]': seedId });
                    if (restrict) qs.set('restrict', restrict);
                    return fetch(`https://amp-api.music.apple.com/v1/catalog/${sf}/songs?${qs}`, {
                        headers: { Authorization: `Bearer ${jwt}`, 'Media-User-Token': mediaToken, Origin: 'https://music.apple.com' },
                        signal: AbortSignal.timeout(10000)
                    })
                        .then((res) => res.json().catch(() => null))
                        .catch(() => null);
                })
            ),
            Promise.all(
                (jwt && isrc ? searchStorefronts : []).map((sf) =>
                    fetch(`https://api.music.apple.com/v1/catalog/${sf}/songs?filter[isrc]=${encodeURIComponent(isrc!)}`, {
                        headers: { Authorization: `Bearer ${jwt}`, Origin: 'https://music.apple.com' },
                        signal: AbortSignal.timeout(10000)
                    })
                        .then((res) => res.json().catch(() => null))
                        .catch(() => null)
                )
            ),
            Promise.all((tokens.title || tokens.artist ? searchStorefronts : []).map((sf) => itunesSearch(q, sf)))
        ]);

        // 1) Official equivalents API (best match per target storefront)
        for (const j of equivResults) {
            for (const s of j?.data ?? []) {
                push(s?.id);
                for (const e of s?.relationships?.equivalents?.data ?? []) push(e?.id);
            }
        }

        // 2) Catalog ISRC filter — one ISRC → every edition in that storefront
        for (const j of isrcResults) {
            for (const s of j?.data ?? []) push(s?.id);
            for (const hit of j?.meta?.filters?.isrc?.[isrc!] ?? []) push(hit?.id);
        }

        // 3) Title+artist search in wrapper storefronts (strict title match)
        const wantTitle = (tokens.title ?? '').trim().toLowerCase();
        const wantArtist = (tokens.artist ?? '').split(/[,&]/)[0].trim().toLowerCase();
        for (const byName of itunesResults) {
            for (const t of byName?.results ?? []) {
                const name = (t.trackName ?? '').trim().toLowerCase();
                const artist = (t.artistName ?? '').toLowerCase();
                const titleOk = !wantTitle || name === wantTitle;
                const artistOk = !wantArtist || artist.includes(wantArtist);
                if (titleOk && artistOk) push(t.trackId);
            }
        }
        return ordered;
    };

    // Preflight the requested adamId; on miss OR inconclusive probe, remap into
    // a wrapper-serveable id. Never proceed with a known-bad id.
    let useId = String(adamId);
    let probe = await probeWrapperFor(useId);
    if (!probe.serving.length) {
        const candidates = await collectRegionCandidates(useId);
        // Probe candidates in parallel chunks rather than one at a time: region
        // exhaustion is the common case, and serial probing multiplied the wait
        // by the candidate count. Priority order is preserved — the first
        // serveable candidate in list order wins within the first chunk that
        // yields one. Beyond 8 candidates the marginal hit rate is noise.
        const capped = candidates.slice(0, 8);
        for (let i = 0; i < capped.length && !probe.serving.length; i += 4) {
            const chunk = capped.slice(i, i + 4);
            const results = await Promise.all(chunk.map((cid) => probeWrapperFor(cid)));
            const hitIndex = results.findIndex((r) => r.serving.length);
            if (hitIndex >= 0) {
                useId = chunk[hitIndex];
                probe = results[hitIndex];
            }
        }
        if (!probe.serving.length && !probe.inconclusive.length) {
            cleanupWork();
            // Structured kind: this answer is deterministic — it must never be
            // regex-misclassified into a retriable transport failure.
            throw new DownloadError(
                'region',
                `track not available in the connected Apple Music account storefront (${wrapperStorefronts.join(',') || storefront}) — region-locked or removed from Apple Music`
            );
        }
    }

    // Correct fleet behavior: never silently use a busy wrapper. Try every
    // serveable/inconclusive candidate in load order; if all slots are owned,
    // return a capacity error so the queue defers this job instead of piling
    // multiple decrypt sessions onto one Apple account.
    const leaseCandidates: Wrapper[] = [];
    for (const w of [...probe.serving, ...probe.inconclusive]) {
        if (!leaseCandidates.some((x) => x.url === w.url)) leaseCandidates.push(w);
    }
    if (!leaseCandidates.length && byLoadOrder[0]) leaseCandidates.push(byLoadOrder[0]);

    let activeWrapper: Wrapper | null = null;
    let waitMs = 0;
    let leaseError: any = null;
    const leaseHolder = `wrapper:${tokens.jobId ?? 'direct'}:${crypto.randomBytes(6).toString('hex')}`;
    for (const candidate of leaseCandidates) {
        try {
            const acquired = await tryAcquireWrapperLease({
                url: candidate.url,
                holder: leaseHolder,
                maxConcurrency: candidate.maxConcurrency ?? 1
            });
            if (acquired.status === 'acquired') {
                activeWrapper = candidate;
                wrapperLease = acquired.lease;
                break;
            }
            waitMs = waitMs ? Math.min(waitMs, acquired.retryAfterMs) : acquired.retryAfterMs;
        } catch (e) {
            leaseError = e;
            break;
        }
    }
    if (!activeWrapper) {
        cleanupWork();
        if (leaseError) throw leaseError;
        throw new AccountCapacityError('Apple decryptor', accountCapacityPollMs(waitMs));
    }

    // amdl cannot authenticate or TLS-pin by itself, so protected remote
    // wrappers are reached through a short-lived loopback proxy. The generated
    // config below uses proxy.url rather than exposing unauthenticated access
    // outside the worker host.
    try {
        wrapperProxy = await openWrapperProxy(activeWrapper);
    } catch (e) {
        cleanupWork();
        throw e;
    }
    // the serving wrapper's region drives storefront + lookup — a us-region
    // wrapper needs us-catalog URLs even when the account storefront is pk
    const useStorefront = activeWrapper.regions?.[0] || storefront;
    annotateToken('apple', mediaToken, {
        region: useStorefront,
        tier: 'unknown',
        tierLabel: 'plan not exposed by Apple media token; entitlement is learned from real downloads'
    });

    // amdl 404s on bare /song/<id> URLs — resolve the canonical album-style URL
    // (…/album/<slug>/<collectionId>?i=<trackId>) via iTunes lookup in the
    // serving storefront so region handling stays consistent.
    const resolveTrackUrl = async (id: string, sf: string): Promise<string> => {
        const lookup = await fetch(`https://itunes.apple.com/lookup?id=${id}&entity=song&country=${sf}`, { signal: AbortSignal.timeout(10000) })
            .then((r) => r.json())
            .catch(() => null);
        const trackViewUrl = lookup?.results?.find((x: any) => x?.trackViewUrl)?.trackViewUrl as string | undefined;
        if (trackViewUrl) return trackViewUrl;
        // catalog API as second chance — returns the region-correct share URL
        try {
            const jwt = await appleDevToken();
            const res = await fetch(`https://api.music.apple.com/v1/catalog/${sf}/songs/${id}`, {
                headers: { Authorization: `Bearer ${jwt}`, Origin: 'https://music.apple.com' },
                signal: AbortSignal.timeout(10000)
            });
            const j = await res.json().catch(() => null);
            const url = j?.data?.[0]?.attributes?.url as string | undefined;
            if (url) return url;
        } catch {}
        return `https://music.apple.com/${sf}/song/${id}`;
    };

    const trackUrl = await resolveTrackUrl(useId, useStorefront);
    const dirPosix = workDir.replace(/\\/g, '/');
    const writeConfig = (q: 'alac-hi' | 'alac' | 'aac') => {
        // convert.* must stay off — a global/default convert-to-mp3 would silently
        // destroy the native ALAC/AAC .m4a the rest of the pipeline expects.
        const config = [
            'general:',
            `  lite-server: "${wrapperProxy?.url ?? activeWrapper.url}"`,
            `  media-user-token: "${mediaToken}"`,
            `  storefront: "${useStorefront}"`,
            `  max-memory-limit: ${AMDL_MAX_MEMORY_LIMIT_MB}`,
            '  exit-on-error: true',
            'media:',
            // 'all' mode avoids Invalid CKC / EOF — narrow manifests drop key streams
            '  get-m3u8-mode: "all"',
            '  alac-fix: true',
            `  alac-max: ${q === 'alac-hi' ? 192000 : 44100}`,
            '  aac-type: "aac-lc"',
            'paths:',
            `  alac: "${dirPosix}/alac"`,
            `  aac: "${dirPosix}/aac"`,
            `  atmos: "${dirPosix}/atmos"`,
            'convert:',
            '  after-download: false',
            '  keep-original: true',
            ''
        ].join('\n');
        const cfgPath = path.join(workDir, `config-${q}.yaml`);
        fs.writeFileSync(cfgPath, config, { mode: 0o600 });
        return cfgPath;
    };

    // Parse amdl --json success payload → absolute audio path (never .json/.lrc).
    const pickAudioFromOutput = (stdout: string, q: 'alac-hi' | 'alac' | 'aac'): { file: string; size: number } | null => {
        const arrMatch = stdout.match(/\[\s*\{[\s\S]*\}\s*\]/);
        if (arrMatch) {
            try {
                const items: { path?: string }[] = JSON.parse(arrMatch[0]);
                for (const it of items) {
                    const p = it.path;
                    if (!p || !/\.(m4a|mp4|aac)$/i.test(p)) continue;
                    const abs = path.isAbsolute(p) ? p : path.join(process.cwd(), p);
                    if (fs.existsSync(abs) && fs.statSync(abs).size > 10_000) return { file: abs, size: fs.statSync(abs).size };
                }
            } catch {}
        }
        const scoped = path.join(workDir, q === 'aac' ? 'aac' : 'alac');
        return fs.existsSync(scoped) ? findAudioFile(scoped) : null;
    };

    // amdl's exit-on-error means a transient CDN reset kills a whole run —
    // retry network-class failures; on persistent ALAC flake, drop to AAC
    // (still Apple .m4a — never another platform).
    const AMDL_RETRYABLE =
        /wsarecv|forcibly closed|ECONNRESET|ECONNABORTED|ETIMEDOUT|i\/o timeout|unexpected EOF|read fragment|stream error|connection reset|failed to get token|decode mdat|Failed to run v4|TLS handshake|broken pipe/i;
    const requestedLadder: Array<'alac-hi' | 'alac' | 'aac'> =
        quality === 'aac' ? ['aac'] : quality === 'alac' ? ['alac', 'aac'] : ['alac-hi', 'alac', 'aac'];

    // audioTraits are useful diagnostics, but they are catalog metadata - not
    // proof. Apple editions can carry stale/incomplete traits, so an absent
    // lossless/hi-res trait must never lower the ceiling. The ladder still
    // probes best-first, while fast stream probing + full decode validation
    // decide what is actually true of the produced artifact.
    const traits = quality === 'aac' ? null : await appleAudioTraits(useId, useStorefront, mediaToken);
    const qualityLadder = requestedLadder;
    if (traits && !traits.has('hi-res-lossless') && qualityLadder.includes('alac-hi')) {
        console.warn(`[apple] ${useId}: audioTraits omit hi-res; treating that as untrusted metadata and validating the maximum rendition instead of lowering the ceiling`);
    }

    type AmdlQuality = 'alac-hi' | 'alac' | 'aac';
    type QualityResult = {
        picked: { file: string; size: number } | null;
        error: string;
        corruptPersistent?: boolean;
        alacRate?: number;
        media?: AudioStreamInfo;
    };

    const runQuality = async (
        q: AmdlQuality,
        signal: AbortSignal | undefined,
        hooks: { onFirstCorrupt?: () => void } = {}
    ): Promise<QualityResult> => {
        // alac-hi and alac share amdl's alac output directory; AAC is separate,
        // which allows the speculative fallback to run beside an ALAC retry.
        const outSub = path.join(workDir, q === 'aac' ? 'aac' : 'alac');
        if (fs.existsSync(outSub)) fs.rmSync(outSub, { recursive: true, force: true });
        const cfgPath = writeConfig(q);
        const args = ['-c', cfgPath, '--json', ...(q === 'aac' ? ['--aac'] : []), trackUrl];
        let qualityErr = '';

        // Retry transient network failures per quality — remote TCG wrappers
        // flake mid-decrypt often enough that a single retry is not enough,
        // but the quality ladder itself is the next tier of retry so cap at 3.
        for (let attempt = 0; attempt < 3; attempt++) {
            if (signal?.aborted) throw new Error('cancelled');
            if (attempt) await sleep(800 * attempt);
            const childRef: { p?: any } = {};
            const killOnAbort = () => {
                try {
                    childRef.p?.kill?.('SIGKILL');
                } catch {}
            };
            signal?.addEventListener('abort', killOnAbort, { once: true });
            const progressTimer = tokens.onProgress
                ? setInterval(() => {
                      const bytes = largestFileSize(workDir);
                      if (bytes > 0) tokens.onProgress?.(bytes);
                  }, 700)
                : null;
            let run: { out: string; err: string; code: number | null };
            try {
                // Apple's CDN intermittently terminates long Go HTTP/2 streams
                // (GOAWAY/INTERNAL_ERROR) mid-fragment. amdl's Go transport can
                // use HTTP/1.1 instead; the byte-range requests remain the same,
                // but avoid that reproducible stream-reset failure mode.
                const godebug = [process.env.GODEBUG, 'http2client=0'].filter(Boolean).join(',');
                run = await runNativeToolFull(amdl, args, { GODEBUG: godebug }, TIMEOUT_MS, childRef);
            } finally {
                if (progressTimer) clearInterval(progressTimer);
                try {
                    signal?.removeEventListener('abort', killOnAbort);
                } catch {}
            }
            if (signal?.aborted) {
                const reason = (signal.reason as any)?.message;
                throw new Error(reason || 'cancelled');
            }
            const { out: o, err, code } = run;
            // Non-zero exits can leave a playable-looking truncated MP4 behind.
            // Never accept it as a successful full track — treat the run as failed
            // and let the retry/quality ladder decide whether it was transient.
            const picked = code === 0 ? pickAudioFromOutput(o, q) : null;
            if (picked && isM4aMagic(picked.file) && picked.size > 10_000) {
                // Fast objective identity first: amdl/config/Apple metadata bugs
                // must not let an AAC encode pass through an ALAC tier. A null
                // probe is inconclusive, not a rejection - decode validation below
                // remains the deeper integrity gate.
                const media = await probeAudioStreamInfo(picked.file, ffmpegBin(), { timeoutMs: 10_000 });
                if (media?.codec && q !== 'aac' && media.codec !== 'alac') {
                    qualityErr = `${q} returned ${appleQualityLabel(media)} instead of ALAC - refusing lossy audio in a lossless tier`;
                    console.warn(`[apple] ${useId}: ${qualityErr}`);
                    try {
                        fs.unlinkSync(picked.file);
                    } catch {}
                    return { picked: null, error: qualityErr };
                }

                // amdl/alac-fix can still emit a structurally plausible MP4 whose
                // ALAC packets are damaged (the Love Story incident: a full-length
                // file that turned into thousands of decode errors mid-track).
                // Validate BEFORE accepting this quality tier. Otherwise the outer
                // pipeline rejects the artifact after amdl has already committed to
                // ALAC, retries the same broken rendition forever, and never tests
                // whether AAC is the best valid Apple rendition.
                const scan = process.env.DECODE_VALIDATE === '0'
                    ? { verdict: 'inconclusive' as const }
                    : await scanFileDecode(picked.file, ffmpegBin(), { timeoutMs: Math.min(TIMEOUT_MS, 180_000) });
                if (scan.verdict !== 'corrupt') {
                    if (media?.codec) console.log(`[apple] ${useId}: accepted ${q} as ${appleQualityLabel(media)}`);
                    return { picked, error: '', media: media ?? undefined };
                }

                qualityErr = `decode validation failed for ${q}: ${scan.detail ?? 'bitstream damage'}`;
                console.warn(`[apple] amdl ${q} attempt ${attempt + 1} produced corrupt audio: ${sanitizeToolLog(qualityErr)}`);
                const alacRate = q === 'alac-hi' && attempt === 1 ? (media?.sampleRate ?? await probeAlacSampleRate(picked.file)) : 0;
                try {
                    fs.unlinkSync(picked.file);
                } catch {}
                // One reproduction protects against transient wrapper/fragment
                // damage. As soon as the first corruption is proven, the AAC
                // fallback starts in parallel; if the ALAC retry also fails,
                // AAC is usually already finished instead of starting from zero.
                if (attempt === 0) {
                    hooks.onFirstCorrupt?.();
                    continue;
                }
                await markAppleRenditionBad(useId, q);
                return { picked: null, error: qualityErr, corruptPersistent: true, alacRate };
            }
            qualityErr = (err.trim() || o.trim() || `amdl exit code ${code}`).slice(-800);
            console.warn(`[apple] amdl ${q} attempt ${attempt + 1} failed: ${sanitizeToolLog(qualityErr)}`);
            const hiResAssetStall = q === 'alac-hi' && /decode mdat pos \d+: response timed out/i.test(qualityErr);
            if (hiResAssetStall) break;
            if (!AMDL_RETRYABLE.test(qualityErr) && attempt >= 1) break; // non-network after a retry → next quality
            if (!AMDL_RETRYABLE.test(qualityErr) && attempt === 0) break;
        }
        return { picked: null, error: qualityErr || `amdl ${q} produced no audio` };
    };

    type AacPrefetch = { promise: Promise<QualityResult>; ctl: AbortController };
    const aacPrefetchBox: { current: AacPrefetch | null } = { current: null };
    let aacPrefetchStarting: Promise<void> | null = null;
    const startAacPrefetch = () => {
        if (aacPrefetchStarting || aacPrefetchBox.current || !qualityLadder.includes('aac') || tokens.signal?.aborted) return;
        const wrapper = activeWrapper;
        if (!wrapper || (wrapper.maxConcurrency ?? 1) < 2) return;
        // The speculative fallback consumes a real decryptor slot. Acquire a
        // second atomic lease instead of oversubscribing the Apple account;
        // when the fleet only has capacity 1, AAC simply waits for the normal
        // serial ladder.
        aacPrefetchStarting = (async () => {
            let extraLease: WrapperLease | null = null;
            try {
                const acquired = await tryAcquireWrapperLease({
                    url: wrapper.url,
                    holder: `${leaseHolder}:aac`,
                    maxConcurrency: wrapper.maxConcurrency ?? 1
                });
                if (acquired.status !== 'acquired') return;
                extraLease = acquired.lease;
                if (aacPrefetchBox.current || found || tokens.signal?.aborted) return;
                const ctl = new AbortController();
                const leaseForRun = extraLease;
                const propagate = () => ctl.abort((tokens.signal as any)?.reason);
                tokens.signal?.addEventListener('abort', propagate, { once: true });
                const promise = (async () => {
                    try {
                        return await runQuality('aac', ctl.signal);
                    } catch (e: any) {
                        return { picked: null, error: e?.message || 'AAC prefetch failed' };
                    } finally {
                        try {
                            tokens.signal?.removeEventListener('abort', propagate);
                        } catch {}
                        void leaseForRun.release().catch(() => false);
                    }
                })();
                if (found || tokens.signal?.aborted) {
                    ctl.abort((tokens.signal as any)?.reason ?? new Error('AAC fallback no longer needed'));
                    await promise;
                    return;
                }
                aacPrefetchBox.current = { promise, ctl };
                extraLease = null; // ownership moved into the prefetch promise
                console.warn(`[apple] ${useId}: first ALAC corruption detected - warming AAC fallback using a spare decryptor slot`);
            } catch {
                // No prefetch is only a missed optimization; the serial ladder
                // remains the correctness path.
            } finally {
                if (extraLease) void extraLease.release().catch(() => false);
            }
        })().finally(() => {
            aacPrefetchStarting = null;
        });
    };

    let found: { file: string; size: number } | null = null;
    let foundMedia: AudioStreamInfo | undefined;
    let lastErr = '';
    let skipStandardAlac = false;
    for (const q of qualityLadder) {
        if (q === 'alac' && skipStandardAlac) {
            lastErr = 'standard ALAC skipped because the identical 44.1kHz hi-res ALAC rendition already failed decode validation twice';
            console.warn(`[apple] ${useId}: skipping redundant standard ALAC after 44.1kHz alac-hi corruption`);
            continue;
        }
        if (await isAppleRenditionBad(useId, q)) {
            lastErr = `${q} previously failed decode validation for this recording — skipping directly to the next valid Apple rendition`;
            console.warn(`[apple] ${useId}: ${lastErr}`);
            continue;
        }

        const prefetch = q === 'aac' ? aacPrefetchBox.current : null;
        const result = prefetch
            ? await prefetch.promise
            : await runQuality(q, tokens.signal, { onFirstCorrupt: q !== 'aac' ? startAacPrefetch : undefined });
        if (prefetch) aacPrefetchBox.current = null;
        if (tokens.signal?.aborted) {
            const reason = (tokens.signal.reason as any)?.message;
            throw new Error(reason || 'cancelled');
        }
        if (result.error) lastErr = result.error;
        if (result.corruptPersistent && q === 'alac-hi' && result.alacRate && result.alacRate <= 44100) {
            skipStandardAlac = true;
            await markAppleRenditionBad(useId, 'alac');
        }
        if (result.picked) {
            found = result.picked;
            foundMedia = result.media;
            break;
        }
    }

    // Never leave a speculative child running while the shared work directory is
    // deleted. If ALAC won the race, the fallback is waste and is cancelled;
    // its partial output is then removed with the work dir.
    if (aacPrefetchStarting) await aacPrefetchStarting;
    if (aacPrefetchBox.current) {
        aacPrefetchBox.current.ctl.abort(new Error('AAC fallback no longer needed'));
        await aacPrefetchBox.current.promise;
    }

    if (!found) {
        cleanupWork();
        throw new Error(`amdl failed: ${lastErr || 'no audio produced'}`);
    }
    if (!isM4aMagic(found.file)) {
        cleanupWork();
        throw new Error('amdl produced a non-m4a file — refusing to serve (Apple audio must be .m4a)');
    }
    // Always ship as .m4a regardless of amdl's on-disk name (.mp4 / .m4a)
    const dest = tmpOutPath('apple-native', 'm4a');
    fs.renameSync(found.file, dest);
    cleanupWork();
    return { file: dest, size: fs.statSync(dest).size, format: 'm4a', media: foundMedia };
}

// ------------------ Amazon Music (direct gateway download) ------------------
//
// The amz.dezalty.com gateway holds the user's Amazon session (JWT in Settings or
// AMAZON_MUSIC_TOKEN). It resolves DASH streams + PSSH per track. Decryption key:
// 1) gateway POST /widevine/key — instant when the operator loads a server WVD
// 2) local tools/amz-license.py — pywidevine + a user-supplied .wvd in data/
// Segments are fetched with Range requests, then ffmpeg remuxes/decrypts.

const AMAZON_GW = 'https://amz.dezalty.com';

async function gwFetch<T>(path: string, token: string, opts: { method?: string; json?: any } = {}, retried = false): Promise<T> {
    const axios = (await import('axios')).default;
    try {
        const res = await axios({
            url: `${AMAZON_GW}${path}`,
            method: opts.method ?? 'GET',
            data: opts.json,
            headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(opts.json ? { 'Content-Type': 'application/json' } : {}) },
            timeout: 30000
        });
        return (res.data?.data ?? res.data) as T;
    } catch (e: any) {
        const status = e?.response?.status;
        const detail = `${e?.response?.data?.detail?.code ?? ''} ${e?.response?.data?.detail?.message ?? ''}`;
        // Auth failures occasionally surface as 403 on the gateway. Refresh once
        // for all auth-class responses; repeated 403s then mean entitlement.
        if ((status === 401 || status === 422 || status === 403) && !retried) {
            const { refreshAmazonToken } = await import('./amazon');
            const fresh = await refreshAmazonToken(token);
            if (fresh && fresh !== token) return gwFetch(path, fresh, opts, true);
        }
        if (status === 401 || status === 422 || /session_(expired|invalid)|token.*(expired|invalid)/i.test(detail)) {
            throw new Error('Amazon token expired — get a fresh session JWT at amz.dezalty.com');
        }
        if (status === 503 && /wvd/i.test(JSON.stringify(e?.response?.data ?? ''))) {
            throw new Error('__GATEWAY_NO_WVD__');
        }
        throw new Error(`Amazon gateway error ${status ?? ''}: ${e?.response?.data?.detail?.message ?? e?.message ?? 'unknown'}`);
    }
}

type AmazonStream = {
    codecs?: string;
    audio_sampling_rate?: number;
    bit_depth?: number;
    bandwidth?: number;
    mime_type?: string;
    base_url?: string;
    quality?: string;
    quality_human?: string;
    track_type?: string;
    pssh?: string;
    segments?: { initialization_range?: string | null; media_range?: string | null }[];
};

// Pick the best stream for the requested quality. Labels are useful but not
// sufficient: codec, bit depth, sample rate and bandwidth are objective fields
// and break ties when Amazon's tier naming is incomplete or misleading.
function pickAmazonStream(streams: AmazonStream[], requested: string): AmazonStream {
    if (!streams.length) throw new Error('no streams returned');
    const pref: Record<string, string[]> = {
        Max: ['UHD', 'HD', 'SD'],
        Master: ['UHD', 'HD', 'SD'],
        High: ['HD', 'UHD', 'SD'],
        Normal: ['SD', 'HD', 'UHD'],
        Medium: ['SD', 'HD', 'UHD'],
        Low: ['SD', 'HD', 'UHD'],
        Free: ['SD', 'HD', 'UHD'],
        'Atmos_EC-3': ['EC3'],
        'Atmos_AC-4': ['AC4']
    };
    const codecScore = (s: AmazonStream) => (/flac/i.test(s.codecs ?? '') ? 40 : /alac/i.test(s.codecs ?? '') ? 35 : /aac|mp4a/i.test(s.codecs ?? '') ? 10 : /ec-?3|ac-?4/i.test(s.codecs ?? '') ? 5 : 0);
    const objectiveScore = (s: AmazonStream) =>
        codecScore(s) * 1_000_000_000 +
        (Number(s.bit_depth ?? 0) || 0) * 10_000_000 +
        (Number(s.audio_sampling_rate ?? 0) || 0) * 100 +
        Math.min(9_999_999, Number(s.bandwidth ?? 0) || 0);
    const order = pref[requested] ?? ['HD', 'UHD', 'SD'];
    for (const tier of order) {
        const matches = streams.filter((s) => (s.quality ?? '').startsWith(tier) || s.track_type === tier);
        if (matches.length) return matches.reduce((a, b) => (objectiveScore(b) > objectiveScore(a) ? b : a));
    }
    return streams.reduce((a, b) => (objectiveScore(b) > objectiveScore(a) ? b : a));
}

// Download the encrypted fMP4. CloudFront throttles single connections hard from
// some networks — fetch the segment byte-ranges in parallel when they're listed,
// else fall back to one whole-file GET.
async function fetchAmazonStream(stream: AmazonStream, dest: string): Promise<number> {
    const axios = (await import('axios')).default;
    if (!stream.base_url) throw new Error('stream has no base_url');

    const ranges = amazonSegmentRanges(stream.segments);

    if (ranges.length > 1) {
        const fd = fs.openSync(dest, 'w');
        let total = 0;
        try {
            const PARTS = 6;
            for (let i = 0; i < ranges.length; i += PARTS) {
                const batch = ranges.slice(i, i + PARTS);
                const getRange = async (range: string) => {
                    let last: any = null;
                    for (let attempt = 0; attempt < 8; attempt++) {
                        try {
                            return await axios.get(stream.base_url!, { headers: { Range: `bytes=${range}` }, responseType: 'arraybuffer', timeout: 180000 });
                        } catch (e: any) {
                            last = e;
                            const transient = /ECONNRESET|ECONNABORTED|ETIMEDOUT|ECONNREFUSED|EPIPE|ENETRESET|ENETUNREACH|socket|terminated|fetch failed|network/i.test(String(e?.code ?? '') + ' ' + String(e?.message ?? '')) || [408, 429].includes(e?.response?.status) || (e?.response?.status ?? 0) >= 500;
                            if (!transient || attempt === 7) throw e;
                            await sleep(Math.min(15000, 1000 * 2 ** attempt));
                        }
                    }
                    throw last;
                };
                const parts = await Promise.all(batch.map((r) => getRange(r)));
                for (let j = 0; j < parts.length; j++) {
                    const [start] = batch[j].split('-').map(Number);
                    fs.writeSync(fd, Buffer.from(parts[j].data), 0, parts[j].data.byteLength, start);
                    total += parts[j].data.byteLength;
                }
            }
        } finally {
            fs.closeSync(fd);
        }
        return total;
    }

    // Whole-file fallback: stream to disk. The previous arraybuffer path held
    // the complete encrypted track in worker memory before writing it, which is
    // exactly what the production file-backed pipeline is designed to avoid.
    const res = await axios.get(stream.base_url, { responseType: 'stream', timeout: 300000 });
    let total = 0;
    res.data.on('data', (chunk: Buffer) => {
        total += chunk.length;
    });
    await pipeline(res.data, fs.createWriteStream(dest));
    return total;
}

// Resolve the Widevine content key. The local path (pywidevine + user .wvd +
// the mobile session's signed license call) is fully independent of the hosted
// gateway, so prefer it whenever the device key exists; the gateway remains as
// a fallback for deployments that never provisioned a WVD.
export async function amazonWidevineKey(pssh: string, token: string, rid = '', asin = ''): Promise<string> {
    // Hosted workers receive the session export and device key as env vars; the
    // Python license helper expects real files under data/. Sessions can also be
    // imported through the web admin after this worker booted, so refresh the
    // Redis-backed copy before spending a license round-trip.
    materializeSessions();
    await hydrateSessionsFromRedis(true).catch(() => {});
    const localKey = async (): Promise<string> => {
        const line = await runNativeTool(PY_BIN, [path.join(process.cwd(), 'tools', 'amz-license.py'), pssh, '--rid', rid, '--asin', asin], PY_ENV, 60000);
        const m = line.trim().match(/^([0-9a-fA-F]{32}):([0-9a-fA-F]{32})$/);
        if (!m) throw new Error(`license tool returned unexpected output: ${line.slice(0, 200)}`);
        return m[2]; // the content key hex
    };
    const gatewayKey = async (): Promise<string> => {
        if (!token) throw new Error('no gateway token');
        const res = await gwFetch<{ key?: string }>('/widevine/key', token, { method: 'POST', json: { pssh } });
        if (res?.key) return res.key;
        throw new Error('gateway returned no key');
    };
    const wvdExists = fs.existsSync(path.join(process.cwd(), 'data', 'amazon-device.wvd'));
    const order = wvdExists ? [localKey, gatewayKey] : [gatewayKey, localKey];
    let firstErr: any = null;
    for (const step of order) {
        try {
            return await step();
        } catch (e: any) {
            firstErr ??= e;
            // Entitlement denials are account truths — the other path uses the
            // same account and would fail identically, so don't retry them.
            if (/CUSTOMER_NOT_ELIGIBLE|REQUEST_BLOCKED|not eligible/i.test(e?.message ?? '')) throw e;
        }
    }
    throw firstErr ?? new Error('Amazon Widevine key resolution failed');
}

export type AmazonQuality = 'Max' | 'Master' | 'High' | 'Normal' | 'Medium' | 'Low' | 'Free' | 'Atmos_EC-3' | 'Atmos_AC-4';

// Resolve the chosen stream + its Widevine key — fails fast on ineligible accounts
// before any bytes move. Exported for the streaming download path.
const isAmazonIneligible = (e: any) => /CUSTOMER_NOT_ELIGIBLE|REQUEST_BLOCKED|customer is not eligible|not eligible|NOT_ELIGIBLE/i.test(e?.message ?? '');

// Resolve the chosen stream + its Widevine key. Amazon licenses carry the tier
// entitlement — a Free/SD-only account gets CUSTOMER_NOT_ELIGIBLE on HD/UHD at
// license time, so the ladder walks down until the account is actually served.
// The license must be proven here; the stream endpoint alone over-reports tiers
// that Amazon later refuses to license.
// Direct mobile-API resolution: signs getDashManifestsV2 with the exported
// session in data/amazon-session.json — no dependence on the hosted gateway
// or its JWT at all. Returns the best (lossless-preferred) representation.
async function resolveAmazonDirect(asin: string): Promise<AmazonStream> {
    materializeSessions();
    await hydrateSessionsFromRedis(true).catch(() => {});
    const out = await runNativeTool(PY_BIN, [path.join(process.cwd(), 'tools', 'amz-manifest.py'), asin], PY_ENV, 90000);
    const line = out.trim().split('\n').pop() ?? '';
    let picked: AmazonStream;
    try {
        picked = JSON.parse(line);
    } catch {
        throw new Error(`Amazon manifest tool returned unexpected output: ${line.slice(0, 160)}`);
    }
    if (!picked?.base_url) throw new Error('direct Amazon manifest has no usable stream URL');
    if (!picked?.pssh) throw new Error('direct Amazon manifest has no PSSH — unexpected unencrypted content');
    return picked;
}

export async function resolveAmazonStreams(asin: string, quality: AmazonQuality, tokens: { amazonToken?: string }) {
    let token = tokens.amazonToken || pickToken('amazon') || process.env.AMAZON_MUSIC_TOKEN;
    const { amazonToken } = await import('./amazon');
    if (token) token = (await amazonToken({ tokens }).catch(() => token)) || token;

    let gatewayErr: any = null;
    if (token) {
        const ladder = [...new Set<AmazonQuality>([quality === 'Master' ? 'Max' : quality, 'High', 'Normal', 'Medium', 'Low', 'Free'])];
        let lastErr: any = null;
        let ineligibleSeen = false;
        for (const q of ladder) {
            try {
                const raw = await gwFetch<AmazonStream[] | { streams?: AmazonStream[] }>(`/tracks/${encodeURIComponent(asin)}/streams/${encodeURIComponent(q)}`, token);
                const streamList = Array.isArray(raw) ? raw : raw.streams ?? [];
                const picked = Array.isArray(streamList) && streamList.length ? pickAmazonStream(streamList, q) : (raw as any).stream ?? (raw as any);
                if (!picked?.base_url) throw new Error('no usable Amazon stream for this track');
                const pssh = picked.pssh;
                if (!pssh) throw new Error('stream has no PSSH — unexpected unencrypted content');
                const rid = /[?&]r=([0-9a-f-]+)/i.exec(picked.base_url ?? '')?.[1] ?? '';
                const key = await amazonWidevineKey(pssh, token, rid, asin);
                return { picked, keyP: Promise.resolve(key), token };
            } catch (e: any) {
                if (isAmazonIneligible(e)) {
                    lastErr = e;
                    ineligibleSeen = true;
                    continue; // account can't license this tier — try the next one down
                }
                gatewayErr = e;
                break; // infrastructure failure — don't hammer every tier, go direct
            }
        }
        if (!gatewayErr && ineligibleSeen) {
            gatewayErr = new Error(
                `Amazon did not license any stream tier for this track (all ladder tiers denied) — the linked account may need Amazon Music Unlimited, or this track may not be available on its current plan. ${lastErr?.message?.slice(0, 120) ?? ''}`
            );
        }
    } else {
        gatewayErr = new Error('no Amazon gateway token configured');
    }

    // Direct mobile path — the entitlement-filtered manifest already reflects
    // what this account may play, so there is no quality ladder to walk here.
    try {
        const picked = await resolveAmazonDirect(asin);
        const rid = /[?&]r=([0-9a-f-]+)/i.exec(picked.base_url ?? '')?.[1] ?? '';
        const key = await amazonWidevineKey(picked.pssh!, token ?? '', rid, asin);
        return { picked, keyP: Promise.resolve(key), token: token ?? '' };
    } catch (directErr: any) {
        if (isAmazonIneligible(directErr)) throw directErr;
        throw new Error(
            `Amazon resolution failed — gateway: ${(gatewayErr?.message ?? 'unavailable').slice(0, 110)}; direct: ${(directErr?.message ?? 'unknown').slice(0, 160)}`
        );
    }
}

export async function downloadAmazonNative(asin: string, quality: AmazonQuality, tokens: { amazonToken?: string }): Promise<NativeResult> {
    const { picked, keyP } = await resolveAmazonStreams(asin, quality, tokens);

    // fetch encrypted bytes after the license round-trip has proven entitlement
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amz-'));
    const encPath = path.join(workDir, 'enc.mp4');
    try {
        const [, key] = await Promise.all([fetchAmazonStream(picked, encPath), keyP]);
        // decrypt + remux with stream copy only. Re-encoding AAC/EC3 into FLAC
        // would fabricate a lossless container around lossy audio — the exact
        // misrepresentation this pipeline must never ship. If the native codec
        // cannot be copied into its honest container, fail rather than disguise it.
        const isFlac = (picked.codecs ?? '').toLowerCase().includes('flac');
        const outExt = isFlac ? 'flac' : 'm4a';
        const dest = tmpOutPath('amazon-native', outExt);
        const ff = ffmpegBin();
        await runNativeTool(ff, ['-y', '-decryption_key', key, '-i', encPath, '-vn', '-c:a', 'copy', dest], {}, 120000);
        if (!fs.existsSync(dest) || fs.statSync(dest).size < 10000) throw new Error('ffmpeg produced no output');
        return { file: dest, size: fs.statSync(dest).size, format: outExt };
    } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
    }
}
