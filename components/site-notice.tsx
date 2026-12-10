'use client';

import React, { useEffect, useState } from 'react';
import { MegaphoneIcon } from 'lucide-react';

export default function SiteNotice() {
    const [note, setNote] = useState('');

    useEffect(() => {
        let cancelled = false;
        const load = () =>
            fetch('/api/site-config', { cache: 'no-store' })
                .then((r) => r.json())
                .then((j) => {
                    if (!cancelled) setNote(String(j?.data?.siteNote ?? '').trim());
                })
                .catch(() => {});
        load();
        const timer = setInterval(load, 60_000);
        return () => {
            cancelled = true;
            clearInterval(timer);
        };
    }, []);

    if (!note) return null;
    return (
        <div className='mx-auto flex w-full max-w-2xl items-start gap-3 rounded-2xl border bg-background/75 px-4 py-3 text-left shadow-sm backdrop-blur-md'>
            <span className='mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary'>
                <MegaphoneIcon className='size-3.5' />
            </span>
            <div className='min-w-0'>
                <p className='text-[11px] font-semibold uppercase tracking-[0.14em] text-muted-foreground'>Developer note</p>
                <p className='mt-0.5 whitespace-pre-line text-sm leading-5 text-foreground/90'>{note}</p>
            </div>
        </div>
    );
}
