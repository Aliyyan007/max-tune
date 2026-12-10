import axios from 'axios';
import crypto from 'crypto';
import { pickToken, admin, hydrateTokenPoolFromRedis } from '@/lib/token-pool';
import fs from 'fs';
import path from 'path';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { baseAlbum, baseArtist, baseTrack, emptyArtistResults, emptyResults, mapLimit, proxiedImg, toEpochSeconds, toDateString } from './normalize';
import type { DownloadHint, DownloadInfo, PlatformAdapter, RequestContext } from './types';
import type { FetchedQobuzAlbum, QobuzTrack } from '@/lib/qobuz-dl';

// Amazon Music Unlimited real audio: FLAC HD (16/44.1-48) up to UltraHD (24/96-192)

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';
const GATEWAY = 'https://amz.dezalty.com'; // hosted Amazon Music API â€” the amz CLI's backend

type AmazonConfig = { accessToken: string; deviceId: string; sessionId: string; version: string; csrf: { token: string; ts: string; rnd: string }; at: number };
let cfg: AmazonConfig | null = null;

// Optional SOCKS5 proxy â€” Amazon's anonymous catalog API geo-rejects unsupported regions
function amazonAxiosOpts() {
    const proxy = process.env.SOCKS5_PROXY;
    if (proxy) {
        try {
            const agent = new SocksProxyAgent(proxy);
            return { httpAgent: agent, httpsAgent: agent };
        } catch {}
    }
    return {};
}

async function getConfig(): Promise<AmazonConfig> {
    if (cfg && Date.now() - cfg.at < 30 * 60 * 1000) return cfg;
    const res = await axios.get('https://music.amazon.com/config.json', {
        headers: { Origin: 'https://music.amazon.com', Referer: 'https://music.amazon.com/', 'User-Agent': UA },
        timeout: 15000,
        ...amazonAxiosOpts()
    });
    cfg = { ...res.data, at: Date.now() };
    return cfg!;
}

// ------------------ gateway (account token) ------------------

// The gateway JWT is itself a JWT with an `exp` claim. Validate it locally and
// refresh shortly before expiry instead of waiting for every first request to fail.
export function amazonTokenExpiring(token: string, withinMs = 5 * 60 * 1000): boolean {
    try {
        const part = token.split('.')[1];
        if (!part) return false;
        const payload = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
        return typeof payload.exp === 'number' && payload.exp * 1000 < Date.now() + withinMs;
    } catch {
        return false;
    }
}

const candidateAmazonToken = (ctx?: RequestContext) => ctx?.tokens.amazonToken || pickToken('amazon') || process.env.AMAZON_MUSIC_TOKEN || '';

export async function amazonToken(ctx?: RequestContext): Promise<string> {
    const candidate = candidateAmazonToken(ctx);
    if (!candidate) return '';
    if (!amazonTokenExpiring(candidate)) return candidate;
    // Another Render process may already have refreshed this credential. The
    // worker mirrors its pool into Redis, so pull that shared copy before
    // spending another gateway login round-trip here.
    await hydrateTokenPoolFromRedis().catch(() => false);
    const shared = candidateAmazonToken(ctx);
    if (shared && !amazonTokenExpiring(shared)) return shared;
    return (await refreshAmazonToken(shared || candidate)) ?? candidate;
}

// The JWT caps at 30d, but the exported website cookies live for months — store the
// session export once (data/amazon-session.json) and re-mint fresh JWTs on auth failures.
const SESSION_FILE = path.join(process.cwd(), 'data', 'amazon-session.json');
let refreshing: Promise<string | null> | null = null;

function amazonCookieObject(input: any): Record<string, string> | null {
    if (Array.isArray(input)) {
        const out: Record<string, string> = {};
        for (const cookie of input) {
            if (cookie?.name) out[String(cookie.name)] = String(cookie.value ?? '');
        }
        return Object.keys(out).length ? out : null;
    }
    if (input && typeof input === 'object' && Object.keys(input).length) return input;
    return null;
}

function normalizedAmazonSession(payload: any): any | null {
    if (!payload || typeof payload !== 'object') return null;
    const websiteCookies = amazonCookieObject(payload.website_cookies) ?? amazonCookieObject(payload.cookies);
    if (!websiteCookies) return null;
    return { ...payload, website_cookies: websiteCookies };
}

function storeToken(token: string, staleToken?: string) {
    process.env.AMAZON_MUSIC_TOKEN = token;
    // The credential pool is mirrored to Redis, unlike process.env/.env which
    // are local to whichever web/worker process happened to refresh first.
    try {
        admin.add('amazon', token, 'auto-refresh');
        // A refreshed token can already exist from another worker/process — make
        // sure it is active, then stop rotating the expired credential it replaced.
        admin.toggle('amazon', token, false);
        if (staleToken && staleToken !== token) admin.toggle('amazon', staleToken, true);
    } catch {}
    try {
        const envPath = path.join(process.cwd(), '.env');
        let c = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf-8') : '';
        if (/^AMAZON_MUSIC_TOKEN=/m.test(c)) c = c.replace(/^AMAZON_MUSIC_TOKEN=.*/m, `AMAZON_MUSIC_TOKEN=${token}`);
        else c = c.trimEnd() + `\nAMAZON_MUSIC_TOKEN=${token}\n`;
        fs.writeFileSync(envPath, c, { mode: 0o600 });
    } catch {}
}

export async function refreshAmazonToken(staleToken?: string): Promise<string | null> {
    refreshing ??= (async () => {
        try {
            // env first (hosted deploys ship the session as AMAZON_SESSION_JSON), then
            // the file, then the shared Redis copy written by whichever process last
            // exported it. A malformed or partial earlier source must not shadow a
            // valid later one — Render env values are easy to truncate or stale-copy.
            const usable = (candidate: string | null | undefined) => {
                if (!candidate) return null;
                try {
                    const parsed = JSON.parse(candidate);
                    return (amazonCookieObject(parsed.website_cookies) ?? amazonCookieObject(parsed.cookies)) ? candidate : null;
                } catch {
                    return null;
                }
            };
            let raw = usable(process.env.AMAZON_SESSION_JSON) ?? usable(fs.existsSync(SESSION_FILE) ? fs.readFileSync(SESSION_FILE, 'utf-8') : null);
            if (!raw) {
                try {
                    const { kvGet } = await import('../queue');
                    raw = usable(await kvGet('session:amazon'));
                } catch {}
            }
            if (!raw) return null;
            const session = JSON.parse(raw);
            const cookies = amazonCookieObject(session.website_cookies) ?? amazonCookieObject(session.cookies);
            if (!cookies) return null;
            const res = await axios.post(
                `${GATEWAY}/auth/login`,
                { content: JSON.stringify(cookies), format: 'json', expires_in: 2592000 },
                { headers: { 'Content-Type': 'application/json' }, timeout: 30000 }
            );
            const newToken = res.data?.data?.access_token ?? res.data?.access_token ?? res.data?.token;
            if (!newToken) return null;
            storeToken(String(newToken), staleToken);
            return String(newToken);
        } catch {
            return null;
        } finally {
            // release the lock on the next tick so the in-flight retry uses the fresh token
            setTimeout(() => (refreshing = null), 0);
        }
    })();
    return refreshing;
}

// Snapshot the gateway's Amazon session once per token — the exported cookies
// are what let us re-mint JWTs long after the current one expires.
let sessionExportedFor: string | null = null;
async function ensureSessionExport(token: string) {
    if (sessionExportedFor === token) return;
    try {
        const res = await axios.get(`${GATEWAY}/auth/export`, { headers: { Authorization: `Bearer ${token}` }, timeout: 15000 });
        const payload = res.data?.data ?? res.data;
        const session = normalizedAmazonSession(payload);
        if (session) {
            let existingFile: any = null;
            try {
                existingFile = fs.existsSync(SESSION_FILE) ? JSON.parse(fs.readFileSync(SESSION_FILE, 'utf-8')) : null;
            } catch {}
            const fileSession = existingFile && typeof existingFile === 'object'
                ? { ...existingFile, ...session, website_cookies: session.website_cookies }
                : session;
            const serialized = JSON.stringify(fileSession, null, 2);
            fs.mkdirSync(path.dirname(SESSION_FILE), { recursive: true });
            fs.writeFileSync(SESSION_FILE, serialized, { mode: 0o600 });
            // durable copy — Render's disk is ephemeral and the worker is a
            // separate process; without this a redeploy loses the session. The
            // gateway export only carries website cookies, so merge rather than
            // overwrite a richer imported session that also has mobile license material.
            void (async () => {
                const q = await import('../queue');
                let outgoing = serialized;
                try {
                    const existingRaw = await q.kvGet('session:amazon');
                    const existing = existingRaw ? JSON.parse(existingRaw) : null;
                    if (existing && typeof existing === 'object') {
                        outgoing = JSON.stringify({ ...existing, ...session, website_cookies: session.website_cookies }, null, 2);
                    }
                } catch {}
                await q.kvSet('session:amazon', outgoing);
            })().catch(() => {});
            sessionExportedFor = token;
        }
    } catch {}
}

async function gwGet(path: string, params: Record<string, any>, token: string, retried = false): Promise<any> {
    try {
        const res = await axios.get(`${GATEWAY}${path}`, {
            params,
            headers: { Authorization: `Bearer ${token}` },
            timeout: 30000
        });
        const d = res.data;
        void ensureSessionExport(token);
        return d?.data ?? d; // gateway wraps payloads in {data: ...}
    } catch (e: any) {
        const status = e?.response?.status;
        const detail = `${e?.response?.data?.detail?.code ?? ''} ${e?.response?.data?.detail?.message ?? ''}`;
        // Some gateway deployments report an expired/invalid session as 403 rather
        // than 401. Refresh once for every auth-class response; if the retry still
        // returns 403, the remaining explanation is entitlement, not staleness.
        if ((status === 401 || status === 422 || status === 403) && !retried) {
            const fresh = await refreshAmazonToken(token);
            if (fresh && fresh !== token) return gwGet(path, params, fresh, true);
        }
        if (status === 401 || status === 422 || /session_(expired|invalid)|token.*(expired|invalid)/i.test(detail)) {
            throw new Error('Amazon token expired — get a fresh session JWT at amz.dezalty.com');
        }
        if (status === 403) throw new Error('Amazon rejected this token — the linked account needs Amazon Music Unlimited');
        throw new Error(`Amazon gateway error ${status ?? ''}: ${e?.response?.data?.detail?.message ?? e?.message ?? 'unknown'}`);
    }
}

// Honest per-item quality from the gateway's contentEncoding flags (real Amazon capabilities)
function amazonQuality(enc: string[] | undefined) {
    if (Array.isArray(enc) && enc.includes('uhdAvailable')) return { maximum_bit_depth: 24, maximum_sampling_rate: 192, hires: true, audio_label: 'FLAC UltraHD · up to 24-bit/192kHz' };
    if (Array.isArray(enc) && enc.includes('hdAvailable')) return { maximum_bit_depth: 16, maximum_sampling_rate: 44.1, hires: true, audio_label: 'FLAC HD · 16-bit/44.1kHz+' };
    return { maximum_bit_depth: 16, maximum_sampling_rate: 44.1, hires: false, audio_label: 'FLAC HD/UltraHD · up to 24-bit/192 kHz' };
}

function amazonGenre(g: any) {
    const name = typeof g === 'string' ? g : g?.name ?? '';
    return { path: [], color: '', name, id: 0 };
}

// Normalize any Amazon catalog object (gateway or widget-template item) into our track shape
function normAmazonTrack(t: any): QobuzTrack | null {
    // widget shape: primaryText.{text}, secondaryText (artist string), iconButton.observer.storageKey = "albumAsin:trackAsin"
    let asin = t.asin ?? t.ASIN ?? t.identifier ?? t.id;
    let albumAsin = t.albumAsin ?? t.album?.asin ?? t.album?.id;
    const storageKey = t.iconButton?.observer?.storageKey;
    if (!asin && storageKey) [albumAsin, asin] = String(storageKey).split(':');
    const title = t.title ?? t.trackTitle ?? t.name ?? t.primaryText?.text ?? t.primaryText;
    const artist = t.artist ?? t.artistName ?? t.artists?.[0]?.name ?? t.secondaryText?.text ?? t.secondaryText ?? '';
    // gateway shape guards: a real track has duration + its own artist/album context; albums
    // carry track_count/release_date, artists carry only name+image — reject those nodes
    const looksLikeTrack = t.duration != null || t.duration_seconds != null || t.track_num != null || t.trackNum != null || t.album != null || t.isrc != null || t.iconButton?.observer?.storageKey != null;
    const looksLikeContainer = t.track_count != null || t.tracks != null || (t.artist == null && t.artists == null && t.secondaryText == null && t.primaryText == null);
    if (!title || !asin || !looksLikeTrack || looksLikeContainer) return null;
    const artistName = typeof artist === 'string' ? artist : artist?.name ?? artist?.text ?? '';
    const artistId = t.artist?.asin ?? t.artist?.id ?? t.artists?.[0]?.asin ?? t.artists?.[0]?.id ?? t.secondaryLink?.deeplink?.split('/artists/')[1]?.split('/')[0] ?? 0;
    const dur =
        (t.duration ??
        t.duration_seconds ??
        t.durationInSeconds ??
        Math.round((t.durationMS ?? 0) / 1000)) ||
        (t.secondaryText3 ? String(t.secondaryText3).split(':').reduce((s: number, p: string) => s * 60 + (parseInt(p) || 0), 0) : 0);
    const art = t.image ?? t.albumArt ?? t.artwork ?? t.cover;
    const artUrl = typeof art === 'string' ? art : art?.url ?? art?.[0]?.url ?? '';
    const albumTitle = t.album?.title ?? t.album?.name ?? t.albumTitle ?? t.contextMenu?.options?.[0]?.onItemSelected?.[1]?.template?.headerText?.text ?? String(title);
    const releasedAt = toEpochSeconds(t.original_release_date ?? t.release_date ?? t.releaseDate);
    const album = baseAlbum({
        source: 'amazon',
        id: String(albumAsin ?? asin),
        title: albumTitle,
        released_at: releasedAt,
        release_date_original: toDateString(t.original_release_date ?? t.release_date ?? t.releaseDate),
        artists: [{ id: artistId, name: artistName, roles: ['MainArtist'] }],
        artist: { image: null, name: artistName, id: artistId, albums_count: 0 },
        image: { small: proxiedImg(artUrl), thumbnail: proxiedImg(artUrl), large: proxiedImg(artUrl), back: null },
        genre: amazonGenre(t.genre),
        ...amazonQuality(t.contentEncoding)
    });
    return baseTrack({
        source: 'amazon',
        id: String(asin),
        title: String(title),
        duration: dur || 0,
        track_number: Number(t.track_num ?? t.trackNum ?? t.trackNumber ?? t.track_number ?? 0) || 0,
        media_number: Number(t.disc_num ?? t.discNum ?? t.discNumber ?? 1) || 1,
        parental_warning: Boolean(t.explicit ?? t.isExplicit ?? t.parental_warning),
        isrc: t.isrc ?? null,
        released_at: releasedAt,
        composer: Array.isArray(t.songWriters) && t.songWriters.length ? { name: t.songWriters.join(', '), id: 0 } : undefined,
        performer: { name: artistName || 'Unknown', id: artistId },
        album,
        ...amazonQuality(t.contentEncoding),
        streamable: true
    });
}

function normAmazonAlbum(a: any) {
    const asin = a.asin ?? a.id;
    const art = a.image ?? a.artwork ?? a.cover;
    const artUrl = typeof art === 'string' ? art : art?.url ?? art?.[0]?.url ?? '';
    const title = a.title ?? a.name ?? a.primaryText?.text ?? a.primaryText ?? '';
    const artistName = a.artist?.name ?? a.artists?.[0]?.name ?? a.artistName ?? a.secondaryText ?? '';
    const artistId = a.artist?.asin ?? a.artist?.id ?? a.artists?.[0]?.asin ?? a.artists?.[0]?.id ?? a.secondaryLink?.deeplink?.split('/artists/')[1]?.split('/')[0] ?? 0;
    // gateway albums have `title`+artist/track_count (and detail adds duration+tracks[]);
    // artist nodes (title:null, name only) and bare track nodes leak through collect() — reject both
    const looksLikeAlbum = a.title != null || a.primaryText != null || a.track_count != null || a.release_date != null || a.releaseDate != null;
    const isTrackNode = a.isrc != null || (a.duration != null && a.tracks == null && a.total_tracks == null && a.track_count == null);
    const isArtistNode = a.title == null && a.name != null && a.artist == null;
    if (!asin || !title || !looksLikeAlbum || isTrackNode || isArtistNode) return null;
    const releasedAt = toEpochSeconds(a.release_date ?? a.releaseDate);
    return baseAlbum({
        source: 'amazon',
        id: String(asin),
        title: String(title),
        tracks_count: Number(a.track_count ?? a.trackCount ?? a.total_tracks ?? (Array.isArray(a.tracks) ? a.tracks.length : 0)) || 0,
        released_at: releasedAt,
        release_date_original: toDateString(a.release_date ?? a.releaseDate),
        parental_warning: Boolean(a.explicit),
        genre: amazonGenre(a.genre),
        image: { small: proxiedImg(artUrl), thumbnail: proxiedImg(artUrl), large: proxiedImg(artUrl), back: null },
        artist: { image: null, name: String(artistName), id: artistId, albums_count: 0 },
        artists: [{ id: artistId, name: String(artistName), roles: ['MainArtist'] }],
        ...amazonQuality(a.contentEncoding)
    });
}

function normAmazonArtist(a: any) {
    const id = a.asin ?? a.id;
    const name = a.name ?? a.title ?? a.primaryText?.text ?? a.primaryText ?? '';
    const art = a.image ?? a.artwork;
    const artUrl = typeof art === 'string' ? art : art?.url ?? art?.[0]?.url ?? '';
    if (!id || !name) return null;
    return baseArtist({ source: 'amazon', id: String(id), name: String(name), image: artUrl ? { small: proxiedImg(artUrl), medium: proxiedImg(artUrl), large: proxiedImg(artUrl), extralarge: proxiedImg(artUrl), mega: proxiedImg(artUrl) } : null });
}

// Bounded parallelism for per-item detail fetches.

// Production scale: album details repeat across searches/artist pages — a
// bounded TTL cache kills the redundant gateway calls (fewer requests = fewer
// failure chances, much faster repeat views). Negative results are cached
// briefly too — a transient gateway blip shouldn't hammer the upstream.
const albumDetailCache = new Map<string, { d: any; at: number }>();
async function albumDetail(id: string, token: string): Promise<any> {
    const hit = albumDetailCache.get(id);
    if (hit && Date.now() - hit.at < (hit.d ? 5 * 60 * 1000 : 60 * 1000)) return hit.d; // nulls age out fast
    const d = await gwGet(`/albums/${encodeURIComponent(id)}`, {}, token).catch(() => null);
    albumDetailCache.set(id, { d, at: Date.now() });
    if (albumDetailCache.size > 400) albumDetailCache.delete(albumDetailCache.keys().next().value!);
    return d;
}

// Search/track-embedded album nodes carry no duration (and often no date or
// tracks_count) — fetch the detail per card, bounded; failures leave duration
// at 0 and the card hides it.
async function enrichAmazonAlbum(alb: any, token: string): Promise<void> {
    const d = await albumDetail(alb.id, token);
    const tracks = Array.isArray(d?.tracks) ? d.tracks : collect(d, (x) => x?.duration != null ? x : null, 400);
    const dur = tracks.reduce((s: number, t: any) => s + (Number(t.duration ?? t.duration_seconds ?? Math.round((t.durationMS ?? 0) / 1000)) || 0), 0);
    if (dur > 0) alb.duration = dur;
    if (!alb.released_at && (d?.release_date ?? d?.releaseDate)) {
        alb.released_at = toEpochSeconds(d.release_date ?? d.releaseDate) || alb.released_at;
        alb.release_date_original = toDateString(d.release_date ?? d.releaseDate) || alb.release_date_original;
    }
    if (!alb.tracks_count && (d?.track_count ?? d?.trackCount ?? tracks.length)) alb.tracks_count = Number(d?.track_count ?? d?.trackCount ?? tracks.length) || alb.tracks_count;
    if (d?.genre && !alb.genre?.name) alb.genre = amazonGenre(d.genre);
}

// Deep-walk any response shape and collect normalized items
function* walk(node: any): Generator<any> {
    if (!node || typeof node !== 'object') return;
    yield node;
    for (const v of Object.values(node)) {
        if (Array.isArray(v)) for (const item of v) yield* walk(item);
        else if (v && typeof v === 'object') yield* walk(v);
    }
}

function collect<T>(data: any, norm: (x: any) => T | null, cap = 50): T[] {
    const seen = new Set<string>();
    const out: T[] = [];
    for (const node of walk(data)) {
        const t = norm(node);
        if (t) {
            const key = (t as any).id + ':' + ((t as any).title ?? (t as any).name ?? '');
            if (!seen.has(key)) {
                seen.add(key);
                out.push(t);
                if (out.length >= cap) break;
            }
        }
    }
    return out;
}

// ------------------ anonymous catalog API (region-dependent) ------------------

// Region hosts â€” mesk.skill works on eu; web.skill is the newer generation
const AMAZON_HOSTS = ['eu.mesk.skill.music.a2z.com', 'na.web.skill.music.a2z.com', 'eu.web.skill.music.a2z.com'];

function amznHeaders(c: AmazonConfig, pageUrl: string): string {
    const rand13 = () =>
        Array.from({ length: 13 }, () => '0123456789abcdefghijklmnopqrstuvwxyz'[Math.floor(Math.random() * 36)]).join('');
    return JSON.stringify({
        'x-amzn-authentication': JSON.stringify({ interface: 'ClientAuthenticationInterface.v1_0.ClientTokenElement', accessToken: c.accessToken }),
        'x-amzn-device-model': 'WEBPLAYER',
        'x-amzn-device-width': '1920',
        'x-amzn-device-family': 'WebPlayer',
        'x-amzn-device-id': c.deviceId,
        'x-amzn-user-agent': UA,
        'x-amzn-session-id': c.sessionId,
        'x-amzn-device-height': '1080',
        'x-amzn-request-id': rand13(),
        'x-amzn-device-language': 'en_US',
        'x-amzn-currency-of-preference': 'USD',
        'x-amzn-os-version': '1.0',
        'x-amzn-application-version': c.version ?? '',
        'x-amzn-device-time-zone': 'Asia/Calcutta',
        'x-amzn-timestamp': String(Date.now()),
        'x-amzn-csrf': JSON.stringify({
            interface: 'CSRFInterface.v1_0.CSRFHeaderElement',
            token: c.csrf?.token ?? '',
            timestamp: String(c.csrf?.ts ?? ''),
            rndNonce: String(c.csrf?.rnd ?? '')
        }),
        'x-amzn-music-domain': 'music.amazon.com',
        'x-amzn-referer': 'music.amazon.com',
        'x-amzn-affiliate-tags': '',
        'x-amzn-ref-marker': '',
        'x-amzn-page-url': pageUrl,
        'x-amzn-weblab-id-overrides': '',
        'x-amzn-video-player-token': '',
        'x-amzn-feature-flags': 'hd-supported,uhd-supported',
        'x-amzn-has-profile-id': '',
        'x-amzn-age-band': ''
    });
}

const ANON_HEADERS = {
    accept: '*/*',
    'accept-language': 'en-US,en;q=0.9',
    'content-type': 'text/plain;charset=UTF-8',
    origin: 'https://music.amazon.com',
    priority: 'u=1, i',
    referer: 'https://music.amazon.com/',
    'sec-ch-ua': '"Chromium";v="125", "Not.A/Brand";v="24"',
    'sec-ch-ua-mobile': '?1',
    'sec-ch-ua-platform': '"Android"',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'cross-site',
    'user-agent': UA
};

async function amazonApi(endpoint: string, payload: Record<string, any>): Promise<any> {
    for (const host of AMAZON_HOSTS) {
        try {
            const res = await axios.post(`https://${host}/api/${endpoint}`, payload, {
                headers: { ...ANON_HEADERS, authority: host },
                timeout: 15000,
                ...amazonAxiosOpts()
            });
            const d = res.data;
            // "Service error" dialog template = rejection, not results
            const tpl = d?.methods?.[0]?.template;
            if (tpl?.interface?.includes('DialogTemplate')) continue;
            return d;
        } catch {
            continue;
        }
    }
    return null;
}

async function amazonSearchAnon(query: string, limit: number): Promise<QobuzTrack[]> {
    const c = await getConfig();
    const body = {
        keyword: query,
        userHash: JSON.stringify({ level: 'LIBRARY_MEMBER' }),
        headers: amznHeaders(c, `https://music.amazon.com/search/${encodeURIComponent(query)}/songs`)
    };
    const data = await amazonApi('searchCatalogTracks', body);
    const items = data?.methods?.[0]?.template?.widgets?.[0]?.items ?? data?.methods?.[0]?.items ?? [];
    const tracks: QobuzTrack[] = [];
    for (const item of items) {
        const t = normAmazonTrack(item);
        if (t && tracks.length < limit) tracks.push(t);
    }
    if (!tracks.length) for (const node of walk(data)) {
        const t = normAmazonTrack(node);
        if (t && tracks.length < limit) tracks.push(t);
    }
    return tracks;
}

// ------------------ direct signed mobile API (no gateway dependency) ------------------
//
// The hosted gateway is a single point of failure — when it is down or the JWT
// expires unrecoverably, metadata search dies even though the exported mobile
// session can sign Amazon's own API directly. This path implements the
// tenzing textsearch call the Android app uses, signed with the session's ADP
// token + device private key (RSA-SHA256 over method/path/date/body/token).

function amazonMobileSession(): any | null {
    try {
        const raw = process.env.AMAZON_SESSION_JSON || (fs.existsSync(SESSION_FILE) ? fs.readFileSync(SESSION_FILE, 'utf-8') : '');
        if (!raw) return null;
        const s = JSON.parse(raw);
        return s?.adp_token && s?.device_private_key_pem && s?.customer_id ? s : null;
    } catch {
        return null;
    }
}

function amzSignedHeaders(method: string, rawPath: string, body: string, s: any): Record<string, string> {
    const date = new Date().toISOString();
    const data = `${method}\n${rawPath}\n${date}\n${body}\n${s.adp_token}`;
    const sig = crypto.sign('sha256', Buffer.from(data), s.device_private_key_pem).toString('base64');
    return {
        'x-adp-token': s.adp_token,
        'x-adp-alg': 'SHA256withRSA:1.0',
        'x-adp-signature': `${sig}:${date}`
    };
}

function amzMobileHeaders(s: any, target: string, rawPath: string, rawBody: string): Record<string, string> {
    return {
        'User-Agent': 'AmazonMusic/22.15.12 Android/11',
        'android-app-version': '22.15.12',
        'content-encoding': 'amz-1.0',
        accept: 'application/json',
        'accept-encoding': 'gzip',
        'accept-charset': 'utf-8',
        'content-type': 'application/json; charset=UTF-8',
        'x-amz-target': target,
        'X-Amz-Requestid': crypto.randomUUID(),
        ...amzSignedHeaders('POST', rawPath, rawBody, s)
    };
}

const amzCookies = (s: any): string =>
    Object.entries(s.website_cookies ?? {}).map(([k, v]) => `${k}=${v}`).join('; ');

function amzArtUrl(doc: any): string {
    const art = doc?.artOriginal ?? doc?.art;
    return typeof art === 'string' ? art : art?.URL ?? art?.url ?? art?.artUrl ?? '';
}

function normAmazonSearchTrack(doc: any): QobuzTrack | null {
    if (!doc?.asin || !doc?.title) return null;
    const artUrl = amzArtUrl(doc);
    const artistName = doc.artistName ?? '';
    const artistId = doc.artistAsin ?? 0;
    const releasedAt = toEpochSeconds(doc.originalReleaseDate ?? doc.releaseDate);
    const album = baseAlbum({
        source: 'amazon',
        id: String(doc.albumAsin ?? doc.asin),
        title: String(doc.albumName ?? doc.title),
        released_at: releasedAt,
        release_date_original: toDateString(doc.originalReleaseDate),
        artists: [{ id: artistId, name: artistName, roles: ['MainArtist'] }],
        artist: { image: null, name: artistName, id: artistId, albums_count: 0 },
        image: { small: proxiedImg(artUrl), thumbnail: proxiedImg(artUrl), large: proxiedImg(artUrl), back: null },
        genre: amazonGenre(doc.primaryGenre),
        ...amazonQuality(doc.contentEncoding)
    });
    return baseTrack({
        source: 'amazon',
        id: String(doc.asin),
        title: String(doc.title),
        duration: Number(doc.duration ?? 0) || 0,
        track_number: Number(doc.trackNum ?? 0) || 0,
        media_number: Number(doc.discNum ?? 1) || 1,
        parental_warning: Boolean(doc.parentalControls?.hasExplicitLanguage),
        isrc: doc.isrc ?? null,
        released_at: releasedAt,
        performer: { name: artistName || 'Unknown', id: artistId },
        album,
        ...amazonQuality(doc.contentEncoding),
        streamable: true
    });
}

// One signed round-trip returns all three catalogs — track hits carry album +
// artist context, so search cards render without extra detail calls.
async function amazonSearchDirect(query: string, limit: number): Promise<{ tracks: QobuzTrack[]; albums: any[]; artists: any[] } | null> {
    const s = amazonMobileSession();
    if (!s) return null;
    const region = s.customer_info?.home_region ?? 'NA';
    const tld = s.domain_tld ?? 'com';
    const rawPath = `/${region}/api/textsearch/search/v1_1/`;
    const spec = (type: string) => ({
        contentRestrictions: {
            allowedParentalControls: { hasExplicitLanguage: true },
            assetQuality: { quality: [] },
            contentTier: 'UNLIMITED',
            eligibility: null
        },
        documentSpecs: [{ fields: ['__default', 'parentalControls.hasExplicitLanguage', 'contentTier', 'artOriginal', 'contentEncoding'], filters: null, type }],
        label: type,
        maxResults: Math.min(Math.max(limit, 25), 100),
        pageToken: null,
        topHitSpec: null
    });
    const body = {
        customerIdentity: {
            customerId: s.customer_id,
            deviceId: s.device_serial,
            deviceType: s.device_type,
            musicRequestIdentityContextToken: null,
            sessionId: '123-1234567-5555555'
        },
        explain: null,
        features: {
            spellCorrection: { accepted: null, allowCorrection: true, rejected: null },
            spiritual: null,
            upsell: { allowUpsellForCatalogContent: false }
        },
        locale: s.locale ?? 'en_US',
        musicTerritory: s.country_code ?? 'US',
        query,
        queryMetadata: null,
        resultSpecs: [spec('catalog_track'), spec('catalog_album'), spec('catalog_artist')]
    };
    const rawBody = JSON.stringify(body);
    try {
        const res = await axios.post(`https://music.amazon.${tld}${rawPath}`, rawBody, {
            headers: { ...amzMobileHeaders(s, 'com.amazon.tenzing.textsearch.v1_1.TenzingTextSearchServiceExternalV1_1.search', rawPath, rawBody), Cookie: amzCookies(s) },
            timeout: 20000,
            transformResponse: (x) => x
        });
        const data = JSON.parse(res.data);
        const out = { tracks: [] as QobuzTrack[], albums: [] as any[], artists: [] as any[] };
        for (const block of data?.results ?? []) {
            for (const hit of block?.hits ?? []) {
                const doc = hit?.document;
                if (!doc) continue;
                const type = String(doc.__type ?? '');
                if (type.includes('CatalogTrack')) {
                    const t = normAmazonSearchTrack(doc);
                    if (t && out.tracks.length < limit * 2) out.tracks.push(t);
                } else if (type.includes('CatalogAlbum')) {
                    const artUrl = amzArtUrl(doc);
                    const alb = baseAlbum({
                        source: 'amazon', id: String(doc.asin), title: String(doc.title ?? doc.albumName ?? ''),
                        released_at: toEpochSeconds(doc.originalReleaseDate ?? doc.releaseDate),
                        release_date_original: toDateString(doc.originalReleaseDate ?? doc.releaseDate),
                        tracks_count: Number(doc.trackCount ?? doc.track_count ?? 0) || 0,
                        artists: [{ id: doc.artistAsin ?? 0, name: doc.artistName ?? '', roles: ['MainArtist'] }],
                        artist: { image: null, name: doc.artistName ?? '', id: doc.artistAsin ?? 0, albums_count: 0 },
                        image: { small: proxiedImg(artUrl), thumbnail: proxiedImg(artUrl), large: proxiedImg(artUrl), back: null },
                        genre: amazonGenre(doc.primaryGenre),
                        ...amazonQuality(doc.contentEncoding)
                    });
                    if (alb.title && out.albums.length < limit * 2) out.albums.push(alb);
                } else if (type.includes('CatalogArtist')) {
                    const artUrl = amzArtUrl(doc);
                    if (doc.asin && (doc.name ?? doc.artistName) && out.artists.length < limit * 2) {
                        out.artists.push(baseArtist({
                            source: 'amazon', id: String(doc.asin), name: String(doc.name ?? doc.artistName),
                            image: artUrl ? { small: proxiedImg(artUrl), medium: proxiedImg(artUrl), large: proxiedImg(artUrl), extralarge: proxiedImg(artUrl), mega: proxiedImg(artUrl) } : null
                        }));
                    }
                }
            }
        }
        return out;
    } catch {
        return null;
    }
}

// Muse lookup — the mobile app's metadata service. One signed POST returns the
// album object with an expanded tracklist; used when the gateway is unavailable.
async function amazonMuseLookup(asin: string): Promise<any | null> {
    const s = amazonMobileSession();
    if (!s) return null;
    const region = s.customer_info?.home_region ?? 'NA';
    const tld = s.domain_tld ?? 'com';
    const rawPath = `/${region}/api/muse/`;
    const body = {
        allowedParentalControls: { hasExplicitLanguage: true },
        asins: [asin],
        currencyOfPreference: null,
        customerIP: null,
        customerId: null,
        deviceId: s.device_serial,
        deviceType: s.device_type,
        features: ['ownership', 'expandTracklist', 'fullAlbumDetails', 'popularity', 'albumArtist'],
        filters: null,
        lang: s.locale ?? 'en_US',
        marketplaceId: null,
        debug: true,
        metadataLang: null,
        musicRequestIdentityContextToken: null,
        musicTerritory: s.country_code ?? 'US',
        requestedContent: 'FULL_CATALOG',
        sessionId: null,
        stub: null
    };
    const rawBody = JSON.stringify(body);
    try {
        const res = await axios.post(`https://music.amazon.${tld}${rawPath}`, rawBody, {
            headers: { ...amzMobileHeaders(s, 'com.amazon.musicensembleservice.MusicEnsembleService.lookup', rawPath, rawBody), Cookie: amzCookies(s) },
            timeout: 20000,
            transformResponse: (x) => x
        });
        return JSON.parse(res.data);
    } catch {
        return null;
    }
}

function amazonAlbumFromMuse(albumId: string, data: any): FetchedQobuzAlbum | null {
    const d = (data?.albumList ?? [])[0];
    if (!d?.asin) return null;
    const artUrl = typeof d.image === 'string' ? d.image : amzArtUrl(d);
    const artistName = d.artist?.name ?? d.primaryArtistName ?? '';
    const artistId = d.artist?.asin ?? 0;
    const releasedAt = toEpochSeconds(d.originalReleaseDate ?? d.merchantReleaseDate ?? d.streetDate);
    const album = baseAlbum({
        source: 'amazon',
        id: String(albumId),
        title: String(d.title ?? 'Amazon Album'),
        released_at: releasedAt,
        release_date_original: toDateString(d.originalReleaseDate ?? d.streetDate),
        tracks_count: Number(d.trackCount ?? 0) || 0,
        artists: [{ id: artistId, name: artistName, roles: ['MainArtist'] }],
        artist: { image: null, name: artistName, id: artistId, albums_count: 0 },
        image: { small: proxiedImg(artUrl), thumbnail: proxiedImg(artUrl), large: proxiedImg(artUrl), back: null },
        genre: amazonGenre(d.genreName ?? d.primaryGenre)
    }) as FetchedQobuzAlbum;
    const items: QobuzTrack[] = (Array.isArray(d.tracks) ? d.tracks : []).map((t: any) => {
        const tr = normAmazonSearchTrack({
            asin: t.asin,
            title: t.title,
            artistName: t.artist?.name ?? t.primaryArtistName ?? artistName,
            artistAsin: t.artist?.asin ?? t.albumArtistAsin ?? artistId,
            albumName: album.title,
            albumAsin: albumId,
            duration: t.duration,
            discNum: t.discNum,
            trackNum: t.trackNum ?? (Number(t.itemIndex) + 1),
            isrc: t.isrc,
            originalReleaseDate: t.originalReleaseDate ?? d.originalReleaseDate,
            parentalControls: t.parentalControls,
            primaryGenre: t.genreName,
            artOriginal: { URL: artUrl }
        });
        return tr;
    }).filter(Boolean) as QobuzTrack[];
    items.sort((a, b) => (a.media_number - b.media_number) || (a.track_number - b.track_number));
    album.full = true;
    album.tracks_count = items.length || album.tracks_count;
    album.duration = Number(d.duration ?? 0) || items.reduce((sum, t) => sum + (t.duration ?? 0), 0);
    if (!album.genre?.name && items[0]?.album?.genre?.name) album.genre = items[0].album.genre;
    album.tracks = { offset: 0, limit: items.length, total: items.length, items };
    return album;
}

// After a gateway 5xx/network failure, skip it for five minutes instead of
// paying its timeout on every search — the direct path answers immediately.
let amazonGatewayDownUntil = 0;
const amazonGatewayDown = () => Date.now() < amazonGatewayDownUntil;
const noteAmazonGatewayFailure = (e: any) => {
    const status = e?.response?.status;
    if (!status || status >= 500) amazonGatewayDownUntil = Date.now() + 5 * 60 * 1000;
};

// ------------------ adapter ------------------

export const amazonAdapter: PlatformAdapter = {
    source: 'amazon',

    async search(query, limit, offset, ctx, light) {
        const results = emptyResults(query);
        const token = amazonGatewayDown() ? '' : await amazonToken(ctx);
        if (token) {
            // account-backed catalog â€” full Amazon view incl. albums & artists
            const [tracks, albums, artists] = await Promise.allSettled([
                gwGet('/search', { query, content_type: 'track', max_results: Math.max(limit, 25) }, token),
                gwGet('/search', { query, content_type: 'album', max_results: Math.max(limit, 25) }, token),
                gwGet('/search', { query, content_type: 'artist', max_results: Math.max(limit, 25) }, token)
            ]);
            if (tracks.status === 'fulfilled' && tracks.value) {
                const items = collect(tracks.value, normAmazonTrack, 50);
                // track.album stubs lack duration/date/tracks — fill per unique album (bounded)
                const trackAlbums = new Map<string, any>();
                for (const t of items) if (t?.album?.id && !trackAlbums.has(String(t.album.id))) trackAlbums.set(String(t.album.id), t.album);
                if (!light) await mapLimit([...trackAlbums.keys()], 4, (id) => enrichAmazonAlbum(trackAlbums.get(id)!, token));
                for (const t of items) if (t?.album?.released_at && !t.released_at) t.released_at = t.album.released_at;
                results.tracks = { limit, offset, total: items.length ? Math.max(items.length, offset + items.length + limit) : 0, items: items.slice(offset, offset + limit) };
            }
            if (albums.status === 'fulfilled' && albums.value) {
                const items = collect(albums.value, normAmazonAlbum, 50).slice(offset, offset + limit);
                // search nodes carry no duration — enrich the returned page via album detail
                if (!light) await mapLimit(items, 4, (alb: any) => enrichAmazonAlbum(alb, token));
                results.albums = { limit, offset, total: items.length === limit ? offset + items.length + limit : offset + items.length, items };
            }
            if (artists.status === 'fulfilled' && artists.value) {
                const items = collect(artists.value, normAmazonArtist, 50);
                results.artists = { limit, offset, total: items.length, items: items.slice(offset, offset + limit) };
            }
            if (!results.tracks.items.length && tracks.status === 'rejected') {
                noteAmazonGatewayFailure(tracks.reason);
                const direct = await amazonSearchDirect(query, Math.max(limit, 25) + offset);
                if (direct?.tracks.length) {
                    results.tracks = { limit, offset, total: Math.max(direct.tracks.length, offset + limit + 1), items: direct.tracks.slice(offset, offset + limit) };
                    results.albums = { limit, offset, total: direct.albums.length, items: direct.albums.slice(offset, offset + limit) };
                    results.artists = { limit, offset, total: direct.artists.length, items: direct.artists.slice(offset, offset + limit) };
                    return results;
                }
                // Last resort: anonymous catalog (geo-gated). Downloads still
                // require account-backed resolution and fail honestly there.
                const anon = await amazonSearchAnon(query, limit + offset).catch(() => []);
                if (anon.length) {
                    results.tracks = { limit, offset, total: Math.max(anon.length, offset + limit + 1), items: anon.slice(offset, offset + limit) };
                    return results;
                }
                throw tracks.reason;
            }
            return results;
        }
        // No usable gateway token — prefer the direct signed mobile search when
        // the full session export exists; it is account-backed and region-correct.
        const directFirst = await amazonSearchDirect(query, Math.max(limit, 25) + offset);
        if (directFirst?.tracks.length) {
            results.tracks = { limit, offset, total: Math.max(directFirst.tracks.length, offset + limit + 1), items: directFirst.tracks.slice(offset, offset + limit) };
            results.albums = { limit, offset, total: directFirst.albums.length, items: directFirst.albums.slice(offset, offset + limit) };
            results.artists = { limit, offset, total: directFirst.artists.length, items: directFirst.artists.slice(offset, offset + limit) };
            return results;
        }
        // anonymous widget-template API (geo-gated)
        const items = await amazonSearchAnon(query, limit + offset);
        if (!items.length)
            throw new Error(
                'Amazon Music search needs an account token in this region â€” get one at amz.dezalty.com (log in with your Amazon Music Unlimited account), then paste it in Settings â†’ Service Tokens'
            );
        results.tracks = { limit, offset, total: Math.max(items.length, offset + limit + 1), items: items.slice(offset, offset + limit) };
        return results;
    },

    async getAlbumInfo(albumId, ctx) {
        const token = amazonGatewayDown() ? '' : await amazonToken(ctx);
        let data: any = null;
        if (token) {
            try {
                data = await gwGet(`/albums/${encodeURIComponent(albumId)}`, {}, token);
            } catch (e) {
                noteAmazonGatewayFailure(e);
            }
        }
        if (!data) {
            const muse = await amazonMuseLookup(albumId);
            const directAlbum = muse && amazonAlbumFromMuse(albumId, muse);
            if (directAlbum) return directAlbum;
            if (!token) throw new Error('Amazon album details need an account token or the full mobile session export');
            throw new Error('Amazon album details are unavailable — gateway and direct lookup both failed');
        }
        // Gateway album detail: {asin, title, image, artist{name,asin}, explicit, genre, tracks[]}
        const album = (normAmazonAlbum(data) ?? baseAlbum({ source: 'amazon', id: albumId, title: String(data?.title ?? 'Amazon Album') })) as FetchedQobuzAlbum;
        const albumArt = album.image?.large ?? '';
        const albumAsin = String(albumId);
        const trackList: QobuzTrack[] = (Array.isArray(data?.tracks) ? data.tracks : collect(data, (x) => x, 400))
            .map((t: any) => {
                const tr = normAmazonTrack({ ...t, album: { asin: albumAsin, name: album.title, id: albumAsin } });
                if (tr) {
                    // detail tracks omit artwork — inherit the album cover so cards/dialogs render
                    if (albumArt && !tr.album?.image?.large) tr.album.image = { small: proxiedImg(albumArt), thumbnail: proxiedImg(albumArt), large: proxiedImg(albumArt), back: null };
                    if (!tr.performer?.name || tr.performer.name === 'Unknown') tr.performer.name = album.artist?.name ?? tr.performer.name;
                }
                return tr;
            })
            .filter(Boolean) as QobuzTrack[];
        album.full = true;
        album.id = albumAsin;
        album.tracks_count = trackList.length || album.tracks_count;
        album.duration = trackList.reduce((s, t) => s + (t.duration ?? 0), 0);
        if (!album.genre?.name && trackList[0]?.album?.genre?.name) album.genre = trackList[0].album.genre;
        album.tracks = { offset: 0, limit: trackList.length, total: trackList.length, items: trackList };
        return album;
    },

    async getArtist(artistId, ctx, artistName) {
        const token = amazonGatewayDown() ? '' : await amazonToken(ctx);
        const out = emptyArtistResults();
        out.id = artistId;
        const name = artistName?.trim() || String(artistId);
        if (!token) {
            // Direct signed mobile path — account-backed, no gateway needed.
            const direct = await amazonSearchDirect(name, 60);
            if (!direct || (!direct.albums.length && !direct.tracks.length)) {
                out.name = { display: name };
                return { artist: out };
            }
            const meD = direct.artists.find((a: any) => String(a.id) === String(artistId))
                ?? direct.artists.find((a: any) => a.name?.toLowerCase() === name.toLowerCase())
                ?? direct.artists[0];
            const meNameD = (meD?.name ?? name).toLowerCase();
            const byThisArtistD = (x: any) => {
                const id = String(x?.artist?.id ?? x?.performer?.id ?? '');
                const an = String(x?.artist?.name ?? x?.performer?.name ?? '').toLowerCase();
                return id === String(artistId) || (meNameD && an === meNameD);
            };
            let albumsD = direct.albums.filter((a: any) => byThisArtistD(a));
            if (!albumsD.length) albumsD = direct.albums;
            const tracksD = direct.tracks.filter((t: any) => byThisArtistD(t));
            // direct album search nodes carry no duration/count — enrich via
            // muse, bounded: big discographies must answer in seconds, so only
            // the first page-worth gets detail enrichment.
            await mapLimit(albumsD.slice(0, 15), 6, async (a: any) => {
                const det = amazonAlbumFromMuse(String(a.id), await amazonMuseLookup(String(a.id)));
                if (det) {
                    a.duration = det.duration;
                    a.tracks_count = det.tracks_count || a.tracks_count;
                    if (!a.released_at && det.released_at) a.released_at = det.released_at;
                }
            });
            out.name = { display: meD?.name ?? name };
            if (meD?.image) out.image = meD.image;
            out.albums_count = albumsD.length;
            out.top_tracks = tracksD.slice(0, 10);
            out.releases.album = { has_more: false, items: albumsD.filter((a: any) => (a.tracks_count ?? 99) > 3) };
            out.releases.epSingle = { has_more: false, items: albumsD.filter((a: any) => (a.tracks_count ?? 99) <= 3) };
            return { artist: out };
        }
        // /artists/{asin} is unfinished upstream (returns nulls) — the card supplies the name;
        // search by it, then keep only releases/tracks whose artist id is this asin
        const [artistSearch, albums2, tracks2] = await Promise.allSettled([
            gwGet('/search', { query: name, content_type: 'artist', max_results: 50 }, token),
            gwGet('/search', { query: name, content_type: 'album', max_results: 100 }, token),
            gwGet('/search', { query: name, content_type: 'track', max_results: 50 }, token)
        ]);
        const artistsRaw = artistSearch.status === 'fulfilled' ? collect(artistSearch.value, normAmazonArtist, 50) : [];
        const me = artistsRaw.find(a => String(a.id) === String(artistId)) ?? artistsRaw.find(a => a.name === name) ?? artistsRaw[0];
        const meName = (me?.name ?? name).toLowerCase();
        const byThisArtist = (x: any) => {
            const id = String(x?.artist?.id ?? x?.performer?.id ?? '');
            const an = String(x?.artist?.name ?? x?.performer?.name ?? '').toLowerCase();
            return id === String(artistId) || (meName && an === meName);
        };
        // Prefer strict artist-id/name filtering; if it empties the list the id
        // scheme probably differs between search and discography payloads — the
        // name-scoped query is already artist-flavoured, so keep the results.
        const albumPool = albums2.status === 'fulfilled' ? collect(albums2.value, normAmazonAlbum, 100) : [];
        // a gateway failure on the discography call must surface as an error —
        // silently returning zero releases gets cached as a legitimate "empty"
        const filtered = albumPool.filter((a: any) => byThisArtist(a));
        if (!filtered.length && !albumPool.length && albums2.status === 'rejected') throw albums2.reason;
        const albums = filtered.length || !albumPool.length ? filtered : albumPool;
        const tracks = tracks2.status === 'fulfilled' ? collect(tracks2.value, normAmazonTrack, 50).filter((t: any) => byThisArtist(t)) : [];
        // releases render the same stat rows as search cards — fill durations too
        await mapLimit(albums, 6, (a: any) => enrichAmazonAlbum(a, token));
        out.name = { display: me?.name ?? name };
        if (me?.image) out.image = me.image;
        out.albums_count = albums.length;
        out.top_tracks = tracks.slice(0, 10);
        out.releases.album = { has_more: false, items: albums.filter((a: any) => (a.tracks_count ?? 99) > 3) };
        out.releases.epSingle = { has_more: false, items: albums.filter((a: any) => (a.tracks_count ?? 99) <= 3) };
        return { artist: out };
    },

    async getArtistReleases(artistId, releaseType, limit, offset, ctx, artistName) {
        const { artist } = await this.getArtist(artistId, ctx, artistName);
        const items = releaseType === 'epSingle' ? artist.releases.epSingle.items : releaseType === 'album' ? artist.releases.album.items : [];
        return { items: items.slice(offset, offset + limit), has_more: offset + limit < items.length };
    },

    async getDownloadURL(trackId, quality, ctx, hint?: DownloadHint): Promise<DownloadInfo> {
        const token = await amazonToken(ctx);
        if (!token) throw new Error('Amazon Music requires an account token â€” get one at amz.dezalty.com (log in with your Amazon account), then paste it in Settings â†’ Service Tokens');
        const params = new URLSearchParams({ source: 'amazon-native', id: trackId, quality, title: hint?.title ?? '', artist: hint?.artist ?? '' });
        if (hint?.duration) params.set('dur', String(hint.duration));
        return { url: `/api/stream-audio?${params}`, format: 'flac' };
    }
};

export default amazonAdapter;
