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

export default function RecentPlayer() {
    const audioRef = useRef<HTMLAudioElement | null>(null);
    const currentKeyRef = useRef<string>('');
    const unlockedRef = useRef(false);
    const retryRef = useRef(0);

    useEffect(() => {
        const audio = audioRef.current;
        if (!audio) return;
        registerPlayerAudio(audio);

        const tryPlay = async (): Promise<boolean> => {
            if (!audio.src) return false;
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

        // Recovery for transient CDN/network stalls and browsers that pause media
        // after a long background period. Playback remains user-volume controlled;
        // this only resumes a radio the browser had already allowed to start.
        const recovery = setInterval(() => {
            if (unlockedRef.current && audio.src && audio.paused && !audio.ended) void tryPlay();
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
