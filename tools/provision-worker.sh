#!/usr/bin/env bash
# Provision native tooling for the Linux worker (Render/Docker build step).
# - bin/amdl             : Apple Music downloader (linux amd64 ELF)
# - .venv-worker/python  : librespot + pywidevine isolated from system packages
set -euo pipefail

mkdir -p bin
AMDL_SHA256="1a3a4000edd74be98efccf7f611b97d47ef822d8e059805c6aaaef98f0477747"
if [ -f bin/amdl ] && ! echo "$AMDL_SHA256  bin/amdl" | sha256sum -c - >/dev/null 2>&1; then
  echo "[provision] replacing outdated or corrupted bin/amdl"
  rm -f bin/amdl
fi
if [ ! -f bin/amdl ]; then
  echo "[provision] fetching pinned amdl_linux_amd64 v0.1.4"
  curl -fsSL "https://github.com/zhaarey/apple-music-downloader/releases/download/v0.1.4/amdl_linux_amd64" -o bin/amdl
  # The release asset is externally hosted; pin its digest so a replaced or
  # truncated artifact cannot become executable worker code silently.
  echo "$AMDL_SHA256  bin/amdl" | sha256sum -c -
  chmod +x bin/amdl
fi

# SpotiRip (PlayPlay) — optional bonus lane: restores full-audio Spotify for
# DRM-migrated accounts. Strictly non-fatal: if the fetch or the smoke test
# fails (e.g. musl host without gcompat), the lane simply stays disabled and
# the rest of the toolchain is unaffected.
if command -v node >/dev/null 2>&1 && [ -f tools/provision-spotirip.mjs ]; then
  if node tools/provision-spotirip.mjs; then
    echo "[provision] spotirip ok"
  else
    echo "[provision] WARNING: spotirip provisioning failed — PlayPlay lane disabled, continuing" >&2
  fi
fi

if ! command -v python3 >/dev/null 2>&1; then
  echo "[provision] ERROR: python3 is required for Spotify/Amazon native jobs" >&2
  exit 1
fi

python3 -m venv .venv-worker
PIP=.venv-worker/bin/pip

# librespot needs protobuf==3.20.1 while pywidevine needs >=6.33. Install
# pywidevine first, then librespot without dependency resolution plus its
# remaining runtime deps. tools set PROTOCOL_BUFFERS_PYTHON_IMPLEMENTATION=python
# so the old generated protos remain compatible with protobuf 6.x.
"$PIP" install --no-cache-dir --upgrade pip >/dev/null
"$PIP" install --no-cache-dir "pywidevine==1.9.0"
"$PIP" install --no-cache-dir --no-deps "librespot==0.0.10"
"$PIP" install --no-cache-dir \
  "requests==2.34.2" "websocket-client==1.9.2" "zeroconf==0.151.5" \
  "PyOgg==0.6.14a1" "PyYAML==6.0.3" "Unidecode==1.4.0" \
  "pycryptodomex==3.24.0" "defusedxml==0.7.1" "cryptography==46.0.5"

# Verification must mirror runtime reality: the TypeScript spawns always set
# PROTOCOL_BUFFERS_PYTHON_IMPLEMENTATION=python (pure-python protobuf accepts
# librespot's old generated descriptors alongside pywidevine's protobuf 6.x).
# Test with the same env — and test it for real: a bare `cmd && echo` chain is
# exempt from `set -e`, so a failing import would pass silently otherwise.
for mod in librespot pywidevine; do
  if PROTOCOL_BUFFERS_PYTHON_IMPLEMENTATION=python .venv-worker/bin/python -c "import $mod" 2>/dev/null; then
    echo "[provision] $mod ok"
  else
    echo "[provision] ERROR: $mod import failed with the runtime protobuf workaround — native Spotify/Amazon tooling will not run" >&2
    exit 1
  fi
done
