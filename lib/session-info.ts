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
    /** Account username embedded in the librespot session blob itself — always
     * available synchronously, unlike the probed display identity. */
    username: string | null;
    /** Live-probed identity — best effort, cached. */
    identity: { name: string | null; product: 'premium' | 'free' | null; region: string | null } | null;
    /** Why the identity probe last failed — diagnosability beats silent blanks. */
    identityError: string | null;
    oauth: { hasRefreshToken: boolean; expiresAt: number | null } | null;
};

export type TidalSessionView = {
    connected: boolean;
    source: 'settings' | 'env' | null;
    accessTokenExpiresAt: number | null;
    identity: { userId: number | null; countryCode: string | null; tier: 'premium' | 'free' | null; tierLabel: string | null; highestSoundQuality: string | null } | null;
    identityError: string | null;
};

export type AmazonSessionView = {
    connected: boolean;
    sources: SessionSource[];
    /** True when the session carries the mobile license material needed for
     * Widevine CDM sign-off — cookie-only exports are metadata-capable only. */
    mobileLicenseMaterial: boolean;
    customer: { name: string | null; givenName: string | null; countryCode: string | null; marketplace: string | null; locale: string | null } | null;
    registeredAt: number | null;
    lastRefreshedAt: number | null;
    tokenExpiresAt: number | null;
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

function readDataJson(file: string): any | null {
    try {
        return parseJson(fs.readFileSync(path.join(process.cwd(), 'data', file), 'utf-8'));
    } catch {
        return null;
    }
}

// ---- live identity probes (cached; fire-and-forget refresh) ----
// Probes cost 1-3 external HTTP calls; stats must never block on them. Cached
// results render immediately and stale caches refresh in the background.
type ProbeState<T> = { at: number; value: T | null; error: string | null; inFlight: boolean };
const spotifyProbe: ProbeState<SpotifySessionView['identity']> = { at: 0, value: null, error: null, inFlight: false };
const tidalProbe: ProbeState<TidalSessionView['identity']> = { at: 0, value: null, error: null, inFlight: false };
const IDENTITY_TTL_MS = 10 * 60 * 1000;

async function probeSpotifyIdentityLive(oauthMaterials: { creds: any; persist?: (merged: any) => Promise<void> }[]): Promise<NonNullable<SpotifySessionView['identity']>> {
    let lastError = 'no usable oauth material';
    const { spotifyOauthAccessToken } = await import('./spotify-oauth');
    for (const material of oauthMaterials.slice(0, 2)) {
        try {
            const accessToken = await spotifyOauthAccessToken(material.creds ?? {}, material.persist);
            if (!accessToken) {
                lastError = 'no access token in oauth material';
                continue;
            }
            const me = await axios.get('https://api.spotify.com/v1/me', { headers: { Authorization: `Bearer ${accessToken}` }, timeout: 6500 });
            const product = String(me.data?.product ?? '').toLowerCase();
            return {
                name: me.data?.display_name ? String(me.data.display_name) : me.data?.id ? String(me.data.id) : null,
                product: product === 'premium' ? 'premium' : product ? 'free' : null,
                region: me.data?.country ? String(me.data.country).toUpperCase() : null
            };
        } catch (e: any) {
            const status = e?.response?.status;
            lastError = status ? `spotify probe HTTP ${status}` : String(e?.message ?? e).slice(0, 80);
        }
    }
    throw new Error(lastError);
}

async function probeTidalIdentityLive(): Promise<NonNullable<TidalSessionView['identity']>> {
    // refreshTidalToken mints a valid access token from the stored refresh token
    // (or returns the still-valid one); the shared cache holds the freshest copy.
    const { refreshTidalToken } = await import('./platforms/tidal');
    const { getSettingShared } = await import('./token-pool');
    let token = await refreshTidalToken().catch(() => null);
    if (!token) token = (await getSettingShared('tidalAccessToken').catch(() => undefined)) ?? null;
    if (!token) throw new Error('no access token available');
    const UA = 'TIDAL/1.0';
    const session = (
        await axios.get('https://api.tidal.com/v1/sessions', {
            headers: { authorization: `Bearer ${token}`, 'User-Agent': UA },
            timeout: 8000
        })
    ).data;
    const userId = Number(session?.userId ?? 0) || null;
    const countryCode = session?.countryCode ? String(session.countryCode).toUpperCase() : null;
    const identity: NonNullable<TidalSessionView['identity']> = { userId, countryCode, tier: null, tierLabel: null, highestSoundQuality: null };
    if (userId) {
        try {
            const sub = (
                await axios.get(`https://api.tidal.com/v1/users/${userId}/subscription`, {
                    params: { countryCode: countryCode ?? 'US' },
                    headers: { authorization: `Bearer ${token}`, 'User-Agent': UA },
                    timeout: 8000
                })
            ).data;
            const quality = String(sub?.highestSoundQuality ?? sub?.soundQuality ?? '').toUpperCase();
            const type = String(sub?.subscription?.type ?? sub?.type ?? '').toUpperCase();
            if (quality || type || typeof sub?.premiumAccess === 'boolean') {
                const premium = sub?.premiumAccess === true || /LOSSLESS|HIFI|HI_RES|MASTER|HIGH/.test(quality) || /PLUS|HIFI|PREMIUM/.test(type);
                identity.tier = premium ? 'premium' : 'free';
                identity.highestSoundQuality = quality || null;
                identity.tierLabel = [type, quality].filter(Boolean).join(' · ') || null;
            }
        } catch {
            // subscription endpoint is legacy/best-effort — identity still valid without it
        }
    }
    return identity;
}

function refreshProbes(oauthMaterials: any[], tidalConnected: boolean): Promise<void>[] {
    const cold: Promise<void>[] = [];
    if (!spotifyProbe.inFlight && Date.now() - spotifyProbe.at >= IDENTITY_TTL_MS && oauthMaterials.length) {
        spotifyProbe.inFlight = true;
        const firstEver = spotifyProbe.at === 0;
        const p = probeSpotifyIdentityLive(oauthMaterials)
            .then((value) => {
                spotifyProbe.value = value;
                spotifyProbe.error = null;
                spotifyProbe.at = Date.now();
            })
            .catch((e) => {
                spotifyProbe.error = String(e?.message ?? e).slice(0, 100);
                spotifyProbe.at = Date.now();
            })
            .finally(() => {
                spotifyProbe.inFlight = false;
            });
        if (firstEver) cold.push(p);
    }
    if (!tidalProbe.inFlight && Date.now() - tidalProbe.at >= IDENTITY_TTL_MS && tidalConnected) {
        tidalProbe.inFlight = true;
        const firstEver = tidalProbe.at === 0;
        const p = probeTidalIdentityLive()
            .then((value) => {
                tidalProbe.value = value;
                tidalProbe.error = null;
                tidalProbe.at = Date.now();
            })
            .catch((e) => {
                tidalProbe.error = String(e?.message ?? e).slice(0, 100);
                tidalProbe.at = Date.now();
            })
            .finally(() => {
                tidalProbe.inFlight = false;
            });
        if (firstEver) cold.push(p);
    }
    return cold;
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

    // The librespot session blob carries the account username — synchronous
    // identity even when no oauth material exists for live probing.
    const sessionBlobs = [parseJson(redisSession), envSession, ...sessionFiles.slice(0, 2).map(readDataJson)].filter(Boolean);
    const username = sessionBlobs.map((b) => (b?.username ? String(b.username) : null)).find(Boolean) ?? null;

    // Materials carry their own rotation persistence: Spotify invalidates a
    // refresh token the moment it is used, so a probe that refreshes without
    // writing the rotated replacement back would burn the chain. Env-provided
    // material cannot persist — inherent to env configuration.
    const oauthMaterials: { creds: any; persist?: (merged: any) => Promise<void> }[] = [];
    const redisOAuthParsed = parseJson(redisOAuth);
    if (redisOAuthParsed) {
        oauthMaterials.push({
            creds: redisOAuthParsed,
            persist: async (merged) => {
                const { kvSet } = await import('./queue');
                await kvSet('session:spotify-oauth', JSON.stringify(merged));
            }
        });
    }
    if (envSession?.refresh_token) oauthMaterials.push({ creds: envSession });
    for (const file of oauthFiles.slice(0, 2)) {
        const parsed = readDataJson(file);
        if (parsed) {
            oauthMaterials.push({
                creds: parsed,
                persist: async (merged) => {
                    fs.writeFileSync(path.join(process.cwd(), 'data', file), JSON.stringify(merged, null, 2));
                }
            });
        }
    }
    const oauthPrimary = oauthMaterials[0]?.creds ?? null;

    // ---- tidal ----
    const { getSetting } = await import('./token-pool');
    const [sharedRefresh, sharedAccessExpiry] = await Promise.all([
        kvGet('setting:tidalRefreshToken').catch(() => null),
        kvGet('setting:tidalAccessTokenExpiresAt').catch(() => null)
    ]);
    const tidalRefresh = sharedRefresh || getSetting('tidalRefreshToken') || process.env.TIDAL_REFRESH_TOKEN || '';
    const tidalConnected = !!tidalRefresh.trim();

    const coldProbes = refreshProbes(oauthMaterials, tidalConnected);
    if (coldProbes.length) {
        await Promise.race([Promise.allSettled(coldProbes), new Promise((r) => setTimeout(r, 4500))]);
    }

    const spotifySources: SessionSource[] = [];
    if (redisSession) spotifySources.push('redis');
    if (envSession) spotifySources.push('env');
    if (sessionFiles.length) spotifySources.push('file');

    const spotify: SpotifySessionView = {
        connected: !!(redisSession || envSession || sessionFiles.length),
        sources: spotifySources,
        user: meta?.user ? String(meta.user) : null,
        connectedAt: Number(meta?.connectedAt ?? 0) || null,
        username,
        identity: spotifyProbe.value,
        identityError: oauthMaterials.length ? spotifyProbe.error : 'no oauth material — reconnect with the current flow to enable live tier probing',
        oauth: oauthPrimary
            ? {
                  hasRefreshToken: !!oauthPrimary.refresh_token,
                  expiresAt: Number(oauthPrimary.expires_at ?? 0) * 1000 || null
              }
            : null
    };

    const tidal: TidalSessionView = {
        connected: tidalConnected,
        source: tidalConnected ? (sharedRefresh || getSetting('tidalRefreshToken') ? 'settings' : 'env') : null,
        accessTokenExpiresAt: Number(sharedAccessExpiry ?? 0) || null,
        identity: tidalProbe.value,
        identityError: tidalProbe.error
    };

    // ---- amazon ----
    const redisAmazon = parseJson(await kvGet('session:amazon').catch(() => null));
    const envAmazon = parseJson(process.env.AMAZON_SESSION_JSON);
    const amazonFiles = dataFiles(/^amazon-session\.json$/);
    const fileAmazon = amazonFiles.length ? readDataJson(amazonFiles[0]) : null;
    const anyAmazon = redisAmazon ?? fileAmazon ?? envAmazon;
    const amazonSources: SessionSource[] = [];
    if (redisAmazon) amazonSources.push('redis');
    if (envAmazon) amazonSources.push('env');
    if (fileAmazon) amazonSources.push('file');
    const customerInfo = anyAmazon?.customer_info && typeof anyAmazon.customer_info === 'object' ? anyAmazon.customer_info : null;
    const amazon: AmazonSessionView = {
        connected: !!anyAmazon,
        sources: amazonSources,
        mobileLicenseMaterial: !!(anyAmazon?.adp_token && anyAmazon?.device_private_key_pem),
        customer: anyAmazon
            ? {
                  name: customerInfo?.name ? String(customerInfo.name) : null,
                  givenName: customerInfo?.given_name ? String(customerInfo.given_name) : null,
                  countryCode: anyAmazon.country_code ? String(anyAmazon.country_code).toUpperCase() : null,
                  marketplace: anyAmazon.domain_tld ? String(anyAmazon.domain_tld) : null,
                  locale: anyAmazon.locale ? String(anyAmazon.locale) : null
              }
            : null,
        registeredAt: Number(anyAmazon?.registered_at ?? 0) * 1000 || null,
        lastRefreshedAt: Number(anyAmazon?.last_refreshed_at ?? 0) * 1000 || null,
        tokenExpiresAt: Number(anyAmazon?.expires_at ?? 0) * 1000 || null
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
        await Promise.all([
            kvDel('session:spotify').catch(() => {}),
            kvDel('session:spotify-oauth').catch(() => {}),
            kvDel('session:spotify-meta').catch(() => {}),
            // PlayPlay lane credentials — an explicit import is an independent
            // key, but disconnecting Spotify must end every Spotify auth path.
            kvDel('session:spotify-playplay').catch(() => {}),
            // Web-session (Widevine) lane — same reasoning: an sp_dc import is
            // independent, but Spotify disconnect ends every Spotify auth.
            kvDel('session:spotify-web').catch(() => {}),
            kvDel('session:spotify-wvd').catch(() => {})
        ]);
        rm(/^spotify-(?!env-session).*\.json$/);
        rm(/^playplay-creds\.json$/);
        rm(/^spdc-web-session\.json$/);
        rm(/^spotify-device\.wvd$/);
        spotifyProbe.at = 0;
        spotifyProbe.value = null;
        spotifyProbe.error = null;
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
        tidalProbe.at = 0;
        tidalProbe.value = null;
        tidalProbe.error = null;
        return { disconnected: true, note: process.env.TIDAL_REFRESH_TOKEN ? 'TIDAL_REFRESH_TOKEN env var still provides a session — remove it in your host env config for a full disconnect' : undefined };
    }
    // amazon
    await kvDel('session:amazon').catch(() => {});
    rm(/^amazon-session\.json$/);
    return { disconnected: true, note: process.env.AMAZON_SESSION_JSON ? 'AMAZON_SESSION_JSON env var still provides a session — remove it in your host env config for a full disconnect' : undefined };
}
