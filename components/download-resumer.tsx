'use client';

// Cross-refresh download recovery. Queue-mode jobs live server-side in Redis —
// the worker keeps producing whether or not any browser is watching. This
// component runs once per page load, finds jobs this browser started but never
// took delivery of, validates they still exist, and re-enters them into the
// same status-bar queue a fresh download would use. Progress, queue positions,
// the live fast lane and the final browser handoff all reconnect transparently.
//
// Delivery itself is deduplicated cross-tab inside produceAndDeliver via
// claimDelivery — two open tabs can both resume watching harmlessly, but only
// one hands the file to the browser.

import { useEffect, useRef } from 'react';
import axios, { AxiosError } from 'axios';
import { Disc3Icon, DiscAlbumIcon } from 'lucide-react';
import { useStatusBar } from '@/lib/status-bar/context';
import { useToast } from '@/hooks/use-toast';
import { createJob } from '@/lib/status-bar/jobs';
import { listPendingDownloads, removePendingDownload } from '@/lib/pending-downloads';
import { resumePendingDownload } from '@/lib/download-job';

export default function DownloadResumer() {
    const { setStatusBar } = useStatusBar();
    const { toast } = useToast();
    const ran = useRef(false);

    useEffect(() => {
        if (ran.current) return;
        ran.current = true;
        const pendings = listPendingDownloads();
        if (!pendings.length) return;

        void (async () => {
            let resumed = 0;
            for (const pending of pendings) {
                try {
                    const res = await axios.get('/api/job-status', { params: { id: pending.jobId }, timeout: 8000 });
                    const data = res.data?.data;
                    if (!data) {
                        removePendingDownload(pending.jobId);
                        continue;
                    }
                    if (data.stage === 'error') {
                        removePendingDownload(pending.jobId);
                        toast({
                            title: 'Download failed while away',
                            description: `${pending.title} — ${data.error ?? 'the server-side job failed'}`
                        });
                        continue;
                    }
                } catch (e) {
                    if (e instanceof AxiosError && e.response?.status === 404) {
                        // Server-side job expired (24h TTL) — nothing to resume.
                        removePendingDownload(pending.jobId);
                    }
                    // Network/5xx: keep the entry — the next load retries.
                    continue;
                }

                resumed++;
                void createJob(setStatusBar, pending.title, pending.kind === 'zip' ? DiscAlbumIcon : Disc3Icon, async () => {
                    await resumePendingDownload(pending, setStatusBar, toast);
                });
            }
            if (resumed) {
                toast({
                    title: resumed === 1 ? 'Download resumed' : `${resumed} downloads resumed`,
                    description: 'Your page was reloaded, but the server kept working — reconnecting to the progress now.'
                });
            }
        })();
            }, []);

    return null;
}
