// Connected-session introspection for the admin panel. The credential pool
// covers rotating per-platform tokens; this module covers the *session-based*
// connections (Spotify OAuth, Tidal device pairing, Amazon session import) so
// operators can see what is connected, where the material lives, and disconnect
// it — previously these were invisible after the connect flow closed.
//
// SECURITY: nothing here ever returns token VALUES — only presence, source,
// expiry metadata and provider-probed identity (display name, tier, region).
import fs from 'fs';
import path from 'path';
import axios from 'axios';

export type SessionSource = 'redis' | 'env' | 'file';

export type SpotifySessionView = {
    connected: boolean;
    sources: SessionSource[];
    /** Username captured at connect time (session:spotify-meta). */
    user: string | null;
    connectedAt: number | null;
    /** Live-probed identity — best effort, cached. */
    identity: { name: string | null; product: 'premium' | 'free' | null; region: string | null } | null;
    identityProbeAt: number | null;
    oauth: { hasRefreshToken: boolean; expiresAt: number | null } | null;
};

export type TidalSessionView = {
    connected: boolean;
    source: 'settings' | 'env' | null;
    accessTokenExpiresAt: number | null;
};

export type AmazonSessionView = {
    connected: boolean;
    sources: SessionSource[];
    /** True when the session carries the mobile license material needed for
     * Widevine CDM sign-off — cookie-only exports are metadata-capable only. */
    mobileLicenseMaterial: boolean;
};

export type SessionOverview = {
    spotify: SpotifySessionView;
    tidal: TidalSessionView;
    amazon: AmazonSessionView;
};

const parseJson = (raw: string | null | undefined): any | null => {
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
        return null;
    }
};

function dataFiles(pattern: RegExp): string[] {
    try {
        const dir = path.join(process.cwd(), 'data');
        return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => pattern.test(f)) : [];
    } catch {
        return [];
    }
}

// ---- Spotify live identity probe (cached; fire-and-forget refresh) ----
// The probe is 1-2 external HTTP calls; stats must never block on it. The
// cached result is returned immediately and a stale cache refreshes in the
// background.
let identityCache: { at: number; value: SpotifySessionView['identity'] } | null = null;
let identityProbeInFlight = false;
const IDENTITY_TTL_MS = 10 * 60 * 1000;

async function probeSpotifyIdentityLive(oauthMaterials: any[]): Promise<SpotifySessionView['identity']> {
    for (const creds of oauthMaterials.slice(0, 2)) {
        try {
            let accessToken = String(creds?.access_token ?? '');
            const expiresAt = Number(creds?.expires_at ?? 0) * 1000;
            if ((!accessToken || expiresAt < Date.now() + 60_000) && creds?.refresh_token && creds?.client_id) {
                const refreshed = await axios.post(
                    'https://accounts.spotify.com/api/token',
                    new URLSearchParams({
                        grant_type: 'refresh_token',
                        client_id: String(creds.client_id),
                        refresh_token: String(creds.refresh_token)
                    }).toString(),
                    { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 6500 }
                );
                accessToken = String(refreshed.data?.access_token ?? accessToken);
            }
            if (!accessToken) continue;
            const me = await axios.get('https://api.spotify.com/v1/me', { headers: { Authorization: `Bearer ${accessToken}` }, timeout: 6500 });
            const product = String(me.data?.product ?? '').toLowerCase();
            return {
                name: me.data?.display_name ? String(me.data.display_name) : me.data?.id ? String(me.data.id) : null,
                product: product === 'premium' ? 'premium' : product ? 'free' : null,
                region: me.data?.country ? String(me.data.country).toUpperCase() : null
            };
        } catch {}
    }
    return null;
}

function refreshSpotifyIdentity(oauthMaterials: any[]) {
    if (identityProbeInFlight) return;
    if (identityCache && Date.now() - identityCache.at < IDENTITY_TTL_MS) return;
    if (!oauthMaterials.length) return;
    identityProbeInFlight = true;
    probeSpotifyIdentityLive(oauthMaterials)
        .then((value) => {
            // A null result means every probe attempt failed — keep any older
            // successful identity rather than blanking the panel on a blip.
            if (value) identityCache = { at: Date.now(), value };
            else if (!identityCache) identityCache = { at: Date.now(), value: null };
        })
        .catch(() => {})
        .finally(() => {
            identityProbeInFlight = false;
        });
}

export async function sessionOverview(): Promise<SessionOverview> {
    const { kvGet } = await import('./queue');

    // ---- spotify ----
    const [redisSession, redisOAuth, redisMeta] = await Promise.all([
        kvGet('session:spotify').catch(() => null),
        kvGet('session:spotify-oauth').catch(() => null),
        kvGet('session:spotify-meta').catch(() => null)
    ]);
    const envSession = parseJson(process.env.SPOTIFY_SESSION_JSON);
    const sessionFiles = dataFiles(/^spotify-(?!oauth-|pkce-).*\.json$/);
    const oauthFiles = dataFiles(/^spotify-oauth-.*\.json$/);
    const meta = parseJson(redisMeta);

    const oauthMaterials: any[] = [];
    const redisOAuthParsed = parseJson(redisOAuth);
    if (redisOAuthParsed) oauthMaterials.push(redisOAuthParsed);
    if (envSession?.refresh_token) oauthMaterials.push(envSession);
    for (const file of oauthFiles.slice(0, 2)) {
        try {
            const parsed = parseJson(fs.readFileSync(path.join(process.cwd(), 'data', file), 'utf-8'));
            if (parsed) oauthMaterials.push(parsed);
        } catch {}
    }
    const oauthPrimary = oauthMaterials[0] ?? null;

    refreshSpotifyIdentity(oauthMaterials);

    const spotifySources: SessionSource[] = [];
    if (redisSession) spotifySources.push('redis');
    if (envSession) spotifySources.push('env');
    if (sessionFiles.length) spotifySources.push('file');

    const spotify: SpotifySessionView = {
        connected: !!(redisSession || envSession || sessionFiles.length),
        sources: spotifySources,
        user: meta?.user ? String(meta.user) : null,
        connectedAt: Number(meta?.connectedAt ?? 0) || null,
        identity: identityCache?.value ?? null,
        identityProbeAt: identityCache?.at ?? null,
        oauth: oauthPrimary
            ? {
                  hasRefreshToken: !!oauthPrimary.refresh_token,
                  expiresAt: Number(oauthPrimary.expires_at ?? 0) * 1000 || null
              }
            : null
    };

    // ---- tidal ----
    const { getSetting } = await import('./token-pool');
    const [sharedRefresh, sharedAccessExpiry] = await Promise.all([
        kvGet('setting:tidalRefreshToken').catch(() => null),
        kvGet('setting:tidalAccessTokenExpiresAt').catch(() => null)
    ]);
    const tidalRefresh = sharedRefresh || getSetting('tidalRefreshToken') || process.env.TIDAL_REFRESH_TOKEN || '';
    const tidal: TidalSessionView = {
        connected: !!tidalRefresh.trim(),
        source: tidalRefresh.trim() ? (sharedRefresh || getSetting('tidalRefreshToken') ? 'settings' : 'env') : null,
        accessTokenExpiresAt: Number(sharedAccessExpiry ?? 0) || null
    };

    // ---- amazon ----
    const redisAmazon = parseJson(await kvGet('session:amazon').catch(() => null));
    const envAmazon = parseJson(process.env.AMAZON_SESSION_JSON);
    const amazonFile = dataFiles(/^amazon-session\.json$/);
    let fileAmazon: any = null;
    try {
        fileAmazon = amazonFile.length ? parseJson(fs.readFileSync(path.join(process.cwd(), 'data', amazonFile[0]), 'utf-8')) : null;
    } catch {}
    const anyAmazon = redisAmazon ?? fileAmazon ?? envAmazon;
    const amazonSources: SessionSource[] = [];
    if (redisAmazon) amazonSources.push('redis');
    if (envAmazon) amazonSources.push('env');
    if (fileAmazon) amazonSources.push('file');
    const amazon: AmazonSessionView = {
        connected: !!anyAmazon,
        sources: amazonSources,
        mobileLicenseMaterial: !!(anyAmazon?.adp_token && anyAmazon?.device_private_key_pem)
    };

    return { spotify, tidal, amazon };
}

/** Remove every server-side copy of a connected session. `session:*` and
 * `setting:*` keys are version-tracked: deletion bumps the worker config
 * version, so workers re-hydrate and drop their materialized copies — the
 * disconnect propagates fleet-wide without a restart. Env-var-provided
 * sessions cannot be deleted from here (operator config); the view reports
 * them as env-sourced so the operator knows where to remove them. */
export async function disconnectSession(platform: 'spotify' | 'tidal' | 'amazon'): Promise<{ disconnected: boolean; note?: string }> {
    const { kvDel } = await import('./queue');
    const dir = path.join(process.cwd(), 'data');
    const rm = (pattern: RegExp) => {
        for (const f of dataFiles(pattern)) {
            try {
                fs.rmSync(path.join(dir, f), { force: true });
            } catch {}
        }
    };
    if (platform === 'spotify') {
        await Promise.all([kvDel('session:spotify').catch(() => {}), kvDel('session:spotify-oauth').catch(() => {}), kvDel('session:spotify-meta').catch(() => {})]);
        rm(/^spotify-(?!env-session).*\.json$/);
        identityCache = null;
        return { disconnected: true, note: process.env.SPOTIFY_SESSION_JSON ? 'SPOTIFY_SESSION_JSON env var still provides a session — remove it in your host env config for a full disconnect' : undefined };
    }
    if (platform === 'tidal') {
        const { setSetting } = await import('./token-pool');
        try {
            setSetting('tidalRefreshToken', '');
        } catch {}
        await Promise.all([
            kvDel('setting:tidalRefreshToken').catch(() => {}),
            kvDel('setting:tidalAccessToken').catch(() => {}),
            kvDel('setting:tidalAccessTokenExpiresAt').catch(() => {})
        ]);
        return { disconnected: true, note: process.env.TIDAL_REFRESH_TOKEN ? 'TIDAL_REFRESH_TOKEN env var still provides a session — remove it in your host env config for a full disconnect' : undefined };
    }
    // amazon
    await kvDel('session:amazon').catch(() => {});
    rm(/^amazon-session\.json$/);
    return { disconnected: true, note: process.env.AMAZON_SESSION_JSON ? 'AMAZON_SESSION_JSON env var still provides a session — remove it in your host env config for a full disconnect' : undefined };
}
