import { NextRequest, NextResponse } from 'next/server';
import { admin, getSettingShared } from '@/lib/token-pool';
import { DEFAULT_THEME, normalizeThemeValue } from '@/lib/theme-options';
import { jobStats } from '@/lib/server-download';
import { apiError } from '@/lib/platforms';
import { clientIp, rateLimit, rateLimitReset } from '@/lib/rate-limit';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { deleteUserReport, listUserReports, updateUserReportStatus } from '@/lib/reports';

export const runtime = 'nodejs';

// Production hardening: there is intentionally no implicit admin password. A
// deployment without ADMIN_PASSWORD has the panel disabled rather than being
// one default credential away from credential-pool compromise.
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? '';

function passwordEquals(a: string, b: string): boolean {
    const ha = crypto.createHash('sha256').update(a).digest();
    const hb = crypto.createHash('sha256').update(b).digest();
    return crypto.timingSafeEqual(ha, hb);
}

// POST {password, action, ...payload}
// actions: stats | list | add | remove | toggle
export async function POST(request: NextRequest) {
    try {
        if (!ADMIN_PASSWORD) {
            return NextResponse.json({ success: false, error: 'admin panel disabled — configure ADMIN_PASSWORD' }, { status: 503 });
        }
        const ip = clientIp(request.headers);
        const rlKey = `admin:${ip}`;
        if (!(await rateLimit(rlKey, 8, 600))) {
            return NextResponse.json({ success: false, error: 'too many admin attempts' }, { status: 429 });
        }
        const body = await request.json();
        if (!passwordEquals(String(body?.password ?? ''), ADMIN_PASSWORD)) {
            return NextResponse.json({ success: false, error: 'invalid password' }, { status: 401 });
        }
        await rateLimitReset(rlKey);
        const { action, platform, token, label, disabled, key, value } = body ?? {};
        let data: any;
        switch (action) {
            case 'stats': {
                const [{ accountSchedulerSnapshot }, { wrapperFleetSnapshot }, queue] = await Promise.all([
                    import('@/lib/account-scheduler'),
                    import('@/lib/apple-wrapper-registry'),
                    import('@/lib/queue')
                ]);
                const rawWorkers = queue.queueEnabled() ? await queue.cmd('HGETALL', 'workers').catch(() => []) : [];
                const workers: any[] = [];
                if (Array.isArray(rawWorkers)) {
                    for (let i = 0; i + 1 < rawWorkers.length; i += 2) {
                        try {
                            const w = JSON.parse(String(rawWorkers[i + 1]));
                            workers.push({
                                id: String(w.id ?? rawWorkers[i]).slice(0, 80),
                                host: w.host,
                                pid: w.pid,
                                caps: Array.isArray(w.caps) ? w.caps : [],
                                active: Number(w.active ?? 0) || 0,
                                concurrency: Number(w.metrics?.concurrency ?? w.concurrency ?? 0) || undefined,
                                publicUrl: w.publicUrl,
                                metrics: w.metrics,
                                at: Number(w.at ?? 0) || 0,
                                stale: !w.at || Date.now() - Number(w.at) > 45_000
                            });
                        } catch {}
                    }
                }
                const [accounts, wrappers, queueDepths, counters, reports] = await Promise.all([
                    accountSchedulerSnapshot().catch(() => []),
                    wrapperFleetSnapshot().catch(() => []),
                    queue.queueDepths().catch(() => ({})),
                    queue.jobCounters().catch(() => ({})),
                    listUserReports(80).catch(() => [])
                ]);
                const baseStats = admin.stats(jobStats());
                const [sharedSiteNote, sharedDefaultTheme, sessions] = await Promise.all([
                    getSettingShared('siteNote').catch(() => undefined),
                    getSettingShared('defaultTheme').catch(() => undefined),
                    import('@/lib/session-info').then((m) => m.sessionOverview()).catch(() => null)
                ]);
                data = {
                    stats: {
                        ...baseStats,
                        settings: {
                            ...baseStats.settings,
                            siteNote: sharedSiteNote ?? baseStats.settings.siteNote,
                            defaultTheme: normalizeThemeValue(sharedDefaultTheme) ?? DEFAULT_THEME
                        }
                    },
                    tokens: admin.list(),
                    sessions,
                    reports,
                    reportCounts: {
                        open: reports.filter((report) => report.status === 'open').length,
                        resolved: reports.filter((report) => report.status === 'resolved').length
                    },
                    fleet: {
                        generatedAt: Date.now(),
                        workers,
                        wrappers,
                        queue: queueDepths,
                        counters,
                        accounts
                    }
                };
                break;
            }
            case 'list':
                data = { tokens: admin.list() };
                break;
            case 'add': {
                if (!platform || !token) throw new Error('platform + token required');
                const trimmed = String(token).trim();
                data = admin.add(String(platform), trimmed, label ? String(label) : undefined);
                if (data?.success) {
                    // Classify the new account immediately — tier/region evidence decides
                    // rotation priority, and waiting for the hourly batch probe would let a
                    // free-tier account rotate as an equal candidate in the meantime.
                    import('@/lib/account-status')
                        .then((m) => m.probePoolEntry(String(platform), trimmed))
                        .catch(() => {});
                }
                break;
            }
            case 'remove':
                if (!platform || !token) throw new Error('platform + token required');
                data = admin.remove(String(platform), String(token));
                break;
            case 'toggle':
                if (!platform || !token) throw new Error('platform + token required');
                data = admin.toggle(String(platform), String(token), !!disabled);
                break;
            case 'set-setting':
                if (!key || value === undefined) throw new Error('key + value required');
                data = admin.setSetting(String(key), String(value));
                break;
            case 'disconnect-session': {
                const plat = String(body?.platform ?? platform ?? '');
                if (!['spotify', 'tidal', 'amazon'].includes(plat)) throw new Error('platform must be spotify, tidal or amazon');
                const { disconnectSession } = await import('@/lib/session-info');
                data = await disconnectSession(plat as 'spotify' | 'tidal' | 'amazon');
                break;
            }
            case 'tidal-connect-start': {
                const { tidalDeviceStart } = await import('@/lib/platforms/tidal');
                data = await tidalDeviceStart();
                break;
            }
            case 'tidal-connect-poll': {
                if (!body?.deviceCode) throw new Error('deviceCode required');
                const { tidalDevicePoll } = await import('@/lib/platforms/tidal');
                const r = await tidalDevicePoll(String(body.deviceCode));
                data = { status: r.status, connected: r.status === 'done' };
                break;
            }
            case 'import-amazon-session': {
                const raw = body?.session ?? value;
                if (!raw) throw new Error('session required');
                const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
                const cookies = parsed?.website_cookies;
                if (!cookies || typeof cookies !== 'object' || Array.isArray(cookies) || !Object.keys(cookies).length) {
                    throw new Error('amazon session must include website_cookies');
                }
                const serialized = JSON.stringify(parsed, null, 2);
                const dir = path.join(process.cwd(), 'data');
                fs.mkdirSync(dir, { recursive: true });
                fs.writeFileSync(path.join(dir, 'amazon-session.json'), serialized, { mode: 0o600 });
                const { kvSet } = await import('@/lib/queue');
                await kvSet('session:amazon', serialized);
                data = {
                    imported: true,
                    websiteCookies: true,
                    mobileLicenseMaterial: !!(parsed.adp_token && parsed.device_private_key_pem)
                };
                break;
            }
            case 'import-spotify-playplay': {
                // Explicit PlayPlay credentials import — the .spotify-credentials.json
                // produced by spotirip-lossless's own device-code sign-in. Normally
                // unnecessary: hydration already derives the same file shape from the
                // connected librespot session. This is the fallback for when that
                // transplant stops authenticating.
                const raw = body?.session ?? value;
                if (!raw) throw new Error('session required');
                const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
                if (!parsed?.username || typeof parsed.username !== 'string') throw new Error('playplay creds must include username');
                if (!parsed?.data || typeof parsed.data !== 'string') throw new Error('playplay creds must include data (base64 reusable credentials)');
                if (typeof parsed?.device_id !== 'string' || !/^[0-9a-f]{20,64}$/i.test(parsed.device_id)) {
                    throw new Error('playplay creds must include a hex device_id');
                }
                const serialized = JSON.stringify({ username: parsed.username, data: parsed.data, device_id: parsed.device_id });
                const dir = path.join(process.cwd(), 'data');
                fs.mkdirSync(dir, { recursive: true });
                fs.writeFileSync(path.join(dir, 'playplay-creds.json'), serialized, { mode: 0o600 });
                const { kvSet } = await import('@/lib/queue');
                await kvSet('session:spotify-playplay', serialized);
                // Fresh credentials may be a different enforcement posture —
                // clear lane verdicts so the next download genuinely re-tests.
                try {
                    const { noteAccountEvidence, SPOTIFY_VIRTUAL_ACCOUNT } = await import('@/lib/account-evidence');
                    noteAccountEvidence('spotify', SPOTIFY_VIRTUAL_ACCOUNT, { playPlay: 'unknown', playPlayAt: 0 });
                } catch {}
                data = { imported: true, username: parsed.username };
                break;
            }
            case 'import-playplay-client': {
                // Ship a fresh (version, token) pair without waiting for an
                // upstream SpotiRip release: stores data/playplay-client.json;
                // the lane hex-patches the embedded client.json blob inside
                // the binary before the next run. Deleting the file reverts to
                // the embedded pair.
                const raw = body?.session ?? value;
                if (!raw) throw new Error('client meta required');
                const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
                const { normalizeClientMeta, writeSpotiripOverride } = await import('@/lib/spotirip-client-meta');
                const meta = normalizeClientMeta(parsed);
                writeSpotiripOverride(process.cwd(), meta);
                const { kvSet } = await import('@/lib/queue');
                await kvSet('session:spotify-playplay-client', JSON.stringify(meta));
                data = { imported: true, client_version: meta.client_version, token: `${meta.token.slice(0, 8)}…` };
                break;
            }
            case 'import-spotify-web-session': {
                // Browser session (sp_dc cookie) for the Widevine lane — the
                // only credential class Spotify's license service answers with
                // real keys. Value: {"sp_dc":"…","sp_t":"…","account":"premium"}
                // plus optional "wvd_b64" to ship the CDM device file.
                const raw = body?.session ?? value;
                if (!raw) throw new Error('session required');
                const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
                if (typeof parsed?.sp_dc !== 'string' || parsed.sp_dc.length < 16) {
                    throw new Error('web session must include sp_dc (browser session cookie)');
                }
                const dir = path.join(process.cwd(), 'data');
                fs.mkdirSync(dir, { recursive: true });
                const { kvSet } = await import('@/lib/queue');
                const serialized = JSON.stringify({ sp_dc: parsed.sp_dc, sp_t: parsed.sp_t ?? '', account: parsed.account ?? 'unknown' });
                fs.writeFileSync(path.join(dir, 'spdc-web-session.json'), serialized, { mode: 0o600 });
                await kvSet('session:spotify-web', serialized);
                let wvdImported = false;
                if (typeof parsed?.wvd_b64 === 'string' && parsed.wvd_b64.length > 64) {
                    const decoded = Buffer.from(parsed.wvd_b64, 'base64');
                    fs.writeFileSync(path.join(dir, 'spotify-device.wvd'), decoded, { mode: 0o600 });
                    await kvSet('session:spotify-wvd', parsed.wvd_b64);
                    wvdImported = true;
                }
                // A fresh session means a fresh license posture — clear the
                // lane verdict so the next download genuinely re-tests.
                try {
                    const { noteAccountEvidence, SPOTIFY_VIRTUAL_ACCOUNT } = await import('@/lib/account-evidence');
                    noteAccountEvidence('spotify', SPOTIFY_VIRTUAL_ACCOUNT, { webSession: 'unknown', webSessionAt: 0 });
                } catch {}
                data = { imported: true, account: parsed.account ?? 'unknown', wvdImported };
                break;
            }
            case 'report-status': {
                const id = String(body?.id ?? '');
                const status = String(body?.status ?? '');
                if (!id || !['open', 'resolved'].includes(status)) throw new Error('report id + valid status required');
                const report = await updateUserReportStatus(id, status as 'open' | 'resolved');
                if (!report) throw new Error('report not found');
                data = { report };
                break;
            }
            case 'report-delete': {
                const id = String(body?.id ?? '');
                if (!id) throw new Error('report id required');
                const deleted = await deleteUserReport(id);
                if (!deleted) throw new Error('report not found');
                data = { deleted: true, id };
                break;
            }
            default:
                throw new Error(`unknown action ${action}`);
        }
        return NextResponse.json({ success: true, data });
    } catch (e: any) {
        return apiError(e);
    }
}
