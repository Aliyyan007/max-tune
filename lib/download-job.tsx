import axios, { AxiosError } from 'axios';
import { artistReleaseCategories } from '@/components/artist-dialog';
import { formatCustomTitle } from './utils';
import { createJob } from './status-bar/jobs';
import { ArrowDownToLine, Boxes, CheckCircle2, Clock3, CloudUpload, Disc3Icon, DiscAlbumIcon, Download, LockOpen, LucideIcon, Radar, XCircle } from 'lucide-react';
import { FetchedQobuzAlbum, formatArtists, formatTitle, QobuzAlbum, QobuzArtistResults, QobuzTrack } from './qobuz-dl';
import { getServiceTokens, serviceHeaders } from './service-tokens';
import { outputFor, SettingsProps } from './settings-provider';
import { StatusBarProps } from '@/components/status-bar/status-bar';
import Cube3D from '@/components/status-bar/cube3d';
import React from 'react';
import { ToastAction } from '@/components/ui/toast';
import { saveUrl } from './browser-save';
import { notifyRecentDownloadsChanged } from './recent-downloads';
import { addPendingDownload, removePendingDownload, claimDelivery, type PendingDownload } from './pending-downloads';
import { pushDeviceId } from './push-device';
import { confirmLimitedDownload, isLimitedDownloadWarningSuppressed, openAccountDonation } from './ui-events';

const sourceOf = (obj: any): string => obj?.source ?? 'qobuz';

// Always fetch the platform's maximum quality tier — no user quality setting.
const MAX_QUALITY = '27' as const;

// pull the server's {error:"..."} message out of a failed axios call instead of "Request failed with status code N"
const errDesc = (e: any): string => {
    const data = (e as AxiosError)?.response?.data;
    if (data && typeof data === 'object' && 'error' in data) return String((data as any).error);
    return e instanceof Error ? e.message : 'An unknown error occurred';
};

const regionishError = (message: string) => /region limitations|region-locked|not available in this region|region restrictions?/i.test(message);

function downloadFailureToast(e: any, source: string) {
    const message = errDesc(e);
    if (regionishError(message)) {
        return {
            title: 'Region unavailable',
            description: 'No active account in the pool currently has access to this track in its required region.',
            action: (
                <ToastAction
                    altText='Donate a pro account'
                    onClick={() => openAccountDonation({ platform: source, context: `region-limited ${source} download` })}
                >
                    Donate account
                </ToastAction>
            )
        };
    }
    return {
        title: 'Error',
        description: message,
        action: (
            <ToastAction altText='Copy Stack' onClick={() => navigator.clipboard.writeText((e as Error).stack!)}>
                Copy Stack
            </ToastAction>
        )
    };
}

const fmtMB = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`);
const fmtETA = (seconds: number) => {
    if (!Number.isFinite(seconds) || seconds < 1) return '';
    if (seconds < 60) return `${Math.ceil(seconds)}s left`;
    return `${Math.floor(seconds / 60)}m ${Math.ceil(seconds % 60)}s left`;
};
const activeTrackDownloads = new Set<string>();
const artifactBaseName = (name: string | undefined, fallback = 'download') => {
    const clean = String(name ?? '').trim();
    return (clean || fallback).slice(0, 240);
};
const presentString = (value: unknown, max = 500): string | undefined => {
    const clean = String(value ?? '').trim();
    return clean ? clean.slice(0, max) : undefined;
};
const requiredString = (value: unknown, fallback: string, max = 700) => presentString(value, max) ?? fallback;
const positiveNumber = (value: unknown): number | undefined => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : undefined;
};
const positiveInteger = (value: unknown): number | undefined => {
    const n = positiveNumber(value);
    if (!n) return undefined;
    const integer = Math.floor(n);
    return integer > 0 && integer <= 100000 ? integer : undefined;
};

// Account-tier evidence changes slowly (the server itself caches expensive
// probes for an hour). Keep a short browser-side snapshot too — otherwise every
// download click can wait up to five seconds on the same public status endpoint.
const ACCOUNT_STATUS_CLIENT_TTL_MS = 60_000;
let accountStatusSnapshot: { at: number; data: any } | null = null;
let accountStatusPending: Promise<any> | null = null;
async function accountStatusData(): Promise<any> {
    if (accountStatusSnapshot && Date.now() - accountStatusSnapshot.at < ACCOUNT_STATUS_CLIENT_TTL_MS) return accountStatusSnapshot.data;
    if (accountStatusPending) return accountStatusPending;
    accountStatusPending = (async () => {
        let data: any = null;
        try {
            const res = await axios.get('/api/account-status', { timeout: 5000 });
            data = res.data?.data ?? null;
        } catch {
            // Negative-cache briefly as well: a down/status-slow endpoint must not
            // serialize every download click behind repeated five-second timeouts.
            data = null;
        }
        accountStatusSnapshot = { at: Date.now(), data };
        accountStatusPending = null;
        return data;
    })();
    return accountStatusPending;
}

/** Confirm before knowingly producing degraded audio from a pool whose evidence
 * is free/limited. Unknown tiers do not trigger this — providers often hide plan
 * details, and crying wolf on every first download would be worse UX. */
async function confirmLimitedPlatformIfNeeded(source: string, title: string): Promise<boolean> {
    const platform = source.split('-')[0];
    if (isLimitedDownloadWarningSuppressed(platform)) return true;
    const data = await accountStatusData();
    const status = data?.platforms?.[platform];
    const limited = !!status && (status.freeOnlyEvidence || status.state === 'limited');
    if (!limited) return true;
    return await confirmLimitedDownload({
        platform,
        platformLabel: status.label ?? platform,
        title,
        deezer: platform === 'deezer'
    });
}

// Poll /api/job-status while the server produces the file so the status bar
// tracks real stages — resolving, fetching, tagging, pushing — with byte counts.
// Resolves true when done, false on error/cancel.
// DRM-protected platforms spend their resolve/download phases licensing and
// decrypting — the vocabulary (and iconography) should say so honestly.
const DRM_SOURCES = new Set(['apple', 'apple-native', 'amazon', 'amazon-native', 'spotify', 'spotify-native']);
function stageVisual(source: string | undefined, stage: string): { icon: LucideIcon; verb: string; iconClass: string } {
    const drm = DRM_SOURCES.has(source ?? '');
    const amazon = source === 'amazon' || source === 'amazon-native';
    const tidal = source === 'tidal';
    const spin = 'animate-[spin_2.6s_linear_infinite]';
    const pulse = 'animate-pulse';
    switch (stage) {
        case 'queued': return { icon: Clock3, verb: 'Queued', iconClass: pulse };
        case 'resolving':
            if (drm) return { icon: Boxes, verb: 'Preparing DRM-protected stream', iconClass: spin };
            if (tidal) return { icon: Radar, verb: 'Checking stream protection', iconClass: pulse };
            return { icon: Radar, verb: 'Locating audio source', iconClass: pulse };
        case 'downloading':
            if (drm) {
                return {
                    icon: LockOpen,
                    verb: amazon ? 'Fetching DRM-protected audio' : 'Decrypting DRM-protected audio',
                    iconClass: pulse
                };
            }
            return { icon: Download, verb: 'Fetching audio', iconClass: pulse };
        case 'processing':
            if (amazon) return { icon: LockOpen, verb: 'Decrypting, tagging & embedding artwork', iconClass: spin };
            return { icon: Disc3Icon, verb: 'Tagging & embedding artwork', iconClass: spin };
        case 'uploading': return { icon: CloudUpload, verb: 'Publishing artifact', iconClass: pulse };
        case 'sending': return { icon: ArrowDownToLine, verb: 'Handing to browser', iconClass: pulse };
        case 'done': return { icon: CheckCircle2, verb: 'Done — check your downloads', iconClass: '' };
        case 'error': return { icon: XCircle, verb: 'Failed', iconClass: '' };
        default: return { icon: Disc3Icon, verb: stage, iconClass: pulse };
    }
}
// Per-stage ceilings for the interpolation creep — the bar may drift forward
// while a stage is quiet but never crosses into the next stage's territory.
const STAGE_CAP: Record<string, number> = { queued: 6, resolving: 13, downloading: 66, processing: 72, uploading: 96, sending: 99 };

function watchJob(
    jobId: string,
    setStatusBar: React.Dispatch<React.SetStateAction<StatusBarProps>>,
    signal: AbortSignal,
    opts?: { onLiveReady?: () => void; source?: string }
): Promise<any | false> {
    return new Promise((resolve) => {
        let lastStage = '';
        let lastBytes = 0;
        let lastBytesAt = 0;
        let lastBytesStage = '';
        let smoothSpeed = 0;
        let liveNotified = false;
        const startedAt = Date.now();
        // Interpolated display progress: the polled target jumps in discrete
        // steps; the bar eases toward it every 280ms and creeps within the
        // stage cap when upstream is quiet, so it never looks frozen and never
        // runs backwards.
        let displayPct = 4;
        let targetPct = 4;
        let capPct = STAGE_CAP.queued;
        let finished = false;
        // Once the complete artifact is handed to the browser the bar is at
        // 100% — artifact publication keeps running invisibly in the background.
        let handedOff = false;
        const cubeEl = React.createElement(Cube3D, { size: 28 });
        const ticker = setInterval(() => {
            if (finished || signal.aborted) {
                clearInterval(ticker);
                return;
            }
            let next = displayPct;
            if (displayPct < targetPct) next = Math.min(targetPct, displayPct + Math.max((targetPct - displayPct) * 0.25, 0.6));
            else if (displayPct < capPct) next = Math.min(capPct, displayPct + 0.15);
            if (next - displayPct >= 0.02) {
                displayPct = next;
                setStatusBar((prev) => (prev.open && prev.processing && next > (prev.progress ?? 0) ? { ...prev, progress: next } : prev));
            }
        }, 280);
        const finish = (v: any) => {
            finished = true;
            clearInterval(ticker);
            resolve(v);
        };
        const poll = async () => {
            if (signal.aborted) return finish(false);
            try {
                const res = await axios.get('/api/job-status', { params: { id: jobId }, signal });
                const p = res.data?.data;
                if (!p) {
                    if (Date.now() - startedAt < 6000) {
                        setTimeout(poll, 500);
                        return;
                    }
                    return finish(false); // aged out — Chrome already has it
                }
                if (!liveNotified && (p.liveReady === '1' || p.liveReady === 1 || p.liveReady === true)) {
                    liveNotified = true;
                    handedOff = true;
                    displayPct = 100;
                    targetPct = 100;
                    capPct = 100;
                    setStatusBar((prev) => ({ ...prev, progress: 100, description: 'Server processing complete — browser download started', shortDesc: 'Browser downloading', icon: CheckCircle2, iconClass: '', iconNode: undefined }));
                    opts?.onLiveReady?.();
                }
                if (!handedOff && (p.stage !== lastStage || ['resolving', 'downloading', 'processing', 'uploading', 'sending', 'queued'].includes(p.stage))) {
                    lastStage = p.stage;
                    const vis = stageVisual(opts?.source, p.stage);
                    const internalPublish = p.stage === 'uploading' || p.stage === 'sending';
                    let desc = `${vis.verb}…`;
                    let shortDesc = vis.verb;
                    const countText = (n: number, total?: number) => {
                        if (p.unit === 'tracks') return `track ${Math.min(n + 1, total ?? n + 1)}${total ? ` of ${total}` : ''}`;
                        const shown = total ? Math.min(n, total) : n;
                        return `${fmtMB(shown)}${total ? ` of ${fmtMB(total)}` : ''}`;
                    };
                    if (p.stage === 'queued') {
                        desc = p.highPressure
                            ? `High demand — queued${p.queuePosition ? ` #${p.queuePosition}` : ''}; your download will start automatically`
                            : `Queued — ${p.queuePosition ? `position ${p.queuePosition}, ` : ''}waiting for an open download slot`;
                    } else if (p.stage === 'downloading' && (p.received || p.unit === 'tracks')) {
                        desc = `${p.unit === 'tracks' ? 'Preparing album' : vis.verb} — ${countText(Number(p.received ?? 0), p.total ? Number(p.total) : undefined)}`;
                        shortDesc = p.unit === 'tracks' ? 'Preparing album' : `${vis.verb} · ${fmtMB(Number(p.received ?? 0))}`;
                    } else if (internalPublish) {
                        // R2 publication/verification is internal plumbing — the
                        // bar tracks the music only and the browser handoff is
                        // what completes it. Keep a calm single line meanwhile.
                        desc = 'Finalizing your download';
                        shortDesc = 'Finalizing';
                    }
                    if (!internalPublish && ['downloading'].includes(p.stage) && p.unit !== 'tracks') {
                        const byteCount = Number(p.stage === 'downloading' ? p.received ?? 0 : p.sent ?? 0);
                        const total = Number(p.total ?? 0);
                        const now = Date.now();
                        if (lastBytesStage !== p.stage) {
                            lastBytes = 0;
                            lastBytesAt = 0;
                            smoothSpeed = 0;
                            lastBytesStage = p.stage;
                        }
                        if (lastBytesAt && byteCount < lastBytes) {
                            lastBytes = byteCount;
                            lastBytesAt = now;
                            smoothSpeed = 0;
                        } else if (lastBytesAt && byteCount > lastBytes) {
                            const instantSpeed = (byteCount - lastBytes) / Math.max((now - lastBytesAt) / 1000, 0.1);
                            smoothSpeed = smoothSpeed ? smoothSpeed * 0.65 + instantSpeed * 0.35 : instantSpeed;
                            lastBytes = byteCount;
                            lastBytesAt = now;
                        } else if (!lastBytesAt && byteCount > 0) {
                            lastBytes = byteCount;
                            lastBytesAt = now;
                        }
                        if (smoothSpeed > 1024) {
                            desc += ` · ${fmtMB(smoothSpeed)}/s`;
                            const eta = total > byteCount ? fmtETA((total - byteCount) / smoothSpeed) : '';
                            if (eta) desc += ` · ${eta}`;
                        }
                    }
                    let pct = 4;
                    if (p.stage === 'resolving') pct = 10;
                    else if (p.stage === 'downloading') {
                        pct = p.unit === 'tracks'
                            ? p.total ? 12 + Math.round((72 * Math.min(Number(p.received ?? 0), Number(p.total))) / Math.max(Number(p.total), 1)) : 40
                            : p.total ? 14 + Math.round((72 * Math.min(Number(p.received ?? 0), Number(p.total))) / Math.max(Number(p.total), 1)) : Math.min(80, 14 + Math.round(p.received / 1048576));
                    }
                    else if (p.stage === 'processing') pct = 90;
                    else if (internalPublish) pct = 96;
                    else if (p.stage === 'done') pct = 100;
                    targetPct = Math.min(pct, 100);
                    capPct = internalPublish ? 99 : p.stage === 'processing' ? 95 : p.stage === 'downloading' ? 88 : (STAGE_CAP[p.stage] ?? 99);
                    if (targetPct > displayPct) {
                        // jump straight to real progress when the target leaps ahead;
                        // the ticker eases the remainder so motion stays smooth
                        displayPct = Math.max(displayPct, targetPct - 6);
                    }
                    const useCube = p.stage === 'resolving' && DRM_SOURCES.has(opts?.source ?? '');
                    setStatusBar((prev) => ({
                        ...prev,
                        progress: Math.max(prev.progress ?? 0, Math.min(displayPct, 100)),
                        description: desc,
                        shortDesc,
                        icon: useCube ? null : vis.icon,
                        iconClass: vis.iconClass,
                        iconNode: useCube ? cubeEl : undefined
                    }));
                }
                if (p.stage === 'done') {
                    displayPct = 100;
                    setStatusBar((prev) => ({ ...prev, progress: 100, description: 'Done — check your downloads', shortDesc: 'Done', icon: CheckCircle2, iconClass: '', iconNode: undefined }));
                    return finish(p);
                }
                if (p.stage === 'error') {
                    setStatusBar((prev) => ({ ...prev, description: p.error ?? 'Download failed', shortDesc: 'Failed', icon: XCircle, iconClass: '', iconNode: undefined }));
                    return finish(p);
                }
                setTimeout(poll, p.stage === 'queued' ? 2000 : 1000);
                return;
            } catch (e) {
                if (e instanceof AxiosError && e.response?.status === 404 && Date.now() - startedAt > 6000) return finish(false);
            }
            setTimeout(poll, 700);
        };
        poll();
    });
}

// ---- shared post-registration lifecycle -----------------------------------
// Fresh downloads and cross-refresh resumes run the identical path: monitor
// the server-side job, race the live worker handoff when available, then hand
// the finished artifact to the browser download manager. Pending-registry
// entries are cleared at the exact moment the browser takes ownership of the
// bytes (or when the job dies), so a reloaded page neither loses the download
// nor hands Chrome a file it already has.
type DeliverJobArgs = {
    job: string;
    kind: 'track' | 'zip';
    source: string;
    filename: string;
    mode: string | undefined;
    live: boolean;
    signal: AbortSignal;
    setStatusBar: React.Dispatch<React.SetStateAction<StatusBarProps>>;
    toast: (toast: any) => void;
};

async function produceAndDeliver(args: DeliverJobArgs): Promise<void> {
    const { job, kind, source, filename, mode, live, signal, setStatusBar, toast } = args;
    const track = kind === 'track';
    const finishProduced = (outcome?: any) => {
        // The global feed is recorded server-side at the artifact handoff;
        // just trigger a client refetch once the registry write has landed.
        if (track) setTimeout(() => notifyRecentDownloadsChanged(), 1800);
        if (track && outcome?.isPreview) {
            const provider = source.charAt(0).toUpperCase() + source.slice(1);
            toast({
                title: 'Preview downloaded',
                description: `${provider} only authorizes a ${outcome.previewDuration ? `${Math.round(outcome.previewDuration)}s ` : ''}preview for this account. This is ${provider}'s own preview asset, not audio substituted from another platform; the filename is marked “(Preview)”.`
            });
        }
        if (!track && (outcome?.containsPreviews || outcome?.previewCount)) {
            toast({
                title: 'Preview tracks included',
                description: `${source} only authorized preview audio for ${outcome.previewCount ?? 'some'} track(s). Preview entries are marked “(Preview)” inside the archive.`
            });
        }
        setStatusBar((prev) => ({ ...prev, progress: 100, description: 'Done — check your downloads' }));
    };
    const saveProduced = async (outcome?: any) => {
        const url = track ? `/api/download-file?job=${job}` : `/api/album-zip?job=${job}`;
        const name = track ? filename : `${filename}.zip`;
        if (!claimDelivery(job)) {
            // Another tab already owns this artifact's handoff.
            finishProduced(outcome);
            return;
        }
        const result = await saveUrl(url, name, {
            signal,
            navIfNoPicker: !track,
            forceNav: mode === 'queue',
            onProgress: (received, total) =>
                setStatusBar((prev) => ({
                    ...prev,
                    description: total ? `Saving to disk — ${fmtMB(received)} of ${fmtMB(total)}` : `Saving to disk — ${fmtMB(received)}`,
                    progress: total ? Math.max(prev.progress ?? 0, Math.min(99, Math.round((99 * received) / total))) : prev.progress
                }))
        });
        if (result.method === 'aborted') {
            axios.post('/api/job-status', { id: job }).catch(() => {});
            removePendingDownload(job);
            return;
        }
        removePendingDownload(job);
        finishProduced(outcome);
    };
    const liveNavUrl = `/api/download-file?job=${encodeURIComponent(job)}&live=1`;
    let liveStarted = false;
    let liveStartAttempted = false;
    const liveDecisions: Promise<void>[] = [];
    const startLiveDownload = () => {
        if (!live || liveStartAttempted || signal.aborted) return;
        liveStartAttempted = true;
        liveDecisions.push((async () => {
            try {
                // The same-origin endpoint already falls back to the published
                // artifact when the worker session has expired, so a probe would
                // only delay or suppress the handoff.
                if (!claimDelivery(job)) {
                    liveStarted = true;
                    return;
                }
                await saveUrl(liveNavUrl, filename, { signal, forceNav: true });
                liveStarted = true;
                removePendingDownload(job);
                toast({
                    title: 'Fast download started',
                    description: 'The finished track is downloading now while its cloud copy is uploaded in parallel.'
                });
                // The finished file is already streaming into the browser's download
                // manager — from the user's perspective the job is done. Complete the
                // bar at the handoff moment exactly; the rest is invisible plumbing.
                setStatusBar((prev) => ({ ...prev, progress: 100, description: 'Done — check your downloads' }));
            } catch {}
        })());
    };
    if (mode === 'queue') {
        try {
            const outcome = await watchJob(job, setStatusBar, signal, { onLiveReady: startLiveDownload, source });
            await Promise.allSettled(liveDecisions);
            if (signal.aborted) return;
            if (!outcome) throw new Error('download monitoring ended before completion');
            if (outcome.stage === 'error') throw new Error(outcome.error ?? 'Download failed');
            if (liveStarted) finishProduced(outcome);
            else await saveProduced(outcome);
        } catch (e) {
            axios.post('/api/job-status', { id: job }).catch(() => {});
            removePendingDownload(job);
            throw e;
        }
    } else {
        const watch = watchJob(job, setStatusBar, signal, { source });
        try {
            await saveProduced();
        } catch (e) {
            // tell the server to stop producing, then rethrow for the toast
            axios.post('/api/job-status', { id: job }).catch(() => {});
            removePendingDownload(job);
            throw e;
        } finally {
            void watch;
        }
    }
}

// Reattach the browser to a server-side job that outlived a tab refresh. The
// queue/worker never noticed the reload — this simply reconnects the progress
// UI and performs the artifact handoff when production finishes (or immediately
// when it already finished while the tab was closed).
export async function resumePendingDownload(
    pending: PendingDownload,
    setStatusBar: React.Dispatch<React.SetStateAction<StatusBarProps>>,
    toast: (toast: any) => void
): Promise<void> {
    const controller = new AbortController();
    const signal = controller.signal;
    setStatusBar((prev) => ({
        ...prev,
        progress: 5,
        title: `Downloading ${pending.title}`,
        description: 'Reconnecting to your download…',
        onCancel: () => {
            controller.abort();
            axios.post('/api/job-status', { id: pending.jobId }).catch(() => {});
            removePendingDownload(pending.jobId);
        }
    }));
    try {
        await produceAndDeliver({
            job: pending.jobId,
            kind: pending.kind,
            source: pending.source,
            filename: pending.filename,
            mode: 'queue',
            live: pending.kind === 'track',
            signal,
            setStatusBar,
            toast
        });
    } catch (e) {
        const message = errDesc(e);
        toast({
            title: /monitoring ended/i.test(message) ? 'Download expired' : 'Error',
            description: /monitoring ended/i.test(message)
                ? `${pending.title} could not be recovered — the server-side job expired. Please start the download again.`
                : message
        });
    }
}

// For non-qobuz platforms the album object bundled with a search result is sparse —
// fetch the full album so tags (genre/label/upc/date) are complete.
// Memoized per album id — N tracks from one album used to fire N sequential calls
// before each job was even created.
const albumEnrichP = new Map<string, Promise<any | null>>();
async function enrichAlbum(result: QobuzTrack, country: string | undefined, signal?: AbortSignal) {
    const album = result.album;
    const source = sourceOf(result);
    if (!album || album.full || source === 'qobuz' || !album.id) return;
    const key = `${source}:${country ?? ''}:${album.id}`;
    let p = albumEnrichP.get(key);
    if (!p) {
        p = (async () => {
            try {
                const res = await axios.get('/api/get-album', {
                    params: { album_id: album.id, source },
                    headers: { 'Token-Country': country, ...serviceHeaders() },
                    timeout: 2500,
                    signal
                });
                return res.data?.data ?? null;
            } catch {
                return null;
            }
        })();
        albumEnrichP.set(key, p);
        if (albumEnrichP.size > 100) albumEnrichP.delete(albumEnrichP.keys().next().value!);
    }
    const full = await p;
    if (!full) return;
    // The shared promise fetches once per album id, but every caller owns a
    // different sparse album object. Apply the result to THIS caller's object —
    // previously only the first caller's object was mutated, so later jobs
    // silently kept empty genre/UPC/date tags.
    album.genre = full.genre ?? album.genre;
    album.label = full.label ?? album.label;
    album.upc = full.upc ?? album.upc;
    album.release_date_original = full.release_date_original || album.release_date_original;
    album.released_at = full.released_at || album.released_at;
    album.artists = full.artists?.length ? full.artists : album.artists;
    if (full.image?.large) album.image = full.image;
    album.full = true;
}

export const createDownloadJob = async (
    result: QobuzAlbum | QobuzTrack,
    setStatusBar: React.Dispatch<React.SetStateAction<StatusBarProps>>,
    settings: SettingsProps,
    toast: (toast: any) => void,
    fetchedAlbumData?: FetchedQobuzAlbum | null,
    setFetchedAlbumData?: React.Dispatch<React.SetStateAction<FetchedQobuzAlbum | null>>,
    country?: string
) => {
    if ((result as QobuzTrack).album) {
        const formattedTitle = formatCustomTitle(settings.trackName, result as QobuzTrack);
        const initialSource = sourceOf(result);
        const initialOutput = outputFor(initialSource, settings);
        const dedupeKey = [initialSource, String((result as QobuzTrack).id), initialOutput.outputCodec, initialOutput.bitrate, settings.applyMetadata ? 'meta' : 'raw'].join(':');
        if (activeTrackDownloads.has(dedupeKey)) {
            toast({ title: 'Already queued', description: 'This song is already being downloaded. Duplicate downloads are ignored.' });
            return;
        }
        activeTrackDownloads.add(dedupeKey);
        if (!(await confirmLimitedPlatformIfNeeded(initialSource, formatTitle(result)))) {
            activeTrackDownloads.delete(dedupeKey);
            return;
        }
        await createJob(setStatusBar, formattedTitle, Disc3Icon, async () => {
            const completion = new Promise<void>(async (resolve) => {
                const controller = new AbortController();
                const signal = controller.signal;
                let jobId: string | null = null;
                setStatusBar((prev) => ({
                    ...prev,
                    progress: 0,
                    title: `Downloading ${formatTitle(result)}`,
                    description: 'Preparing download…',
                    onCancel: () => {
                        controller.abort();
                        if (jobId) {
                            axios.post('/api/job-status', { id: jobId }).catch(() => {});
                            removePendingDownload(jobId);
                        }
                        resolve();
                    }
                }));
                try {
                    const source = sourceOf(result);
                    const eff = outputFor(source, settings);
                    // Album enrichment improves tags, but it must never hold the
                    // click hostage behind a slow provider detail endpoint. Use
                    // whatever arrives quickly; the sparse search-row metadata is
                    // still valid and the queue notification should be immediate.
                    await Promise.race([
                        enrichAlbum(result as QobuzTrack, country, signal),
                        new Promise((resolve) => setTimeout(resolve, 1200))
                    ]);
                    const track = result as QobuzTrack;
                    const album = track.album as any;
                    const spec = {
                        source,
                        id: String(track.id),
                        quality: MAX_QUALITY,
                        title: requiredString(formatTitle(track), 'Unknown title'),
                        artist: requiredString(formatArtists(track), 'Various Artists'),
                        album: requiredString(formatTitle(album ?? track) || formatTitle(track), 'Unknown album'),
                        // Provider adapters use zero/empty values for unknown
                        // metadata. Those are absence, not validation failures —
                        // omit them rather than rejecting the whole download.
                        trackNum: positiveInteger(track.track_number),
                        discNum: positiveInteger(track.media_number),
                        genre: presentString(album?.genre?.name, 300),
                        date: presentString(album?.release_date_original, 100),
                        year: presentString(album?.release_date_original, 100) ? String(new Date(album.release_date_original).getFullYear()).slice(0, 20) : undefined,
                        label: presentString(album?.label?.name, 300),
                        copyright: presentString(track.copyright, 500),
                        isrc: presentString(track.isrc, 40),
                        upc: presentString(album?.upc, 40),
                        artUrl: presentString(album?.image?.large ?? (track as any).image?.large, 4096),
                        filename: artifactBaseName(formattedTitle, 'track'),
                        applyMeta: settings.applyMetadata,
                        codec: eff.outputCodec,
                        bitrate: eff.bitrate,
                        // user-entered provider credentials (Settings → Service Tokens) take
                        // precedence server-side; the token pool covers the unconfigured case
                        tokens: getServiceTokens() as Record<string, string>,
                        country,
                        duration: positiveNumber(track.duration),
                        albumArtSize: settings.albumArtSize,
                        albumArtQuality: settings.albumArtQuality,
                        // Notification routing only — stripped from the validated
                        // artifact recipe so cache identity/dedupe remain global.
                        pushDevice: pushDeviceId()
                    };
                    // POST registers the job server-side (tokens never hit the URL),
                    // then a[download] lets Chrome own the transfer — live progress
                    // and a real file in Downloads, no in-memory blob.
                    const res = await axios.post('/api/download-file', spec, { signal });
                    const job = res.data?.data?.job;
                    if (!job) throw new Error('download job not created');
                    jobId = job;
                    // Record the server-side job so a tab refresh can reattach —
                    // cleared the moment the browser download manager owns the file.
                    addPendingDownload({ jobId: job, kind: 'track', source, filename: formattedTitle, title: formatTitle(track) });
                    // Notification permission must be requested inside a real
                    // user gesture — this download click is exactly that.
                    try {
                        void (window as any).__maxtuneAskPush?.();
                    } catch {}
                    // Queue mode: wait for the worker-published artifact first —
                    // the web GET is deliberately non-blocking and redirects to
                    // object storage. Local mode keeps the old concurrent behavior
                    // because the GET itself is the producer.
                    const mode = res.data?.data?.mode;
                    const toastState = res.data?.data;
                    toast({
                        title: toastState?.deduped
                            ? 'Already queued'
                            : toastState?.cached
                              ? 'Ready from cache'
                              : toastState?.highPressure
                                ? 'High demand — queued'
                                : mode === 'queue'
                                  ? 'Queued for download'
                                  : 'Download started',
                        description: toastState?.deduped
                            ? `${formatTitle(track)} is already in the download queue — the existing job will be used.`
                            : toastState?.highPressure
                              ? `We are under high pressure right now. Your song is queued${toastState?.queuePosition ? ` at position ${toastState.queuePosition}` : ''} and will download automatically as soon as one of the ${toastState?.maxConcurrentDownloads ?? 3} active slots opens — please wait for your turn.`
                              : `${formatTitle(track)} — ${formatArtists(track)}`
                    });
                    await produceAndDeliver({
                        job,
                        kind: 'track',
                        source,
                        filename: formattedTitle,
                        mode,
                        live: !!res.data?.data?.liveUrl,
                        signal,
                        setStatusBar,
                        toast
                    });
                    resolve();
                } catch (e) {
                    if (e instanceof AxiosError && e.code === 'ERR_CANCELED') resolve();
                    else {
                        toast(downloadFailureToast(e, sourceOf(result)));
                        resolve();
                    }
                }
            });
            try {
                await completion;
            } finally {
                activeTrackDownloads.delete(dedupeKey);
            }
        }, () => activeTrackDownloads.delete(dedupeKey), () => {
            toast({
                title: 'Added to download queue',
                description: `${formatTitle(result)} will start as soon as the current download finishes.`
            });
        });
    } else {
        const formattedZipTitle = formatCustomTitle(settings.zipName, result as QobuzAlbum);
        const zipSource = sourceOf(result);
        const zipOutput = outputFor(zipSource, settings);
        const zipDedupeKey = ['zip', zipSource, String((result as QobuzAlbum).id), zipOutput.outputCodec, zipOutput.bitrate, settings.applyMetadata ? 'meta' : 'raw', formattedZipTitle].join(':');
        if (activeTrackDownloads.has(zipDedupeKey)) {
            toast({ title: 'Already queued', description: 'This album is already being downloaded. Duplicate downloads are ignored.' });
            return;
        }
        activeTrackDownloads.add(zipDedupeKey);
        if (!(await confirmLimitedPlatformIfNeeded(zipSource, formatTitle(result)))) {
            activeTrackDownloads.delete(zipDedupeKey);
            return;
        }

        await createJob(setStatusBar, formattedZipTitle, DiscAlbumIcon, async () => {
            return new Promise<void>(async (resolve) => {
                const controller = new AbortController();
                const signal = controller.signal;
                let jobId: string | null = null;
                setStatusBar((prev) => ({
                    ...prev,
                    progress: 0,
                    title: `Downloading ${formatTitle(result)}`,
                    description: 'Preparing album zip…',
                    onCancel: () => {
                        controller.abort();
                        if (jobId) {
                            axios.post('/api/job-status', { id: jobId }).catch(() => {});
                            removePendingDownload(jobId);
                        }
                        resolve();
                    }
                }));
                try {
                    const source = sourceOf(result);
                    const eff = outputFor(source, settings);
                    // Register the zip job, then let Chrome stream the archive — it
                    // appears as one live download while the server tags each track.
                    const res = await axios.post(
                        '/api/album-zip',
                        {
                            albumId: String((result as QobuzAlbum).id),
                            source,
                            quality: MAX_QUALITY,
                            codec: eff.outputCodec,
                            bitrate: eff.bitrate,
                            applyMeta: settings.applyMetadata,
                            tokens: getServiceTokens() as Record<string, string>,
                            country,
                            zipName: artifactBaseName(formattedZipTitle, 'album'),
                            trackNamePattern: settings.trackName,
                            albumArtSize: settings.albumArtSize,
                            albumArtQuality: settings.albumArtQuality,
                            pushDevice: pushDeviceId()
                        },
                        { signal }
                    );
                    const job = res.data?.data?.job;
                    if (!job) throw new Error('zip job not created');
                    jobId = job;
                    addPendingDownload({ jobId: job, kind: 'zip', source, filename: formattedZipTitle, title: formatTitle(result) });
                    try {
                        void (window as any).__maxtuneAskPush?.();
                    } catch {}
                    // zips can be GBs — queue mode waits for the verified archive,
                    // then object storage serves the bytes rather than the web dyno.
                    const mode = res.data?.data?.mode;
                    const zipQueued = res.data?.data;
                    toast({
                        title: zipQueued?.deduped
                            ? 'Already queued'
                            : zipQueued?.cached
                              ? 'Album ready from cache'
                              : zipQueued?.highPressure
                                ? 'High demand — album queued'
                                : mode === 'queue'
                                  ? 'Album queued for download'
                                  : 'Album download started',
                        description: zipQueued?.deduped
                            ? `${formatTitle(result)} is already in the download queue — the existing job will be used.`
                            : zipQueued?.highPressure
                              ? `We are under high pressure right now. This album is queued${zipQueued?.queuePosition ? ` at position ${zipQueued.queuePosition}` : ''} and will download automatically as soon as one of the ${zipQueued?.maxConcurrentDownloads ?? 3} active slots opens — please wait for your turn.`
                              : formatTitle(result)
                    });
                    await produceAndDeliver({
                        job,
                        kind: 'zip',
                        source,
                        filename: formattedZipTitle,
                        mode,
                        live: false,
                        signal,
                        setStatusBar,
                        toast
                    });
                    resolve();
                } catch (e) {
                    if (e instanceof AxiosError && e.code === 'ERR_CANCELED') resolve();
                    else {
                        toast(downloadFailureToast(e, sourceOf(result)));
                        resolve();
                    }
                }
            }).finally(() => activeTrackDownloads.delete(zipDedupeKey));
        }, () => activeTrackDownloads.delete(zipDedupeKey), () => {
            toast({
                title: 'Album added to download queue',
                description: `${formatTitle(result)} will start as soon as the current download finishes.`
            });
        });
    }
};

export async function downloadArtistDiscography(
    artistResults: QobuzArtistResults,
    setArtistResults: React.Dispatch<React.SetStateAction<QobuzArtistResults | null>>,
    fetchMore: (searchField: any, artistResults: QobuzArtistResults) => Promise<void>,
    type: 'album' | 'epSingle' | 'live' | 'compilation' | 'all',
    setStatusBar: React.Dispatch<React.SetStateAction<StatusBarProps>>,
    settings: SettingsProps,
    toast: (toast: any) => void,
    country?: string
) {
    let types: ('album' | 'epSingle' | 'live' | 'compilation')[] = [];
    if (type === 'all') types = ['album', 'epSingle', 'live', 'compilation'];
    else types = [type];
    for (const type of types) {
        while (artistResults.artist.releases[type].has_more) {
            await fetchMore(type, artistResults);
            artistResults = (await loadArtistResults(setArtistResults)) as QobuzArtistResults;
        }
        for (const release of artistResults.artist.releases[type].items) {
            await createDownloadJob(release, setStatusBar, settings, toast, undefined, undefined, country);
        }
    }
    toast({
        title: `Added all ${artistReleaseCategories.find((category) => category.value === type)?.label ?? 'releases'} by '${artistResults.artist.name.display}'`,
        description: 'All releases have been added to the queue'
    });
}

export async function loadArtistResults(setArtistResults: React.Dispatch<React.SetStateAction<QobuzArtistResults | null>>): Promise<QobuzArtistResults | null> {
    return new Promise((resolve) => {
        setArtistResults((prev: QobuzArtistResults | null) => (resolve(prev), prev));
    });
}
