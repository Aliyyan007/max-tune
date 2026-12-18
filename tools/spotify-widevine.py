"""
Spotify Widevine audio lane.

Downloads a track's encrypted MP4 (AAC 256 premium / 128) and decrypts it with
a Widevine license — the same acquisition path the web player uses. PlayPlay is
not involved; nothing in this path can hit the playplay 403 gate.

Usage:
    python tools/spotify-widevine.py --track <spotify_track_id> --out <file.m4a>
    python tools/spotify-widevine.py --track <id> --probe    # statuses only

Auth: data/spotify-env-session.json (librespot stored credentials) mints a
'scope=streaming' OAuth token via keymaster. Decryption key: a Widevine device
file (.wvd) at data/spotify-device.wvd (falls back to data/amazon-device.wvd).
The .wvd must come from a real device (KeyDive); emulator-extracted devices are
rejected by Spotify's license server (403).

Flow: track-playback/v1/media -> file_ids_mp4 -> storage-resolve CDN URL ->
synthesized PSSH (key_id = file_id[:16], provider=spotify, scheme=cens) ->
CDM challenge -> widevine-license/v1/audio/license -> ffmpeg -decryption_key.
"""

import argparse, base64, json, os, subprocess, sys, urllib.error, urllib.request

UA = "Spotify/128700414 Win32_x86_64/Windows 10 (10.0.26100; x64)"
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def http(url, headers, body=None, timeout=60):
    req = urllib.request.Request(url, data=body, headers=headers, method="POST" if body is not None else "GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def session_token():
    os.environ.setdefault("PROTOCOL_BUFFERS_PYTHON_IMPLEMENTATION", "python")
    import librespot.core
    sess = librespot.core.Session.Builder().stored_file(os.path.join(ROOT, "data", "spotify-env-session.json")).create()
    return sess.tokens().get("streaming")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--track", required=True, help="spotify track id (base62)")
    ap.add_argument("--out", default=None, help="output .m4a path")
    ap.add_argument("--probe", action="store_true", help="report statuses, don't download")
    ap.add_argument("--wvd", default=None)
    args = ap.parse_args()

    token = session_token()
    auth = {"authorization": f"Bearer {token}", "user-agent": UA}

    st, resp = http(
        f"https://gue1-spclient.spotify.com/track-playback/v1/media/spotify:track:{args.track}?manifestFileFormat=file_ids_mp4",
        auth)
    if st != 200:
        raise SystemExit(f"track-playback: {st} {resp[:200]!r}")
    info = json.loads(resp)
    item = info["media"][next(iter(info["media"]))]["item"]
    entries = (item.get("manifest") or {}).get("file_ids_mp4") or []
    if not entries:
        raise SystemExit("no file_ids_mp4 for track (not premium-gated or unavailable)")
    entries.sort(key=lambda e: -(e.get("bitrate") or 0))
    fid, fmt = entries[0]["file_id"], entries[0]["format"]
    print(f"file_id={fid} format={fmt} bitrate={entries[0].get('bitrate')}", file=sys.stderr)
    if args.probe:
        print("probe: track-playback ok"); return 0

    st, resp = http(
        f"https://gue1-spclient.spotify.com/storage-resolve/v2/files/audio/interactive/{fmt}/{fid}"
        "?version=10000000&product=9&platform=39&alt=json", auth)
    if st != 200:
        raise SystemExit(f"storage-resolve: {st} {resp[:200]!r}")
    cdn = json.loads(resp).get("cdnurl") or []
    if not cdn:
        raise SystemExit("storage-resolve returned no cdnurl")

    from pywidevine import PSSH, Cdm, Device
    from pywidevine.license_protocol_pb2 import WidevinePsshData
    p = WidevinePsshData()
    p.algorithm = WidevinePsshData.AESCTR
    p.key_ids.append(bytes.fromhex(fid[:32]))
    p.provider = "spotify"
    p.content_id = bytes.fromhex(fid)
    p.protection_scheme = 1667591779  # 'cens'
    wvd = args.wvd or next(
        (os.path.join(ROOT, "data", n) for n in ("spotify-device.wvd", "amazon-device.wvd")
         if os.path.exists(os.path.join(ROOT, "data", n))), None)
    if not wvd:
        raise SystemExit("no .wvd in data/ — extract one with KeyDive from a real Android device")
    cdm = Cdm.from_device(Device.load(wvd))
    sid = cdm.open()
    challenge = cdm.get_license_challenge(sid, PSSH(p.SerializeToString()))
    st, lic = http("https://gue1-spclient.spotify.com/widevine-license/v1/audio/license", auth, challenge)
    if st != 200:
        cdm.close(sid)
        raise SystemExit(f"widevine-license: {st} (403 = device .wvd rejected or content not entitled)")
    cdm.parse_license(sid, lic)
    keys = [k for k in cdm.get_keys(sid) if k.type == "CONTENT"]
    cdm.close(sid)
    if not keys:
        raise SystemExit("license returned no CONTENT key")
    key_hex = keys[0].key.hex()

    enc = urllib.request.urlopen(cdn[0], timeout=120).read()
    enc_path = (args.out or "spotify-wv") + ".enc.mp4"
    out_path = args.out or "spotify-wv.m4a"
    with open(enc_path, "wb") as f:
        f.write(enc)
    try:
        ffmpeg = subprocess.run(
            ["ffmpeg", "-y", "-decryption_key", key_hex, "-i", enc_path, "-c", "copy", out_path],
            capture_output=True, text=True)
        if ffmpeg.returncode != 0:
            raise SystemExit(f"ffmpeg decrypt failed: {ffmpeg.stderr[-400:]}")
        print(json.dumps({"file": out_path, "size": os.path.getsize(out_path), "format": "m4a"}))
    finally:
        try:
            os.unlink(enc_path)
        except OSError:
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
