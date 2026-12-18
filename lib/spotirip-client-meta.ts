// SpotiRip client-identity override.
//
// The SpotiRip binary embeds its PlayPlay client metadata (client_version,
// app_version, playplay_version, token) via go:embed as a literal JSON blob.
// Spotify burns these (version, token) pairs in waves — upstream ships a new
// pair per release, but a fresh pair can also arrive faster through community
// sources. To adopt one without rebuilding or redeploying code, an operator
// drops data/playplay-client.json (or sets SPOTIRIP_CLIENT_JSON at provision
// time, which writes the same file) and the lane patches the embedded blob in
// place before the next invocation.
//
// The patch is length-preserving: protobuf-free JSON whitespace is legal, so
// the replacement is padded to the embedded blob's exact byte size. A desired
// blob longer than the embedded one cannot be applied and fails loudly.

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

export interface SpotiripClientMeta {
    client_version: string;
    app_version: string;
    playplay_version: number;
    token: string;
}

const OVERRIDE_NAME = 'playplay-client.json';
const APPLIED_NAME = 'playplay-client-applied.json';

export function spotiripOverridePath(root: string): string {
    return path.join(root, 'data', OVERRIDE_NAME);
}

export function readSpotiripOverride(root: string): SpotiripClientMeta | null {
    try {
        const raw = fs.readFileSync(spotiripOverridePath(root), 'utf8');
        const meta = normalizeClientMeta(JSON.parse(raw));
        return meta;
    } catch {
        return null;
    }
}

export function writeSpotiripOverride(root: string, meta: SpotiripClientMeta): void {
    const p = spotiripOverridePath(root);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(normalizeClientMeta(meta), null, 2) + '\n');
    try {
        fs.rmSync(path.join(root, 'data', APPLIED_NAME), { force: true });
    } catch {}
}

export function normalizeClientMeta(v: unknown): SpotiripClientMeta {
    const o = v as Record<string, unknown>;
    const meta: SpotiripClientMeta = {
        client_version: String(o.client_version ?? ''),
        app_version: String(o.app_version ?? ''),
        playplay_version: Number(o.playplay_version),
        token: String(o.token ?? '').toLowerCase(),
    };
    if (!/^\d+\.\d+\.\d+(\.\d+)?/.test(meta.client_version)) throw new Error('client_version must look like 1.3.8.620');
    if (!/^\d+$/.test(meta.app_version)) throw new Error('app_version must be numeric like 130800620');
    if (!Number.isInteger(meta.playplay_version) || meta.playplay_version < 0) throw new Error('playplay_version must be a small integer');
    if (!/^[0-9a-f]{32}$/.test(meta.token)) throw new Error('token must be 32 lowercase hex chars (16 bytes)');
    return meta;
}

// Serialize in the exact embedded-blob style (2-space indent, LF, brace order)
// then pad to the target length with legal JSON whitespace before the final
// closing brace.
function renderClientJson(meta: SpotiripClientMeta, targetLen: number): Buffer {
    const body =
        '{\n' +
        `  "client_version": "${meta.client_version}",\n` +
        `  "app_version": "${meta.app_version}",\n` +
        `  "playplay_version": ${meta.playplay_version},\n` +
        `  "token": "${meta.token}"\n` +
        '}';
    const pad = targetLen - body.length;
    if (pad < 0) {
        throw new Error(`override is ${-pad} bytes too long for the embedded client.json slot — cannot apply`);
    }
    // Expand whitespace before the closing '}' — still valid JSON.
    return Buffer.from(body.slice(0, -1) + ' '.repeat(pad) + '}', 'latin1');
}

// Locate the embedded client.json blob: scan for "client_version", back up to
// the enclosing '{', then brace-match to its '}'. The blob is flat (no nested
// objects, no braces inside string values) so naive counting is safe.
export function findEmbeddedClientJson(buf: Buffer): { start: number; end: number } | null {
    const needle = Buffer.from('"client_version"', 'latin1');
    const idx = buf.indexOf(needle);
    if (idx < 0) return null;
    let start = -1;
    for (let i = idx - 1; i >= Math.max(0, idx - 64); i--) {
        if (buf[i] === 0x7b /* { */) {
            start = i;
            break;
        }
        if (buf[i] === 0x22 /* " */ || buf[i] > 0x7e) break;
    }
    if (start < 0) return null;
    let depth = 0;
    for (let i = start; i < Math.min(buf.length, start + 4096); i++) {
        const c = buf[i];
        if (c === 0x7b) depth++;
        else if (c === 0x7d) {
            depth--;
            if (depth === 0) {
                // require a '}' on the last line + nothing weird after
                return { start, end: i };
            }
        }
    }
    return null;
}

export function embeddedClientMeta(buf: Buffer): SpotiripClientMeta | null {
    const span = findEmbeddedClientJson(buf);
    if (!span) return null;
    try {
        return normalizeClientMeta(JSON.parse(buf.subarray(span.start, span.end + 1).toString('latin1')));
    } catch {
        return null;
    }
}

// Apply the override to the binary at binPath if it differs from what's
// embedded. Returns 'applied' | 'unchanged' | 'absent' (no override file).
// Throws on malformed override or an oversized replacement so operators see
// the failure instead of silently running the burned pair.
export function applySpotiripClientOverride(root: string, binPath: string): 'applied' | 'unchanged' | 'absent' {
    const meta = readSpotiripOverride(root);
    if (!meta) return 'absent';

    const st = fs.statSync(binPath);
    const appliedPath = path.join(root, 'data', APPLIED_NAME);
    const metaHash = crypto.createHash('sha256').update(JSON.stringify(meta)).digest('hex');
    try {
        const applied = JSON.parse(fs.readFileSync(appliedPath, 'utf8')) as { metaHash?: string; size?: number; mtimeMs?: number };
        if (applied.metaHash === metaHash && applied.size === st.size && applied.mtimeMs === st.mtimeMs) {
            return 'unchanged';
        }
    } catch {}

    const buf = fs.readFileSync(binPath);
    const span = findEmbeddedClientJson(buf);
    if (!span) throw new Error('embedded client.json not found in the SpotiRip binary — override impossible');

    const current = buf.subarray(span.start, span.end + 1).toString('latin1');
    const currentMeta = normalizeClientMeta(JSON.parse(current));
    if (JSON.stringify(currentMeta) === JSON.stringify(meta)) {
        fs.writeFileSync(appliedPath, JSON.stringify({ metaHash, size: st.size, mtimeMs: st.mtimeMs }));
        return 'unchanged';
    }

    const replacement = renderClientJson(meta, span.end + 1 - span.start);
    // Write via a temp file + rename where possible; on Windows the binary may
    // be held briefly after a prior exec, so retry a few times.
    const tmpPath = `${binPath}.ppatch`;
    replacement.copy(buf, span.start);
    fs.writeFileSync(tmpPath, buf);
    const deadline = Date.now() + 15000;
    for (;;) {
        try {
            fs.renameSync(tmpPath, binPath);
            break;
        } catch (e) {
            if (Date.now() > deadline) throw e;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
        }
    }
    fs.writeFileSync(appliedPath, JSON.stringify({ metaHash, size: st.size, mtimeMs: fs.statSync(binPath).mtimeMs }));
    return 'applied';
}
