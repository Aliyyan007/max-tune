'use client';

import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Volume1Icon, Volume2Icon, VolumeXIcon } from 'lucide-react';
import { getPlayerSnapshot, getPlayerServerSnapshot, subscribePlayer, updatePlayer } from '@/lib/player-store';
import { Slider } from '@/components/ui/slider';

// YouTube-style radio volume: desktop reveals the slider while the control is
// hovered/focused; coarse-pointer devices reveal it on tap and auto-hide it
// after a short idle period.
//
// iOS/iPadOS ignore the HTMLAudioElement volume property. There the slider is
// replaced with a small device-volume hint; attempting to render a fake software
// slider would be less honest and feel broken.

const softVolumeAvailable = (() => {
    if (typeof navigator === 'undefined') return true;
    const ua = navigator.userAgent;
    if (/iP(hone|ad|od)/.test(ua)) return false;
    if (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) return false;
    return true;
})();

const finePointerQuery = '(hover: hover) and (pointer: fine)';

export default function PlayerVolume() {
    const snap = useSyncExternalStore(subscribePlayer, getPlayerSnapshot, getPlayerServerSnapshot);
    const [finePointer, setFinePointer] = useState(() => (typeof window === 'undefined' ? true : window.matchMedia(finePointerQuery).matches));
    const [desktopHover, setDesktopHover] = useState(false);
    const [mobileOpen, setMobileOpen] = useState(false);
    const [focusWithin, setFocusWithin] = useState(false);
    const [scrubbing, setScrubbing] = useState(false);
    const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

    const clearHideTimer = useCallback(() => {
        if (hideTimer.current) clearTimeout(hideTimer.current);
        hideTimer.current = null;
    }, []);

    const scheduleMobileHide = useCallback(() => {
        if (finePointer) return;
        clearHideTimer();
        hideTimer.current = setTimeout(() => setMobileOpen(false), 3000);
    }, [clearHideTimer, finePointer]);

    useEffect(() => {
        const media = window.matchMedia(finePointerQuery);
        const update = () => setFinePointer(media.matches);
        update();
        media.addEventListener('change', update);
        return () => media.removeEventListener('change', update);
    }, []);

    useEffect(() => {
        if (finePointer) {
            clearHideTimer();
            setMobileOpen(false);
        }
    }, [clearHideTimer, finePointer]);

    // Keyboard-modality tracking: Chrome applies :focus-visible to tabindex
    // thumbs even on mouse clicks, so it cannot distinguish keyboard users.
    // Focus may only pin the slider open when the user is actually navigating
    // by keyboard — mouse interaction must never keep it stuck open.
    const keyboardNav = useRef(false);
    useEffect(() => {
        const key = (e: KeyboardEvent) => {
            if (e.key === 'Tab' || e.key.startsWith('Arrow')) keyboardNav.current = true;
        };
        const ptr = () => {
            keyboardNav.current = false;
        };
        window.addEventListener('keydown', key, true);
        window.addEventListener('pointerdown', ptr, true);
        return () => {
            window.removeEventListener('keydown', key, true);
            window.removeEventListener('pointerdown', ptr, true);
        };
    }, []);

    useEffect(() => clearHideTimer, [clearHideTimer]);

    const beginScrub = () => {
        clearHideTimer();
        setScrubbing(true);
        const finish = () => {
            setScrubbing(false);
            scheduleMobileHide();
            window.removeEventListener('pointerup', finish);
            window.removeEventListener('pointercancel', finish);
        };
        window.addEventListener('pointerup', finish);
        window.addEventListener('pointercancel', finish);
    };

    const pct = snap.muted ? 0 : Math.round(snap.volume * 100);
    const Icon = snap.muted || snap.volume === 0 ? VolumeXIcon : snap.volume < 0.5 ? Volume1Icon : Volume2Icon;
    const open = finePointer ? desktopHover || focusWithin || scrubbing : mobileOpen || scrubbing;

    const toggleMute = () => {
        if (snap.muted || snap.volume === 0) {
            updatePlayer({ muted: false, volume: snap.volume > 0 ? snap.volume : 0.5 });
        } else {
            updatePlayer({ muted: true });
        }
        if (!finePointer) {
            if (mobileOpen) {
                clearHideTimer();
                setMobileOpen(false);
            } else {
                setMobileOpen(true);
                scheduleMobileHide();
            }
        }
    };

    return (
        <div
            className='flex h-9 items-center'
            title='Radio volume — always plays the latest download'
            onMouseEnter={() => {
                if (finePointer) setDesktopHover(true);
            }}
            onMouseLeave={() => {
                if (finePointer) setDesktopHover(false);
            }}
            onFocusCapture={() => {
                if (keyboardNav.current) setFocusWithin(true);
            }}
            onBlurCapture={(e) => {
                const next = e.relatedTarget;
                if (!(next instanceof Node) || !e.currentTarget.contains(next)) setFocusWithin(false);
            }}
        >
            <button
                type='button'
                onClick={toggleMute}
                className='flex size-8 shrink-0 items-center justify-center rounded-full text-white/85 drop-shadow-[0_1px_2px_rgba(0,0,0,0.8)] transition-colors hover:bg-white/10 hover:text-white'
                aria-label={snap.muted || snap.volume === 0 ? 'Unmute radio' : 'Mute radio'}
                aria-expanded={open}
            >
                <Icon className='size-5' />
            </button>

            {softVolumeAvailable ? (
                open ? (
                    <div className='flex w-20 animate-in items-center overflow-hidden py-2 pr-2 duration-150 fade-in slide-in-from-left-1'>
                        <Slider
                            value={[pct]}
                            max={100}
                            step={1}
                            onValueChange={(values) => {
                                const v = Math.max(0, Math.min(100, values[0] ?? 0));
                                updatePlayer({ volume: v / 100, muted: v === 0 });
                                scheduleMobileHide();
                            }}
                            onPointerDown={beginScrub}
                            className='w-full cursor-pointer'
                            trackClassName='h-[3px] bg-white/25 drop-shadow-[0_1px_1px_rgba(0,0,0,0.6)]'
                            rangeClassName='bg-white'
                            thumbClassName='h-3 w-3 border-0 bg-white shadow-[0_1px_4px_rgba(0,0,0,0.7)] transition-transform hover:scale-125 focus-visible:ring-2 focus-visible:ring-white/70 focus-visible:ring-offset-0'
                            aria-label='Radio volume'
                        />
                    </div>
                ) : null
            ) : (
                <span className='pr-2 text-[10px] font-medium text-white/60'>Device volume</span>
            )}
        </div>
    );
}
