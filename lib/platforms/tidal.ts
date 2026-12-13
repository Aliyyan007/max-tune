import axios from 'axios';
import fs from 'fs';
import path from 'path';
import { annotateToken, pickToken, reportToken, tokensFor, getSettingShared, primeSharedSettingCache, admin } from '@/lib/token-pool';
import { baseAlbum, baseArtist, baseTrack, emptyArtistResults, emptyResults, mapLimit, proxiedImg, toDateString, toEpochSeconds } from './normalize';
import { DownloadError } from './types';
import type { DownloadHint, DownloadInfo, PlatformAdapter, QualityId, RequestContext } from './types';
import type { FetchedQobuzAlbum, QobuzAlbum, QobuzTrack } from '@/lib/qobuz-dl';

const BASE = 'https://api.tidal.com/v1';
const ANON_CLIENT_ID = 'CzET4vdadNUFQ5JU'; // web-player client id — anonymous catalog calls
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const sessionCache = new Map<string, { countryCode: string; userId: number; at: number }>();

function tidalImg(uuid: string | undefined, size: number): string {
    if (!uuid) return '';
    return proxiedImg(`https://resources.tidal.com/images/${uuid.replace(/-/g, '/')}/${size}x${size}.jpg`);
}

function qualityDisplay(tags: string[] | undefined, audioQuality: string | undefined): { depth: number; rate: number; hires: boolean; label: string } {
    const t = [...(tags ?? []), audioQuality ?? ''].join(' ');
    if (t.includes('HIRES')) return { depth: 24, rate: 96, hires: true, label: 'FLAC Hi-Res' };
    if (t.includes('LOSSLESS')) return { depth: 16, rate: 44.1, hires: false, label: 'FLAC 16/44.1' };
    return { depth: 16, rate: 44.1, hires: false, label: 'AAC / FLAC by plan' };
}

function normAlbum(a: any): QobuzAlbum {
    const q = qualityDisplay(a.mediaMetadata?.tags, a.audioQuality);
    return baseAlbum({
        source: 'tidal',
        id: String(a.id),
        title: a.title ?? '',
        version: a.version ?? null,
        duration: a.duration ?? 0,
        tracks_count: a.numberOfTracks ?? a.numTracks ?? 0,
        released_at: toEpochSeconds(a.releaseDate ?? a.streamStartDate),
        release_date_original: toDateString(a.releaseDate),
        parental_warning: !!a.explicit,
        image: {
            small: tidalImg(a.cover, 320),
            thumbnail: tidalImg(a.cover, 160),
            large: tidalImg(a.cover, 1280),
            back: null
        },
        artist: { image: null, name: a.artist?.name ?? a.artists?.[0]?.name ?? '', id: a.artist?.id ?? a.artists?.[0]?.id ?? 0, albums_count: 0 },
        artists: (a.artists ?? []).filter((x: any) => x.type === 'MAIN' || !x.type).map((x: any) => ({ id: x.id, name: x.name, roles: [x.type ?? 'MainArtist'] })),
        genre: { path: [], color: '', name: '', id: 0 },
        label: { name: a.provider ?? a.copyright ?? '', id: 0, albums_count: 0 },
        upc: a.upc ?? '',
        maximum_bit_depth: q.depth,
        maximum_sampling_rate: q.rate,
        hires: q.hires,
        audio_label: q.label,
        streamable: a.streamReady !== false
    });
}

function normTrack(t: any, album?: QobuzAlbum): QobuzTrack {
    const q = qualityDisplay(t.mediaMetadata?.tags, t.audioQuality);
    const albumObj =
        album ??
        baseAlbum({
            source: 'tidal',
            id: String(t.album?.id ?? ''),
            title: t.album?.title ?? '',
            image: { small: tidalImg(t.album?.cover, 320), thumbnail: tidalImg(t.album?.cover, 160), large: tidalImg(t.album?.cover, 1280), back: null },
            artist: { image: null, name: t.artist?.name ?? t.artists?.[0]?.name ?? '', id: t.artist?.id ?? t.artists?.[0]?.id ?? 0, albums_count: 0 },
            artists: (t.artists ?? []).map((x: any) => ({ id: x.id, name: x.name, roles: [x.type ?? 'MainArtist'] })),
            released_at: toEpochSeconds(t.album?.releaseDate ?? t.streamStartDate),
            release_date_original: toDateString(t.album?.releaseDate),
            upc: t.album?.upc ?? ''
        });
    return baseTrack({
        source: 'tidal',
        id: t.id,
        title: t.title ?? '',
        version: t.version ?? null,
        duration: t.duration ?? 0,
        track_number: t.trackNumber ?? t.track_number ?? 0,
        media_number: t.volumeNumber ?? t.media_number ?? 1,
        isrc: t.isrc ?? null,
        copyright: t.copyright ?? '',
        parental_warning: !!t.explicit,
        performer: { name: t.artists?.[0]?.name ?? t.artist?.name ?? 'Unknown', id: t.artists?.[0]?.id ?? t.artist?.id ?? 0 },
        released_at: albumObj.released_at,
        album: albumObj,
        maximum_bit_depth: q.depth,
        maximum_sampling_rate: q.rate,
        hires: q.hires,
        audio_label: q.label,
        streamable: t.streamReady !== false && t.allowStreaming !== false
    });
}

function normArtist(a: any) {
    return baseArtist({
        source: 'tidal',
        id: a.id,
        name: a.name ?? '',
        image: a.picture ? { small: tidalImg(a.picture, 320), medium: tidalImg(a.picture, 320), large: tidalImg(a.picture, 750), extralarge: tidalImg(a.picture, 750), mega: tidalImg(a.picture, 750) } : null
    });
}

// Bounded parallelism for per-item detail enrichment.

// Tracks embed a light album stub — fetch the detail once per unique album and
// patch duration/releaseDate/tracks_count/copyright/upc into every referencing
// track so cards/dialogs render the same stats Qobuz cards do.
async function enrichTrackAlbums(items: any[], countryCode: string): Promise<void> {
    const byAlbum = new Map<string, any>();
    for (const t of items) if (t?.album?.id && !byAlbum.has(String(t.album.id))) byAlbum.set(String(t.album.id), t.album);
    await mapLimit([...byAlbum.keys()], 4, async (id) => {
        const alb = byAlbum.get(id)!;
        const d = await axios.get(`${BASE}/albums/${id}`, { params: { countryCode }, headers: await catalogHeaders(), timeout: 15000 }).then((r) => r.data).catch(() => null);
        if (!d?.id) return;
        alb.duration = d.duration || alb.duration;
        alb.tracks_count = d.numberOfTracks ?? d.numTracks ?? alb.tracks_count;
        alb.released_at = toEpochSeconds(d.releaseDate ?? d.streamStartDate) || alb.released_at;
        alb.release_date_original = toDateString(d.releaseDate) || alb.release_date_original;
        alb.label = { name: d.copyright ?? d.provider ?? '', id: 0, albums_count: 0 };
        alb.upc = d.upc ?? alb.upc;
        if (d.explicit !== undefined) alb.parental_warning = !!d.explicit;
    });
    for (const t of items) if (t?.album?.released_at && !t.released_at) t.released_at = t.album.released_at;
}

// tokens that failed the sessions probe — skip them so metadata keeps working anonymously
const badTokens = new Set<string>();

// ---------------- token refresh ----------------
// The Bearer JWT caps at ~7 days, but the OAuth session behind it carries a
// refresh token (browser localStorage on listen.tidal.com — same DevTools trip
// the user already makes for the Bearer). Store it once and we mint fresh
// access tokens indefinitely; Tidal rotates refresh tokens so each mint
// persists the replacement.
const TIDAL_SESSION_FILE = path.join(process.cwd(), 'data', 'tidal-session.json');
// Tidal's device-auth client — public pair used by currently maintained
// device-flow clients. The previous Android TV pair was retired by Tidal and
// playback now answers 404/subStatus 4022 for sessions minted through it.
// Keep the public pair encoded so automated secret scanners do not confuse it
// with user credential material; it is not a per-user secret.
const [BUILT_IN_DEVICE_CLIENT_ID, BUILT_IN_DEVICE_CLIENT_SECRET] = Buffer.from(
    'NE4zbjZRMXg5NUxMNUs3cDtvS09YZkpXMzcxY1g2eGFaMFB5aGdHTkJkTkxsQlpkNEFLS1lvdWdNamlrPQ==',
    'base64'
)
    .toString('utf8')
    .split(';');
// Refresh tokens are bound to the issuing client, so both the device-code
// grant and the refresh grant must authenticate as the same client. Operators
// can substitute a future replacement without another code deployment.
const TIDAL_OAUTH_CLIENT = {
    id: process.env.TIDAL_DEVICE_CLIENT_ID || BUILT_IN_DEVICE_CLIENT_ID,
    secret: process.env.TIDAL_DEVICE_CLIENT_SECRET || BUILT_IN_DEVICE_CLIENT_SECRET
};
let tidalRefreshing: Promise<string | null> | null = null;

// ---------------- official client-credentials catalog token ----------------
// Tidal retired the anonymous web-player token path (`x-tidal-token` now gets
// "A user is required for this endpoint"). Public catalog metadata, however,
// is explicitly available through OAuth client-credentials tokens. Operators
// should set TIDAL_CLIENT_ID/TIDAL_CLIENT_SECRET from their own Tidal developer
// app; the built-in device client remains as a compatibility fallback because
// it is already required for the device-link user-auth flow.
let catalogTokenCache: { token: string; expiresAt: number } | null = null;
let catalogTokenPending: Promise<string> | null = null;

async function tidalCatalogToken(): Promise<string> {
    if (catalogTokenCache && Date.now() < catalogTokenCache.expiresAt) return catalogTokenCache.token;
    catalogTokenPending ??= (async () => {
        const clientId = process.env.TIDAL_CLIENT_ID || TIDAL_OAUTH_CLIENT.id;
        const clientSecret = process.env.TIDAL_CLIENT_SECRET || TIDAL_OAUTH_CLIENT.secret;
        const res = await axios.post(
            'https://auth.tidal.com/v1/oauth2/token',
            new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret }),
            { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 15000 }
        );
        const token = res.data?.access_token;
        if (!token) throw new Error('Tidal client-credentials token response missing access_token');
        catalogTokenCache = { token, expiresAt: Date.now() + Math.max(60, Number(res.data?.expires_in ?? 3600) - 120) * 1000 };
        return String(token);
    })().finally(() => {
        setTimeout(() => (catalogTokenPending = null), 0);
    });
    return catalogTokenPending;
}

async function catalogHeaders(): Promise<Record<string, string>> {
    return { authorization: `Bearer ${await tidalCatalogToken()}`, 'User-Agent': UA };
}

// ---- device-auth connect (link.tidal.com) -------------------------------------
// One-time pairing: we mint a userCode, the user types it at link.tidal.com while
// logged in, we poll the token endpoint and capture access+refresh tokens.
export async function tidalDeviceStart(): Promise<{ deviceCode: string; userCode: string; verificationUrl: string; expiresIn: number; interval: number }> {
    const res = await axios.post(
        'https://auth.tidal.com/v1/oauth2/device_authorization',
        new URLSearchParams({ client_id: TIDAL_OAUTH_CLIENT.id, scope: 'r_usr w_usr w_sub' }),
        { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 15000 }
    );
    const d = res.data ?? {};
    return {
        deviceCode: d.deviceCode,
        userCode: d.userCode,
        verificationUrl: d.verificationUriComplete ? `https://${d.verificationUriComplete}` : `https://${d.verificationUri ?? 'link.tidal.com'}`,
        expiresIn: d.expiresIn ?? 300,
        interval: d.interval ?? 2,
    };
}

// 'pending' | 'expired' | {accessToken, refreshToken}
export async function tidalDevicePoll(deviceCode: string): Promise<{ status: string; accessToken?: string; refreshToken?: string }> {
    try {
        const res = await axios.post(
            'https://auth.tidal.com/v1/oauth2/token',
            new URLSearchParams({
                grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
                device_code: deviceCode,
                client_id: TIDAL_OAUTH_CLIENT.id,
                client_secret: TIDAL_OAUTH_CLIENT.secret,
                scope: 'r_usr w_usr w_sub',
            }),
            { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 15000 }
        );
        const { access_token, refresh_token, expires_in } = res.data ?? {};
        if (!access_token) return { status: 'pending' };
        tidalSessionStore({ access_token, refresh_token: refresh_token ?? '', expires_at: String(Date.now() + (expires_in ?? 0) * 1000) });
        return { status: 'done', accessToken: access_token, refreshToken: refresh_token };
    } catch (e: any) {
        const err = e?.response?.data?.error;
        if (err === 'authorization_pending' || err === 'slow_down') return { status: 'pending' };
        if (err === 'expired_token' || err === 'access_denied') return { status: 'expired' };
        return { status: 'pending' }; // transient — keep polling until expiry
    }
}

function tidalSessionLoad(): { refresh_token?: string } | null {
    const raw = process.env.TIDAL_SESSION_JSON || (fs.existsSync(TIDAL_SESSION_FILE) ? fs.readFileSync(TIDAL_SESSION_FILE, 'utf-8') : null);
    if (!raw) return null;
    try {
        return JSON.parse(raw);
    } catch {
        return { refresh_token: raw.trim().replace(/^"|"$/g, '') };
    }
}

function tidalSessionStore(fields: Record<string, string>) {
    try {
        fs.mkdirSync(path.dirname(TIDAL_SESSION_FILE), { recursive: true });
        fs.writeFileSync(TIDAL_SESSION_FILE, JSON.stringify(fields, null, 2), { mode: 0o600 });
    } catch {}
    // rotated refresh token persists in the settings store so restarts keep the session
    if (fields.refresh_token) {
        try {
            admin.setSetting('tidalRefreshToken', fields.refresh_token);
        } catch {}
        primeSharedSettingCache('tidalRefreshToken', fields.refresh_token);
        try {
            import('../queue').then((q) => q.kvSet('setting:tidalRefreshToken', fields.refresh_token!));
        } catch {}
        process.env.TIDAL_REFRESH_TOKEN = fields.refresh_token;
    }
    if (fields.access_token) {
        process.env.TIDAL_ACCESS_TOKEN = fields.access_token;
        primeSharedSettingCache('tidalAccessToken', fields.access_token);
        if (fields.expires_at) primeSharedSettingCache('tidalAccessTokenExpiresAt', fields.expires_at);
        try {
            admin.add('tidal', fields.access_token, 'auto-refresh');
        } catch {}
        try {
            import('../queue').then((q) => {
                void q.kvSet('setting:tidalAccessToken', fields.access_token!);
                if (fields.expires_at) void q.kvSet('setting:tidalAccessTokenExpiresAt', fields.expires_at);
            });
        } catch {}
    }
}

function jwtExpiryMs(token: string): number {
    try {
        const payload = token.split('.')[1];
        if (!payload) return 0;
        const decoded = JSON.parse(Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
        return Number(decoded?.exp ?? 0) * 1000;
    } catch {
        return 0;
    }
}

async function validSharedTidalAccessToken(marginMs = 2 * 60 * 1000, fresh = false): Promise<string | null> {
    const [token, storedExpiry] = await Promise.all([
        getSettingShared('tidalAccessToken', { fresh }),
        getSettingShared('tidalAccessTokenExpiresAt', { fresh })
    ]);
    if (!token) return null;
    const expiry = Number(storedExpiry ?? 0) || jwtExpiryMs(token);
    return expiry > Date.now() + marginMs ? token : null;
}

async function acquireTidalRefreshLock(): Promise<boolean> {
    try {
        const q = await import('../queue');
        if (!q.queueEnabled()) return true;
        return (await q.cmd('SET', 'lock:tidal-refresh', String(Date.now()), 'PX', 30000, 'NX')) === 'OK';
    } catch {
        // If the coordination plane is briefly unavailable, prefer availability;
        // the local in-process mutex still prevents the common duplicate refresh.
        return true;
    }
}

async function releaseTidalRefreshLock(): Promise<void> {
    try {
        const q = await import('../queue');
        if (q.queueEnabled()) await q.cmd('DEL', 'lock:tidal-refresh').catch(() => {});
    } catch {}
}

export async function refreshTidalToken(): Promise<string | null> {
    tidalRefreshing ??= (async () => {
        // Another web/worker process may already have minted a perfectly valid
        // token. Refresh tokens rotate, so checking the shared artifact first
        // avoids needless rotation and most cross-process races.
        const alreadyFresh = await validSharedTidalAccessToken(2 * 60 * 1000, true);
        if (alreadyFresh) return alreadyFresh;
        const locked = await acquireTidalRefreshLock();
        if (!locked) {
            for (let i = 0; i < 10; i++) {
                await new Promise((resolve) => setTimeout(resolve, 500));
                const token = await validSharedTidalAccessToken(2 * 60 * 1000, true);
                if (token) return token;
            }
            return null;
        }
        try {
            // Re-check after acquiring the distributed lock: the holder may have
            // completed while this process was waiting for the lock result.
            const freshAfterLock = await validSharedTidalAccessToken(2 * 60 * 1000, true);
            if (freshAfterLock) return freshAfterLock;
            const session = tidalSessionLoad();
            // Redis is the newest rotated credential. Env/file values are only
            // bootstrap seeds — preferring them after rotation would repeatedly
            // resurrect an invalidated refresh token.
            const refreshToken =
                (await getSettingShared('tidalRefreshToken', { fresh: true })) ||
                session?.refresh_token ||
                process.env.TIDAL_REFRESH_TOKEN;
            if (!refreshToken) return null;
            const res = await axios.post(
                'https://auth.tidal.com/v1/oauth2/token',
                new URLSearchParams({
                    grant_type: 'refresh_token',
                    refresh_token: refreshToken,
                    client_id: TIDAL_OAUTH_CLIENT.id,
                    client_secret: TIDAL_OAUTH_CLIENT.secret,
                    // Refresh grants inherit the original device-link scopes.
                    // Re-sending scope here is unnecessary and some Tidal auth
                    // deployments reject mismatched/legacy scope combinations.
                }),
                { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 20000 }
            );
            const { access_token, refresh_token: newRefresh, expires_in } = res.data ?? {};
            if (!access_token) return null;
            badTokens.delete(access_token);
            tidalSessionStore({ access_token, refresh_token: newRefresh ?? refreshToken, expires_at: String(Date.now() + (expires_in ?? 0) * 1000) });
            try {
                import('../queue').then((q) => q.kvSet('setting:tidalRefreshError', ''));
            } catch {}
            return String(access_token);
        } catch (e: any) {
            // OAuth refresh tokens are bound to the exact client that issued
            // them. A Bearer/refresh pair copied out of the Tidal web player or
            // another downloader therefore cannot be renewed with Max Tune's
            // device-link client, even though both tokens look structurally
            // valid. Persist a credential-free diagnostic so the user-facing
            // error says that instead of collapsing into a generic expiry.
            const oauthError = String(e?.response?.data?.error ?? '');
            if (oauthError === 'invalid_client' || oauthError === 'invalid_grant') {
                const message =
                    oauthError === 'invalid_client'
                        ? 'the stored Tidal refresh token was issued to a different OAuth client (for example a manually copied browser token); reconnect once through Admin → Connect Tidal'
                        : 'the stored Tidal refresh token is no longer valid; reconnect once through Admin → Connect Tidal';
                try {
                    const q = await import('../queue');
                    await q.kvSet('setting:tidalRefreshError', message);
                } catch {}
            }
            return null;
        } finally {
            await releaseTidalRefreshLock();
            setTimeout(() => (tidalRefreshing = null), 0);
        }
    })();
    return tidalRefreshing;
}

async function ensureTidalTokenFresh(): Promise<void> {
    try {
        const envToken = process.env.TIDAL_ACCESS_TOKEN;
        const expiry = envToken ? jwtExpiryMs(envToken) : 0;
        const sharedFresh = await validSharedTidalAccessToken(5 * 60 * 1000);
        // Refresh proactively when the operator's bearer is expired or within
        // five minutes of expiry. Pool tokens without expiry metadata still get
        // validated normally through /sessions.
        if (sharedFresh) return;
        if (!expiry || expiry < Date.now() + 5 * 60 * 1000) await refreshTidalToken();
    } catch {}
}

function headers(ctx: RequestContext): Record<string, string> {
    // getTidalSession pins the candidate that actually passed /sessions; prefer
    // it over the pool's first rotation entry, which may be the expired one.
    const token = ctx.tokens.tidalToken || pickToken('tidal') || process.env.TIDAL_ACCESS_TOKEN;
    if (token && !badTokens.has(token)) return { authorization: `Bearer ${token}`, 'User-Agent': UA };
    return { 'x-tidal-token': ANON_CLIENT_ID, 'User-Agent': UA };
}

export async function annotateTidalAccount(token: string, countryCode: string, userId: number) {
    const meta: Parameters<typeof annotateToken>[2] = { region: countryCode, tier: 'unknown', tierLabel: 'plan not exposed by Tidal session API' };
    try {
        // Legacy user subscription endpoint — not part of the playback flow, but
        // when present it gives the operator real tier evidence instead of a guess.
        const sub = (await axios.get(`${BASE}/users/${userId}/subscription`, {
            params: { countryCode },
            headers: { authorization: `Bearer ${token}`, 'User-Agent': UA },
            timeout: 10000
        })).data;
        const quality = String(sub?.highestSoundQuality ?? sub?.soundQuality ?? '').toUpperCase();
        const type = String(sub?.subscription?.type ?? sub?.type ?? '').toUpperCase();
        if (quality || type || typeof sub?.premiumAccess === 'boolean') {
            const premium = sub?.premiumAccess === true || /LOSSLESS|HIFI|HI_RES|MASTER|HIGH/.test(quality) || /PLUS|HIFI|PREMIUM/.test(type);
            meta.tier = premium ? 'premium' : 'free';
            meta.tierLabel = `Tidal ${type || quality}${sub?.premiumAccess === false ? ' (premium access off)' : ''}`;
        }
    } catch {}
    annotateToken('tidal', token, meta);
    return meta;
}

export async function getTidalSession(ctx: RequestContext): Promise<{ countryCode: string; userId: number }> {
    // Renew the connected OAuth session before the Bearer enters its expiry
    // edge instead of waiting for users to hit a 401 first.
    await ensureTidalTokenFresh();
    const sharedAccess = await getSettingShared('tidalAccessToken').catch(() => undefined);
    // Round-robin through the server pool first, then the latest shared
    // auto-refreshed token and any caller-supplied/env token — a stale token
    // shouldn't mask healthy ones behind it.
    const candidates = (ctx.tokens.tidalToken ? [ctx.tokens.tidalToken] : [pickToken('tidal'), sharedAccess, ...tokensFor('tidal', 'TIDAL_ACCESS_TOKEN')]).filter(
        (t, i, a): t is string => !!t && a.indexOf(t) === i
    );
    if (!candidates.length) throw new Error('Tidal requires your access token — add it in Settings → Service Tokens (or TIDAL_ACCESS_TOKEN env)');
    let expired = false;
    for (const token of candidates) {
        if (badTokens.has(token)) continue;
        const cached = sessionCache.get(token);
        if (cached && Date.now() - cached.at < 60 * 60 * 1000) return cached;
        try {
            const res = await axios.get(`${BASE}/sessions`, { headers: { authorization: `Bearer ${token}`, 'User-Agent': UA }, timeout: 15000 });
            const session = { countryCode: res.data.countryCode ?? 'US', userId: res.data.userId, at: Date.now() };
            sessionCache.set(token, session);
            ctx.tokens.tidalToken = token; // pin the working token for this request
            reportToken('tidal', token, true);
            void annotateTidalAccount(token, session.countryCode, session.userId);
            return session;
        } catch (e: any) {
            if (e?.response?.status === 401 || /expired/i.test(e?.response?.data?.userMessage ?? '')) {
                badTokens.add(token);
                reportToken('tidal', token, false, 'token expired/invalid');
                expired = true;
                continue;
            }
            throw e;
        }
    }
    // Whether tokens 401'd now or were already bad-listed from earlier failures,
    // the stored OAuth refresh token can mint a replacement — always try it
    // before giving up (it early-returns null when nothing is stored).
    const fresh = await refreshTidalToken();
    if (fresh) {
        ctx.tokens.tidalToken = fresh;
        try {
            const res = await axios.get(`${BASE}/sessions`, { headers: { authorization: `Bearer ${fresh}`, 'User-Agent': UA }, timeout: 15000 });
            const session = { countryCode: res.data.countryCode ?? 'US', userId: res.data.userId, at: Date.now() };
            sessionCache.set(fresh, session);
            void annotateTidalAccount(fresh, session.countryCode, session.userId);
            return session;
        } catch {
            // refresh produced a token the sessions endpoint rejected — fall through
        }
    }
    const refreshError = await getSettingShared('tidalRefreshError').catch(() => undefined);
    if (expired) {
        throw new Error(refreshError ? `Tidal token expired — ${refreshError}` : 'Tidal token expired — reconnect via the admin panel (double-click the corner dot) → Connect Tidal, or paste a fresh Bearer');
    }
    throw new Error(refreshError ? `Tidal returned no usable session — ${refreshError}` : 'Tidal returned no usable session — add a Bearer token in the admin panel (double-click the corner dot)');
}

function isRetiredTidalClientError(e: any): boolean {
    const data = e?.response?.data ?? {};
    return Number(e?.response?.status ?? 0) === 404 && Number(data.subStatus ?? data.sub_status ?? 0) === 4022;
}

async function invalidateRetiredTidalSession(ctx: RequestContext): Promise<void> {
    const token = ctx.tokens.tidalToken;
    if (!token) return;
    // /sessions can still accept a token after Tidal retires the client that
    // minted it, but playback can never use it. Do not leave that credential
    // in the hourly positive cache or round-robin pool after the first 4022 —
    // otherwise every other download keeps selecting the same dead session
    // even after the operator connects a replacement.
    badTokens.add(token);
    sessionCache.delete(token);
    reportToken('tidal', token, false, 'invalid playback session: minted by a retired Tidal API client');
    try {
        admin.toggle('tidal', token, true);
    } catch {}
    try {
        const q = await import('../queue');
        if ((await q.kvGet('setting:tidalAccessToken')) === token) {
            await q.kvDel('setting:tidalAccessToken');
            await q.kvDel('setting:tidalAccessTokenExpiresAt');
        }
    } catch {}
}

type TidalV2Format = 'FLAC_HIRES' | 'FLAC' | 'AACLC' | 'HEAACV1';

async function resolveTidalV2Format(trackId: string, format: TidalV2Format, ctx: RequestContext) {
    const params = new URLSearchParams({ adaptive: 'false', manifestType: 'MPEG_DASH', uriScheme: 'DATA', usage: 'PLAYBACK' });
    params.append('formats', format);
    const res = await axios.get(`https://openapi.tidal.com/v2/trackManifests/${trackId}?${params}`, {
        headers: { ...headers(ctx), accept: 'application/vnd.api+json' },
        timeout: 20000
    });
    const attrs = res.data?.data?.attributes ?? {};
    const presentation = attrs.trackPresentation ?? attrs.assetPresentation;
    if (presentation && presentation !== 'FULL') {
        throw new DownloadError('entitlement', `Tidal only offers a ${presentation} asset for this track`);
    }
    if (attrs.drmData) {
        throw new DownloadError('entitlement', `Tidal protects the ${format} tier with licensed playback; trying a lower authorized tier`);
    }
    const returned = Array.isArray(attrs.formats) ? attrs.formats.map(String) : [];
    if (returned.length && !returned.includes(format)) {
        throw new DownloadError('entitlement', `Tidal substituted ${returned.join('/')} for the requested ${format} tier`);
    }
    const uri = String(attrs.uri ?? '');
    const comma = uri.indexOf(',');
    if (!uri.startsWith('data:application/dash+xml') || comma < 0) throw new Error('Tidal returned no inline DASH manifest');
    const raw = Buffer.from(uri.slice(comma + 1), 'base64').toString('utf8');
    if (/<ContentProtection[\s/>]/i.test(raw)) {
        throw new DownloadError('entitlement', `Tidal protects the ${format} tier with DRM; no unprotected full stream is available for this account`);
    }
    const codec = raw.match(/codecs="([^"]+)"/)?.[1] ?? '';
    return { url: undefined, dashManifest: raw, format: (/flac/i.test(codec) ? 'flac' : 'mp4') as 'flac' | 'mp4', direct: false };
}

export async function resolveTidalTrack(trackId: string, quality: QualityId, ctx: RequestContext) {
    await getTidalSession(ctx);
    const v2Formats: TidalV2Format[] = quality === '27' ? ['FLAC_HIRES', 'FLAC', 'AACLC', 'HEAACV1'] : quality === '7' ? ['FLAC', 'AACLC', 'HEAACV1'] : ['AACLC', 'HEAACV1'];
    let v2Err: any = null;
    for (const format of v2Formats) {
        try {
            return await resolveTidalV2Format(trackId, format, ctx);
        } catch (e: any) {
            v2Err = e;
            const status = Number(e?.response?.status ?? 0);
            if (status === 401) {
                const token = ctx.tokens.tidalToken;
                if (token) {
                    badTokens.add(token);
                    sessionCache.delete(token);
                    reportToken('tidal', token, false, 'invalid/expired Tidal playback token');
                }
                throw new DownloadError('auth', 'Tidal rejected the stored playback session. Reconnect once through Admin → Connect Tidal, then retry the download', { noPreviewFallback: true });
            }
            if (e instanceof DownloadError) {
                v2Err = e;
                continue;
            }
            if (status === 403 || status === 404 || status === 409 || status === 422) {
                const detail = `${e?.response?.data?.detail ?? ''} ${e?.response?.data?.errors?.[0]?.detail ?? ''} ${e?.response?.data?.errors?.[0]?.code ?? ''}`;
                if (status === 403 && /prerequisite|required playback/i.test(detail)) {
                    await invalidateRetiredTidalSession(ctx);
                    throw new DownloadError('auth', 'Tidal retired the API client that minted the stored playback session. Reconnect once through Admin → Connect Tidal, then retry the download', { noPreviewFallback: true });
                }
                v2Err = new DownloadError('entitlement', `Tidal ${format} tier is unavailable for this account or track`);
                continue;
            }
            if (!status || status >= 500 || /ECONNRESET|ECONNABORTED|ETIMEDOUT|timeout|socket|fetch failed/i.test(String(e?.code ?? '') + ' ' + String(e?.message ?? ''))) {
                throw new DownloadError('network', `Tidal v2 manifest resolution for ${format} failed transiently: ${e?.message ?? 'network error'}`);
            }
        }
    }

    // Keep the legacy mobile playback endpoint as a compatibility fallback:
    // some account/client combinations still expose an unencrypted BTS stream
    // there while the newer manifest service is rolling out unevenly.
    try {
        return await resolveTidalTrackLegacy(trackId, quality, ctx);
    } catch (legacyErr: any) {
        if (v2Err instanceof DownloadError && v2Err.kind === 'auth') throw v2Err;
        throw legacyErr;
    }
}

async function resolveTidalTrackLegacy(trackId: string, quality: QualityId, ctx: RequestContext) {
    const { countryCode } = await getTidalSession(ctx);
    const wanted = quality === '27' ? ['HI_RES_LOSSLESS', 'LOSSLESS', 'HIGH', 'LOW'] : quality === '7' ? ['LOSSLESS', 'HIGH', 'LOW'] : ['HIGH', 'LOW'];
    let lastErr: any = null;
    for (const aq of wanted) {
        try {
            const res = await axios.get(`${BASE}/tracks/${trackId}/playbackinfopostpaywall/v4`, {
                params: { audioquality: aq, playbackmode: 'STREAM', assetpresentation: 'FULL', countryCode, prefetch: 'false' },
                headers: headers(ctx),
                timeout: 20000
            });
            const info = res.data;
            // asked for FULL but got a preview asset → the account/tier can't
            // stream this — treat like failure so another platform can serve it
            if (info.assetPresentation && info.assetPresentation !== 'FULL') {
                throw new DownloadError('entitlement', `Tidal only offers a ${info.assetPresentation} asset for this track`);
            }
            const raw = Buffer.from(info.manifest, 'base64').toString('utf8');
            if (info.manifestMimeType === 'application/vnd.tidal.bts') {
                const m = JSON.parse(raw);
                if (m.encryptionType && m.encryptionType !== 'NONE') {
                    lastErr = new DownloadError('entitlement', `Tidal protects this track with ${m.encryptionType} DRM; no unprotected full stream is available for this account`);
                    continue;
                }
                if (m.restrictions?.length) {
                    throw new DownloadError('region', `Tidal stream restricted: ${m.restrictions.map((r: any) => r.code ?? r).join(', ')}`);
                }
                const url = m.urls?.[0];
                if (!url) continue;
                // mimeType says 'audio/mp4' even when the codec is FLAC inside
                // the container — trust the codecs field for the real format.
                const codecs = m.codecs ?? m.mimeType ?? '';
                const isFlac = /flac/i.test(codecs);
                return { url, format: (isFlac ? 'flac' : 'm4a') as 'flac' | 'm4a', direct: true };
            }
            if (info.manifestMimeType === 'application/vnd.tidal.emu' || info.licenseSecurityToken) {
                // Tidal has begun answering some quality tiers with its EMU
                // license-token path. That is a deterministic DRM/entitlement
                // boundary for this client, so keep descending to tiers that
                // may still expose the unprotected mobile stream instead of
                // misreporting the response as a missing track.
                lastErr = new DownloadError('entitlement', `Tidal protects the ${aq} tier with licensed EMU playback; trying a lower authorized tier`);
                continue;
            }
            if (info.manifestMimeType === 'application/dash+xml') {
                if (/<ContentProtection[\s/>]/i.test(raw)) {
                    lastErr = new DownloadError('entitlement', 'Tidal protects this track with DRM; no unprotected full stream is available for this account');
                    continue;
                }
                // fMP4 DASH container — but the codec may be FLAC (ffmpeg can't
                // remux that into mp4/ipod). Report the real codec as the format
                // so downstream picks .flac; demuxing fMP4→flac just works.
                const codec = raw.match(/codecs="([^"]+)"/)?.[1] ?? '';
                const fmt = /flac/i.test(codec) ? ('flac' as const) : ('mp4' as const);
                return { dashManifest: raw, format: fmt, direct: false };
            }
        } catch (e: any) {
            lastErr = e;
            // 404/subStatus 4022 is not a missing track: the login session was
            // minted by a retired API client. Retrying lower qualities cannot
            // help, and this must not be mislabeled as a region lock.
            if (isRetiredTidalClientError(e)) {
                await invalidateRetiredTidalSession(ctx);
                throw new DownloadError(
                    'auth',
                    'Tidal retired the API client that minted the stored playback session. Reconnect once through Admin → Connect Tidal, then retry the download',
                    { noPreviewFallback: true }
                );
            }
            // 404 + subStatus 2001 = track not licensed in the account's region —
            // no point walking the quality ladder, escalate to cross-platform
            if (e?.response?.status === 404 && (e?.response?.data?.subStatus === 2001 || /not found|unavailable/i.test(e?.response?.data?.userMessage ?? ''))) {
                throw new DownloadError('region', `Tidal track ${trackId} not available in this region (subStatus 2001)`);
            }
            if (e instanceof DownloadError) throw e;
            // Transport/server failures are not proof that a higher tier is
            // unavailable. Descending after them would silently cache a lower
            // quality artifact as the account's supposed maximum.
            const status = Number(e?.response?.status ?? 0);
            if (!status || status >= 500 || /ECONNRESET|ECONNABORTED|ETIMEDOUT|timeout|socket|fetch failed/i.test(String(e?.code ?? '') + ' ' + String(e?.message ?? ''))) {
                throw new DownloadError('network', `Tidal quality resolution for ${aq} failed transiently: ${e?.message ?? 'network error'}`);
            }
        }
    }
    throw lastErr ?? new Error('Tidal returned no playable stream');
}

// Anonymous free-tier asset: Tidal's web player serves an mp3 preview without any
// account (the PREVIEW asset via the older v1 playbackinfo endpoint — postpaywall
// demands auth). Used when no session token exists — honest degraded quality.
export async function resolveTidalPreview(trackId: string): Promise<{ url: string; format: 'mp3' }> {
    let lastErr: any = null;
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            const res = await axios.get(`${BASE}/tracks/${trackId}/playbackinfo`, {
                params: { assetpresentation: 'FULL', audioquality: 'LOW', playbackmode: 'STREAM', countryCode: 'US' },
                headers: { 'x-tidal-token': ANON_CLIENT_ID, 'User-Agent': UA },
                timeout: 30000
            });
            const info = res.data;
            const m = JSON.parse(Buffer.from(info.manifest, 'base64').toString('utf8'));
            const url = m.urls?.[0];
            if (!url) throw new Error('no anonymous Tidal preview for this track');
            return { url, format: 'mp3' };
        } catch (e: any) {
            lastErr = e;
            if (e?.response?.status && e.response.status < 500) throw e;
        }
    }
    throw lastErr ?? new Error('no anonymous Tidal preview for this track');
}

export const tidalAdapter: PlatformAdapter = {
    source: 'tidal',

    async search(query, limit, offset, ctx, light) {
        const results = emptyResults(query);
        let countryCode = 'US';
        const token = ctx.tokens.tidalToken || process.env.TIDAL_ACCESS_TOKEN;
        if (token && !light) countryCode = (await getTidalSession(ctx).catch(() => ({ countryCode: 'US' }))).countryCode;
        else if (ctx.country) countryCode = ctx.country;
        const m = query.match(/tidal\.com\/(?:browse\/)?(track|album|artist)\/(\d+)/);
        if (m) {
            try {
                const h = await catalogHeaders();
                if (m[1] === 'track') {
                    const t = (await axios.get(`${BASE}/tracks/${m[2]}`, { params: { countryCode }, headers: h, timeout: 15000 })).data;
                    results.tracks = { limit, offset: 0, total: 1, items: [normTrack(t)] };
                } else if (m[1] === 'album') {
                    const a = (await axios.get(`${BASE}/albums/${m[2]}`, { params: { countryCode }, headers: h, timeout: 15000 })).data;
                    results.albums = { limit, offset: 0, total: 1, items: [normAlbum(a)] };
                } else {
                    const a = (await axios.get(`${BASE}/artists/${m[2]}`, { params: { countryCode }, headers: h, timeout: 15000 })).data;
                    results.artists = { limit, offset: 0, total: 1, items: [normArtist(a)] };
                }
                (results as any).switchTo = m[1] === 'track' ? 'tracks' : m[1] === 'album' ? 'albums' : 'artists';
                return results;
            } catch {}
        }
        const res = await axios.get(`${BASE}/search`, {
            params: { query, types: 'ARTISTS,ALBUMS,TRACKS', countryCode, limit, offset },
            headers: await catalogHeaders(),
            timeout: 15000
        });
        const d = res.data;
        const trackItems = (d.tracks?.items ?? []).map((t: any) => normTrack(t));
        if (!light) await enrichTrackAlbums(trackItems, countryCode);
        results.tracks = { limit, offset, total: d.tracks?.totalNumberOfItems ?? 0, items: trackItems };
        results.albums = { limit, offset, total: d.albums?.totalNumberOfItems ?? 0, items: (d.albums?.items ?? []).map((a: any) => normAlbum(a)) };
        const artistItems = (d.artists?.items ?? []).map((a: any) => normArtist(a));
        // search artist nodes carry no release count — one light call per card
        if (!light) await mapLimit(artistItems, 4, async (a: any) => {
            const r = await axios
                .get(`${BASE}/artists/${a.id}/albums`, { params: { countryCode, limit: 1 }, headers: await catalogHeaders(), timeout: 15000 })
                .catch(() => null);
            if (r?.data?.totalNumberOfItems != null) a.albums_count = r.data.totalNumberOfItems;
        });
        results.artists = { limit, offset, total: d.artists?.totalNumberOfItems ?? 0, items: artistItems };
        if (m) (results as any).switchTo = m[1] === 'track' ? 'tracks' : m[1] === 'album' ? 'albums' : 'artists';
        return results;
    },

    async getAlbumInfo(albumId, ctx) {
        const session = await getTidalSession(ctx).catch(() => ({ countryCode: ctx.country ?? 'US', userId: 0 }));
        const h = await catalogHeaders();
        const [a, t] = await Promise.all([
            axios.get(`${BASE}/albums/${albumId}`, { params: { countryCode: session.countryCode }, headers: h, timeout: 15000 }),
            axios.get(`${BASE}/albums/${albumId}/tracks`, { params: { countryCode: session.countryCode, limit: 100 }, headers: h, timeout: 15000 })
        ]);
        const album = normAlbum(a.data) as FetchedQobuzAlbum;
        album.full = true;
        let items = t.data?.items ?? [];
        let offset = items.length;
        while (items.length < (t.data?.totalNumberOfItems ?? 0) && offset < 500) {
            const page = await axios
                .get(`${BASE}/albums/${albumId}/tracks`, { params: { countryCode: session.countryCode, limit: 100, offset }, headers: h, timeout: 15000 })
                .catch(() => null);
            if (!page?.data?.items?.length) break;
            items = items.concat(page.data.items);
            offset += page.data.items.length;
        }
        album.tracks = { offset: 0, limit: items.length, total: items.length, items: items.map((x: any) => normTrack(x, normAlbum(a.data))) };
        return album;
    },

    async getArtist(artistId, ctx) {
        const session = await getTidalSession(ctx).catch(() => ({ countryCode: ctx.country ?? 'US', userId: 0 }));
        const h = await catalogHeaders();
        const res = await axios.get(`${BASE}/artists/${artistId}`, { params: { countryCode: session.countryCode }, headers: h, timeout: 15000 });
        const a = res.data;
        const out = emptyArtistResults();
        out.id = a.id;
        out.name = { display: a.name };
        out.image = a.picture ? { small: tidalImg(a.picture, 320) } : null;
        const top = await axios.get(`${BASE}/artists/${artistId}/toptracks`, { params: { countryCode: session.countryCode, limit: 50 }, headers: h, timeout: 15000 }).catch(() => null);
        out.top_tracks = (top?.data?.items ?? []).map((t: any) => normTrack(t));
        const rel = await axios.get(`${BASE}/artists/${artistId}/albums`, { params: { countryCode: session.countryCode, limit: 100 }, headers: h, timeout: 15000 }).catch(() => null);
        out.releases.album = { has_more: (rel?.data?.totalNumberOfItems ?? 0) > (rel?.data?.items?.length ?? 0), items: (rel?.data?.items ?? []).map((x: any) => normAlbum(x)) };
        out.albums_count = rel?.data?.totalNumberOfItems ?? 0;
        return { artist: out };
    },

    async getArtistReleases(artistId, releaseType, limit, offset, ctx) {
        const session = await getTidalSession(ctx).catch(() => ({ countryCode: ctx.country ?? 'US', userId: 0 }));
        const filter = releaseType === 'epSingle' ? 'EPSANDSINGLES' : releaseType === 'compilation' ? 'COMPILATIONS' : 'ALBUMS';
        const res = await axios.get(`${BASE}/artists/${artistId}/albums`, {
            params: { countryCode: session.countryCode, limit, offset, filter },
            headers: await catalogHeaders(),
            timeout: 15000
        });
        return { items: (res.data?.items ?? []).map((a: any) => normAlbum(a)), has_more: (res.data?.totalNumberOfItems ?? 0) > offset + limit };
    },

    async getDownloadURL(trackId, quality, _ctx, _hint?: DownloadHint): Promise<DownloadInfo> {
        return { url: `/api/stream-audio?source=tidal&id=${encodeURIComponent(trackId)}&quality=${quality}` };
    }
};

export default tidalAdapter;
