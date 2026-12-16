#!/usr/bin/env python3
# Spotify OAuth login (pinned librespot==0.0.10 for the session artifact).
#
# Modes:
#   python tools/spotify-login.py [label]                 — full interactive flow (browser + localhost callback)
#   python tools/spotify-login.py --start [label]         — prints {"url": authorize_url} and stashes the PKCE
#                                                         verifier so a DIFFERENT machine can authorize
#   python tools/spotify-login.py --finish <url> [label]  — paste the dead 127.0.0.1 redirect URL the friend
#                                                         received; exchanges the code and stores creds
#
# Stores BOTH:
#   data/spotify-<hash>.json        (librespot session creds — audio downloads)
#   data/spotify-oauth-<hash>.json  (OAuth refresh token — Web API tokens)
#
# Dependency design: --start and the token exchange use only the standard
# library, so link generation works even on a bare python3 with no venv (e.g.
# Render native web service mid-provisioning). librespot is imported lazily
# exactly where the reusable session artifact is created — the one step that
# genuinely cannot be done without it — with a clear actionable error.

import base64
import hashlib
import json
import os
import re
import secrets
import sys
import time
import urllib.parse
import urllib.request
import webbrowser

DATA_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'data')
PORT = 5588
TOKEN_URL = 'https://accounts.spotify.com/api/token'
# Public keymaster client id used across the librespot ecosystem. librespot is
# consulted first when importable; the constant keeps link generation working
# on a dependency-free python3.
FALLBACK_CLIENT_ID = '65b708073fc0480ea92a077233ca87bd'
# Same scope set librespot 0.0.10 hardcodes internally — includes streaming.
SCOPES = [
    'app-remote-control', 'playlist-modify', 'playlist-modify-private', 'playlist-modify-public',
    'playlist-read', 'playlist-read-collaborative', 'playlist-read-private', 'streaming',
    'ugc-image-upload', 'user-follow-modify', 'user-follow-read', 'user-library-modify',
    'user-library-read', 'user-modify', 'user-modify-playback-state', 'user-modify-private',
    'user-personalized', 'user-read-birthdate', 'user-read-currently-playing', 'user-read-email',
    'user-read-play-history', 'user-read-playback-position', 'user-read-playback-state',
    'user-read-private', 'user-read-recently-played', 'user-top-read',
]


def client_id():
    try:
        from librespot.mercury import MercuryRequests
        return MercuryRequests.keymaster_client_id
    except Exception:
        return FALLBACK_CLIENT_ID


def paths(label):
    h = hashlib.sha256(label.encode()).hexdigest()[:12]
    return (
        os.path.join(DATA_DIR, 'spotify-%s.json' % h),
        os.path.join(DATA_DIR, 'spotify-oauth-%s.json' % h),
        os.path.join(DATA_DIR, 'spotify-pkce-%s.json' % h),
    )


def pkce_verifier():
    return ''.join(secrets.choice('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789') for _ in range(128))


def pkce_challenge(verifier):
    digest = hashlib.sha256(verifier.encode('utf-8')).digest()
    return base64.urlsafe_b64encode(digest).decode('utf-8').rstrip('=')


def auth_url(cid, redirect, challenge):
    return (
        'https://accounts.spotify.com/authorize?response_type=code'
        + '&client_id=' + urllib.parse.quote(cid, safe='')
        + '&redirect_uri=' + urllib.parse.quote(redirect, safe='')
        + '&code_challenge=' + challenge
        + '&code_challenge_method=S256'
        + '&scope=' + '+'.join(SCOPES)
    )


def exchange_code(cid, redirect, code, verifier):
    """Authorization-code + PKCE exchange using only the standard library.
    Returns the full token response including the refresh token."""
    body = urllib.parse.urlencode({
        'grant_type': 'authorization_code',
        'client_id': cid,
        'redirect_uri': redirect,
        'code': code,
        'code_verifier': verifier,
    }).encode('utf-8')
    req = urllib.request.Request(TOKEN_URL, data=body, headers={'Content-Type': 'application/x-www-form-urlencoded'})
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read().decode('utf-8'))
    except urllib.error.HTTPError as e:
        detail = e.read().decode('utf-8', 'replace')[:200]
        raise RuntimeError('token exchange failed: HTTP %d — %s' % (e.code, detail))


def persist_session(token_data, cid, creds, oauth_creds):
    """Create the librespot session from the access token and persist both cred
    files: the reusable server-issued session blob (audio) and the OAuth
    refresh material in the format the Web-API refresh path consumes."""
    try:
        import librespot.core
        from librespot.proto import Authentication_pb2 as Authentication
    except Exception:
        raise RuntimeError(
            'librespot is not installed for this python — the worker venv provisioning has not run on this service '
            '(build step: bash tools/provision-worker.sh)'
        )
    creds_obj = Authentication.LoginCredentials(
        typ=Authentication.AuthenticationType.AUTHENTICATION_SPOTIFY_TOKEN,
        auth_data=token_data['access_token'].encode('utf-8'),
    )
    os.makedirs(os.path.join(DATA_DIR, '.cache'), exist_ok=True)
    conf = librespot.core.Session.Configuration(
        cache_enabled=False,
        cache_dir=os.path.join(DATA_DIR, '.cache'),
        do_cache_clean_up=True,
        store_credentials=True,
        stored_credentials_file=creds,
        retry_on_chunk_error=True,
    )
    builder = librespot.core.Session.Builder(conf)
    builder.login_credentials = creds_obj
    session = builder.create()
    user = session.username()
    oauth_material = {
        'access_token': token_data['access_token'],
        'refresh_token': token_data.get('refresh_token', ''),
        'expires_at': int(time.time()) + int(token_data.get('expires_in', 3600)),
        'client_id': cid,
        'token_type': token_data.get('token_type', 'Bearer'),
    }
    with open(oauth_creds, 'w') as f:
        json.dump(oauth_material, f)
    try:
        session.close()
    except Exception:
        pass
    return user


def start(label):
    _, _, pkce = paths(label)
    redirect = 'http://%s:%d/login' % ('127.0.0.1', PORT)
    verifier = pkce_verifier()
    url = auth_url(client_id(), redirect, pkce_challenge(verifier))
    os.makedirs(DATA_DIR, exist_ok=True)
    with open(pkce, 'w') as f:
        json.dump({'code_verifier': verifier, 'redirect': redirect}, f)
    print(json.dumps({'url': url}))


def finish(redirect_url, label):
    m = re.search(r'[?&]code=([^&]+)', redirect_url)
    if not m:
        print(json.dumps({'error': 'no code found in that URL — paste the full 127.0.0.1:5588 redirect URL'}))
        sys.exit(1)
    code = m.group(1)
    creds, oauth_creds, pkce = paths(label)
    if not os.path.isfile(pkce):
        print(json.dumps({'error': 'no pending login — run --start first'}))
        sys.exit(1)
    saved = json.load(open(pkce))
    cid = client_id()
    try:
        token_data = exchange_code(cid, saved['redirect'], code, saved['code_verifier'])
        user = persist_session(token_data, cid, creds, oauth_creds)
        os.remove(pkce)
        print(json.dumps({'ok': True, 'user': user, 'creds': creds}))
    except Exception as e:
        print(json.dumps({'error': str(e) or type(e).__name__}))
        sys.exit(1)


def interactive(label):
    creds, oauth_creds, _ = paths(label)
    os.makedirs(DATA_DIR, exist_ok=True)
    redirect = 'http://%s:%d/login' % ('127.0.0.1', PORT)
    cid = client_id()
    verifier = pkce_verifier()
    url = auth_url(cid, redirect, pkce_challenge(verifier))
    print('\nOpening Spotify login in your browser...')
    print('If it does not open, visit:\n\n  %s\n' % url)
    try:
        webbrowser.open(url)
    except Exception:
        pass
    # Minimal localhost callback server — stdlib only.
    from http.server import BaseHTTPRequestHandler, HTTPServer
    received = {}

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path.startswith('/login'):
                query = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
                if 'code' in query:
                    received['code'] = query['code'][0]
                    self.send_response(200)
                    self.end_headers()
                    self.wfile.write('Login received — you can close this tab and return to the terminal.'.encode('utf-8'))
                else:
                    self.send_response(400)
                    self.end_headers()
                    self.wfile.write(b"Request doesn't contain 'code'")

        def log_message(self, format, *args):
            return

    print('Waiting for Spotify authorization (localhost:%d)...' % PORT, flush=True)
    server = HTTPServer(('127.0.0.1', PORT), Handler)
    while 'code' not in received:
        server.handle_request()
    token_data = exchange_code(cid, redirect, received['code'], verifier)
    user = persist_session(token_data, cid, creds, oauth_creds)
    print('Logged in as:', user, flush=True)
    print('Credentials stored at', creds)
    print('OAuth token stored at', oauth_creds)


def main():
    args = sys.argv[1:]
    if args and args[0] == '--start':
        start(args[1] if len(args) > 1 else 'default')
    elif args and args[0] == '--finish':
        if len(args) < 2:
            print(json.dumps({'error': 'missing redirect url'}))
            sys.exit(1)
        finish(args[1], args[2] if len(args) > 2 else 'default')
    else:
        interactive(args[0] if args else 'default')


if __name__ == '__main__':
    main()
