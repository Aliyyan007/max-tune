'use client';

export type RecentDownload = {
    key: string;
    source: string;
    trackId: string;
    title: string;
    artist: string;
    album?: string;
    artUrl?: string;
    ext?: string;
    duration?: number;
    size?: number;
    isPreview?: boolean;
    downloadedAt: number;
    artifactKey?: string;
};

const EVENT_NAME = 'recent-downloads-changed';

// The recent-downloads list is global now — stored server-side and shared by
// every visitor. Recording happens server-side at the artifact handoff; the
// client only reads. This event is still dispatched locally so the section
// refreshes instantly after your own download instead of waiting for a poll.
export async function fetchRecentDownloads(): Promise<RecentDownload[]> {
    try {
        const res = await fetch('/api/recent-downloads', { cache: 'no-store' });
        const json = await res.json();
        return Array.isArray(json?.data) ? json.data : [];
    } catch {
        return [];
    }
}

export function notifyRecentDownloadsChanged(): void {
    if (typeof window === 'undefined') return;
    window.dispatchEvent(new CustomEvent(EVENT_NAME));
}

export function recentDownloadsEventName() {
    return EVENT_NAME;
}
