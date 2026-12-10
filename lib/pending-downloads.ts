'use client';

// localStorage-backed registry of in-flight server-side download jobs.
//
// Queue-mode jobs live entirely in Redis — a tab refresh never interrupts the
// worker. What a refresh loses is only the browser's knowledge of WHICH jobs it
// started, so the progress bar and the artifact handoff never reconnect. This
// registry is the bridge: job ids are recorded when the download is submitted
// and cleared when the browser download manager takes ownership of the file
// (navigations survive refreshes on their own), when the job fails, or when the
// user cancels.
//
// Entries expire with the server-side job TTL (24h). Delivery claims are short
// cross-tab locks so two open tabs — or a reload racing the original tab — do
// not hand the same file to the browser twice.

export type PendingDownload = {
    jobId: string;
    kind: 'track' | 'zip';
    source: string;
    filename: string;
    title: string;
    createdAt: number;
};

const KEY = 'maxtune:pending-downloads';
const LOCK_PREFIX = 'maxtune:dl-claim:';
const JOB_TTL_MS = 24 * 3600 * 1000;
const CLAIM_TTL_MS = 3 * 60 * 1000;

function read(): PendingDownload[] {
    if (typeof window === 'undefined') return [];
    try {
        const raw = window.localStorage.getItem(KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return parsed.filter((p) => p && typeof p.jobId === 'string' && typeof p.filename === 'string');
    } catch {
        return [];
    }
}

function write(list: PendingDownload[]) {
    try {
        window.localStorage.setItem(KEY, JSON.stringify(list.slice(-50)));
    } catch {}
}

export function listPendingDownloads(): PendingDownload[] {
    const now = Date.now();
    const all = read();
    const fresh = all.filter((p) => now - Number(p.createdAt ?? 0) < JOB_TTL_MS);
    if (fresh.length !== all.length) write(fresh);
    return fresh;
}

export function addPendingDownload(entry: Omit<PendingDownload, 'createdAt'>) {
    const list = read().filter((p) => p.jobId !== entry.jobId);
    list.push({ ...entry, createdAt: Date.now() });
    write(list);
}

export function removePendingDownload(jobId: string) {
    write(read().filter((p) => p.jobId !== jobId));
    try {
        window.localStorage.removeItem(LOCK_PREFIX + jobId);
    } catch {}
}

// Cross-tab delivery lock. Returns true when this tab wins the right to hand
// the artifact to the browser. The lock self-expires so a crashed tab cannot
// suppress delivery forever. Perfect mutual exclusion is impossible without a
// shared worker, but the write-then-verify pattern narrows the race to a
// sub-millisecond window — and the realistic multi-tab case (one tab reloaded,
// the other idle) is fully covered.
const TAB_ID = typeof window !== 'undefined' ? Math.random().toString(16).slice(2) + Date.now().toString(16) : 'server';

export function claimDelivery(jobId: string): boolean {
    try {
        const key = LOCK_PREFIX + jobId;
        const now = Date.now();
        const raw = window.localStorage.getItem(key);
        if (raw) {
            const at = Number(raw.split(':').pop());
            if (Number.isFinite(at) && now - at < CLAIM_TTL_MS) return false;
        }
        const mine = `${TAB_ID}:${now}`;
        window.localStorage.setItem(key, mine);
        return window.localStorage.getItem(key) === mine;
    } catch {
        return true;
    }
}
