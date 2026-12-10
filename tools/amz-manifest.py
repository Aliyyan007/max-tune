"""
Amazon Music DASH manifest resolver — direct mobile API, no hosted gateway.

Usage: python tools/amz-manifest.py <track_asin>

Signs a getDashManifestsV2 request with the exported mobile session's ADP
token + device private key (same auth as amz-license.py), parses the MPD and
prints one JSON line describing the best audio representation:
  {base_url, codecs, bandwidth, audio_sampling_rate, mime_type, pssh,
   quality, segments:[{initialization_range, media_range}, ...]}

Requires data/amazon-session.json (full mobile export with adp_token,
device_private_key_pem, customer_id, device_serial, device_type,
website_cookies).
"""

import json
import os
import sys
import uuid
import base64
import datetime
import xml.etree.ElementTree as ET

import requests
from Crypto.Hash import SHA256
from Crypto.PublicKey import RSA
from Crypto.Signature import pkcs1_15

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SESSION_FILE = os.path.join(ROOT, "data", "amazon-session.json")

UA = (
    "Mozilla/5.0 (Linux; Android 11; Pixel 5 Build/RD2A.211001.002; wv) "
    "AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/108.0.5359.128 Mobile Safari/537.36"
)
APPLICATION_VERSION = "22.15.12"
HARLEY_VERSION = "3.12.3.86"


def load_session() -> dict:
    if not os.path.exists(SESSION_FILE):
        raise SystemExit("no data/amazon-session.json — import the full mobile session export first")
    return json.load(open(SESSION_FILE, encoding="utf-8"))


def signed_headers(method: str, raw_path: str, body: str, session: dict) -> dict:
    adp_token = session.get("adp_token") or ""
    pem = session.get("device_private_key_pem") or ""
    if not adp_token or not pem:
        raise SystemExit("amazon session missing adp_token/device_private_key_pem — re-export the mobile session")
    date = datetime.datetime.now(datetime.timezone.utc).isoformat().replace("+00:00", "Z")
    data = f"{method}\n{raw_path}\n{date}\n{body}\n{adp_token}"
    sig = base64.b64encode(pkcs1_15.new(RSA.import_key(pem)).sign(SHA256.new(data.encode()))).decode()
    return {
        "x-adp-token": adp_token,
        "x-adp-alg": "SHA256withRSA:1.0",
        "x-adp-signature": f"{sig}:{date}",
    }


def die(msg: str, code: int = 1):
    sys.stderr.write(str(msg) + "\n")
    sys.exit(code)


def main() -> int:
    if len(sys.argv) < 2:
        die("usage: amz-manifest.py <track_asin>")
    asin = sys.argv[1].strip()
    session = load_session()

    tld = session.get("domain_tld", "com")
    region = session.get("customer_info", {}).get("home_region", "NA")
    cookies = session.get("website_cookies", {})
    if isinstance(cookies, list):
        cookies = {c.get("name"): c.get("value") for c in cookies if isinstance(c, dict)}

    raw_path = f"/{region}/api/dmls/getDashManifestsV2"
    url = f"https://music.amazon.{tld}{raw_path}"
    body = {
        "appInfo": {"musicAgent": f"Harley/{HARLEY_VERSION} Harley/{APPLICATION_VERSION} ( {uuid.uuid4()} {asin} )"},
        "contentIdList": [{"identifier": asin, "identifierType": "ASIN"}],
        "contentProtectionList": ["GROUP_PSSH", "TRACK_PSSH"],
        "customerInfo": {
            "entitlementList": ["NIGHTWING", "SONIC_RUSH", "HAWKFIRE", "ROBIN", "KATANA", "MERCURY"],
            "marketplaceId": session.get("marketplace_id", "ATVPDKIKX0DER"),
            "territoryId": session.get("country_code", "US"),
        },
        "customerId": session.get("customer_id"),
        "deviceToken": {
            "deviceId": session.get("device_serial"),
            "deviceTypeId": session.get("device_type", "A1DL2DVDQVK3Q"),
        },
        "musicDashVersionList": ["SIREN_KATANA"],
        "try3dAsinSubstitution": False,
        "tryAsinSubstitution": True,
    }
    raw_body = json.dumps(body, separators=(",", ":"))
    headers = {
        "User-Agent": f"AmazonMusic/{APPLICATION_VERSION} Android/11",
        "android-app-version": APPLICATION_VERSION,
        "content-encoding": "amz-1.0",
        "accept": "application/json",
        "accept-encoding": "gzip",
        "accept-charset": "utf-8",
        "content-type": "application/json; charset=UTF-8",
        "X-Amz-Requestid": str(uuid.uuid4()),
        "X-Amz-Target": "com.amazon.digitalmusiclocator.DigitalMusicLocatorServiceExternal.getDashManifestsV2",
    }
    headers.update(signed_headers("POST", raw_path, raw_body, session))

    try:
        r = requests.post(url, data=raw_body.encode(), headers=headers, cookies=cookies, timeout=45)
    except Exception as e:
        die(f"manifest request failed: {e}")
    if r.status_code != 200:
        detail = ""
        try:
            detail = json.dumps(r.json())[:300]
        except Exception:
            detail = r.text[:200]
        die(f"manifest request rejected: {r.status_code} {detail}")

    try:
        payload = r.json()
    except Exception:
        die(f"manifest response was not JSON: {r.text[:200]}")

    contents = payload.get("contentResponseList") or []
    if not contents:
        die(f"manifest response has no contentResponseList: {json.dumps(payload)[:300]}")
    content = contents[0]
    status = content.get("contentResponseStatusCode")
    if status != "SUCCESS":
        die(f"Amazon refused the manifest: {status} — the account plan may not cover this track")
    xml_text = content.get("manifest") or ""
    if not xml_text:
        die("manifest response carried no MPD document")

    # Strip the default namespace (azapi does the same); keep prefixed tags
    # like cenc:pssh intact — matched by suffix below.
    import re
    xml_text = re.sub(r'xmlns="[^"]+"', "", xml_text, count=1)
    try:
        mpd = ET.fromstring(xml_text)
    except Exception as e:
        die(f"MPD parse failed: {e}")

    def findall_local(node, name):
        return [el for el in node.iter() if el.tag.split("}")[-1].split(":")[-1] == name or el.tag == name]

    pssh = ""
    for el in mpd.iter():
        if el.tag.lower().endswith("pssh") and el.text and el.text.strip():
            pssh = el.text.strip()
            break

    # ElementTree has no parent pointers — iterate AdaptationSet → Representation.
    reps = []
    for aset in findall_local(mpd, "AdaptationSet"):
        set_codecs = aset.get("codecs", "")
        set_mime = aset.get("mimeType", "")
        for rep in [c for c in list(aset) if c.tag.split("}")[-1] == "Representation"]:
            reps.append((aset, rep, set_codecs, set_mime))

    def score(item):
        _, rep, sc, _ = item
        bw = int(rep.get("bandwidth", "0") or 0)
        codecs = (rep.get("codecs") or sc or "").lower()
        # strongly prefer lossless flac; then raw bandwidth
        return (1 if "flac" in codecs else 0, bw)

    if not reps:
        die("MPD contains no audio representations")
    aset, rep, set_codecs, set_mime = max(reps, key=score)

    def child_text(node, name):
        for c in list(node):
            if c.tag.split("}")[-1] == name:
                return (c.text or "").strip()
        return ""

    base_url = (
        child_text(rep, "BaseURL")
        or child_text(aset, "BaseURL")
        or child_text(mpd, "BaseURL")
    )
    if not base_url:
        die("MPD representation has no BaseURL")

    seg_list = None
    for container in (rep, aset):
        for c in list(container):
            if c.tag.split("}")[-1] == "SegmentList":
                seg_list = c
                break
        if seg_list is not None:
            break
    if seg_list is None:
        die("MPD uses no SegmentList — unsupported manifest shape")

    init_range = ""
    segments = []
    first = True
    for c in list(seg_list):
        tag = c.tag.split("}")[-1]
        if tag == "Initialization":
            init_range = c.get("range", "")
        elif tag == "SegmentURL":
            entry = {}
            if first and init_range:
                entry["initialization_range"] = init_range
            entry["media_range"] = c.get("mediaRange", "")
            segments.append(entry)
            first = False
    if init_range and not segments:
        segments = [{"initialization_range": init_range}]
    if not segments:
        die("MPD SegmentList is empty")

    # Amazon MPDs routinely leave small gaps between the init range and the
    # first media range (one-off box such as pssh/sidx) and occasionally
    # between media segments. The bytes exist in the remote object and the
    # assembler concatenates ranges exactly — a gap would silently drop bytes
    # and corrupt the fMP4. Normalize to a contiguous, byte-exact range cover
    # by extending each following range backwards across the gap.
    def parse_rng(r):
        a, b = r.split("-", 1)
        return int(a), int(b)

    intervals = []
    for seg in segments:
        for key in ("initialization_range", "media_range"):
            raw = seg.get(key)
            if raw:
                intervals.append(parse_rng(raw))
    intervals.sort()
    contiguous = []
    expected = 0
    for start, end in intervals:
        if start > expected:
            start = expected  # stretch backwards across the gap
        if contiguous and start <= contiguous[-1][1]:
            contiguous[-1][1] = max(contiguous[-1][1], end)
        else:
            contiguous.append([start, end])
        expected = max(expected, end + 1)
    # Re-emit in the gateway's shape: first entry carries the init range,
    # every entry carries one media range — all contiguous now.
    segments = []
    for idx, (start, end) in enumerate(contiguous):
        rng = f"{start}-{end}"
        if idx == 0:
            segments.append({"initialization_range": rng, "media_range": rng})
        else:
            segments.append({"media_range": rng})

    codecs = rep.get("codecs") or set_codecs or ""
    mime = rep.get("mimeType") or set_mime or ""
    sample_rate = int(rep.get("audioSamplingRate", "0") or 0)
    bandwidth = int(rep.get("bandwidth", "0") or 0)
    quality = "UHD" if "flac" in codecs.lower() and sample_rate > 48000 else ("HD" if "flac" in codecs.lower() else "SD")

    out = {
        "base_url": base_url,
        "codecs": codecs,
        "mime_type": mime,
        "audio_sampling_rate": sample_rate,
        "bandwidth": bandwidth,
        "pssh": pssh,
        "quality": quality,
        "quality_human": quality,
        "track_type": quality,
        "segments": segments,
    }
    print(json.dumps(out, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    sys.exit(main())
