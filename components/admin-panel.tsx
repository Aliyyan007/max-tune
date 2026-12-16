'use client';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './ui/dialog';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from './ui/sheet';
import { Separator } from './ui/separator';
import { cn } from '@/lib/utils';
import { ActivityIcon, CheckCheckIcon, CheckCircle2Icon, InboxIcon, KeyRoundIcon, PlusIcon, RefreshCwIcon, RotateCcwIcon, ShieldIcon, Trash2Icon, XCircleIcon } from 'lucide-react';
import type { UserReport } from '@/lib/reports';
import { DEFAULT_THEME, normalizeThemeValue, themeGroups } from '@/lib/theme-options';

type TokenRow = {
    token: string;
    label?: string;
    ok: number;
    fail: number;
    lastError?: string;
    lastOkAt?: number;
    lastUsedAt?: number;
    disabled: boolean;
    region?: string | null;
    tier?: 'unknown' | 'free' | 'premium';
    tierLabel?: string | null;
    fullAudio?: 'unknown' | 'capable' | 'blocked';
    fullAudioReason?: string | null;
    lastFullAudioAt?: number | null;
    lastRegionError?: string | null;
    lastEntitlementError?: string | null;
};

type SessionsView = {
    spotify: {
        connected: boolean;
        sources: string[];
        user: string | null;
        connectedAt: number | null;
        username: string | null;
        identity: { name: string | null; product: 'premium' | 'free' | null; region: string | null } | null;
        identityError: string | null;
        oauth: { hasRefreshToken: boolean; expiresAt: number | null } | null;
    };
    tidal: {
        connected: boolean;
        source: string | null;
        identity: { userId: number | null; countryCode: string | null; tier: 'premium' | 'free' | null; tierLabel: string | null; highestSoundQuality: string | null } | null;
        identityError: string | null;
    };
    amazon: {
        connected: boolean;
        sources: string[];
        mobileLicenseMaterial: boolean;
        customer: { name: string | null; givenName: string | null; countryCode: string | null; marketplace: string | null; locale: string | null } | null;
        lastRefreshedAt: number | null;
        tokenExpiresAt: number | null;
    };
} | null;

const PLATFORM_LABELS: Record<string, string> = {
    qobuz: 'Qobuz user auth token',
    deezer: 'Deezer ARL',
    tidal: 'Tidal Bearer token',
    spotify: 'Spotify clientId:secret (metadata only)',
    apple: 'Apple media-user-token',
    amazon: 'Amazon session JWT'
};
const PLATFORM_ORDER = ['qobuz', 'deezer', 'tidal', 'spotify', 'apple', 'amazon'];
const REPORT_CATEGORY_LABELS: Record<string, string> = {
    bug: 'Bug',
    download: 'Download',
    quality: 'Quality',
    account: 'Account/region',
    feature: 'Feature',
    other: 'Other'
};

async function adminCall(password: string, action: string, extra: Record<string, any> = {}) {
    const res = await fetch('/api/admin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password, action, ...extra })
    });
    const json = await res.json();
    if (!json.success) throw new Error(json.error ?? 'request failed');
    return json.data;
}

const ago = (ts?: number) => {
    if (!ts) return '—';
    const s = Math.round((Date.now() - ts) / 1000);
    if (s < 60) return `${s}s ago`;
    if (s < 3600) return `${Math.round(s / 60)}m ago`;
    return `${Math.round(s / 3600)}h ago`;
};

const until = (ts?: number | null) => {
    if (!ts) return '—';
    const s = Math.round((ts - Date.now()) / 1000);
    if (s <= 0) return 'expired';
    if (s < 3600) return `in ${Math.max(1, Math.round(s / 60))}m`;
    if (s < 86400) return `in ${Math.round(s / 3600)}h`;
    return `in ${Math.round(s / 86400)}d`;
};

const AdminPanel = () => {
    const [sheetOpen, setSheetOpen] = useState(false);
    const [pwOpen, setPwOpen] = useState(false);
    const [password, setPassword] = useState('');
    const [pwError, setPwError] = useState('');
    const [authed, setAuthed] = useState<string | null>(null); // holds the password while open
    const [stats, setStats] = useState<any>(null);
    const [fleet, setFleet] = useState<any>(null);
    const [platformHealth, setPlatformHealth] = useState<any>(null);
    const [sessions, setSessions] = useState<SessionsView>(null);
    const [tokens, setTokens] = useState<Record<string, TokenRow[]>>({});
    const [reports, setReports] = useState<UserReport[]>([]);
    const [reportCounts, setReportCounts] = useState<{ open: number; resolved: number }>({ open: 0, resolved: 0 });
    const [newToken, setNewToken] = useState<Record<string, string>>({});
    const clickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

    const refresh = useCallback(async (pw: string) => {
        const [data, healthRes] = await Promise.all([adminCall(pw, 'stats'), fetch('/api/platform-health').then((r) => r.json()).catch(() => null)]);
        setStats(data.stats);
        setFleet(data.fleet ?? null);
        setSessions(data.sessions ?? null);
        setTokens(data.tokens ?? {});
        setReports(data.reports ?? []);
        setReportCounts(data.reportCounts ?? { open: 0, resolved: 0 });
        setPlatformHealth(healthRes?.data?.details ?? null);
    }, []);

    const onDot = () => {
        // single click = nothing (invisible affordance); double-click = admin gate
        if (clickTimer.current) {
            clearTimeout(clickTimer.current);
            clickTimer.current = null;
            if (authed) setSheetOpen(true);
            else setPwOpen(true);
        } else {
            clickTimer.current = setTimeout(() => (clickTimer.current = null), 350);
        }
    };

    const login = async () => {
        try {
            await adminCall(password, 'stats');
            setAuthed(password);
            setPwOpen(false);
            setPwError('');
            setPassword('');
            setSheetOpen(true);
            await refresh(password);
        } catch {
            setPwError('Wrong password');
        }
    };

    const mutate = async (fn: () => Promise<any>) => {
        if (!authed) return;
        await fn().catch(() => {});
        await refresh(authed).catch(() => {});
    };

    return (
        <>
            {/* invisible admin affordance — bottom-right corner dot, double-click */}
            <button
                aria-label='admin'
                onClick={onDot}
                className='fixed bottom-2 right-2 z-[60] h-3 w-3 rounded-full bg-muted-foreground/15 hover:bg-muted-foreground/40 transition-colors'
            />
            <Dialog open={pwOpen} onOpenChange={setPwOpen}>
                <DialogContent className='max-w-xs'>
                    <DialogHeader>
                        <DialogTitle className='flex items-center gap-2'>
                            <ShieldIcon size={18} /> Admin access
                        </DialogTitle>
                        <DialogDescription>Enter the admin password</DialogDescription>
                    </DialogHeader>
                    <form
                        onSubmit={(e) => {
                            e.preventDefault();
                            login();
                        }}
                        className='space-y-3'
                    >
                        <Input type='password' autoFocus value={password} onChange={(e) => setPassword(e.target.value)} placeholder='Password' />
                        {pwError && <p className='text-xs text-destructive'>{pwError}</p>}
                        <Button type='submit' className='w-full'>
                            Unlock
                        </Button>
                    </form>
                </DialogContent>
            </Dialog>
            <Sheet open={sheetOpen} onOpenChange={setSheetOpen}>
                <SheetContent className='flex flex-col gap-4 overflow-hidden sm:max-w-2xl'>
                    <SheetHeader>
                        <SheetTitle className='flex items-center gap-2 text-xl'>
                            <ActivityIcon size={19} /> Operations admin
                        </SheetTitle>
                        <SheetDescription>Fleet health, user reports, account pools, and platform configuration</SheetDescription>
                    </SheetHeader>
                    <div className='flex-1 overflow-y-auto scrollbar-hide space-y-5 pr-1'>
                        {/* ---- stats ---- */}
                        {stats && (
                            <div className='grid grid-cols-2 gap-2 text-center sm:grid-cols-4'>
                                <div className='rounded-lg border bg-muted/20 p-3'>
                                    <p className='text-lg font-semibold'>{Math.floor(stats.uptimeSec / 60)}m</p>
                                    <p className='text-[10px] font-medium uppercase tracking-wide text-muted-foreground'>Uptime</p>
                                </div>
                                <div className='rounded-lg border bg-muted/20 p-3'>
                                    <p className='text-lg font-semibold'>{stats.memoryMB}MB</p>
                                    <p className='text-[10px] font-medium uppercase tracking-wide text-muted-foreground'>Memory</p>
                                </div>
                                <div className='rounded-lg border bg-muted/20 p-3'>
                                    <p className='text-lg font-semibold'>{stats.jobs?.active ?? 0}</p>
                                    <p className='text-[10px] font-medium uppercase tracking-wide text-muted-foreground'>Active jobs</p>
                                </div>
                                <div className='rounded-lg border bg-muted/20 p-3'>
                                    <p className='text-lg font-semibold'>{reportCounts.open}</p>
                                    <p className='text-[10px] font-medium uppercase tracking-wide text-muted-foreground'>Open reports</p>
                                </div>
                            </div>
                        )}
                        <Button variant='outline' size='sm' onClick={() => authed && refresh(authed)} className='gap-2'>
                            <RefreshCwIcon size={14} /> Refresh
                        </Button>
                        <Separator />
                        <section className='space-y-3'>
                            <div className='flex items-center justify-between gap-3'>
                                <div>
                                    <p className='flex items-center gap-2 text-sm font-semibold'>
                                        <InboxIcon size={15} className='text-primary' />
                                        User report inbox
                                    </p>
                                    <p className='mt-0.5 text-xs text-muted-foreground'>Private reports submitted from the settings menu.</p>
                                </div>
                                <div className='flex gap-1.5 text-[10px] font-medium'>
                                    <span className='rounded-full border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-amber-600 dark:text-amber-400'>{reportCounts.open} open</span>
                                    <span className='rounded-full border px-2 py-0.5 text-muted-foreground'>{reportCounts.resolved} resolved</span>
                                </div>
                            </div>
                            {reports.length ? (
                                <div className='space-y-2'>
                                    {reports.map((report) => (
                                        <article key={report.id} className='rounded-lg border bg-background p-3 shadow-sm'>
                                            <div className='flex flex-wrap items-center gap-1.5'>
                                                <span className='rounded-full border px-2 py-0.5 text-[10px] font-medium text-muted-foreground'>
                                                    {REPORT_CATEGORY_LABELS[report.category] ?? report.category}
                                                </span>
                                                {report.platform && <span className='rounded-full border px-2 py-0.5 text-[10px] font-medium capitalize text-muted-foreground'>{report.platform}</span>}
                                                <span
                                                    className={cn(
                                                        'rounded-full border px-2 py-0.5 text-[10px] font-semibold',
                                                        report.status === 'open'
                                                            ? 'border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400'
                                                            : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400'
                                                    )}
                                                >
                                                    {report.status}
                                                </span>
                                                <span className='ml-auto text-[10px] text-muted-foreground'>{ago(report.at)}</span>
                                            </div>
                                            <h3 className='mt-2 text-sm font-semibold leading-5'>{report.subject}</h3>
                                            <p className='mt-1 whitespace-pre-wrap break-words text-xs leading-5 text-muted-foreground'>{report.details}</p>
                                            <div className='mt-2 space-y-0.5 text-[10px] text-muted-foreground'>
                                                {report.contact && <p className='truncate'>Contact: {report.contact}</p>}
                                                {report.page && <p className='truncate'>Page: {report.page}</p>}
                                            </div>
                                            <div className='mt-3 flex justify-end gap-1.5 border-t pt-2'>
                                                <Button
                                                    type='button'
                                                    size='sm'
                                                    variant='ghost'
                                                    className='h-7 gap-1.5 px-2 text-xs text-muted-foreground hover:text-destructive'
                                                    onClick={() => {
                                                        if (window.confirm('Delete this report permanently?')) mutate(() => adminCall(authed!, 'report-delete', { id: report.id }));
                                                    }}
                                                >
                                                    <Trash2Icon size={13} /> Delete
                                                </Button>
                                                {report.status === 'open' ? (
                                                    <Button
                                                        type='button'
                                                        size='sm'
                                                        variant='outline'
                                                        className='h-7 gap-1.5 text-xs'
                                                        onClick={() => mutate(() => adminCall(authed!, 'report-status', { id: report.id, status: 'resolved' }))}
                                                    >
                                                        <CheckCheckIcon size={13} /> Mark resolved
                                                    </Button>
                                                ) : (
                                                    <Button
                                                        type='button'
                                                        size='sm'
                                                        variant='ghost'
                                                        className='h-7 gap-1.5 text-xs'
                                                        onClick={() => mutate(() => adminCall(authed!, 'report-status', { id: report.id, status: 'open' }))}
                                                    >
                                                        <RotateCcwIcon size={13} /> Reopen
                                                    </Button>
                                                )}
                                            </div>
                                        </article>
                                    ))}
                                </div>
                            ) : (
                                <div className='rounded-lg border border-dashed p-4 text-center'>
                                    <InboxIcon className='mx-auto mb-2 size-5 text-muted-foreground/60' />
                                    <p className='text-xs font-medium'>No user reports yet</p>
                                    <p className='mt-0.5 text-[10px] text-muted-foreground'>New reports from the settings menu will appear here.</p>
                                </div>
                            )}
                        </section>
                        {fleet && (
                            <>
                                <Separator />
                                <div className='space-y-2'>
                                    <div className='flex items-center justify-between'>
                                        <p className='font-medium text-sm'>Fleet</p>
                                        <p className='text-[10px] text-muted-foreground'>
                                            queue g{fleet.queue?.generic ?? 0} · a{fleet.queue?.apple ?? 0} · active {fleet.queue?.inflight ?? 0}/{fleet.queue?.capacity ?? 0}
                                        </p>
                                    </div>
                                    <div className='space-y-1.5'>
                                        {(fleet.workers ?? []).map((w: any) => (
                                            <div key={w.id} className='rounded-md border px-2 py-1.5'>
                                                <div className='flex items-center gap-2'>
                                                    {w.stale ? <XCircleIcon size={13} className='text-amber-600' /> : <CheckCircle2Icon size={13} className='text-green-500' />}
                                                    <p className='text-xs font-mono truncate'>{w.id}</p>
                                                    <p className='ml-auto text-[10px] text-muted-foreground'>{w.active ?? 0} active · {ago(w.at)}</p>
                                                </div>
                                                <p className='mt-0.5 text-[10px] text-muted-foreground truncate'>
                                                    caps {(w.caps ?? []).join('+') || 'unknown'} · done {w.metrics?.done ?? 0} · failed {w.metrics?.failed ?? 0} · deferred {w.metrics?.capacityDeferred ?? 0}
                                                </p>
                                            </div>
                                        ))}
                                        {!(fleet.workers ?? []).length && <p className='text-[10px] text-muted-foreground'>No worker heartbeats registered.</p>}
                                    </div>
                                    <div className='space-y-1.5'>
                                        {(fleet.wrappers ?? []).map((w: any) => (
                                            <div key={w.url} className='rounded-md border px-2 py-1.5'>
                                                <div className='flex items-center gap-2'>
                                                    {w.busy || w.stale ? <XCircleIcon size={13} className={cn(w.busy ? 'text-amber-600' : 'text-destructive')} /> : <CheckCircle2Icon size={13} className='text-green-500' />}
                                                    <p className='text-xs font-mono truncate'>{w.url}</p>
                                                    <p className='ml-auto text-[10px] text-muted-foreground'>{w.activeLeases ?? 0}/{w.maxConcurrency ?? 1}</p>
                                                </div>
                                                <p className='mt-0.5 text-[10px] text-muted-foreground truncate'>
                                                    {(w.regions ?? []).join(',') || 'regions unknown'} · {w.transport ?? 'http'} · {w.authRequired === false ? 'unauthenticated' : 'authenticated'}
                                                </p>
                                            </div>
                                        ))}
                                        {!(fleet.wrappers ?? []).length && <p className='text-[10px] text-muted-foreground'>No Apple decryptors registered in the fleet.</p>}
                                    </div>
                                    {(() => {
                                        const occupied = (fleet.accounts ?? []).filter((a: any) => (a.activeLeases ?? 0) > 0 || a.cooldownUntil).slice(0, 10);
                                        if (!occupied.length) return null;
                                        return (
                                            <div className='space-y-1'>
                                                <p className='text-[10px] font-medium text-muted-foreground'>Occupied / cooling accounts</p>
                                                {occupied.map((a: any) => (
                                                    <p key={a.key} className='rounded border px-1.5 py-1 font-mono text-[9px] text-muted-foreground truncate'>
                                                        {a.platform}:{a.key} · {a.activeLeases}/{a.maxConcurrency}
                                                        {a.cooldownUntil ? ` · cooldown ${a.cooldownKind ?? ''}` : ''} · ok {a.ok} fail {a.fail}
                                                    </p>
                                                ))}
                                            </div>
                                        );
                                    })()}
                                </div>
                            </>
                        )}
                        {platformHealth && (
                            <>
                                <Separator />
                                <div className='space-y-2'>
                                    <p className='font-medium text-sm'>Platform readiness</p>
                                    {PLATFORM_ORDER.map((plat) => {
                                        const h = platformHealth[plat];
                                        if (!h) return null;
                                        return (
                                            <div key={plat} className='rounded-md border px-2 py-1.5'>
                                                <div className='flex items-center gap-2'>
                                                    {h.ready ? <CheckCircle2Icon size={13} className='text-green-500' /> : <XCircleIcon size={13} className='text-destructive' />}
                                                    <p className='text-xs font-medium capitalize'>{plat}</p>
                                                    {Array.isArray(h.regions) && h.regions.length > 0 && <p className='text-[10px] text-muted-foreground'>regions {h.regions.join(', ')}</p>}
                                                </div>
                                                <p className='mt-0.5 text-[10px] text-muted-foreground'>{h.detail}</p>
                                            </div>
                                        );
                                    })}
                                </div>
                            </>
                        )}
                        <Separator />
                        {/* ---- connected sessions ---- */}
                        <section className='space-y-2'>
                            <div className='flex items-center justify-between'>
                                <p className='font-medium text-sm'>Connected sessions</p>
                                <p className='text-[10px] text-muted-foreground'>real-audio account connections</p>
                            </div>
                            {sessions ? (
                                <div className='space-y-1.5'>
                                    {/* spotify */}
                                    <div className='rounded-md border px-2 py-1.5'>
                                        <div className='flex items-center gap-2'>
                                            {sessions.spotify.connected ? <CheckCircle2Icon size={13} className='text-green-500 shrink-0' /> : <XCircleIcon size={13} className='text-muted-foreground/50 shrink-0' />}
                                            <p className='text-xs font-medium'>Spotify</p>
                                            {sessions.spotify.connected && sessions.spotify.identity?.product && (
                                                <span
                                                    className={cn(
                                                        'rounded border px-1 py-0.5 text-[9px] font-semibold',
                                                        sessions.spotify.identity.product === 'premium' ? 'border-green-600/40 text-green-600' : 'border-amber-600/40 text-amber-600'
                                                    )}
                                                >
                                                    {sessions.spotify.identity.product}
                                                </span>
                                            )}
                                            {sessions.spotify.connected && sessions.spotify.identity?.region && (
                                                <span className='rounded border px-1 py-0.5 text-[9px] text-muted-foreground'>region {sessions.spotify.identity.region}</span>
                                            )}
                                            {sessions.spotify.connected && sessions.spotify.oauth && (
                                                <span className={cn('rounded border px-1 py-0.5 text-[9px]', sessions.spotify.oauth.hasRefreshToken ? 'text-muted-foreground' : 'border-amber-600/40 text-amber-600')}>
                                                    {sessions.spotify.oauth.hasRefreshToken ? 'auto-refresh' : 'no refresh token'}
                                                </span>
                                            )}
                                            {sessions.spotify.connected && (
                                                <Button
                                                    variant='ghost'
                                                    size='icon'
                                                    className='ml-auto h-6 w-6 shrink-0 text-destructive'
                                                    title='Disconnect Spotify session everywhere'
                                                    onClick={() => {
                                                        if (window.confirm('Disconnect the Spotify session? Spotify downloads stop until a new account is connected.'))
                                                            mutate(() => adminCall(authed!, 'disconnect-session', { platform: 'spotify' }));
                                                    }}
                                                >
                                                    <Trash2Icon size={12} />
                                                </Button>
                                            )}
                                        </div>
                                        {sessions.spotify.connected ? (
                                            <div className='mt-1 space-y-0.5'>
                                                <p className='text-[11px] font-medium text-foreground/90 truncate'>
                                                    {sessions.spotify.identity?.name ?? sessions.spotify.user ?? 'Spotify account'}
                                                    {sessions.spotify.username && sessions.spotify.username !== sessions.spotify.identity?.name && (
                                                        <span className='ml-1.5 font-mono text-[9px] font-normal text-muted-foreground'>{sessions.spotify.username}</span>
                                                    )}
                                                </p>
                                                <p className='text-[10px] text-muted-foreground truncate'>
                                                    {sessions.spotify.connectedAt ? `connected ${ago(sessions.spotify.connectedAt)} · ` : ''}via {sessions.spotify.sources.join('+') || 'unknown'}
                                                    {!sessions.spotify.identity && !sessions.spotify.identityError ? ' · probing account details…' : ''}
                                                </p>
                                                {sessions.spotify.identityError && !sessions.spotify.identity && (
                                                    <p className='text-[10px] text-amber-600 dark:text-amber-400 truncate'>⚠ {sessions.spotify.identityError}</p>
                                                )}
                                            </div>
                                        ) : (
                                            <p className='mt-0.5 text-[10px] text-muted-foreground'>no session — connect one below for real audio</p>
                                        )}
                                    </div>
                                    {/* tidal */}
                                    <div className='rounded-md border px-2 py-1.5'>
                                        <div className='flex items-center gap-2'>
                                            {sessions.tidal.connected ? <CheckCircle2Icon size={13} className='text-green-500 shrink-0' /> : <XCircleIcon size={13} className='text-muted-foreground/50 shrink-0' />}
                                            <p className='text-xs font-medium'>Tidal</p>
                                            {sessions.tidal.connected && sessions.tidal.identity?.tier && (
                                                <span className={cn('rounded border px-1 py-0.5 text-[9px] font-semibold', sessions.tidal.identity.tier === 'premium' ? 'border-green-600/40 text-green-600' : 'border-amber-600/40 text-amber-600')}>
                                                    {sessions.tidal.identity.tier}
                                                </span>
                                            )}
                                            {sessions.tidal.connected && sessions.tidal.identity?.highestSoundQuality && (
                                                <span className='rounded border px-1 py-0.5 text-[9px] text-muted-foreground'>{sessions.tidal.identity.highestSoundQuality}</span>
                                            )}
                                            {sessions.tidal.connected && sessions.tidal.identity?.countryCode && (
                                                <span className='rounded border px-1 py-0.5 text-[9px] text-muted-foreground'>region {sessions.tidal.identity.countryCode}</span>
                                            )}
                                            {sessions.tidal.connected && (
                                                <Button
                                                    variant='ghost'
                                                    size='icon'
                                                    className='ml-auto h-6 w-6 shrink-0 text-destructive'
                                                    title='Disconnect Tidal session everywhere'
                                                    onClick={() => {
                                                        if (window.confirm('Disconnect the Tidal session? Tidal downloads fall back to pool/env tokens.'))
                                                            mutate(() => adminCall(authed!, 'disconnect-session', { platform: 'tidal' }));
                                                    }}
                                                >
                                                    <Trash2Icon size={12} />
                                                </Button>
                                            )}
                                        </div>
                                        {sessions.tidal.connected ? (
                                            <div className='mt-1 space-y-0.5'>
                                                <p className='text-[11px] font-medium text-foreground/90 truncate'>
                                                    {sessions.tidal.identity?.userId ? `Tidal user ${sessions.tidal.identity.userId}` : 'Tidal account'}
                                                    {sessions.tidal.identity?.tierLabel && <span className='ml-1.5 text-[9px] font-normal text-muted-foreground'>{sessions.tidal.identity.tierLabel}</span>}
                                                </p>
                                                <p className='text-[10px] text-muted-foreground truncate'>
                                                    paired via {sessions.tidal.source ?? 'unknown'} · access tokens auto-refresh
                                                    {!sessions.tidal.identity && !sessions.tidal.identityError ? ' · probing account details…' : ''}
                                                </p>
                                                {sessions.tidal.identityError && !sessions.tidal.identity && (
                                                    <p className='text-[10px] text-amber-600 dark:text-amber-400 truncate'>⚠ {sessions.tidal.identityError}</p>
                                                )}
                                            </div>
                                        ) : (
                                            <p className='mt-0.5 text-[10px] text-muted-foreground'>no paired device session — connect one below</p>
                                        )}
                                    </div>
                                    {/* amazon */}
                                    <div className='rounded-md border px-2 py-1.5'>
                                        <div className='flex items-center gap-2'>
                                            {sessions.amazon.connected ? <CheckCircle2Icon size={13} className='text-green-500 shrink-0' /> : <XCircleIcon size={13} className='text-muted-foreground/50 shrink-0' />}
                                            <p className='text-xs font-medium'>Amazon</p>
                                            {sessions.amazon.connected &&
                                                (sessions.amazon.mobileLicenseMaterial ? (
                                                    <span className='rounded border border-green-600/40 px-1 py-0.5 text-[9px] text-green-600'>full-audio capable</span>
                                                ) : (
                                                    <span className='rounded border border-amber-600/40 px-1 py-0.5 text-[9px] text-amber-600'>cookies only — no license material</span>
                                                ))}
                                            {sessions.amazon.connected && sessions.amazon.customer?.countryCode && (
                                                <span className='rounded border px-1 py-0.5 text-[9px] text-muted-foreground'>region {sessions.amazon.customer.countryCode}</span>
                                            )}
                                            {sessions.amazon.connected && (
                                                <Button
                                                    variant='ghost'
                                                    size='icon'
                                                    className='ml-auto h-6 w-6 shrink-0 text-destructive'
                                                    title='Remove the imported Amazon session everywhere'
                                                    onClick={() => {
                                                        if (window.confirm('Remove the imported Amazon session? Amazon downloads stop until a new session is imported.'))
                                                            mutate(() => adminCall(authed!, 'disconnect-session', { platform: 'amazon' }));
                                                    }}
                                                >
                                                    <Trash2Icon size={12} />
                                                </Button>
                                            )}
                                        </div>
                                        {sessions.amazon.connected ? (
                                            <div className='mt-1 space-y-0.5'>
                                                <p className='text-[11px] font-medium text-foreground/90 truncate'>
                                                    {sessions.amazon.customer?.name ?? sessions.amazon.customer?.givenName ?? 'Amazon account'}
                                                    {sessions.amazon.customer?.marketplace && <span className='ml-1.5 text-[9px] font-normal text-muted-foreground'>amazon.{sessions.amazon.customer.marketplace}{sessions.amazon.customer.locale ? ` · ${sessions.amazon.customer.locale}` : ''}</span>}
                                                </p>
                                                <p className='text-[10px] text-muted-foreground truncate'>
                                                    via {sessions.amazon.sources.join('+') || 'unknown'}
                                                    {sessions.amazon.lastRefreshedAt ? ` · session refreshed ${ago(sessions.amazon.lastRefreshedAt)}` : ''}
                                                    {sessions.amazon.tokenExpiresAt ? ` · token ${until(sessions.amazon.tokenExpiresAt)}` : ''}
                                                </p>
                                            </div>
                                        ) : (
                                            <p className='mt-0.5 text-[10px] text-muted-foreground'>no session imported</p>
                                        )}
                                    </div>
                                </div>
                            ) : (
                                <p className='text-[10px] text-muted-foreground'>Session state unavailable — refresh.</p>
                            )}
                            <p className='text-[10px] text-muted-foreground'>
                                Sessions provided by host env vars cannot be removed here — delete the env var in your host config. Disconnect propagates to workers automatically within their config-sync interval.
                            </p>
                        </section>
                        <Separator />
                        {/* ---- token pools ---- */}
                        {PLATFORM_ORDER.map((plat) => {
                            const list = tokens[plat] ?? [];
                            return (
                                <div key={plat} className='space-y-2'>
                                    <div className='flex items-center justify-between'>
                                        <p className='font-medium text-sm capitalize'>{PLATFORM_LABELS[plat] ?? plat}</p>
                                        <p className='text-xs text-muted-foreground'>
                                            {list.filter((t) => !t.disabled).length} active / {list.length} total ·{' '}
                                            {list.filter((t) => !t.disabled && t.fullAudio === 'capable').length} full-capable ·{' '}
                                            {list.filter((t) => !t.disabled && t.fullAudio === 'blocked').length} full-blocked
                                        </p>
                                    </div>
                                    {list.map((t, i) => (
                                        <div key={i} className='flex items-center gap-2 rounded-md border px-2 py-1.5'>
                                            {t.disabled || t.lastError ? (
                                                <XCircleIcon size={14} className='text-destructive shrink-0' />
                                            ) : (
                                                <CheckCircle2Icon size={14} className='text-green-500 shrink-0' />
                                            )}
                                            <div className='flex-1 min-w-0 space-y-1'>
                                                <p className='text-xs font-mono truncate'>{t.label ? `${t.label} · ` : ''}{t.token}</p>
                                                <div className='flex flex-wrap gap-1'>
                                                    <span className='rounded border px-1 py-0.5 text-[9px] text-muted-foreground'>region {t.region ?? 'unknown'}</span>
                                                    <span
                                                        className={cn(
                                                            'rounded border px-1 py-0.5 text-[9px]',
                                                            t.tier === 'premium' && 'border-green-600/40 text-green-600',
                                                            t.tier === 'free' && 'border-amber-600/40 text-amber-600',
                                                            (!t.tier || t.tier === 'unknown') && 'text-muted-foreground'
                                                        )}
                                                    >
                                                        {t.tierLabel ?? `${t.tier ?? 'unknown'} tier`}
                                                    </span>
                                                    <span
                                                        className={cn(
                                                            'rounded border px-1 py-0.5 text-[9px]',
                                                            t.fullAudio === 'capable' && 'border-green-600/40 text-green-600',
                                                            t.fullAudio === 'blocked' && 'border-destructive/40 text-destructive',
                                                            (!t.fullAudio || t.fullAudio === 'unknown') && 'text-muted-foreground'
                                                        )}
                                                    >
                                                        full audio {t.fullAudio ?? 'unknown'}
                                                    </span>
                                                </div>
                                                <p className='text-[10px] text-muted-foreground truncate'>
                                                    {t.fullAudioReason ? <span className='text-destructive'>{t.fullAudioReason} · </span> : null}
                                                    {!t.fullAudioReason && t.lastRegionError ? <span className='text-amber-600'>{t.lastRegionError} · </span> : null}
                                                    {!t.fullAudioReason && !t.lastRegionError && t.lastError ? <span className='text-destructive'>{t.lastError} · </span> : null}
                                                    ok {t.ok} · fail {t.fail} · used {ago(t.lastUsedAt)}
                                                </p>
                                            </div>
                                            <Button
                                                variant='ghost'
                                                size='icon'
                                                className='h-6 w-6 shrink-0'
                                                title={t.disabled ? 'Re-enable' : 'Disable'}
                                                onClick={() => mutate(() => adminCall(authed!, 'toggle', { platform: plat, token: t.token, disabled: !t.disabled }))}
                                            >
                                                <KeyRoundIcon size={12} className={cn(t.disabled && 'opacity-40')} />
                                            </Button>
                                            <Button
                                                variant='ghost'
                                                size='icon'
                                                className='h-6 w-6 shrink-0 text-destructive'
                                                onClick={() => mutate(() => adminCall(authed!, 'remove', { platform: plat, token: t.token }))}
                                            >
                                                <Trash2Icon size={12} />
                                            </Button>
                                        </div>
                                    ))}
                                    <form
                                        className='flex gap-2'
                                        onSubmit={(e) => {
                                            e.preventDefault();
                                            const v = (newToken[plat] ?? '').trim();
                                            if (!v) return;
                                            mutate(async () => {
                                                await adminCall(authed!, 'add', { platform: plat, token: v });
                                                setNewToken((p) => ({ ...p, [plat]: '' }));
                                            });
                                        }}
                                    >
                                        <Input
                                            type='password'
                                            placeholder={`Add ${PLATFORM_LABELS[plat] ?? plat}…`}
                                            value={newToken[plat] ?? ''}
                                            onChange={(e) => setNewToken((p) => ({ ...p, [plat]: e.target.value }))}
                                            className='text-xs h-8'
                                        />
                                        <Button type='submit' size='icon' variant='outline' className='h-8 w-8 shrink-0'>
                                            <PlusIcon size={14} />
                                        </Button>
                                    </form>
                                </div>
                            );
                        })}
                        <p className='text-[10px] text-muted-foreground'>
                            Playback accounts rotate per download for Qobuz, Deezer, Tidal, Apple, and Amazon. Auth-dead accounts are disabled; known free-tier accounts are deprioritized, and accounts proven unable to produce full audio are used only as a last resort for the same provider&apos;s preview. Spotify clientId:secret entries are metadata credentials — Spotify full audio currently uses the single OAuth session connected below. Region and tier are learned from provider sessions and real download attempts; providers do not all expose subscription state directly.
                        </p>
                        <Separator />
                        <div className='space-y-2'>
                            <p className='font-medium text-sm'>Connect a Spotify account (real audio)</p>
                            <SpotifyConnect password={authed!} onConnected={() => authed && refresh(authed)} />
                            <p className='text-[10px] text-muted-foreground'>
                                Generate a link → owner signs in → their browser lands on a dead 127.0.0.1 page → paste that full URL back here.
                            </p>
                        </div>
                        <Separator />
                        <div className='space-y-2'>
                            <p className='font-medium text-sm'>Connect a Tidal account</p>
                            <TidalConnect password={authed!} onConnected={() => authed && refresh(authed)} />
                            <p className='text-[10px] text-muted-foreground'>
                                One-time pairing — click Connect, type the code at link.tidal.com while logged in. Access tokens
                                auto-refresh forever after that (Tidal free accounts get the platform&apos;s preview tier).
                            </p>
                        </div>
                        <div className='space-y-2'>
                            <p className='font-medium text-sm'>Tidal refresh token (manual)</p>
                            <TidalRefreshSetting
                                onSave={(v) => mutate(() => adminCall(authed!, 'set-setting', { key: 'tidalRefreshToken', value: v }))}
                            />
                            <p className='text-[10px] text-muted-foreground'>
                                Advanced fallback only. The token must have been issued to Max Tune&apos;s device-link OAuth client; tokens copied from the Tidal web player or other apps are client-bound and cannot be renewed. Prefer Connect Tidal.
                            </p>
                        </div>
                        <Separator />
                        <div className='space-y-2'>
                            <p className='font-medium text-sm'>Default website theme</p>
                            <DefaultThemeSetting
                                current={stats?.settings?.defaultTheme}
                                onSave={(v) => mutate(() => adminCall(authed!, 'set-setting', { key: 'defaultTheme', value: v }))}
                            />
                            <p className='text-[10px] text-muted-foreground'>
                                Used for visitors who have not picked a theme themselves. Visitors can still override it anytime from Settings.
                            </p>
                        </div>
                        <Separator />
                        <div className='space-y-2'>
                            <p className='font-medium text-sm'>Front-page developer note</p>
                            <SiteNoteSetting
                                current={stats?.settings?.siteNote}
                                onSave={(v) => mutate(() => adminCall(authed!, 'set-setting', { key: 'siteNote', value: v }))}
                            />
                            <p className='text-[10px] text-muted-foreground'>
                                Shown above the Max Tune logo on the clean home page. Keep it short; multiline text is supported. Save an empty value to hide it.
                            </p>
                        </div>
                    </div>
                </SheetContent>
            </Sheet>
        </>
    );
};

const TidalConnect = ({ password, onConnected }: { password: string; onConnected?: () => void }) => {
    const [state, setState] = useState<'idle' | 'starting' | 'waiting' | 'done' | 'error'>('idle');
    const [code, setCode] = useState('');
    const [url, setUrl] = useState('');
    const [message, setMessage] = useState('');
    const deviceRef = useRef<{ code: string; timer?: any }>({ code: '' });

    const stop = () => {
        if (deviceRef.current.timer) clearTimeout(deviceRef.current.timer);
        deviceRef.current.timer = undefined;
    };
    useEffect(() => stop, []);

    const poll = async (deviceCode: string) => {
        try {
            const json = await adminCall(password, 'tidal-connect-poll', { deviceCode });
            const st = json?.status;
            if (st === 'done') {
                stop();
                setState('done');
                setMessage('Connected — Tidal tokens auto-refresh from now on');
                onConnected?.();
                setCode('');
                return;
            }
            if (st === 'expired') {
                stop();
                setState('error');
                setMessage('Code expired — click Connect again');
                return;
            }
            deviceRef.current.timer = setTimeout(() => poll(deviceCode), 2500);
        } catch {
            deviceRef.current.timer = setTimeout(() => poll(deviceCode), 4000);
        }
    };

    const start = async () => {
        setState('starting');
        setMessage('');
        try {
            const d = (await adminCall(password, 'tidal-connect-start')) ?? {};
            if (!d.deviceCode) throw new Error('no device code');
            setCode(d.userCode);
            setUrl(d.verificationUrl);
            setState('waiting');
            poll(d.deviceCode);
            setTimeout(() => {
                if (deviceRef.current.timer) {
                    stop();
                    setState('error');
                    setMessage('Timed out — click Connect again');
                }
            }, (d.expiresIn ?? 300) * 1000);
        } catch (e: any) {
            setState('error');
            setMessage(e?.message ?? 'failed to start');
        }
    };

    return (
        <div className='space-y-2'>
            <div className='flex items-center gap-2'>
                <Button type='button' variant='outline' size='sm' onClick={start} disabled={state === 'starting' || state === 'waiting'}>
                    {state === 'waiting' ? 'Waiting for link.tidal.com…' : state === 'starting' ? 'Starting…' : 'Connect Tidal'}
                </Button>
                {state === 'waiting' && url && (
                    <a href={url} target='_blank' rel='noreferrer' className='text-xs text-primary underline underline-offset-2'>
                        open {url.replace(/^https?:\/\//, '')}
                    </a>
                )}
            </div>
            {state === 'waiting' && code && (
                <div className='rounded-md border border-border bg-muted/40 px-3 py-2'>
                    <p className='text-[10px] text-muted-foreground'>Type this code at link.tidal.com:</p>
                    <p className='font-mono text-2xl font-bold tracking-[0.3em]'>{code}</p>
                </div>
            )}
            {message && <p className={cn('text-xs', state === 'error' ? 'text-destructive' : 'text-green-500')}>{message}</p>}
        </div>
    );
};

const DefaultThemeSetting = ({ current, onSave }: { current?: string | null; onSave: (v: string) => void }) => {
    const normalize = (value?: string | null) => normalizeThemeValue(value) ?? DEFAULT_THEME;
    const [val, setVal] = useState(normalize(current));
    useEffect(() => setVal(normalize(current)), [current]);
    return (
        <div className='flex gap-2'>
            <select
                value={val}
                onChange={(e) => setVal(normalizeThemeValue(e.target.value) ?? DEFAULT_THEME)}
                disabled={current === undefined}
                className='flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-xs shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring'
            >
                {themeGroups.map((group) => (
                    <optgroup key={group.group} label={group.group}>
                        {group.themes.map((theme) => (
                            <option key={theme.value} value={theme.value}>
                                {theme.label}
                            </option>
                        ))}
                    </optgroup>
                ))}
            </select>
            <Button type='button' size='sm' variant='outline' disabled={current === undefined} onClick={() => onSave(val)}>
                Save
            </Button>
        </div>
    );
};

const SiteNoteSetting = ({ current, onSave }: { current?: string | null; onSave: (v: string) => void }) => {
    const [val, setVal] = useState(current ?? '');
    useEffect(() => setVal(current ?? ''), [current]);
    return (
        <div className='space-y-2'>
            <textarea
                value={val}
                onChange={(e) => setVal(e.target.value)}
                rows={3}
                maxLength={600}
                placeholder='Example: Fleet maintenance on Sunday 02:00 UTC — downloads may queue longer than usual.'
                className='flex w-full rounded-md border border-input bg-transparent px-3 py-2 text-xs shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring'
            />
            <div className='flex items-center justify-between gap-2'>
                <p className='text-[10px] text-muted-foreground'>{val.length}/600</p>
                <Button type='button' size='sm' variant='outline' onClick={() => onSave(val.trim())}>
                    Save note
                </Button>
            </div>
        </div>
    );
};

const TidalRefreshSetting = ({ onSave }: { onSave: (v: string) => void }) => {
    const [val, setVal] = useState('');
    return (
        <div className='flex gap-2'>
            <Input type='password' placeholder='Paste refresh token…' value={val} onChange={(e) => setVal(e.target.value)} className='text-xs' />
            <Button type='button' size='sm' variant='outline' onClick={() => onSave(val)}>
                Save
            </Button>
        </div>
    );
};

const SpotifyConnect = ({ password, onConnected }: { password: string; onConnected?: () => void }) => {
    const [authUrl, setAuthUrl] = useState('');
    const [redirectUrl, setRedirectUrl] = useState('');
    const [status, setStatus] = useState<'idle' | 'loading' | 'done' | 'error'>('idle');
    const [message, setMessage] = useState('');

    const generate = async () => {
        setStatus('loading');
        setMessage('');
        try {
            const res = await fetch('/api/spotify-auth', { headers: { 'x-admin-password': password } });
            const json = await res.json();
            if (!json.success) throw new Error(json.error ?? 'failed');
            setAuthUrl(json.data.url);
            setStatus('idle');
        } catch (e: any) {
            setMessage(e?.message ?? 'failed to generate link');
            setStatus('error');
        }
    };

    const connect = async () => {
        setStatus('loading');
        setMessage('');
        try {
            const res = await fetch('/api/spotify-auth', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-admin-password': password }, body: JSON.stringify({ url: redirectUrl.trim() }) });
            const json = await res.json();
            if (!json.success) throw new Error(json.error ?? 'exchange failed');
            setStatus('done');
            setMessage(`Connected as ${json.data.user ?? 'spotify user'} — real audio enabled`);
            setRedirectUrl('');
            onConnected?.();
        } catch (e: any) {
            setMessage(e?.message ?? 'failed');
            setStatus('error');
        }
    };

    return (
        <div className='space-y-2'>
            <div className='flex gap-2'>
                <Button type='button' variant='outline' size='sm' onClick={generate} disabled={status === 'loading'}>
                    {status === 'loading' && !authUrl ? 'Generating…' : 'Generate login link'}
                </Button>
                {authUrl && (
                    <Button type='button' variant='ghost' size='sm' onClick={() => navigator.clipboard.writeText(authUrl)}>
                        Copy link
                    </Button>
                )}
            </div>
            {authUrl && <Input readOnly value={authUrl} className='text-[10px] h-7' onFocus={(e) => e.target.select()} />}
            {authUrl && (
                <div className='flex gap-2'>
                    <Input
                        placeholder='Paste the 127.0.0.1 redirect URL here'
                        value={redirectUrl}
                        onChange={(e) => setRedirectUrl(e.target.value)}
                        className='text-xs'
                    />
                    <Button type='button' size='sm' onClick={connect} disabled={!redirectUrl.includes('code=') || status === 'loading'}>
                        {status === 'loading' ? 'Connecting…' : 'Connect'}
                    </Button>
                </div>
            )}
            {message && <p className={cn('text-xs', status === 'error' ? 'text-destructive' : 'text-green-500')}>{message}</p>}
        </div>
    );
};


export default AdminPanel;
