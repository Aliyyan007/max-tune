'use client';
import { useEffect, useRef } from 'react';
import { listPendingDownloads } from '@/lib/pending-downloads';
import { pushDeviceId } from '@/lib/push-device';

// Push subscription manager. Keeps this browser registered for download-ready
// notifications so completed artifacts can find the user even when every tab
// is closed. Honest model: the push is a doorbell — tapping it reopens the app
// and the normal in-page flow delivers the file. Browsers do not allow silent
// background file writes, by design.
//
// Permission is requested lazily and only in a user-gesture context (the
// download click) — never on page load, which browsers and users both hate.
export default function PushManager() {
    const postedRef = useRef<string>('');

    useEffect(() => {
        if (typeof window === 'undefined') return;
        if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;

        let stopped = false;

        const urlBase64ToUint8Array = (base64String: string) => {
            const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
            const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
            const rawData = window.atob(base64);
            const outputArray = new Uint8Array(rawData.length);
            for (let i = 0; i < rawData.length; ++i) outputArray[i] = rawData.charCodeAt(i);
            return outputArray;
        };

        const sync = async () => {
            try {
                if (Notification.permission !== 'granted') return;
                const cfg = await fetch('/api/push-subscribe', { cache: 'no-store' }).then((r) => r.json()).catch(() => null);
                if (!cfg?.enabled || !cfg?.publicKey) return;
                const reg = await navigator.serviceWorker.register('/sw.js');
                const sub = (await reg.pushManager.getSubscription()) ??
                    (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(cfg.publicKey) }));
                const jobIds = listPendingDownloads().map((p: { jobId: string }) => p.jobId);
                const device = pushDeviceId();
                // Re-post only when the subscription/routing tuple changes. The
                // random device id is the primary privacy boundary; job ids are
                // retained only for compatibility with pre-device subscriptions.
                const fingerprint = `${sub.endpoint}:${device}:${jobIds.join(',')}`;
                if (fingerprint === postedRef.current) return;
                const res = await fetch('/api/push-subscribe', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ endpoint: sub.endpoint, keys: sub.toJSON().keys, jobs: jobIds, device })
                });
                if (res.ok) postedRef.current = fingerprint;
            } catch {}
        };

        // Expose the permission ask for the download-click gesture. Called from
        // createDownloadJob — a real user gesture, so the browser allows it.
        (window as any).__maxtuneAskPush = async () => {
            try {
                if (!('Notification' in window)) return;
                if (Notification.permission === 'default') await Notification.requestPermission();
                await sync();
            } catch {}
        };

        sync();
        const iv = setInterval(() => {
            if (!stopped) sync();
        }, 25_000);
        return () => {
            stopped = true;
            clearInterval(iv);
        };
    }, []);

    return null;
}
