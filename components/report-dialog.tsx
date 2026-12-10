'use client';

import React, { useState } from 'react';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from './ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select';
import { CheckCircle2Icon, Loader2Icon, ShieldAlertIcon, SquarePenIcon } from 'lucide-react';
import { usePlatform } from '@/lib/platform-provider';
import { PLATFORMS } from '@/lib/platforms/types';
import { cn } from '@/lib/utils';

const CATEGORIES = [
    { value: 'bug', label: 'Bug or broken behavior' },
    { value: 'download', label: 'Download problem' },
    { value: 'quality', label: 'Audio quality problem' },
    { value: 'account', label: 'Account or region issue' },
    { value: 'feature', label: 'Feature request' },
    { value: 'other', label: 'Something else' }
];

const textareaClasses =
    'flex min-h-[124px] w-full rounded-md border border-input bg-transparent px-3 py-2 text-sm shadow-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50';

export default function ReportDialog() {
    const { platform } = usePlatform();
    const [open, setOpen] = useState(false);
    const [category, setCategory] = useState('bug');
    const [reportPlatform, setReportPlatform] = useState<string>(platform || 'general');
    const [subject, setSubject] = useState('');
    const [details, setDetails] = useState('');
    const [contact, setContact] = useState('');
    const [website, setWebsite] = useState('');
    const [busy, setBusy] = useState(false);
    const [submitted, setSubmitted] = useState(false);
    const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

    const resetTransient = () => {
        setMessage(null);
        setBusy(false);
        setSubmitted(false);
    };

    const submit = async (event: React.FormEvent) => {
        event.preventDefault();
        if (busy) return;
        setBusy(true);
        setMessage(null);
        try {
            const res = await fetch('/api/reports', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    category,
                    platform: reportPlatform === 'general' ? '' : reportPlatform,
                    subject,
                    details,
                    contact,
                    website,
                    page: window.location.href
                })
            });
            const json = await res.json().catch(() => null);
            if (!res.ok || !json?.success) throw new Error(json?.error ?? 'report submission failed');
            setSubmitted(true);
            setMessage(null);
            setSubject('');
            setDetails('');
        } catch (error: any) {
            setMessage({ ok: false, text: error?.message ?? 'report submission failed' });
        } finally {
            setBusy(false);
        }
    };

    return (
        <Dialog
            open={open}
            onOpenChange={(next) => {
                setOpen(next);
                if (next) {
                    resetTransient();
                    setReportPlatform(platform || 'general');
                }
            }}
        >
            <DialogTrigger asChild>
                <Button variant='outline' className='gap-2'>
                    <SquarePenIcon className='size-4' />
                    Make a report
                </Button>
            </DialogTrigger>
            <DialogContent className='!flex max-h-[88vh] w-[calc(100vw-2rem)] max-w-xl !flex-col !gap-0 overflow-hidden rounded-xl p-0'>
                <div className='border-b bg-muted/25 px-6 py-5'>
                    <DialogHeader>
                        <DialogTitle className='flex items-center gap-2 text-xl'>
                            <ShieldAlertIcon className='size-5 text-primary' />
                            Make a report
                        </DialogTitle>
                        <DialogDescription className='leading-6'>
                            Report a download, quality, account, interface, or reliability problem. Reports are private and appear in the developer&apos;s admin inbox.
                        </DialogDescription>
                    </DialogHeader>
                </div>
                {submitted ? (
                    <div className='flex min-h-0 flex-1 flex-col'>
                        <div className='flex flex-1 flex-col items-center justify-center px-6 py-10 text-center'>
                            <div className='flex size-14 items-center justify-center rounded-full border border-emerald-500/25 bg-emerald-500/10'>
                                <CheckCircle2Icon className='size-7 text-emerald-500' />
                            </div>
                            <h3 className='mt-4 text-xl font-semibold'>Report received</h3>
                            <p className='mt-2 max-w-md text-sm leading-6 text-muted-foreground'>
                                Thank you. Your report is now private in Aliyyan&apos;s admin inbox and will be reviewed with the fleet/download logs.
                            </p>
                            <div className='mt-5 w-full rounded-lg border bg-muted/30 p-3 text-left text-sm'>
                                <p className='flex justify-between gap-4'>
                                    <span className='text-muted-foreground'>Type</span>
                                    <span className='font-medium'>{CATEGORIES.find((item) => item.value === category)?.label ?? 'Report'}</span>
                                </p>
                                <p className='mt-1.5 flex justify-between gap-4'>
                                    <span className='text-muted-foreground'>Platform</span>
                                    <span className='font-medium'>{reportPlatform === 'general' ? 'General' : PLATFORMS.find((item) => item.id === reportPlatform)?.label ?? reportPlatform}</span>
                                </p>
                            </div>
                            <p className='mt-4 max-w-md text-xs leading-5 text-muted-foreground'>
                                If you provided contact details, the developer may ask for follow-up information. Never send passwords, cookies, tokens, or ARLs.
                            </p>
                        </div>
                        <div className='border-t bg-background px-6 py-4'>
                            <div className='flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-end'>
                                <Button type='button' variant='outline' onClick={() => setSubmitted(false)}>
                                    Make another report
                                </Button>
                                <Button type='button' onClick={() => setOpen(false)}>
                                    Done
                                </Button>
                            </div>
                        </div>
                    </div>
                ) : (
                <form onSubmit={submit} className='flex min-h-0 flex-1 flex-col'>
                    <div className='min-h-0 flex-1 space-y-5 overflow-y-auto px-6 py-5'>
                        <div className='grid gap-4 sm:grid-cols-2'>
                            <div className='space-y-2'>
                                <label className='text-sm font-medium'>Report type</label>
                                <Select value={category} onValueChange={setCategory}>
                                    <SelectTrigger>
                                        <SelectValue placeholder='Choose a type' />
                                    </SelectTrigger>
                                    <SelectContent>
                                        {CATEGORIES.map((item) => (
                                            <SelectItem key={item.value} value={item.value}>
                                                {item.label}
                                            </SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                            </div>
                            <div className='space-y-2'>
                                <label className='text-sm font-medium'>Related platform</label>
                                <Select value={reportPlatform} onValueChange={setReportPlatform}>
                                    <SelectTrigger>
                                        <SelectValue placeholder='Choose a platform' />
                                    </SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value='general'>General / not platform-specific</SelectItem>
                                        {PLATFORMS.map((item) => (
                                            <SelectItem key={item.id} value={item.id}>
                                                {item.label}
                                            </SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                            </div>
                        </div>
                        <div className='space-y-2'>
                            <label htmlFor='report-subject' className='text-sm font-medium'>
                                Subject
                            </label>
                            <Input id='report-subject' required maxLength={140} value={subject} onChange={(event) => setSubject(event.target.value)} placeholder='Short summary of the problem' />
                        </div>
                        <div className='space-y-2'>
                            <label htmlFor='report-details' className='text-sm font-medium'>
                                What happened?
                            </label>
                            <textarea
                                id='report-details'
                                required
                                value={details}
                                onChange={(event) => setDetails(event.target.value)}
                                className={textareaClasses}
                                placeholder='Describe the track/album, platform, error message, what you expected, and what happened instead.'
                            />
                            <p className='text-[11px] leading-4 text-muted-foreground'>
                                Do not include passwords, cookies, tokens, ARLs, refresh tokens, or other account secrets.
                            </p>
                        </div>
                        <div className='space-y-2'>
                            <label htmlFor='report-contact' className='text-sm font-medium'>
                                Contact details <span className='font-normal text-muted-foreground'>(optional)</span>
                            </label>
                            <Input id='report-contact' value={contact} onChange={(event) => setContact(event.target.value)} placeholder='Email, Discord, or Telegram if follow-up is needed' />
                        </div>
                        <input
                            type='text'
                            tabIndex={-1}
                            autoComplete='off'
                            aria-hidden='true'
                            className='absolute left-[-9999px] top-[-9999px] h-0 w-0 opacity-0'
                            value={website}
                            onChange={(event) => setWebsite(event.target.value)}
                        />
                        {message && (
                            <p className={cn('rounded-md border px-3 py-2 text-sm', message.ok ? 'border-emerald-500/30 text-emerald-600 dark:text-emerald-400' : 'border-destructive/30 text-destructive')}>
                                {message.text}
                            </p>
                        )}
                    </div>
                    <div className='border-t bg-background px-6 py-4'>
                        <div className='flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-end'>
                            <Button type='button' variant='ghost' onClick={() => setOpen(false)}>
                                Close
                            </Button>
                            <Button type='submit' disabled={busy} className='min-w-36'>
                                {busy && <Loader2Icon className='mr-2 size-4 animate-spin' />}
                                Submit report
                            </Button>
                        </div>
                    </div>
                </form>
                )}
            </DialogContent>
        </Dialog>
    );
}
