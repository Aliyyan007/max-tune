'use client';

import React, { useEffect, useState } from 'react';
import { Button } from './ui/button';
import { HeartHandshakeIcon } from 'lucide-react';
import { usePlatform } from '@/lib/platform-provider';
import { openAccountDonation } from '@/lib/ui-events';
import { cn } from '@/lib/utils';

type PlatformStatus = {
    platform: string;
    label: string;
    state: 'none' | 'free' | 'pro' | 'mixed' | 'unknown' | 'limited' | 'invalid';
    activeAccounts: number;
    premiumAccounts: number;
    freeAccounts: number;
    unknownAccounts: number;
    invalidAccounts: number;
    fullAudioCapable: number;
    fullAudioBlocked: number;
    regions: string[];
    detail: string;
    checkedAt: number;
};

const ORDER = ['qobuz', 'deezer', 'tidal', 'spotify', 'apple', 'amazon'];
const MOBILE_LABELS: Record<string, string> = { apple: 'Apple', amazon: 'Amazon' };
const STATE_META: Record<PlatformStatus['state'], { label: string; dot: string; text: string }> = {
    pro: { label: 'Pro', dot: 'bg-emerald-500', text: 'text-emerald-600 dark:text-emerald-400' },
    free: { label: 'Limited', dot: 'bg-amber-500', text: 'text-amber-600 dark:text-amber-400' },
    mixed: { label: 'Mixed', dot: 'bg-sky-500', text: 'text-sky-600 dark:text-sky-400' },
    unknown: { label: 'Unverified', dot: 'bg-zinc-400', text: 'text-muted-foreground' },
    limited: { label: 'Limited', dot: 'bg-orange-500', text: 'text-orange-600 dark:text-orange-400' },
    invalid: { label: 'Expired', dot: 'bg-red-500', text: 'text-red-600 dark:text-red-400' },
    none: { label: 'Unconfigured', dot: 'bg-muted-foreground/40', text: 'text-muted-foreground' }
};

const ago = (ts?: number) => {
    if (!ts) return '';
    const minutes = Math.max(0, Math.round((Date.now() - ts) / 60000));
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes}m ago`;
    return `${Math.round(minutes / 60)}h ago`;
};

export default function AccountStatusPanel({ expanded }: { expanded: boolean }) {
    const { platform } = usePlatform();
    const [statuses, setStatuses] = useState<Record<string, PlatformStatus>>({});
    const [generatedAt, setGeneratedAt] = useState<number>(0);

    useEffect(() => {
        let cancelled = false;
        let retryTimer: ReturnType<typeof setTimeout> | null = null;
        let retries = 0;
        const load = () =>
            fetch('/api/account-status')
                .then((r) => r.json())
                .then((j) => {
                    if (!cancelled && j?.success) {
                        setStatuses(j.data?.platforms ?? {});
                        const generated = Number(j.data?.generatedAt ?? 0);
                        setGeneratedAt(generated);
                        // First server boot can return instant persisted evidence while
                        // the real hourly provider probes finish in the background.
                        if (!generated && retries < 4) {
                            retries++;
                            retryTimer = setTimeout(load, 6000);
                        }
                    }
                })
                .catch(() => {});
        load();
        const timer = setInterval(load, 5 * 60_000);
        return () => {
            cancelled = true;
            clearInterval(timer);
            if (retryTimer) clearTimeout(retryTimer);
        };
    }, []);

    const selected = statuses[platform];
    const selectedLabel = selected?.label ?? 'this platform';

    return (
        <div className='flex w-full flex-col items-center gap-2 pb-1'>
            {expanded && (
                <div className='flex w-full flex-col items-center gap-1.5 pt-0.5'>
                    <div className='flex max-w-full flex-wrap items-center justify-center gap-x-4 gap-y-1.5 px-1 text-[11px] leading-none'>
                        {ORDER.map((id) => {
                            const status = statuses[id];
                            const meta = STATE_META[status?.state ?? 'none'];
                            const stateLabel = meta.label;
                            return (
                                <span
                                    key={id}
                                    title={status ? `${status.label}: ${status.detail}${status.regions.length ? ` · regions ${status.regions.join(', ')}` : ''}` : 'checking account status'}
                                    aria-label={status ? `${status.label} ${stateLabel}` : `${id} status loading`}
                                    className={cn('inline-flex items-center gap-1.5 whitespace-nowrap text-muted-foreground transition-colors', platform === id && 'text-foreground')}
                                >
                                    <span className={cn('size-1.5 shrink-0 rounded-full', meta.dot)} />
                                    <span className={cn('font-medium', platform === id ? 'text-foreground/90' : 'text-foreground/70')}>
                                        <span className='sm:hidden'>{MOBILE_LABELS[id] ?? status?.label ?? id}</span>
                                        <span className='hidden sm:inline'>{status?.label ?? id}</span>
                                    </span>
                                    <span className={cn('font-medium', meta.text)}>{stateLabel}</span>
                                </span>
                            );
                        })}
                    </div>
                    <p className='text-center text-[10px] leading-4 tracking-wide text-muted-foreground/70'>
                        Account access{generatedAt ? ` · checked ${ago(generatedAt)}` : ' · checking…'}
                    </p>
                </div>
            )}
            <Button
                type='button'
                variant='outline'
                size='sm'
                onClick={() => openAccountDonation({ platform: selectedLabel, context: expanded ? 'main account status panel' : 'persistent main page button' })}
                className='h-8 gap-2 rounded-full border-rose-500/25 bg-rose-500/[0.06] px-3.5 text-xs text-rose-600 shadow-none hover:bg-rose-500/10 hover:text-rose-600 dark:text-rose-400 dark:hover:text-rose-400'
            >
                <HeartHandshakeIcon className='size-3.5' />
                Donate a pro account
            </Button>
        </div>
    );
}
