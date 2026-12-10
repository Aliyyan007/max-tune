'use client';

// Tiny external store shared by the hidden radio engine (recent-player) and
// the header volume control. The audio element has exactly one owner — the
// player — everything else talks through this store.

export type PlayerSnapshot = {
    volume: number; // 0..1
    muted: boolean;
    playing: boolean;
    title?: string;
    artist?: string;
};

function initialPlayerState(): PlayerSnapshot {
    if (typeof window === 'undefined') return { volume: 1, muted: false, playing: false };
    try {
        const rawVolume = window.localStorage.getItem('maxtune:radio-volume');
        const volume = rawVolume == null ? NaN : Number(rawVolume);
        const muted = window.localStorage.getItem('maxtune:radio-muted') === '1';
        return {
            volume: Number.isFinite(volume) && volume >= 0 && volume <= 1 ? volume : 1,
            muted,
            playing: false
        };
    } catch {
        return { volume: 1, muted: false, playing: false };
    }
}

let state: PlayerSnapshot = initialPlayerState();
const listeners = new Set<() => void>();
let audioEl: HTMLAudioElement | null = null;

export function subscribePlayer(fn: () => void): () => void {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

export function getPlayerSnapshot(): PlayerSnapshot {
    return state;
}

const serverSnapshot: PlayerSnapshot = { volume: 1, muted: false, playing: false };
export function getPlayerServerSnapshot(): PlayerSnapshot {
    return serverSnapshot;
}

export function updatePlayer(patch: Partial<PlayerSnapshot>): void {
    state = { ...state, ...patch };
    try {
        if (typeof window !== 'undefined') {
            if (patch.volume !== undefined) window.localStorage.setItem('maxtune:radio-volume', String(patch.volume));
            if (patch.muted !== undefined) window.localStorage.setItem('maxtune:radio-muted', patch.muted ? '1' : '0');
        }
    } catch {}
    if (audioEl) {
        if (patch.volume !== undefined) audioEl.volume = patch.volume;
        if (patch.muted !== undefined) audioEl.muted = patch.muted;
    }
    listeners.forEach((fn) => fn());
}

export function registerPlayerAudio(el: HTMLAudioElement | null): void {
    audioEl = el;
    if (el) {
        el.volume = state.volume;
        el.muted = state.muted;
    }
}
