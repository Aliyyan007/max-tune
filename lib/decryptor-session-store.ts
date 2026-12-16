// Encrypted Apple-decryptor session blobs in R2.
//
// The standalone decryptor services hold no R2 credentials — they push/pull
// their AES-GCM-encrypted session snapshots through the authenticated
// /api/fleet relay, and this module is the storage end of that relay. Objects
// live under decryptor-session/ — deliberately OUTSIDE the t/v3/ artifact
// namespace and never registered in cache:index, so the download-cache LRU
// can neither evict nor account them. A wiped/redeployed decryptor restores
// its Apple session from here instead of needing a fresh interactive login.
import crypto from 'crypto';
import { signedRequest, cacheEnabled } from './download-cache';

const PREFIX = 'decryptor-session';
const MAX_BLOB_BYTES = 8 * 1024 * 1024;

export const sessionStoreEnabled = cacheEnabled;

export function validInstanceName(raw: unknown): string | null {
    const v = String(raw ?? '').trim().toLowerCase();
    return /^[a-z0-9][a-z0-9-]{0,60}$/.test(v) ? v : null;
}

function keyFor(instance: string): string {
    return `${PREFIX}/${instance}.bin`;
}

export async function sessionBlobPut(instance: string, blob: Buffer): Promise<{ size: number }> {
    if (!cacheEnabled()) throw new Error('r2 is not configured on the main service');
    if (!blob.length) throw new Error('empty session blob refused');
    if (blob.length > MAX_BLOB_BYTES) throw new Error('session blob too large');
    const payloadHash = crypto.createHash('sha256').update(blob).digest('hex');
    const { url, headers } = signedRequest({
        method: 'PUT',
        key: keyFor(instance),
        headers: { 'content-type': 'application/octet-stream', 'content-length': String(blob.length) },
        payloadHash
    });
    const r = await fetch(url, { method: 'PUT', headers, body: new Uint8Array(blob) });
    if (!r.ok) throw new Error(`r2 put ${r.status}: ${(await r.text()).slice(0, 160)}`);
    return { size: blob.length };
}

export async function sessionBlobGet(instance: string): Promise<Buffer | null> {
    if (!cacheEnabled()) throw new Error('r2 is not configured on the main service');
    const { url, headers } = signedRequest({ method: 'GET', key: keyFor(instance) });
    const r = await fetch(url, { headers }).catch(() => null);
    if (!r) throw new Error('r2 unreachable');
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`r2 get ${r.status}`);
    return Buffer.from(await r.arrayBuffer());
}
