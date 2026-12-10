// Practical queue-cap test: submit four uncached tracks while the worker is
// down, start the worker, prove exactly three enter production, then prove a
// fifth submission receives high-pressure queue metadata.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BASE = process.env.BASE || 'http://localhost:3100';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(p, opts = {}) {
    const res = await fetch(`${BASE}${p}`, opts);
    let json = null;
    try { json = await res.json(); } catch {}
    return { status: res.status, json };
}
function check(name, ok, extra = '') {
    console.log(`  ${ok ? '✓' : '✗'} ${name}${extra ? ` — ${extra}` : ''}`);
    if (!ok) process.exitCode = 1;
    return ok;
}
async function workerUp() {
    try {
        const r = await fetch('http://localhost:3101/ready', { signal: AbortSignal.timeout(1000) });
        return r.ok;
    } catch { return false; }
}

const queries = [
    'naima john coltrane',
    'blue in green miles davis',
    'clair de lune debussy',
    'gymnopedie erik satie',
    'adagio for strings barber'
];

async function main() {
    console.log(`\n== queue concurrency verification → ${BASE} ==\n`);
    if (await workerUp()) {
        console.error('Stop the local worker on :3101 before running this controlled test.');
        process.exit(2);
    }

    const specs = [];
    const used = new Set();
    for (const q of queries) {
        const r = await api(`/api/get-music?q=${encodeURIComponent(q)}&source=qobuz&offset=0`);
        const tracks = r.json?.data?.tracks?.items ?? [];
        const t = tracks.find((x) => x?.id && !used.has(String(x.id)) && (x.duration ?? 0) > 120);
        if (!t) throw new Error(`no suitable qobuz track for ${q}`);
        used.add(String(t.id));
        specs.push({
            source: 'qobuz', id: String(t.id), quality: '27',
            title: t.title ?? 'track', artist: t.artists?.[0]?.name ?? t.performer?.name ?? 'artist',
            album: t.album?.title ?? 'album', filename: `queue-test-${specs.length + 1}`,
            applyMeta: true, codec: 'SOURCE', artUrl: t.album?.image?.large ?? t.image?.large,
            tokens: {}, country: 'US', duration: t.duration ?? 200
        });
    }
    check('five distinct uncached test tracks resolved', specs.length === 5, specs.map((s) => s.title).join(' | '));

    const postSpec = (spec) => api('/api/download-file', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(spec)
    });
    const initial = await Promise.all(specs.slice(0, 4).map(postSpec));
    const jobs = initial.map((r) => r.json?.data?.job).filter(Boolean);
    check('four jobs enqueued while worker was down', jobs.length === 4, `jobs=${jobs.length}`);

    const child = spawn(process.execPath, ['--env-file=.env', 'worker.mjs'], {
        cwd: ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
    });
    let workerLog = '';
    child.stdout.on('data', (d) => { workerLog += d.toString(); workerLog = workerLog.slice(-12000); });
    child.stderr.on('data', (d) => { workerLog += d.toString(); workerLog = workerLog.slice(-12000); });

    let saturated = null;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && !saturated) {
        const h = (await api('/api/health')).json?.data?.queue;
        if ((h?.active ?? 0) >= 3 && (h?.waiting ?? 0) >= 1) {
            const states = await Promise.all(jobs.map(async (id) => (await api(`/api/job-status?id=${id}`)).json?.data));
            saturated = { health: h, states };
        } else {
            await sleep(150);
        }
    }

    check('worker claimed exactly three jobs globally', saturated?.health?.active === 3, JSON.stringify(saturated?.health ?? {}));
    check('fourth job remained queued', saturated?.states?.some((s) => s?.stage === 'queued') === true, saturated?.states?.map((s) => `${s?.stage}#${s?.queuePosition ?? '-'}`).join(','));
    check('queued job exposes position and max concurrency', saturated?.states?.some((s) => s?.stage === 'queued' && s?.queuePosition >= 1 && s?.maxConcurrentDownloads === 3) === true);
    check('queued job exposes high-pressure state', saturated?.states?.some((s) => s?.stage === 'queued' && s?.highPressure === true) === true);

    let fifth = null;
    if (saturated) {
        // Capacity snapshots are intentionally cached for 750ms; cross that boundary
        // so the POST observes the saturated state rather than startup state.
        await sleep(850);
        fifth = await postSpec(specs[4]);
        const d = fifth.json?.data;
        if (d?.job) jobs.push(d.job);
        check('fifth job accepted while saturated', fifth.status === 200 && !!d?.job, `status=${fifth.status}`);
        check('fifth POST reports high pressure', d?.highPressure === true, `active=${d?.activeDownloads} waiting=${d?.waitingDownloads} cap=${d?.maxConcurrentDownloads}`);
        check('fifth POST reports queue position', (d?.queuePosition ?? 0) >= 1, `position=${d?.queuePosition}`);
    }

    const beforeCancel = await Promise.all(jobs.map(async (id) => ({ id, ...(await api(`/api/job-status?id=${id}`)).json?.data })));
    const maxActiveObserved = Math.max(...beforeCancel.map((s) => s.activeDownloads ?? 0), saturated?.health?.active ?? 0);
    check('active count never exceeded three in observed states', maxActiveObserved <= 3, `maxObserved=${maxActiveObserved}`);

    await Promise.all(jobs.map((id) => api('/api/job-status', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id })
    })));
    await sleep(1200);
    child.kill('SIGTERM');
    await new Promise((resolve) => {
        const timer = setTimeout(resolve, 3000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
    });

    const after = await Promise.all(jobs.map(async (id) => (await api(`/api/job-status?id=${id}`)).json?.data));
    check('test jobs accepted cancellation', after.some((s) => s?.cancelled || s?.stage === 'error' || s?.stage === 'done'), after.map((s) => `${s?.stage}${s?.cancelled ? '/cancelled' : ''}`).join(','));
    if (process.exitCode) console.log('\nworker log tail:\n' + workerLog.slice(-3000));
}

main().catch((e) => {
    console.error(e?.stack ?? e);
    process.exit(1);
});
