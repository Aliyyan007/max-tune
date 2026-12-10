// Fast credential-light production smoke test for a running server.
// Validates reachability, public metadata adapters, and the real local download
// pipeline using provider-owned preview assets when playback credentials are absent.
// Usage: BASE=http://localhost:3100 node tools/smoke-test.mjs
const BASE = (process.env.BASE || 'http://localhost:3100').replace(/\/$/, '');
const SEARCH_Q = process.env.Q || 'faded alan walker';

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
    if (ok) pass++;
    else fail++;
    console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ` — ${detail}` : ''}`);
};

const api = async (path, opts) => {
    const res = await fetch(`${BASE}${path}`, opts);
    const json = await res.json().catch(() => null);
    return { res, json };
};

async function search(source) {
    const { res, json } = await api(`/api/get-music?q=${encodeURIComponent(SEARCH_Q)}&source=${source}&offset=0`);
    const track = json?.data?.tracks?.items?.[0];
    const credentialSkip = !track && /needs an account token|missing .*token|requires.*token/i.test(String(json?.error ?? ''));
    if (credentialSkip) console.log(`- ${source}: metadata search skipped — provider credential not configured`);
    else check(`${source}: metadata search`, res.status === 200 && !!track, track ? `${track.title} (${track.duration}s)` : (json?.error || `HTTP ${res.status}`).slice(0, 120));
    return track;
}

async function previewPipeline(source, track) {
    const spec = {
        source,
        id: String(track.id),
        quality: '27',
        title: track.title ?? 'track',
        artist: track.artists?.[0]?.name ?? track.performer?.name ?? 'artist',
        album: track.album?.title ?? 'album',
        filename: `smoke-${source}`,
        applyMeta: true,
        codec: 'SOURCE',
        artUrl: track.album?.image?.large ?? track.image?.large,
        tokens: {},
        country: 'US',
        duration: track.duration ?? 180
    };
    const created = await api('/api/download-file', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(spec)
    });
    const job = created.json?.data?.job;
    check(`${source}: job accepted`, created.res.status === 200 && !!job, JSON.stringify(created.json).slice(0, 140));
    if (!job) return;

    const stages = new Set();
    let sawBytes = false;
    let final = null;
    const mode = created.json?.data?.mode ?? 'local';
    const fetchArtifact = () => fetch(`${BASE}/api/download-file?job=${encodeURIComponent(job)}`).then(async (res) => ({ res, bytes: Buffer.from(await res.arrayBuffer()) }));
    // Queue-mode artifact GETs are deliberately non-blocking and return 202
    // while the worker is still producing. Only local mode needs the artifact
    // request to run concurrently because that request is the producer itself.
    const artifactPromise = mode === 'queue' ? null : fetchArtifact();
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
        const st = await api(`/api/job-status?id=${encodeURIComponent(job)}`).catch(() => null);
        const p = st?.json?.data;
        if (p?.stage) stages.add(p.stage);
        if ((p?.received ?? 0) > 0 || (p?.sent ?? 0) > 0) sawBytes = true;
        if (p?.stage === 'done' || p?.stage === 'error') {
            final = p;
            break;
        }
        await new Promise((r) => setTimeout(r, 350));
    }
    const artifact = artifactPromise ? await artifactPromise : final?.stage === 'done' ? await fetchArtifact() : { res: { status: 0 }, bytes: Buffer.alloc(0) };
    const bytes = artifact.bytes;
    const textStart = bytes.slice(0, 1).toString('latin1');
    check(`${source}: artifact bytes`, artifact.res.status === 200 && bytes.length > 20000 && textStart !== '{' && textStart !== '[', `HTTP ${artifact.res.status}, ${bytes.length}B`);
    check(`${source}: progress reached terminal state`, final?.stage === 'done', `${[...stages].join('>')}${final?.error ? ` err=${String(final.error).slice(0, 100)}` : ''}`);
    check(`${source}: byte progress observed`, sawBytes, '');
}

console.log(`smoke test → ${BASE}`);
const home = await fetch(BASE);
check('homepage reachable', home.status === 200, `HTTP ${home.status}`);
const health = await api('/api/health');
check('health endpoint', health.res.status === 200 && health.json?.data?.ok === true, JSON.stringify(health.json?.data ?? {}).slice(0, 120));

const tracks = {};
for (const source of ['deezer', 'apple', 'spotify', 'tidal', 'amazon']) tracks[source] = await search(source);
// These four providers expose same-provider preview assets without playback
// credentials. Amazon intentionally has no anonymous preview route here.
for (const source of ['apple', 'deezer', 'spotify', 'tidal']) {
    if (tracks[source]) await previewPipeline(source, tracks[source]);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
