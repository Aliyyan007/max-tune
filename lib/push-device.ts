'use client';

// Random per-browser push identity. This is intentionally not an account id and
// never leaves the browser except as a notification-routing key. It prevents a
// download started on one device from ringing every other subscribed device.
const KEY = 'maxtune:push-device-id';
const DEVICE_RE = /^[a-f0-9]{32}$/;
let memoryFallback = '';

function randomDeviceId(): string {
    try {
        const bytes = new Uint8Array(16);
        window.crypto.getRandomValues(bytes);
        return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
    } catch {
        return `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`.replace(/[^a-f0-9]/g, '').slice(0, 32).padEnd(32, '0');
    }
}

export function pushDeviceId(): string {
    if (typeof window === 'undefined') return '';
    try {
        const existing = window.localStorage.getItem(KEY) ?? '';
        if (DEVICE_RE.test(existing)) return existing;
        const created = randomDeviceId();
        window.localStorage.setItem(KEY, created);
        return created;
    } catch {
        // Privacy-first fallback for browsing modes where localStorage is
        // blocked: the id lives only for this page session, never globally.
        if (!memoryFallback) memoryFallback = randomDeviceId();
        return memoryFallback;
    }
}
