// Spotify Web-API oauth material maintenance.
//
// Spotify rotates refresh tokens: a successful refresh invalidates the token
// it consumed and issues a replacement. Any consumer that refreshes without
// persisting the rotation burns the chain — the stored refresh token is
// revoked from that moment on and every later refresh dies with invalid_grant
// (observed in production: the hourly tier probe silently killed the connected
// account's probing within hours). Every refresh in the system must go
// through here.
import axios from 'axios';

export type SpotifyOauthMaterial = {
    access_token?: string;
    refresh_token?: string;
    expires_at?: number; // unix seconds
    client_id?: string;
    token_type?: string;
    [k: string]: any;
};

// Returns a usable access token, refreshing when expired. When Spotify rotates
// the refresh token the merged material is handed to `persist` — the caller
// knows which store the material came from (redis key, data file). Env-provided
// material cannot persist; its rotation is inherently lost, which is one more
// reason env sessions are a fallback rather than the primary path.
export async function spotifyOauthAccessToken(
    creds: SpotifyOauthMaterial,
    persist?: (merged: SpotifyOauthMaterial) => void | Promise<void>
): Promise<string> {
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
        if (accessToken && persist) {
            const merged: SpotifyOauthMaterial = {
                ...creds,
                access_token: accessToken,
                refresh_token: String(refreshed.data?.refresh_token ?? creds.refresh_token),
                expires_at: Math.floor(Date.now() / 1000) + Number(refreshed.data?.expires_in ?? 3600)
            };
            try {
                await persist(merged);
            } catch {}
        }
    }
    return accessToken;
}
