# Fresh-track end-to-end verification: downloads tracks never previously cached
# and asserts full-length audio (ffprobe duration vs metadata duration).
import urllib.request, urllib.parse, json, time, subprocess, os, re, shutil

BASE = os.environ.get('BASE', 'http://localhost:3100').rstrip('/')

def req(path, method='GET', body=None):
    r = urllib.request.Request(BASE + path, method=method,
                               data=json.dumps(body).encode() if body else None,
                               headers={'Content-Type': 'application/json'})
    try:
        resp = urllib.request.urlopen(r, timeout=30)
        return resp.status, json.load(resp), resp
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read()), None
        except Exception:
            return e.code, {}, None

TEST_NONCE = str(int(time.time()))
TESTS = [
    ('apple', 'nightcall kavinsky'),
    ('deezer', 'tycho awake'),
    ('qobuz', 'odesza say my name'),
    ('spotify', 'lane 8 brightest lights'),
]

results = []
for source, q in TESTS:
    try:
        st, j, _ = req('/api/get-music?q=' + urllib.parse.quote(q) + f'&source={source}&offset=0')
        items = j.get('data', {}).get('tracks', {}).get('items', [])
        if not items:
            results.append((source, 'SEARCH-FAIL', 0, 0, 0, '', ''))
            continue
        t = items[0]
        dur = t.get('duration') or 0
        alb = t.get('album', {}) or {}
        artists = t.get('artists') or []
        artist = artists[0].get('name') if artists else (t.get('artist') or '')
        art = ((alb.get('image') or {}).get('large')) or ((alb.get('image') or {}).get('small')) or ''
        spec = {
            'source': source, 'id': str(t.get('id')), 'quality': '27',
            # v8 cache recipes intentionally exclude mutable display metadata,
            # so a title nonce no longer bypasses the artifact cache. Vary the
            # legitimate artwork-processing recipe instead; provider resolution
            # and audio quality remain unchanged.
            'title': (t.get('title') or 'Unknown') + f' [fresh-{TEST_NONCE}]', 'artist': artist or 'Unknown',
            'album': alb.get('title') or 'Unknown',
            'filename': f'fresh-{source}-test', 'applyMeta': True, 'codec': 'SOURCE',
            'artUrl': art or 'https://static.qobuz.com/images/covers/placeholder.jpg',
            'tokens': {}, 'country': 'US', 'duration': dur,
            'albumArtQuality': 0.90 + (int(TEST_NONCE) % 900) / 10000,
        }
        st, j, _ = req('/api/download-file', 'POST', spec)
        job = j.get('data', {}).get('job')
        if not job:
            results.append((source, 'JOB-FAIL ' + str(j.get('error'))[:60], 0, 0, dur, '', ''))
            continue
        final = None
        labels = set()
        for i in range(140):
            st2, j2, _ = req('/api/job-status?id=' + job)
            d = j2.get('data', {})
            if d.get('label'):
                labels.add(str(d['label'])[:40])
            if d.get('stage') in ('done', 'error'):
                final = d
                break
            time.sleep(2)
        if not final:
            results.append((source, 'TIMEOUT', 0, 0, dur, '', ''))
            continue
        if final.get('stage') == 'error':
            results.append((source, 'ERR: ' + str(final.get('error'))[:70], 0, 0, dur, '', ''))
            continue
        r2 = urllib.request.urlopen(BASE + '/api/download-file?job=' + job, timeout=180)
        data = r2.read()
        outp = f'data/test-out/fresh-{source}.bin'
        os.makedirs('data/test-out', exist_ok=True)
        open(outp, 'wb').write(data)
        try:
            fd = -1
            if shutil.which('ffprobe'):
                pr = subprocess.run(['ffprobe', '-v', 'quiet', '-print_format', 'json', '-show_format', outp],
                                    capture_output=True, text=True, timeout=30)
                fd = float(json.loads(pr.stdout)['format']['duration'])
            else:
                # Windows dev machines often have only ffmpeg-static's ffmpeg.exe.
                # `ffmpeg -i` prints the same container duration on stderr.
                ffmpeg = os.environ.get('FFMPEG_PATH') or os.path.join('node_modules', 'ffmpeg-static', 'ffmpeg.exe')
                pr = subprocess.run([ffmpeg, '-hide_banner', '-i', outp], capture_output=True, text=True, timeout=30)
                m = re.search(r'Duration: (\d+):(\d+):(\d+(?:\.\d+)?)', pr.stderr or pr.stdout or '')
                if m:
                    fd = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
        except Exception:
            fd = -1
        results.append((source, 'PREVIEW!' if final.get('isPreview') else 'OK', len(data), fd, dur,
                        final.get('resultExt'), 'labels=' + str(sorted(labels))[:90]))
    except Exception as e:
        results.append((source, 'EXC ' + str(e)[:60], 0, 0, 0, '', ''))

print()
for r in results:
    src, st, size, fd, exp, ext, extra = (list(r) + [''] * 7)[:7]
    verdict = ''
    if st in ('OK', 'PREVIEW!') and fd and exp:
        ratio = fd / exp if exp else 0
        verdict = 'FULL-LENGTH' if ratio > 0.85 else ('PARTIAL?' if ratio > 0.4 else 'PREVIEW-LENGTH!')
    mb = size / 1048576 if size else 0
    print(f'{src:8} | {st:10} | {mb:6.2f}MB | probe {fd:6.1f}s vs meta {exp}s | {verdict} | {ext} | {extra}')
