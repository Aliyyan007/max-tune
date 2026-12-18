"""
Mint a keymaster `streaming`-scoped Spotify access token from a stored
librespot session blob.

Migrated accounts refuse PlayPlay licenses for the raw login5 access token
that go-librespot-based clients send to spclient (bare 403), while the
scoped token librespot-python mints on a live AP session receives real
licenses (200 + obfuscated key). This helper opens a short-lived AP
session, mints the scoped token and writes it to --out for the
Authorization-rewrite proxy to serve.

Usage:
    python tools/spotify-km-token.py --creds data/spotify-env-session.json --out <file>
"""

import argparse, json, os, sys

os.environ.setdefault("PROTOCOL_BUFFERS_PYTHON_IMPLEMENTATION", "python")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--creds", required=True, help="librespot-python stored session json")
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    import librespot.core
    session = librespot.core.Session.Builder().stored_file(args.creds).create()
    try:
        token = session.tokens().get("streaming")
    finally:
        try:
            session.close()
        except Exception:
            pass
    if not token:
        raise SystemExit("km_token_empty: tokens().get('streaming') returned nothing")
    tmp = args.out + ".tmp"
    with open(tmp, "w") as f:
        f.write(token)
    os.replace(tmp, args.out)
    print(json.dumps({"ok": True, "len": len(token)}))


if __name__ == "__main__":
    main()
