#!/usr/bin/env python3
# Spotify OAuth login for librespot (pinned librespot==0.0.10 API).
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
# Version note: librespot 0.0.10's OAuth class hardcodes the scope list, keeps
# only the access token internally and has no save_creds/set_scopes. The token
# exchange is therefore performed directly here so the refresh token — which
# the Web-API token refresh path depends on — is actually captured.

import hashlib
import json
import os
import re
import sys
import time
import webbrowser

import requests

import librespot.core
from librespot.core import OAuth
from librespot.mercury import MercuryRequests
from librespot.proto import Authentication_pb2 as Authentication

DATA_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'data')
PORT = 5588
TOKEN_URL = 'https://accounts.spotify.com/api/token'


def paths(label):
    h = hashlib.sha256(label.encode()).hexdigest()[:12]
    return (
        os.path.join(DATA_DIR, 'spotify-%s.json' % h),
        os.path.join(DATA_DIR, 'spotify-oauth-%s.json' % h),
        os.path.join(DATA_DIR, 'spotify-pkce-%s.json' % h),
    )


def exchange_code(client_id, redirect, code, verifier):
    """Authorization-code + PKCE exchange. Returns the full token response,
    including the refresh token librespot's own wrapper discards."""
    resp = requests.post(TOKEN_URL, data={
        'grant_type': 'authorization_code',
        'client_id': client_id,
        'redirect_uri': redirect,
        'code': code,
        'code_verifier': verifier,
    })
    if resp.status_code != 200:
        raise RuntimeError('token exchange failed: HTTP %d — %s' % (resp.status_code, resp.text[:200]))
    return resp.json()


def persist_session(token_data, client_id, creds, oauth_creds):
    """Create the librespot session from the access token and persist both cred
    files: the reusable server-issued session blob (audio) and the OAuth
    refresh material in the format the Web-API refresh path consumes."""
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
        'client_id': client_id,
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
    oauth = OAuth(MercuryRequests.keymaster_client_id, redirect, lambda u: None)
    url = oauth.get_auth_url()
    os.makedirs(DATA_DIR, exist_ok=True)
    with open(pkce, 'w') as f:
        json.dump({'code_verifier': oauth._OAuth__code_verifier, 'redirect': redirect}, f)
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
    client_id = MercuryRequests.keymaster_client_id
    try:
        token_data = exchange_code(client_id, saved['redirect'], code, saved['code_verifier'])
        user = persist_session(token_data, client_id, creds, oauth_creds)
        os.remove(pkce)
        print(json.dumps({'ok': True, 'user': user, 'creds': creds}))
    except Exception as e:
        print(json.dumps({'error': str(e) or type(e).__name__}))
        sys.exit(1)


def interactive(label):
    creds, oauth_creds, _ = paths(label)
    os.makedirs(DATA_DIR, exist_ok=True)

    def on_url(url):
        print('\nOpening Spotify login in your browser...')
        print('If it does not open, visit:\n\n  %s\n' % url)
        try:
            webbrowser.open(url)
        except Exception:
            pass

    redirect = 'http://%s:%d/login' % ('127.0.0.1', PORT)
    client_id = MercuryRequests.keymaster_client_id
    # The OAuth class fires the url callback inside get_auth_url() itself — a
    # manual call afterwards would open the browser twice.
    oauth = OAuth(client_id, redirect, on_url)
    print('Waiting for Spotify authorization (localhost:%d)...' % PORT, flush=True)
    # flow() = print url + wait for callback + exchange — but the built-in
    # exchange discards the refresh token, so replicate it with our own.
    auth_url = oauth.get_auth_url()
    verifier = oauth._OAuth__code_verifier
    oauth.run_callback_server()  # blocks until the redirect lands; sets the code internally
    code = oauth._OAuth__code
    if not code:
        print('authorization failed — no code received', file=sys.stderr)
        sys.exit(1)
    token_data = exchange_code(client_id, redirect, code, verifier)
    user = persist_session(token_data, client_id, creds, oauth_creds)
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
