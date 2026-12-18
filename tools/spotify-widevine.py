"""
Spotify Widevine audio lane (web-player class session).

Downloads a track's encrypted MP4 (AAC 256 premium / 128 free) and decrypts it
with a Widevine license — the exact acquisition path the web player uses.

CRITICAL: the license server serves decoy keys to AP/keymaster-class tokens
(license 200, key decrypts to garbage). Real keys require a web-player session
token minted from an sp_dc cookie. This tool uses data/spdc-web-session.json:

    {"sp_dc": "...", "sp_t": "..."}

Auth flow (proven end-to-end 2026-12-18):
  sp_dc+sp_t -> open.spotify.com/api/token (TOTP-signed) -> web Bearer + clientId
  dealer WSS -> track-playback devices register -> play command -> manifest
    file_ids_mp4 (premium formats only surface after a registered play)
  clienttoken.spotify.com/v1/clienttoken (client_id + js_sdk_data.device_id=sp_t)
  seektables.scdn.co -> PSSH -> CDM challenge
  -> widevine-license/v1/audio/license (Bearer + client-token) -> CONTENT key
  -> storage-resolve -> CDN -> ffmpeg -decryption_key

Decryption key: a Widevine device file (.wvd) at data/spotify-device.wvd
(falls back to data/amazon-device.wvd). The .wvd must come from a real device.

Usage:
    python tools/spotify-widevine.py --track <spotify_track_id> --out <file.m4a>
    python tools/spotify-widevine.py --track <id> --probe    # statuses only
"""

import argparse, base64, email.utils, glob, hashlib, hmac, json, os, secrets, struct, subprocess, sys, time, urllib.error, urllib.request

UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/143.0.0.0 Safari/537.36"
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# Deliberately NOT named spotify-*.json: the librespot session scan would
# claim it and the daemon would crash parsing it.
WEB_SESSION_FILE = os.path.join(ROOT, "data", "spdc-web-session.json")
TOTP_SECRETS_URL = "https://git.gay/thereallo/totp-secrets/raw/branch/main/secrets/secretDict.json"
# Fallback snapshot (ver 61) if the remote secrets feed is unreachable.
TOTP_FALLBACK = {"59": [123, 105, 79, 70, 110, 59, 52, 125, 60, 49, 80, 70, 89, 75, 80, 86, 63, 53, 123, 37, 117, 49, 52, 93, 77, 62, 47, 86, 48, 104, 68, 72], "60": [79, 109, 69, 123, 90, 65, 46, 74, 94, 34, 58, 48, 70, 71, 92, 85, 122, 63, 91, 64, 87, 87], "61": [44, 55, 47, 42, 70, 40, 34, 114, 76, 74, 50, 111, 120, 97, 75, 76, 94, 102, 43, 69, 49, 120, 118, 80, 64, 78]}


def http(url, headers, body=None, timeout=60):
    if isinstance(body, dict):
        body = json.dumps(body).encode()
    req = urllib.request.Request(url, data=body, headers=headers, method="POST" if body is not None else "GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read(), dict(r.headers)
    except urllib.error.HTTPError as e:
        return e.code, e.read(), dict(e.headers or {})


def load_web_session():
    if not os.path.exists(WEB_SESSION_FILE):
        raise SystemExit("no data/spdc-web-session.json — capture sp_dc/sp_t from a premium web login")
    return json.load(open(WEB_SESSION_FILE))


def web_token(sp_dc, sp_t):
    """Mint a web-player Bearer token + clientId from the sp_dc session cookie."""
    _, _, hdrs = http("https://open.spotify.com/", {"User-Agent": UA}, timeout=30)
    server_ms = int(email.utils.parsedate_to_datetime(hdrs["Date"]).timestamp() * 1000)
    try:
        _, raw, _ = http(TOTP_SECRETS_URL, {}, timeout=15)
        secrets_map = json.loads(raw)
    except Exception:
        secrets_map = TOTP_FALLBACK
    ver = sorted(secrets_map.keys(), key=int)[-1]
    secret = "".join(str(b ^ ((i % 33) + 9)) for i, b in enumerate(secrets_map[ver])).encode()
    digest = hmac.new(secret, struct.pack(">Q", server_ms // 1000 // 30), hashlib.sha1).digest()
    off = digest[-1] & 0xF
    totp = str(struct.unpack(">I", digest[off:off + 4])[0] & 0x7FFFFFFF)[-6:]
    st, raw, _ = http(
        f"https://open.spotify.com/api/token?reason=init&productType=web-player"
        f"&totp={totp}&totpServer={totp}&totpVer={ver}",
        {"Cookie": f"sp_dc={sp_dc}; sp_t={sp_t}", "User-Agent": UA, "Accept": "application/json"}, timeout=30)
    if st != 200:
        raise SystemExit(f"api/token: {st} — sp_dc session dead? re-login and re-capture")
    info = json.loads(raw)
    if info.get("isAnonymous"):
        raise SystemExit("api/token returned anonymous — sp_dc invalid/expired")
    return info["accessToken"], info["clientId"]


def client_token(client_id, device_id):
    body = json.dumps({"client_data": {
        "client_version": "1.2.88.485", "client_id": client_id,
        "js_sdk_data": {"device_id": device_id, "device_type": "computer"}}}).encode()
    st, raw, _ = http("https://clienttoken.spotify.com/v1/clienttoken",
                      {"accept": "application/json", "content-type": "application/json",
                       "user-agent": UA, "origin": "https://open.spotify.com"}, body, timeout=30)
    if st != 200:
        raise SystemExit(f"clienttoken: {st} {raw[:200]!r}")
    return json.loads(raw)["granted_token"]["token"]


def register_play(web_tok, track_id):
    """Register a device over dealer WSS and issue a play; returns manifest dict."""
    import websocket
    ws = websocket.create_connection(f"wss://dealer.spotify.com/?access_token={web_tok}", timeout=20)
    try:
        conn_id = json.loads(ws.recv())["headers"]["Spotify-Connection-Id"]
        dev = secrets.token_hex(20)
        headers = {
            "accept": "application/json", "authorization": f"Bearer {web_tok}",
            "content-type": "application/json",
            "origin": "https://open.spotify.com/", "referer": "https://open.spotify.com/",
            "user-agent": UA, "x-spotify-connection-id": conn_id}
        reg = {"device": {
                "brand": "spotify",
                "capabilities": {"change_volume": True, "enable_play_token": True,
                    "supports_file_media_type": True,
                    "manifest_formats": ["file_ids_mp4", "file_ids_mp4_dual"],
                    "audio_podcasts": True, "video_playback": True},
                "device_id": dev, "device_type": "computer", "metadata": {},
                "model": "web_player", "name": "Web Player (Chrome)",
                "platform_identifier": "web_player windows 10;chrome 143.0.0.0;desktop",
                "is_group": False},
            "connection_id": conn_id, "client_version": "harmony:4.62.1-5dc29b8a7", "volume": 65535}
        st, raw, _ = http("https://gue1-spclient.spotify.com/track-playback/v1/devices", headers, reg)
        if st != 200:
            raise SystemExit(f"device register: {st} {raw[:200]!r}")
        uri = f"spotify:track:{track_id}"
        cmd = {"command": {
            "context": {"uri": uri, "url": f"context://{uri}", "metadata": {}},
            "play_origin": {"feature_identifier": "auto_play_on_load",
                "feature_version": "open-server_2026-01-04", "referrer_identifier": "deeplink"},
            "options": {"license": "premium", "skip_to": {"track_uri": uri}, "player_options_override": {}},
            "endpoint": "play"}}
        st, raw, _ = http(
            f"https://gue1-spclient.spotify.com/connect-state/v1/player/command/from/{dev}/to/{dev}",
            headers, cmd)
        if st != 200:
            raise SystemExit(f"play command: {st} {raw[:200]!r}")
        # collect the manifest pushed over the socket
        found = []
        ws.settimeout(2)
        deadline = time.time() + 25

        def scan(o):
            if not isinstance(o, dict):
                return
            tracks = list(o.get("tracks") or [])
            if "track" in o:
                tracks.append(o["track"])
            ps = o.get("player_state")
            if ps:
                if "track" in ps:
                    tracks.append(ps["track"])
                tracks.extend(ps.get("tracks") or [])
            for t in tracks:
                if isinstance(t, dict) and t.get("manifest"):
                    found.append(t["manifest"])
            for v in o.values():
                if isinstance(v, dict):
                    scan(v)

        while time.time() < deadline and not found:
            try:
                msg = json.loads(ws.recv())
            except Exception:
                continue
            for p in msg.get("payloads", []):
                for k in ("cluster", "state_machine"):
                    if k in p:
                        scan(p[k])
            scan(msg)
        if not found:
            raise SystemExit("no manifest pushed after registered play")
        return found[0], dev
    finally:
        try:
            ws.close()
        except Exception:
            pass


def pick_file_id(manifest):
    """Best MP4 entry — prefer fmt 11 (AAC 256) then 13/12/10."""
    entries = []
    for k in ("file_ids_mp4", "file_ids_mp4_dual"):
        for e in manifest.get(k) or []:
            entries.append(e)
    if not entries:
        raise SystemExit("manifest has no file_ids_mp4")
    entries.sort(key=lambda e: -(e.get("bitrate") or 0))
    return entries[0]["file_id"], str(entries[0]["format"])


def pssh_for(fid):
    st, raw, _ = http(f"https://seektables.scdn.co/seektable/{fid}.json", {"User-Agent": UA}, timeout=30)
    if st == 200:
        try:
            return base64.b64decode(json.loads(raw)["pssh"])
        except Exception:
            pass
    # synthesize: key_id = file_id[:16], provider=spotify, scheme=cens
    from pywidevine.license_protocol_pb2 import WidevinePsshData
    p = WidevinePsshData()
    p.algorithm = WidevinePsshData.AESCTR
    p.key_ids.append(bytes.fromhex(fid[:32]))
    p.provider = "spotify"
    p.content_id = bytes.fromhex(fid)
    p.protection_scheme = 1667591779  # 'cens'
    return p.SerializeToString()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--track", required=True, help="spotify track id (base62)")
    ap.add_argument("--out", default=None, help="output .m4a path")
    ap.add_argument("--probe", action="store_true", help="report statuses, don't download")
    ap.add_argument("--wvd", default=None)
    args = ap.parse_args()

    sess = load_web_session()
    web_tok, client_id = web_token(sess["sp_dc"], sess["sp_t"])
    print("web token ok", file=sys.stderr)

    manifest, _dev = register_play(web_tok, args.track)
    fid, fmt = pick_file_id(manifest)
    br = next((e.get("bitrate") for k in ("file_ids_mp4", "file_ids_mp4_dual")
               for e in manifest.get(k) or [] if e.get("file_id") == fid), None)
    print(f"file_id={fid} format={fmt} bitrate={br}", file=sys.stderr)
    if args.probe:
        print("probe: token + register-play + manifest ok")
        return 0

    ct = client_token(client_id, sess["sp_t"])
    auth = {"authorization": f"Bearer {web_tok}", "client-token": ct, "user-agent": UA,
            "origin": "https://open.spotify.com", "referer": "https://open.spotify.com"}

    from pywidevine import PSSH, Cdm, Device
    wvd = args.wvd or next(
        (os.path.join(ROOT, "data", n) for n in ("spotify-device.wvd", "amazon-device.wvd")
         if os.path.exists(os.path.join(ROOT, "data", n))), None)
    if not wvd:
        raise SystemExit("no .wvd in data/ — extract one with KeyDive from a real Android device")
    cdm = Cdm.from_device(Device.load(wvd))
    sid = cdm.open()
    challenge = cdm.get_license_challenge(sid, PSSH(pssh_for(fid)))
    st, lic, _ = http("https://gue1-spclient.spotify.com/widevine-license/v1/audio/license", auth, challenge)
    if st != 200:
        cdm.close(sid)
        raise SystemExit(f"widevine-license: {st}")
    cdm.parse_license(sid, lic)
    keys = [k for k in cdm.get_keys(sid) if k.type == "CONTENT"]
    cdm.close(sid)
    if not keys:
        raise SystemExit("license returned no CONTENT key")
    key_hex = keys[0].key.hex()

    st, raw, _ = http(
        f"https://gue1-spclient.spotify.com/storage-resolve/v2/files/audio/interactive/{fmt}/{fid}"
        "?version=10000000&product=9&platform=39&alt=json", auth)
    if st != 200:
        raise SystemExit(f"storage-resolve: {st} {raw[:200]!r}")
    cdn = json.loads(raw).get("cdnurl") or []
    if not cdn:
        raise SystemExit("storage-resolve returned no cdnurl")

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
        # Decoy keys demux fine (valid container) but the AAC frames are
        # garbage — only a decode scan distinguishes them. Exit distinctly so
        # the caller classifies it as a session regression, not a retryable
        # transport failure that would reproduce poison forever.
        scan = subprocess.run(
            ["ffmpeg", "-v", "error", "-xerror", "-i", out_path, "-f", "null", os.devnull],
            capture_output=True, text=True)
        if scan.returncode != 0 or scan.stderr.strip():
            raise SystemExit("decrypt/decode produced invalid audio — decoy key?")
        print(json.dumps({"file": out_path, "size": os.path.getsize(out_path), "format": "m4a"}))
    finally:
        try:
            os.unlink(enc_path)
        except OSError:
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
