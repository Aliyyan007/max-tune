// Public-safe account capability summaries.
//
// These statuses intentionally use *evidence* rather than pretending every
// provider exposes subscription state. Deezer and Tidal can be cheaply
// revalidated against account/session APIs; Apple/Spotify/Amazon/Qobuz mostly
// reveal real entitlement only through playback behavior. The token pool already
// records those provider outcomes, so the hourly refresh combines fresh cheap
// probes with learned evidence instead of wasting a full download per account.
import fs from 'fs';
import path from 'path';
import axios from 'axios';
import { createHash } from 'crypto';
import { admin, annotateToken, downloadTokenPlan, hydrateTokenPoolFromRedis } from './token-pool';
import { kvGet, queueEnabled } from './queue';
import { getAccountEvidence, hydrateAccountEvidence, noteAccountEvidence, SPOTIFY_VIRTUAL_ACCOUNT, type AccountEvidence } from './account-evidence';

export type AccountStatusState = 'none' | 'free' | 'pro' | 'mixed' | 'unknown' | 'limited' | 'invalid';

export type PlatformAccountStatus = {
    platform: string;
    label: string;
    state: AccountStatusState;
    activeAccounts: number;
    premiumAccounts: number;
    freeAccounts: number;
    unknownAccounts: number;
    invalidAccounts: number;
    fullAudioCapable: number;
    fullAudioBlocked: number;
    regions: string[];
    detail: string;
    freeOnlyEvidence: boolean;
    checkedAt: number;
};

const HOUR_MS = 60 * 60 * 1000;
const PLATFORMS = [
    ['qobuz', 'Qobuz', 'QOBUZ_AUTH_TOKENS'],
    ['deezer', 'Deezer', 'DEEZER_ARL'],
    ['tidal', 'Tidal', 'TIDAL_ACCESS_TOKEN'],
    ['spotify', 'Spotify', 'SPOTIFY_SESSION_JSON'],
    ['apple', 'Apple Music', 'APPLE_MEDIA_USER_TOKEN'],
    ['amazon', 'Amazon Music', 'AMAZON_MUSIC_TOKEN']
] as const;

let cache: { at: number; data: Record<string, PlatformAccountStatus> } | null = null;
let refreshing: Promise<Record<string, PlatformAccountStatus>> | null = null;
let lastSummaryBuild = 0;
let lastPoolHydrate = 0;

async function hydratePoolForStatus(): Promise<void> {
    // Redis is shared fleet infrastructure with finite request quota. Public
    // responses are already browser-cacheable for a minute, so do not turn
    // every status poll into another pool hydration command.
    if (Date.now() - lastPoolHydrate < 60_000) return;
    lastPoolHydrate = Date.now();
    await hydrateTokenPoolFromRedis().catch(() => false);
}

type StatusEvidence = AccountEvidence;

function noteStatusEvidence(platform: string, token: string, meta: StatusEvidence) {
    noteAccountEvidence(platform, token, meta);
}

function statusEvidence(platform: string, token: string): StatusEvidence | undefined {
    return getAccountEvidence(platform, token);
}

function noteAuthFailureEvidence(platform: string, token: string, error: any) {
    const status = Number(error?.response?.status ?? 0);
    const message = String(error?.message ?? error?.response?.data?.userMessage ?? error?.response?.data ?? '');
    if (status === 401 || status === 403 || /invalid|expired|unauthor/i.test(message)) {
        noteStatusEvidence(platform, token, { invalid: true });
        return true;
    }
    return false;
}

function spotifySessionPresent(files: string[], redisSession: string | null): boolean {
    return !!process.env.SPOTIFY_SESSION_JSON || !!redisSession || files.some((f) => f === 'credentials.json' || (/^spotify-(?!oauth-|pkce-).*\.json$/.test(f)));
}

async function probeQobuzEvidence(): Promise<string | null> {
    try {
        if (!process.env.QOBUZ_APP_ID || !process.env.QOBUZ_SECRET || !process.env.QOBUZ_API_BASE) return null;
        const candidates = downloadTokenPlan('qobuz', 'QOBUZ_AUTH_TOKENS').candidates.slice(0, 3);
        let checked = 0;
        await Promise.all(
            candidates.map(async (candidate) => {
                try {
                    const timestamp = Math.floor(Date.now() / 1000).toString();
                    // user/get has no signed business parameters; app_id is present
                    // in the query/headers but is deliberately excluded by Qobuz's
                    // signature rules.
                    const sig = createHash('md5').update(`userget${timestamp}${process.env.QOBUZ_SECRET}`).digest('hex');
                    const res = await axios.get(`${process.env.QOBUZ_API_BASE}user/get`, {
                        params: { app_id: process.env.QOBUZ_APP_ID, request_ts: timestamp, request_sig: sig },
                        headers: { 'x-app-id': process.env.QOBUZ_APP_ID, 'x-user-auth-token': candidate.token },
                        timeout: 6500
                    });
                    const user = res.data?.user ?? res.data ?? {};
                    const credential = user.credential ?? {};
                    const subscription = user.subscription ?? {};
                    const label = `${subscription.offer ?? ''} ${credential.label ?? ''} ${credential.description ?? ''}`;
                    const hasEntitlementParameters =
                        !!credential.parameters && (typeof credential.parameters !== 'object' || Object.keys(credential.parameters).length > 0);
                    const premium = hasEntitlementParameters || /studio|sublime|hi-?res|lossless/i.test(label);
                    const evidence = {
                        region: String(user.country_code ?? user.zone ?? user.country ?? '').toUpperCase() || undefined,
                        tier: (premium ? 'premium' : 'free') as 'premium' | 'free',
                        invalid: false
                    };
                    noteStatusEvidence('qobuz', candidate.token, evidence);
                    annotateToken('qobuz', candidate.token, { ...evidence, tierLabel: `Qobuz ${subscription.offer ?? credential.label ?? (premium ? 'paid plan' : 'free/restricted plan')}` });
                    checked++;
                } catch (e) {
                    noteAuthFailureEvidence('qobuz', candidate.token, e);
                }
            })
        );
        return checked ? `Qobuz revalidated ${checked} account${checked === 1 ? '' : 's'}` : null;
    } catch (e: any) {
        return `Qobuz probe skipped: ${String(e?.message ?? e).slice(0, 100)}`;
    }
}

async function probeDeezerEvidence(): Promise<string | null> {
    try {
        const { getSession } = await import('./platforms/deezer');
        const candidates = downloadTokenPlan('deezer', 'DEEZER_ARL').candidates.slice(0, 3);
        await Promise.all(
            candidates.map(async (candidate) => {
                try {
                    const session = await getSession(candidate.token);
                    const evidence = {
                        region: session.country,
                        tier: (session.webLossless || session.webHq ? 'premium' : 'free') as 'premium' | 'free',
                        invalid: false
                    };
                    noteStatusEvidence('deezer', candidate.token, evidence);
                    annotateToken('deezer', candidate.token, {
                        ...evidence,
                        tierLabel: session.webLossless ? 'Deezer Premium/HiFi (lossless)' : session.webHq ? 'Deezer Premium (HQ)' : 'Deezer Free (full MP3 where licensed)'
                    });
                } catch (e) {
                    noteAuthFailureEvidence('deezer', candidate.token, e);
                }
            })
        );
        return candidates.length ? 'Deezer account sessions revalidated' : null;
    } catch (e: any) {
        return `Deezer probe skipped: ${String(e?.message ?? e).slice(0, 100)}`;
    }
}

async function probeTidalEvidence(): Promise<string | null> {
    try {
        const { annotateTidalAccount, getTidalSession } = await import('./platforms/tidal');
        const candidates = downloadTokenPlan('tidal', 'TIDAL_ACCESS_TOKEN').candidates.slice(0, 3);
        let checked = 0;
        await Promise.all(
            candidates.map(async (candidate) => {
                try {
                    // Seeding the request-scoped token forces getTidalSession to
                    // validate this exact candidate instead of stopping at the first
                    // healthy rotation entry.
                    const ctx = { tokens: { tidalToken: candidate.token } as Record<string, string> };
                    const session = await getTidalSession(ctx as any);
                    const token = ctx.tokens.tidalToken;
                    if (!token) return;
                    const meta = await annotateTidalAccount(token, session.countryCode, session.userId);
                    noteStatusEvidence('tidal', token, { region: meta.region, tier: meta.tier ?? 'unknown', invalid: false });
                    checked++;
                } catch (e) {
                    noteAuthFailureEvidence('tidal', candidate.token, e);
                }
            })
        );
        return checked ? `Tidal revalidated ${checked} account${checked === 1 ? '' : 's'}` : null;
    } catch (e: any) {
        return `Tidal probe skipped: ${String(e?.message ?? e).slice(0, 100)}`;
    }
}

async function probeAppleEvidence(): Promise<string | null> {
    try {
        const { probeAppleAccount } = await import('./platforms/apple');
        const candidates = downloadTokenPlan('apple', 'APPLE_MEDIA_USER_TOKEN').candidates.slice(0, 3);
        let checked = 0;
        await Promise.all(
            candidates.map(async (candidate) => {
                try {
                    const account = await probeAppleAccount(candidate.token);
                    const evidence = {
                        region: account.storefront,
                        tier: (account.active ? 'premium' : 'free') as 'premium' | 'free',
                        invalid: false
                    };
                    noteStatusEvidence('apple', candidate.token, evidence);
                    annotateToken('apple', candidate.token, { ...evidence, tierLabel: account.active ? 'Apple Music subscription active' : 'Apple Music subscription inactive/free' });
                    checked++;
                } catch (e) {
                    noteAuthFailureEvidence('apple', candidate.token, e);
                }
            })
        );
        return checked ? `Apple revalidated ${checked} account${checked === 1 ? '' : 's'}` : null;
    } catch (e: any) {
        return `Apple probe skipped: ${String(e?.message ?? e).slice(0, 100)}`;
    }
}

function parseJsonObject(raw: string | null | undefined): any | null {
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
        return null;
    }
}

async function probeSpotifyEvidence(redisOAuth: string | null): Promise<string | null> {
    try {
        const materials: any[] = [];
        // Render/production operators commonly provide the connected session as
        // SPOTIFY_SESSION_JSON rather than a data/spotify-oauth-*.json file.
        // Treat it as probe material too; otherwise the session is shown as a
        // permanently unverified virtual account even when it is healthy.
        const envParsed = parseJsonObject(process.env.SPOTIFY_SESSION_JSON);
        if (envParsed) materials.push(envParsed);
        const redisParsed = parseJsonObject(redisOAuth);
        if (redisParsed) materials.push(redisParsed);
        const dataDir = path.join(process.cwd(), 'data');
        for (const file of fs.existsSync(dataDir) ? fs.readdirSync(dataDir).filter((f) => /^spotify-oauth-.*\.json$/.test(f)).slice(0, 2) : []) {
            try {
                const parsed = parseJsonObject(fs.readFileSync(path.join(dataDir, file), 'utf-8'));
                if (parsed) materials.push(parsed);
            } catch {}
        }
        for (const creds of materials.slice(0, 2)) {
            try {
                let accessToken = String(creds.access_token ?? '');
                const expiresAt = Number(creds.expires_at ?? 0) * 1000;
                if ((!accessToken || expiresAt < Date.now() + 60_000) && creds.refresh_token && creds.client_id) {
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
                if (!product) continue;
                noteStatusEvidence('spotify', SPOTIFY_VIRTUAL_ACCOUNT, {
                    tier: product === 'premium' ? 'premium' : 'free',
                    region: me.data?.country ? String(me.data.country).toUpperCase() : undefined
                });
                return `Spotify account session revalidated (${product === 'premium' ? 'premium' : 'free'})`;
            } catch {}
        }
        return null;
    } catch (e: any) {
        return `Spotify probe skipped: ${String(e?.message ?? e).slice(0, 100)}`;
    }
}

async function buildStatuses(redisSpotifySession: string | null): Promise<Record<string, PlatformAccountStatus>> {
    const pool = admin.list();
    const dataDir = path.join(process.cwd(), 'data');
    let files: string[] = [];
    try {
        files = fs.existsSync(dataDir) ? fs.readdirSync(dataDir) : [];
    } catch {}
    const out: Record<string, PlatformAccountStatus> = {};
    const checkedAt = Date.now();

    for (const [platform, label, envVar] of PLATFORMS) {
        // Spotify token-pool entries are metadata client credentials, not
        // playback accounts. Full-audio capability is represented solely by the
        // connected OAuth/native session below until that architecture changes.
        const entries = platform === 'spotify' ? [] : ((pool[platform] ?? []) as any[]);
        const activeEntries = entries.filter((e) => !e.disabled);
        const plan = downloadTokenPlan(platform, envVar);
        const entryByToken = new Map(activeEntries.map((e) => [e.token, e]));
        const candidates = platform === 'spotify' ? [] : plan.candidates;
        await hydrateAccountEvidence(
            platform === 'spotify'
                ? [{ platform, token: SPOTIFY_VIRTUAL_ACCOUNT }]
                : candidates.map((candidate) => ({ platform, token: candidate.token }))
        );
        let activeAccounts = 0;
        let invalid = 0;
        let premium = 0;
        let free = 0;
        let unknown = 0;
        let fullCapable = 0;
        let fullBlocked = 0;
        const regionSet = new Set<string>();
        for (const candidate of candidates) {
            const persisted = entryByToken.get(candidate.token);
            const runtime = statusEvidence(platform, candidate.token);
            if (runtime?.invalid) {
                invalid++;
                continue;
            }
            activeAccounts++;
            const tier = runtime?.tier ?? persisted?.tier ?? candidate.tier;
            const fullAudio = runtime?.fullAudio ?? persisted?.fullAudio ?? candidate.fullAudio;
            if (tier === 'premium') premium++;
            else if (tier === 'free') free++;
            else unknown++;
            if (fullAudio === 'capable') fullCapable++;
            else if (fullAudio === 'blocked') fullBlocked++;
            const region = String(runtime?.region ?? persisted?.region ?? candidate.region ?? '').trim().toUpperCase();
            if (region) regionSet.add(region);
        }
        const regions = [...regionSet].sort();

        // Spotify full audio uses the connected OAuth/native session rather than
        // pool client credentials. If no pool entry represents it, surface that
        // session as one virtual account with unknown tier evidence.
        if (platform === 'spotify' && activeAccounts === 0 && spotifySessionPresent(files, redisSpotifySession)) {
            activeAccounts = 1;
            const sessionEvidence = statusEvidence('spotify', SPOTIFY_VIRTUAL_ACCOUNT);
            if (sessionEvidence?.tier === 'premium') premium++;
            else if (sessionEvidence?.tier === 'free') free++;
            else unknown++;
            if (sessionEvidence?.fullAudio === 'capable') fullCapable++;
            else if (sessionEvidence?.fullAudio === 'blocked') fullBlocked++;
            if (sessionEvidence?.region) regions.push(sessionEvidence.region);
        }
        // Amazon's complete mobile session export may exist even when the simple
        // token variable is absent.
        if (platform === 'amazon' && activeAccounts === 0 && (process.env.AMAZON_SESSION_JSON || files.includes('amazon-session.json'))) {
            activeAccounts = 1;
            unknown += 1;
        }

        let state: AccountStatusState = 'none';
        if (activeAccounts === 0 && invalid > 0) state = 'invalid';
        if (activeAccounts > 0) {
            if (premium > 0 && free > 0) state = 'mixed';
            else if (premium > 0) state = 'pro';
            else if (free > 0) state = 'free';
            else if (fullBlocked > 0 && fullBlocked >= activeAccounts) state = 'limited';
            else state = 'unknown';
        }
        // Full-audio capable accounts are useful even when a provider does not
        // expose whether the underlying plan is literally called premium.
        if (state === 'unknown' && fullCapable > 0) state = 'pro';
        if (state === 'free' && fullCapable > 0) state = 'mixed';

        const parts: string[] = [];
        if (!activeAccounts) parts.push('unconfigured');
        else {
            parts.push(`${activeAccounts} active`);
            if (premium) parts.push(`${premium} pro`);
            if (free) parts.push(`${free} free`);
            if (unknown) parts.push(`${unknown} unverified`);
            if (fullCapable) parts.push(`${fullCapable} full-audio proven`);
            if (fullBlocked) parts.push(`${fullBlocked} limited`);
        }
        if (invalid) parts.push(`${invalid} expired/invalid`);
        const freeOnlyEvidence = activeAccounts > 0 && premium === 0 && fullCapable === 0 && unknown === 0 && free > 0;
        out[platform] = {
            platform,
            label,
            state,
            activeAccounts,
            premiumAccounts: premium,
            freeAccounts: free,
            unknownAccounts: Math.max(0, unknown),
            invalidAccounts: invalid,
            fullAudioCapable: fullCapable,
            fullAudioBlocked: fullBlocked,
            regions,
            detail: parts.join(' · '),
            freeOnlyEvidence,
            checkedAt
        };
    }
    return out;
}

/** Hourly public-safe account status snapshot. Provider probes are bounded and
 * never return or expose credentials. `force` is used only by trusted server
 * code/tests; public clients receive the shared cache. */
export async function accountStatusSnapshot(force = false): Promise<{ generatedAt: number; cacheTtlMs: number; platforms: Record<string, PlatformAccountStatus>; probes: string[] }> {
    // Render disks are private/ephemeral. The worker mirrors pool annotations
    // and admin additions through Redis; without hydrating here the public web
    // process can forget verified accounts after a restart and report them as
    // unknown even though downloads are using them successfully.
    await hydratePoolForStatus();

    if (!force && cache && Date.now() - cache.at < HOUR_MS) {
        // Expensive provider probes remain hourly, but worker-learned evidence
        // is cheap shared Redis state. Rebuild at most once a minute so a
        // successful download is reflected quickly without letting status
        // polls amplify Redis usage.
        if (Date.now() - lastSummaryBuild < 60_000) {
            return { generatedAt: cache.at, cacheTtlMs: HOUR_MS, platforms: cache.data, probes: [] };
        }
        const redisSpotifySession = queueEnabled() ? await kvGet('session:spotify').catch(() => null) : null;
        const data = await buildStatuses(redisSpotifySession).catch(() => cache!.data);
        lastSummaryBuild = Date.now();
        cache = { at: cache.at, data };
        return { generatedAt: cache.at, cacheTtlMs: HOUR_MS, platforms: data, probes: [] };
    }

    const redisSpotifySession = queueEnabled() ? await kvGet('session:spotify').catch(() => null) : null;
    const redisSpotifyOAuth = queueEnabled() ? await kvGet('session:spotify-oauth').catch(() => null) : null;

    refreshing ??= (async () => {
        const probeResults = await Promise.allSettled([
            probeQobuzEvidence(),
            probeDeezerEvidence(),
            probeTidalEvidence(),
            probeAppleEvidence(),
            probeSpotifyEvidence(redisSpotifyOAuth)
        ]);
        lastProbeNotes = probeResults.map((r) => (r.status === 'fulfilled' ? r.value : null)).filter((v): v is string => !!v);
        const data = await buildStatuses(redisSpotifySession);
        cache = { at: Date.now(), data };
        return data;
    })()
        .catch(async () => cache?.data ?? (await buildStatuses(redisSpotifySession)))
        .finally(() => {
            refreshing = null;
        });

    if (force) {
        const data = await refreshing;
        return { generatedAt: cache?.at ?? Date.now(), cacheTtlMs: HOUR_MS, platforms: data, probes: probeResultNotes() };
    }

    // A stale hourly snapshot is still useful evidence. Serve it immediately
    // and let the slow provider probes refresh in the background instead of
    // making the home page or download click wait on every external API.
    if (cache) return { generatedAt: cache.at, cacheTtlMs: HOUR_MS, platforms: cache.data, probes: [] };

    // First boot has no snapshot yet. Give the probes a short bounded chance
    // to complete, then fall back to instantly-known persisted/download evidence.
    const completed = await Promise.race([refreshing.then(() => true), new Promise<false>((resolve) => setTimeout(() => resolve(false), 3500))]);
    const finishedCache = cache as { at: number; data: Record<string, PlatformAccountStatus> } | null;
    if (completed && finishedCache) return { generatedAt: finishedCache.at, cacheTtlMs: HOUR_MS, platforms: finishedCache.data, probes: probeResultNotes() };
    return { generatedAt: 0, cacheTtlMs: HOUR_MS, platforms: await buildStatuses(redisSpotifySession), probes: [] };
}

// Probe notes are diagnostic only and deliberately not part of the public payload.
let lastProbeNotes: string[] = [];
function probeResultNotes() {
    return lastProbeNotes;
}
export function __recordAccountProbeNotes(notes: string[]) {
    lastProbeNotes = notes;
}

// Targeted single-account probe fired when an admin adds a pool token. Without
// it a newly added free-tier account rotates as tier-unknown — equal priority
// with premium accounts — until the hourly batch probe or real download
// evidence classifies it, which is exactly the wrong behavior the pool's
// premium-first ordering exists to prevent. Mirrors the hourly batch probes;
// probeless platforms (spotify metadata entries, amazon) classify through
// download evidence as before.
export async function probePoolEntry(platform: string, token: string): Promise<void> {
    const p = String(platform ?? '');
    try {
        if (p === 'deezer') {
            const { getSession } = await import('./platforms/deezer');
            const session = await getSession(token);
            const evidence = {
                region: session.country,
                tier: (session.webLossless || session.webHq ? 'premium' : 'free') as 'premium' | 'free',
                invalid: false
            };
            noteStatusEvidence(p, token, evidence);
            annotateToken(p, token, {
                ...evidence,
                tierLabel: session.webLossless ? 'Deezer Premium/HiFi (lossless)' : session.webHq ? 'Deezer Premium (HQ)' : 'Deezer Free (full MP3 where licensed)'
            });
        } else if (p === 'tidal') {
            const { annotateTidalAccount, getTidalSession } = await import('./platforms/tidal');
            const ctx = { tokens: { tidalToken: token } as Record<string, string> };
            const session = await getTidalSession(ctx as any);
            const tok = ctx.tokens.tidalToken;
            if (!tok) return;
            const meta = await annotateTidalAccount(tok, session.countryCode, session.userId);
            noteStatusEvidence(p, tok, { region: meta.region, tier: meta.tier ?? 'unknown', invalid: false });
        } else if (p === 'apple') {
            const { probeAppleAccount } = await import('./platforms/apple');
            const account = await probeAppleAccount(token);
            const evidence = {
                region: account.storefront,
                tier: (account.active ? 'premium' : 'free') as 'premium' | 'free',
                invalid: false
            };
            noteStatusEvidence(p, token, evidence);
            annotateToken(p, token, { ...evidence, tierLabel: account.active ? 'Apple Music subscription active' : 'Apple Music subscription inactive/free' });
        } else if (p === 'qobuz') {
            if (!process.env.QOBUZ_APP_ID || !process.env.QOBUZ_SECRET || !process.env.QOBUZ_API_BASE) return;
            const timestamp = Math.floor(Date.now() / 1000).toString();
            const sig = createHash('md5').update(`userget${timestamp}${process.env.QOBUZ_SECRET}`).digest('hex');
            const res = await axios.get(`${process.env.QOBUZ_API_BASE}user/get`, {
                params: { app_id: process.env.QOBUZ_APP_ID, request_ts: timestamp, request_sig: sig },
                headers: { 'x-app-id': process.env.QOBUZ_APP_ID, 'x-user-auth-token': token },
                timeout: 6500
            });
            const user = res.data?.user ?? res.data ?? {};
            const credential = user.credential ?? {};
            const subscription = user.subscription ?? {};
            const label = `${subscription.offer ?? ''} ${credential.label ?? ''} ${credential.description ?? ''}`;
            const hasEntitlementParameters = !!credential.parameters && (typeof credential.parameters !== 'object' || Object.keys(credential.parameters).length > 0);
            const premium = hasEntitlementParameters || /studio|sublime|hi-?res|lossless/i.test(label);
            const evidence = {
                region: String(user.country_code ?? user.zone ?? user.country ?? '').toUpperCase() || undefined,
                tier: (premium ? 'premium' : 'free') as 'premium' | 'free',
                invalid: false
            };
            noteStatusEvidence(p, token, evidence);
            annotateToken(p, token, { ...evidence, tierLabel: `Qobuz ${subscription.offer ?? credential.label ?? (premium ? 'paid plan' : 'free/restricted plan')}` });
        }
    } catch (e) {
        noteAuthFailureEvidence(p, token, e);
    }
}
