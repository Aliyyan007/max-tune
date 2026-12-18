// Shared account-capability evidence learned by web probes and worker downloads.
// Redis keys contain only a keyed hash of the credential; values contain tier /
// full-audio evidence, never the credential itself. This lets the public web
// process see proof learned inside isolated worker processes.
import { createHash } from 'crypto';
import { kvGet, kvSet, queueEnabled } from './queue';

export type AccountEvidence = {
    region?: string;
    tier?: 'unknown' | 'free' | 'premium';
    fullAudio?: 'unknown' | 'capable' | 'blocked';
    // PlayPlay lane verdict, tracked on a separate axis: legacy-key refusal
    // (fullAudio) and PlayPlay-license refusal are independent server-side
    // enforcements — a migrated account is typically legacy-blocked but
    // PlayPlay-capable, so one axis must never mask the other lane.
    playPlay?: 'unknown' | 'capable' | 'blocked';
    playPlayAt?: number;
    // Web-session (Widevine) lane verdict — the sp_dc-backed session dies on
    // its own schedule (cookie revocation, Spotify flagging) independent of
    // the AP session's migration state, so it needs a separate axis.
    webSession?: 'unknown' | 'capable' | 'blocked';
    webSessionAt?: number;
    invalid?: boolean;
    at?: number;
};

export const SPOTIFY_VIRTUAL_ACCOUNT = '__connected_oauth_session__';

const runtimeEvidence = ((globalThis as any).__accountEvidence ??= new Map<string, AccountEvidence>()) as Map<string, AccountEvidence>;

function memoryKey(platform: string, token: string): string {
    return `${platform}:${token}`;
}

function credentialHash(platform: string, token: string): string {
    return createHash('sha256').update(`${platform}\n${token}`).digest('hex').slice(0, 32);
}

function redisKey(platform: string, token: string): string {
    return `account-evidence:${platform}:${credentialHash(platform, token)}`;
}

/** Merge evidence into this process and asynchronously mirror it for the rest
 * of the fleet. Repeat 'capable' confirmations are rate-limited because they
 * do not represent new information; transitions are written immediately. */
export function noteAccountEvidence(platform: string, token: string, meta: AccountEvidence): void {
    if (!token) return;
    const key = memoryKey(platform, token);
    const prior = runtimeEvidence.get(key);
    const merged = { ...prior, ...meta, at: Date.now() };
    runtimeEvidence.set(key, merged);
    if (!queueEnabled()) return;
    const unchanged =
        prior &&
        prior.region === merged.region &&
        prior.tier === merged.tier &&
        prior.fullAudio === merged.fullAudio &&
        prior.playPlay === merged.playPlay &&
        prior.webSession === merged.webSession &&
        prior.invalid === merged.invalid &&
        Date.now() - Number(prior.at ?? 0) < 10 * 60 * 1000;
    if (unchanged) return;
    void kvSet(redisKey(platform, token), JSON.stringify(merged)).catch(() => {});
}

export function getAccountEvidence(platform: string, token: string): AccountEvidence | undefined {
    return runtimeEvidence.get(memoryKey(platform, token));
}

/** Pull fleet-shared evidence into this process before summarizing accounts.
 * Reads are bounded to the credentials being displayed/probed. */
export async function hydrateAccountEvidence(refs: { platform: string; token: string }[]): Promise<void> {
    if (!queueEnabled()) return;
    const unique = new Map<string, { platform: string; token: string }>();
    for (const ref of refs) {
        if (ref.token) unique.set(`${ref.platform}:${ref.token}`, ref);
    }
    await Promise.all(
        [...unique.values()].map(async (ref) => {
            const raw = await kvGet(redisKey(ref.platform, ref.token)).catch(() => null);
            if (!raw) return;
            try {
                const parsed = JSON.parse(raw) as AccountEvidence;
                if (!parsed || typeof parsed !== 'object') return;
                const key = memoryKey(ref.platform, ref.token);
                const local = runtimeEvidence.get(key);
                // Fresher local probe evidence wins; otherwise shared worker
                // evidence fills the gaps that process-local memory loses on
                // restart or never sees in the web process.
                if (local?.at && parsed.at && local.at > parsed.at) return;
                // Writers merge before persisting, so the newer shared record is
                // cumulative rather than a partial replacement.
                runtimeEvidence.set(key, { ...(local ?? {}), ...parsed });
            } catch {}
        })
    );
}
