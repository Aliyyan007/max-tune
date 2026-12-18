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

// The release binary is built on a very new distro and hard-requires glibc
// symbols up to 2.38/2.40 (the __isoc23 family) — older-but-common server
// glibcs (Ubuntu 22.04 = 2.35, Render native included) cannot even start it.
// The binary links ONLY libc.so.6, so the standard fix is small and
// deterministic: bundle a newer libc + its matching loader from a pinned
// Debian snapshot (permanent URL) and invoke through it. Only provisioned
// when the direct --version smoke test fails — modern hosts never pay for it.
const GLIBC_RT = {
    url: 'https://snapshot.debian.org/archive/debian/20241201T130233Z/pool/main/g/glibc/libc6_2.40-4_amd64.deb',
    sha256: '44bc6c9b94ef706a3979f90afabd1ab4b182092e662c4e93b3384cc0f2bf2fbb',
    dir: 'spotirip-rt',
    // Merged-usr layout (verified against the published libc6 file list):
    // the real loader + libc both live in usr/lib/x86_64-linux-gnu — the
    // usr/lib64 entry is only a symlink. Invoke the real file.
    loader: 'usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2',
    libpath: 'usr/lib/x86_64-linux-gnu'
};

// .deb = ar archive of tar members. ar is a trivial fixed-header format —
// parsing it here avoids depending on binutils being installed in the build
// environment. Returns the data.tar.* member bytes.
function extractArMember(buf, prefix) {
    if (buf.subarray(0, 8).toString('latin1') !== '!<arch>\n') throw new Error('not an ar archive');
    let off = 8;
    while (off + 60 <= buf.length) {
        const name = buf.subarray(off, off + 16).toString('latin1').trim();
        const size = parseInt(buf.subarray(off + 48, off + 58).toString('latin1').trim(), 10);
        if (!Number.isFinite(size)) throw new Error('corrupt ar header');
        if (name.startsWith(prefix)) return buf.subarray(off + 60, off + 60 + size);
        off += 60 + size + (size % 2);
    }
    throw new Error(`no ${prefix}* member in archive`);
}

function tryRun(cmd, args) {
    try {
        const out = execFileSync(cmd, args, { stdio: 'pipe', timeout: 15000 }).toString().trim();
        return { ok: true, out };
    } catch (e) {
        const stderr = e.stderr?.toString().trim().split('\n')[0] ?? '';
        return { ok: false, err: stderr || e.message?.split('\n')[0] };
    }
}

// Download the pinned libc6 deb, extract its data member into bin/spotirip-rt/
// (preserving the lib/lib64 symlink layout), and verify the binary actually
// starts when invoked through the bundled loader. Writes a READY marker the
// runtime harness keys on — without it the lane stays direct-only.
async function provisionGlibcRuntime(binDir, target) {
    const rtDir = path.join(binDir, GLIBC_RT.dir);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spotirip-rt-'));
    try {
        const debPath = path.join(tmp, 'libc6.deb');
        log(`fetching glibc runtime from pinned debian snapshot`);
        const buf = await download(GLIBC_RT.url, debPath);
        const digest = sha256(buf);
        if (digest !== GLIBC_RT.sha256) {
            throw new Error(`libc6 sha256 mismatch: got ${digest}, want ${GLIBC_RT.sha256}`);
        }
        const dataTar = extractArMember(buf, 'data.tar');
        const dataPath = path.join(tmp, 'data.tar.xz');
        fs.writeFileSync(dataPath, dataTar);
        fs.rmSync(rtDir, { recursive: true, force: true });
        fs.mkdirSync(rtDir, { recursive: true });
        const tar = findTar();
        execFileSync(tar, ['-xf', dataPath, '-C', rtDir], { stdio: 'pipe' });
        const loader = path.join(rtDir, GLIBC_RT.loader);
        if (!fs.existsSync(loader)) throw new Error(`loader missing after extraction: ${GLIBC_RT.loader}`);
        fs.chmodSync(loader, 0o755);
        const libpath = path.join(rtDir, GLIBC_RT.libpath);
        const viaLoader = tryRun(loader, ['--library-path', libpath, target, '--version']);
        if (!viaLoader.ok) {
            log(`WARNING: bundled-loader smoke also failed (${viaLoader.err}) — the PlayPlay lane will be unavailable here`);
            fs.rmSync(rtDir, { recursive: true, force: true });
            return;
        }
        fs.writeFileSync(path.join(rtDir, 'READY'), viaLoader.out);
        log(`installed ${path.basename(target)} with bundled glibc runtime — ${viaLoader.out}`);
    } finally {
        try {
            fs.rmSync(tmp, { recursive: true, force: true });
        } catch {}
    }
}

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
    // Optional client-identity override: SPOTIRIP_CLIENT_JSON carries a JSON
    // object {client_version, app_version, playplay_version, token} for a fresh
    // (version, token) pair. It is written to data/playplay-client.json; the
    // lane patches the embedded blob inside the binary before the next run.
    if (process.env.SPOTIRIP_CLIENT_JSON?.trim()) {
        const meta = JSON.parse(process.env.SPOTIRIP_CLIENT_JSON);
        if (!meta.client_version || !meta.app_version || meta.playplay_version == null || !meta.token) {
            throw new Error('SPOTIRIP_CLIENT_JSON must contain client_version, app_version, playplay_version, token');
        }
        const dataDir = path.join(ROOT, 'data');
        fs.mkdirSync(dataDir, { recursive: true });
        fs.writeFileSync(path.join(dataDir, 'playplay-client.json'), JSON.stringify(meta, null, 2) + '\n');
        log('wrote data/playplay-client.json — the lane will patch the embedded client.json on next run');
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

        // Smoke test: better to learn the binary cannot start here than inside
        // a download job. On linux, a glibc-version failure is recoverable —
        // provision the pinned runtime and re-test through its loader.
        const direct = tryRun(target, ['--version']);
        if (direct.ok) {
            log(`installed ${spec.binary} — ${direct.out}`);
        } else if (process.platform === 'linux' && process.arch === 'x64') {
            log(`direct --version failed (${direct.err}) — provisioning bundled glibc runtime`);
            await provisionGlibcRuntime(binDir, target);
        } else {
            log(`WARNING: binary installed but --version failed (${direct.err}) — the PlayPlay lane will be unavailable here`);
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
