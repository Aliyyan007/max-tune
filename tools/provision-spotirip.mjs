#!/usr/bin/env node
// Provision the SpotiRip (PlayPlay) binary into bin/.
//
// Spotify migrates accounts off the legacy librespot audio-key protocol onto
// PlayPlay licenses; mcbabel/SpotiRip-Lossless is currently the only working
// open-source implementation of that flow. The release binary is downloaded
// at build time (never committed — the embedded cipher resources carry
// redistribution/legal exposure, and bin/ is gitignored anyway) and pinned by
// sha256 so a replaced or truncated artifact cannot become executable worker
// code silently.
//
// Usage: node tools/provision-spotirip.mjs
// Env:   SPOTIRIP_VERSION=v2026.12.9.1   override the pinned release tag
//        SPOTIRIP_SKIP=1                 no-op (build environments without it)

import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = process.env.SPOTIRIP_VERSION || 'v2026.12.9.1';
const BASE = `https://github.com/mcbabel/SpotiRip-Lossless/releases/download/${VERSION}`;

// sha256 of the release tarballs, verified against the published .sha256
// assets when first pinned. Update together with SPOTIRIP_VERSION.
const PINNED = {
    'linux-x64': {
        asset: 'spotirip-lossless-linux-amd64.tar.gz',
        sha256: 'd17c84e54c5d67da3298392aa384832ea592ee816b186598e595f660a31efc12',
        binary: 'spotirip-lossless',
        inner: 'spotirip-lossless-linux-amd64'
    },
    'win32-x64': {
        asset: 'spotirip-lossless-windows-amd64.tar.gz',
        sha256: '21340ab6e1cf34b0c4122e9e7e39890027a3ac799c4f305986fcb30e8d6617af',
        binary: 'spotirip-lossless.exe',
        inner: 'spotirip-lossless-windows-amd64'
    }
};

function log(msg) {
    console.log(`[provision:spotirip] ${msg}`);
}

async function download(url, dest) {
    const res = await fetch(url, { redirect: 'follow' });
    if (!res.ok) throw new Error(`download failed: HTTP ${res.status} for ${url}`);
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(dest, buf);
    return buf;
}

function sha256(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
}

function findTar() {
    // Windows 10+ ships bsdtar as C:\Windows\System32\tar.exe; alpine busybox
    // and every linux distro ship tar. Both handle -xzf.
    for (const candidate of process.platform === 'win32'
        ? [path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'), 'tar']
        : ['tar']) {
        try {
            execFileSync(candidate, ['--version'], { stdio: 'pipe' });
            return candidate;
        } catch {}
    }
    throw new Error('no tar executable found — cannot extract the release archive');
}

async function main() {
    if (process.env.SPOTIRIP_SKIP === '1') {
        log('SPOTIRIP_SKIP=1 — skipping');
        return;
    }
    const key = `${process.platform}-${process.arch}`;
    const spec = PINNED[key];
    if (!spec) {
        log(`no prebuilt SpotiRip release for ${key} — the PlayPlay lane will be unavailable (linux/windows x64 only)`);
        return;
    }
    const binDir = path.join(ROOT, 'bin');
    const target = path.join(binDir, spec.binary);
    if (fs.existsSync(target) && process.env.SPOTIRIP_FORCE !== '1') {
        log(`${spec.binary} already present — skipping (SPOTIRIP_FORCE=1 to refresh)`);
        return;
    }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spotirip-prov-'));
    try {
        const tgz = path.join(tmp, spec.asset);
        log(`fetching ${spec.asset} @ ${VERSION}`);
        const buf = await download(`${BASE}/${spec.asset}`, tgz);
        const digest = sha256(buf);
        if (digest !== spec.sha256) {
            throw new Error(`sha256 mismatch: got ${digest}, want ${spec.sha256} — refusing to install an unverified binary`);
        }
        log('checksum verified');

        const tar = findTar();
        execFileSync(tar, ['-xzf', tgz, '-C', tmp], { stdio: 'pipe' });
        const extracted = path.join(tmp, spec.inner, spec.binary);
        if (!fs.existsSync(extracted)) throw new Error(`archive did not contain ${spec.inner}/${spec.binary}`);

        fs.mkdirSync(binDir, { recursive: true });
        fs.copyFileSync(extracted, target);
        if (process.platform !== 'win32') fs.chmodSync(target, 0o755);

        // Attribution: the release is CC BY-NC-SA 4.0 — keep its license
        // notices next to the binary whenever it is deployed.
        const noticesDir = path.join(binDir, 'spotirip-notices');
        fs.mkdirSync(noticesDir, { recursive: true });
        for (const doc of ['LICENSE', 'NOTICE', 'THIRD_PARTY.md', 'README.md']) {
            const src = path.join(tmp, spec.inner, doc);
            if (fs.existsSync(src)) fs.copyFileSync(src, path.join(noticesDir, doc));
        }

        // Smoke test: a musl/alpine host without gcompat cannot even start the
        // CGo binary — better to learn that here than inside a download job.
        try {
            const out = execFileSync(target, ['--version'], { stdio: 'pipe', timeout: 15000 }).toString().trim();
            log(`installed ${spec.binary} — ${out}`);
        } catch (e) {
            log(`WARNING: binary installed but --version failed (${e.message?.split('\n')[0]}) — on alpine/musl hosts install gcompat + libstdc++`);
        }
    } finally {
        try {
            fs.rmSync(tmp, { recursive: true, force: true });
        } catch {}
    }
}

main().catch((e) => {
    console.error(`[provision:spotirip] ${e.message}`);
    process.exit(1);
});
