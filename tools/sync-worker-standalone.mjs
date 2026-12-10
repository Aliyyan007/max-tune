#!/usr/bin/env node
// Syncs the deployable worker-standalone/ folder with the current codebase.
//
// The worker's brain lives in lib/ — shared with the web app — so the only
// correct artifact flow is: build the bundle HERE (single source of truth),
// then copy the finished pieces into the standalone folder. One command:
//
//     npm run sync:worker-standalone
//
// After it finishes: cd worker-standalone, commit, push — Render/GCP deploy.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const target = path.join(root, 'worker-standalone');

if (!fs.existsSync(target)) {
    console.error('[sync] worker-standalone/ not found — run this from the project root');
    process.exit(1);
}

// 1. Fresh bundle — never copy a stale artifact.
console.log('[sync] building worker.mjs...');
const build = spawnSync('npm', ['run', 'build:worker'], {
    cwd: root,
    stdio: 'inherit',
    shell: process.platform === 'win32'
});
if (build.status !== 0) {
    console.error('[sync] worker build failed — nothing copied');
    process.exit(1);
}

// 2. Copy the artifact + the runtime files the bundle does not contain.
const copies = [
    ['worker.mjs', 'worker.mjs'],
    ['tools/provision-worker.sh', 'tools/provision-worker.sh'],
    ['tools/spotify-native.py', 'tools/spotify-native.py'],
    ['tools/amz-manifest.py', 'tools/amz-manifest.py'],
    ['tools/amz-license.py', 'tools/amz-license.py']
];

fs.mkdirSync(path.join(target, 'tools'), { recursive: true });
let copied = 0;
for (const [from, to] of copies) {
    const src = path.join(root, from);
    if (!fs.existsSync(src)) {
        console.warn(`[sync] WARNING: ${from} missing in main repo — skipped`);
        continue;
    }
    fs.copyFileSync(src, path.join(target, to));
    copied++;
}

// 3. Stamp the bundle with build provenance so production mysteries are
// solvable later ("which version is that worker running?").
const stamp = {
    builtAt: new Date().toISOString(),
    sizeBytes: fs.statSync(path.join(root, 'worker.mjs')).size
};
fs.writeFileSync(path.join(target, 'BUILD-STAMP.json'), JSON.stringify(stamp, null, 2) + '\n');

console.log(`[sync] done — ${copied}/${copies.length} files copied into worker-standalone/`);
console.log('[sync] next: cd worker-standalone && git add -A && git commit -m "sync worker" && git push');
