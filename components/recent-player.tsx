'use client';

import React, { useEffect, useRef } from 'react';
import type { RecentDownload } from '@/lib/recent-downloads';
import { registerPlayerAudio, updatePlayer } from '@/lib/player-store';

// The MaxTune radio: strictly follows the latest globally downloaded track.
// `/api/radio-stream` chooses the exact finished artifact when it is already
// full-length; for preview artifacts it resolves the same recording through a
// configured playback-capable provider and falls back to the exact artifact if
// no full stream is available. The client only owns autoplay/retry policy.

function newestPlayable(items: RecentDownload[]): RecentDownload | null {
    return items.find((x) => x.artifactKey) ?? null;
}

// Only browser-class mobile devices get visibility pausing. Touch laptops and
// desktop browsers may continue background radio playback as before.
function isMobileBrowser(): boolean {
    if (typeof navigator === 'undefined') return false;
    const ua = navigator.userAgent;
    const uaDataMobile = Boolean((navigator as any).userAgentData?.mobile);
    return uaDataMobile ||
        /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile/i.test(ua) ||
        (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

export default function RecentPlayer() {
    const audioRef = useRef<HTMLAudioElement | null>(null);
    const currentKeyRef = useRef<string>('');
    const unlockedRef = useRef(false);
    const retryRef = useRef(0);

    useEffect(() => {
        const audio = audioRef.current;
        if (!audio) return;
        registerPlayerAudio(audio);
        const pauseOnHidden = isMobileBrowser();
        const canPlayInCurrentVisibility = () => !pauseOnHidden || !document.hidden;
        let pausedForHiddenTab = false;

        const tryPlay = async (): Promise<boolean> => {
            if (!audio.src || !canPlayInCurrentVisibility()) return false;
            try {
                await audio.play();
                unlockedRef.current = true;
                retryRef.current = 0;
                updatePlayer({ playing: true });
                return true;
            } catch {
                updatePlayer({ playing: false });
                return false;
            }
        };

        const loadTrack = (item: RecentDownload) => {
            if (!item.artifactKey || currentKeyRef.current === item.key) return;
            currentKeyRef.current = item.key;
            retryRef.current = 0;
            updatePlayer({ title: item.title, artist: item.artist, playing: false });
            audio.src = `/api/radio-stream?key=${encodeURIComponent(item.key)}`;
            audio.load();
            // First attempt — where autoplay is blocked, the persistent global
            // interaction listeners below retry until the browser unlocks audio.
            void tryPlay();
        };

        let cancelled = false;
        const poll = async () => {
            try {
                const res = await fetch('/api/recent-downloads', { cache: 'no-store' });
                const json = await res.json();
                const items: RecentDownload[] = Array.isArray(json?.data) ? json.data : [];
                if (cancelled) return;
                const latest = newestPlayable(items);
                if (latest) loadTrack(latest);
            } catch {}
        };
        poll();
        const timer = setInterval(poll, 12_000);

        // Browser autoplay policy can only be satisfied by a real user gesture.
        // These listeners intentionally remain installed until playback actually
        // succeeds — making them one-shot caused a permanent dead radio when the
        // first gesture arrived before the stream URL was ready.
        const unlock = () => {
            if (!unlockedRef.current) void tryPlay();
        };
        window.addEventListener('pointerdown', unlock, { capture: true });
        window.addEventListener('keydown', unlock, { capture: true });

        // Mobile browsers must not keep the radio audible after Chrome/the tab
        // is backgrounded. Pause only audio that was actually playing; when the
        // user returns, resume that same playback instead of restarting a track.
        const pauseForHiddenPage = (force = false) => {
            if (!pauseOnHidden || (!force && !document.hidden)) return;
            if (!audio.paused && !audio.ended) {
                pausedForHiddenTab = true;
                audio.pause();
            }
        };
        const resumeAfterHiddenPage = () => {
            if (!pauseOnHidden || document.hidden || !pausedForHiddenTab) return;
            pausedForHiddenTab = false;
            void tryPlay();
        };
        const onVisibilityChange = () => {
            if (!pauseOnHidden) return;
            if (document.hidden) pauseForHiddenPage();
            else resumeAfterHiddenPage();
        };
        const onPageHide = () => pauseForHiddenPage(true);
        // Mobile browsers may restore a frozen tab through the back/forward
        // cache without a reliable visibility transition. pageshow is the
        // resume counterpart for that path.
        const onPageShow = () => resumeAfterHiddenPage();
        document.addEventListener('visibilitychange', onVisibilityChange);
        window.addEventListener('pagehide', onPageHide);
        window.addEventListener('pageshow', onPageShow);

        // Recovery for transient CDN/network stalls and browsers that pause media
        // after a long background period. Playback remains user-volume controlled;
        // this only resumes a radio the browser had already allowed to start. On
        // mobile the tryPlay visibility guard prevents background recovery.
        const recovery = setInterval(() => {
            if (unlockedRef.current && audio.src && audio.paused && !audio.ended && !pausedForHiddenTab) void tryPlay();
        }, 5000);

        const onError = () => {
            if (!currentKeyRef.current || retryRef.current >= 2) return;
            retryRef.current++;
            const key = currentKeyRef.current;
            setTimeout(() => {
                if (cancelled || currentKeyRef.current !== key) return;
                audio.load();
                void tryPlay();
            }, 1200 * retryRef.current);
        };
        audio.addEventListener('error', onError);

        return () => {
            cancelled = true;
            clearInterval(timer);
            clearInterval(recovery);
            audio.removeEventListener('error', onError);
            document.removeEventListener('visibilitychange', onVisibilityChange);
            window.removeEventListener('pagehide', onPageHide);
            window.removeEventListener('pageshow', onPageShow);
            window.removeEventListener('pointerdown', unlock, { capture: true } as any);
            window.removeEventListener('keydown', unlock, { capture: true } as any);
            registerPlayerAudio(null);
        };
    }, []);

    // No visible player chrome anywhere — the radio is invisible. The only
    // user-facing control is the volume control in the header.
    return (
        <audio
            ref={audioRef}
            className='hidden'
            loop
            preload='auto'
            onPlay={() => updatePlayer({ playing: true })}
            onPause={() => updatePlayer({ playing: false })}
        />
    );
}
