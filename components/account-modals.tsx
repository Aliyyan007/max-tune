'use client';

import React, { useEffect, useRef, useState } from 'react';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './ui/dialog';
import { CheckCircle2Icon, HeartHandshakeIcon, Loader2Icon, ShieldCheckIcon, TriangleAlertIcon } from 'lucide-react';
import { Checkbox } from './ui/checkbox';
import { ACCOUNT_DONATION_EVENT, LIMITED_DOWNLOAD_CONFIRM_EVENT, suppressLimitedDownloadWarning, type AccountDonationOpenDetail, type LimitedDownloadConfirmDetail } from '@/lib/ui-events';
import { cn } from '@/lib/utils';

type DonationState = AccountDonationOpenDetail & { open: boolean };

const inputClasses =
    'flex min-h-[92px] w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50';

export default function AccountModals() {
    const [donation, setDonation] = useState<DonationState>({ open: false, platform: '', context: 'main page' });
    const [confirmQueue, setConfirmQueue] = useState<LimitedDownloadConfirmDetail[]>([]);
    const [dontShowAgain, setDontShowAgain] = useState(false);
    const confirm = confirmQueue[0] ?? null;

    useEffect(() => {
        const openDonation = (event: Event) => {
            const detail = ((event as CustomEvent).detail ?? {}) as AccountDonationOpenDetail;
            setDonation({ open: true, platform: detail.platform ?? '', context: detail.context ?? 'main page' });
        };
        const openConfirm = (event: Event) => {
            const detail = (event as CustomEvent).detail as LimitedDownloadConfirmDetail;
            detail.handled = true;
            setConfirmQueue((queue) => [...queue, detail]);
        };
        window.addEventListener(ACCOUNT_DONATION_EVENT, openDonation);
        window.addEventListener(LIMITED_DOWNLOAD_CONFIRM_EVENT, openConfirm);
        return () => {
            window.removeEventListener(ACCOUNT_DONATION_EVENT, openDonation);
            window.removeEventListener(LIMITED_DOWNLOAD_CONFIRM_EVENT, openConfirm);
        };
    }, []);

    useEffect(() => {
        setDontShowAgain(false);
    }, [confirm?.platform, confirm?.title]);

    const settleConfirm = (value: boolean) => {
        if (!confirm) return;
        if (dontShowAgain) suppressLimitedDownloadWarning(confirm.platform);
        setConfirmQueue((queue) => queue.slice(1));
        confirm.resolve(value);
    };

    return (
        <>
            <DonationDialog state={donation} onOpenChange={(open) => setDonation((d) => ({ ...d, open }))} />
            <Dialog open={!!confirm} onOpenChange={(open) => !open && settleConfirm(false)}>
                <DialogContent className='!flex w-[calc(100vw-2rem)] max-w-lg !flex-col !gap-0 overflow-hidden rounded-xl p-0'>
                    <div className='border-b bg-muted/25 px-5 py-4'>
                        <DialogHeader>
                            <DialogTitle className='flex items-center gap-2 text-lg'>
                                <span className='flex size-8 shrink-0 items-center justify-center rounded-full bg-amber-500/10'>
                                    <TriangleAlertIcon className='size-4 text-amber-500' />
                                </span>
                                {confirm?.deezer ? 'No verified pro Deezer account' : `No verified pro ${confirm?.platformLabel ?? 'platform'} account`}
                            </DialogTitle>
                            <DialogDescription className='pt-1 leading-6'>
                                {confirm?.deezer
                                    ? 'Current pool evidence indicates free Deezer access. This download is expected to use the full freemium track only, not premium lossless quality.'
                                    : 'Current pool evidence indicates free or preview-only access. This download may produce only a 30-second authorized preview instead of the complete premium track.'}
                            </DialogDescription>
                        </DialogHeader>
                    </div>
                    <div className='space-y-4 px-5 py-4'>
                        <div className='rounded-lg border bg-muted/30 p-3'>
                            <div className='flex items-center justify-between gap-3'>
                                <p className='min-w-0 truncate text-sm font-medium text-foreground'>{confirm?.title}</p>
                                <span className='shrink-0 rounded-full border border-amber-500/25 bg-amber-500/10 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-amber-600 dark:text-amber-400'>
                                    {confirm?.platformLabel ?? confirm?.platform}
                                </span>
                            </div>
                            <p className='mt-1 text-xs leading-5 text-muted-foreground'>
                                You can continue once, or offer a pro account and the developer will contact you privately before adding anything.
                            </p>
                        </div>
                        <label className='flex cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 transition-colors hover:bg-accent/50'>
                            <Checkbox checked={dontShowAgain} onCheckedChange={(checked) => setDontShowAgain(checked === true)} className='mt-0.5' />
                            <span className='min-w-0 text-sm leading-5'>
                                Don&apos;t show this again for {confirm?.platformLabel ?? confirm?.platform}
                                <span className='block text-xs text-muted-foreground'>This preference is per platform; other free-tier platforms will still ask.</span>
                            </span>
                        </label>
                    </div>
                    <div className='border-t bg-background px-5 py-4'>
                        <div className='flex flex-col-reverse gap-2 sm:flex-row sm:justify-end'>
                            <Button variant='ghost' onClick={() => settleConfirm(false)}>
                                Cancel
                            </Button>
                            <Button
                                variant='outline'
                                onClick={() => {
                                    const platform = confirm?.platformLabel ?? confirm?.platform ?? '';
                                    settleConfirm(false);
                                    window.dispatchEvent(
                                        new CustomEvent(ACCOUNT_DONATION_EVENT, {
                                            detail: { platform, context: `limited ${platform} download warning` } satisfies AccountDonationOpenDetail
                                        })
                                    );
                                }}
                            >
                                Donate a pro account
                            </Button>
                            <Button onClick={() => settleConfirm(true)}>Continue anyway</Button>
                        </div>
                    </div>
                </DialogContent>
            </Dialog>
        </>
    );
}

function DonationDialog({ state, onOpenChange }: { state: DonationState; onOpenChange: (open: boolean) => void }) {
    const [email, setEmail] = useState('');
    const [platform, setPlatform] = useState('');
    const [contact, setContact] = useState('');
    const [website, setWebsite] = useState('');
    const [busy, setBusy] = useState(false);
    const [submitted, setSubmitted] = useState(false);
    const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
    const wasOpen = useRef(false);

    useEffect(() => {
        if (state.open && !wasOpen.current) {
            setPlatform(state.platform ?? '');
            setMessage(null);
            setSubmitted(false);
        }
        wasOpen.current = state.open;
    }, [state.open, state.platform]);

    const submit = async (event: React.FormEvent) => {
        event.preventDefault();
        if (busy) return;
        setBusy(true);
        setMessage(null);
        try {
            const res = await fetch('/api/account-donation', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email, platform, contact, website, context: state.context })
            });
            const json = await res.json().catch(() => null);
            if (!res.ok || !json?.success) throw new Error(json?.error ?? 'submission failed');
            setSubmitted(true);
            setMessage(null);
            setContact('');
        } catch (e: any) {
            setMessage({ ok: false, text: e?.message ?? 'submission failed' });
        } finally {
            setBusy(false);
        }
    };

    return (
        <Dialog open={state.open} onOpenChange={onOpenChange}>
            <DialogContent className='!flex max-h-[88vh] max-w-xl !flex-col !gap-0 overflow-hidden p-0'>
                <div className='border-b bg-muted/25 px-6 py-5'>
                    <DialogHeader>
                        <DialogTitle className='flex items-center gap-2 text-xl'>
                            <HeartHandshakeIcon className='size-5 text-rose-500' />
                            Donate a pro account
                        </DialogTitle>
                        <DialogDescription className='leading-6'>
                            Help keep full-quality downloads available for everyone. Share your contact details only — the developer will contact you privately before any account is added.
                        </DialogDescription>
                    </DialogHeader>
                </div>
                {submitted ? (
                    <div className='flex min-h-0 flex-1 flex-col'>
                        <div className='flex flex-1 flex-col items-center justify-center px-6 py-10 text-center'>
                            <div className='flex size-14 items-center justify-center rounded-full border border-emerald-500/25 bg-emerald-500/10'>
                                <CheckCircle2Icon className='size-7 text-emerald-500' />
                            </div>
                            <h3 className='mt-4 text-xl font-semibold'>Offer received</h3>
                            <p className='mt-2 max-w-md text-sm leading-6 text-muted-foreground'>
                                Thank you for supporting Max Tune. Aliyyan will review the offer and contact you privately before any account is added to the fleet.
                            </p>
                            <div className='mt-5 w-full rounded-lg border bg-muted/30 p-3 text-left text-sm'>
                                <p className='flex justify-between gap-4'>
                                    <span className='text-muted-foreground'>Platform</span>
                                    <span className='truncate font-medium'>{platform}</span>
                                </p>
                                <p className='mt-1.5 flex justify-between gap-4'>
                                    <span className='text-muted-foreground'>Contact email</span>
                                    <span className='truncate font-medium'>{email}</span>
                                </p>
                            </div>
                            <p className='mt-4 max-w-md text-xs leading-5 text-muted-foreground'>
                                No account credentials were submitted through this form. Keep them private until the developer contacts you through your provided details.
                            </p>
                        </div>
                        <div className='border-t bg-background px-6 py-4'>
                            <div className='flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-end'>
                                <Button type='button' variant='outline' onClick={() => setSubmitted(false)}>
                                    Offer another account
                                </Button>
                                <Button type='button' onClick={() => onOpenChange(false)}>
                                    Done
                                </Button>
                            </div>
                        </div>
                    </div>
                ) : (
                <form onSubmit={submit} className='flex min-h-0 flex-1 flex-col'>
                    <div className='min-h-0 flex-1 space-y-5 overflow-y-auto px-6 py-5'>
                        <div className='rounded-lg border border-emerald-500/20 bg-emerald-500/5 p-3 text-xs leading-5 text-muted-foreground'>
                        <div className='mb-1 flex items-center gap-2 font-medium text-emerald-600 dark:text-emerald-400'>
                            <ShieldCheckIcon className='size-4' />
                            Privacy-first offer process
                        </div>
                        Only pro/premium accounts are useful. Never paste credentials here. The developer will contact you privately, explain the exact setup, and use donated access conservatively so the account remains safe and active. It is never shown publicly and can be removed on request.
                    </div>
                    <div className='grid gap-4 sm:grid-cols-2'>
                        <div className='space-y-2'>
                            <label htmlFor='donation-email' className='text-sm font-medium'>
                                Your email
                            </label>
                            <Input id='donation-email' type='email' required value={email} onChange={(e) => setEmail(e.target.value)} placeholder='you@example.com' />
                        </div>
                        <div className='space-y-2'>
                            <label htmlFor='donation-platform' className='text-sm font-medium'>
                                Platform
                            </label>
                            <Input
                                id='donation-platform'
                                required
                                value={platform}
                                onChange={(e) => setPlatform(e.target.value)}
                                placeholder='Apple Music, Amazon Music, Tidal…'
                            />
                        </div>
                    </div>
                    <div className='space-y-2'>
                        <label htmlFor='donation-contact' className='text-sm font-medium'>
                            Contact details
                        </label>
                        <textarea
                            id='donation-contact'
                            required
                            value={contact}
                            onChange={(e) => setContact(e.target.value)}
                            className={inputClasses}
                            placeholder={'Discord username, Telegram, preferred email instructions, timezone, or anything the developer should know before contacting you.'}
                        />
                        <p className='text-[11px] leading-4 text-muted-foreground'>
                            Do not paste passwords, cookies, tokens, ARLs, refresh tokens, or any other account secret here.
                        </p>
                    </div>
                    <input
                        type='text'
                        tabIndex={-1}
                        autoComplete='off'
                        aria-hidden='true'
                        className='absolute left-[-9999px] top-[-9999px] h-0 w-0 opacity-0'
                        value={website}
                        onChange={(e) => setWebsite(e.target.value)}
                    />
                        {message && <p className={cn('rounded-md border px-3 py-2 text-sm', message.ok ? 'border-emerald-500/30 text-emerald-600 dark:text-emerald-400' : 'border-destructive/30 text-destructive')}>{message.text}</p>}
                    </div>
                    <div className='border-t bg-background px-6 py-4'>
                        <div className='flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-end'>
                            <Button type='button' variant='ghost' onClick={() => onOpenChange(false)}>
                                Not now
                            </Button>
                            <Button type='submit' disabled={busy} className='min-w-36'>
                                {busy && <Loader2Icon className='mr-2 size-4 animate-spin' />}
                                Send offer
                            </Button>
                        </div>
                    </div>
                </form>
                )}
            </DialogContent>
        </Dialog>
    );
}
