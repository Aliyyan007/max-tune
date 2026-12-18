# Max Tune — agent notes

## What this is

Max Tune is Aliyyan's substantial multi-platform evolution of the original Qobuz-DL frontend, extended to six music platforms behind one adapter layer:

- **Platform adapters** — `lib/platforms/{deezer,tidal,spotify,apple,amazon}.ts`; Qobuz
  wraps the existing `lib/qobuz-dl-server.tsx` functions. All normalize provider
  responses into the Qobuz-shaped types the UI already renders.
- **Routing** — every API route reads `?source=` (`lib/platforms/index.ts`) and
  `Service-Tokens`/`Token-Country` headers (`lib/service-tokens.ts`).
- **Downloads are server-side** — client POSTs a `DownloadSpec` to
  `POST /api/download-file` → gets a job id → navigates to `GET
  /api/download-file?job=<id>` so the browser's download manager owns the file.
  `lib/server-download.ts` resolves provider audio, decrypts (Deezer blowfish,
  Amazon Widevine), tags via `ffmpeg-static` and streams. Progress/cancel via
  `GET|POST /api/job-status`. No client ffmpeg.wasm.
- **Download pipeline architecture** (post-refactor): one resolver
  (`produceTrackStream`) per source — downloads are STRICTLY single-platform:
  no cross-platform audio substitution. Region locks, entitlement walls and
  preview-only tiers return honest errors (user picks another platform
  deliberately; metadata/search fallback still lives in the adapters). Output:
  `A` passthrough (no work), `B` streaming FLAC/MP3 retaggers
  (`lib/media-taggers.ts` — exact Content-Length, zero ffmpeg), `D` staged-file
  (one ffmpeg pass to a temp dir → `Content-Length` + `Range` resume via a
  10-min `stagedRegistry`; streamable inputs feed ffmpeg's stdin live — no
  drain-then-encode serial pass). Streaming A/B outputs are tee'd to disk so
  EVERY path supports Range-resume. Resolver claims are never trusted — the
  real container is sniffed from magic bytes (`sniffExt`) before the output
  ext is chosen. Plain-URL sources are wrapped in `resilientStream`
  (Range-reconnect on CDN drops + 120s idle watchdog; reconnects are
  serialized, spaced with exponential backoff, and dedup a full-replay response). Deezer's CDN CL can
  over-promise ~4B (`tailPad`) and `Blowfish.PADDING.NULL` strips trailing
  zeros per block — decoded blocks must be re-padded to 2048. All stream
  chains use `stream.pipeline` — bare `.pipe()` was the crash-on-error and
  leaked-socket bug. Preview detection: resolver flags + qobuz returned
  `duration` + a ~64kbps×duration size floor. Hidden/truncated previews still
  fail; when full native access is unavailable, Tidal/Deezer/Spotify/Apple may
  fall back only to the SAME provider's authorized preview asset and the artifact
  is visibly marked `(Preview)` with preview metadata. Pure region exhaustion is
  not preview-masked: it returns a clear region-limitation error.
  **Previews are ephemeral**: they are NEVER written to the R2 cache nor the
  `cache:index` (the old per-job `…/preview/job-<id>` objects could never even
  be cache hits — pure pollution). The live worker lane IS the preview's only
  artifact store (`previewArtifactResult` in worker/index.ts); after the session
  TTL the artifact is gone and repeat downloads re-produce. Cache reads treat
  any legacy preview object as a miss (`isPreviewObjectKey` in download-cache.ts).
- **Decode-validation gate**: every file-producing output path (including
  passthrough) runs a full ffmpeg decode scan (`validateProducedAudio` in
  server-download.ts) before the artifact can publish or complete. Bitstream
  damage — observed: transient wrapper/network fragment corruption producing a
  full-length but statically broken ALAC that then cache-poisoned every
  re-download — throws a retryable 'network'-class error so the queue
  re-produces instead of serving poison. Inconclusive scans (ffmpeg can't run,
  timeout) NEVER fail jobs; `DECODE_VALIDATE=0` is the escape hatch. The gate
  cannot catch grammatically-valid-but-acoustically-wrong frames. Apple also
  scans each amdl-produced ALAC candidate inside `downloadAppleNative` BEFORE
  accepting that quality tier; persistent damage (observed on Indila — Love
  Story) reproduces once, then falls to AAC as the best valid Apple rendition
  instead of retrying poisoned ALAC forever. Explicit FLAC/WAV/ALAC recipes are
  rejected when probe evidence shows the platform supplied lossy audio — never
  package lossy audio in a cosmetic lossless container. `SOURCE` remains the
  default and preserves the native bitstream/container.
- **Spotify** downloads resolve through three lanes in order (all in
  `lib/platforms/native-tools.ts`, wired in `rawProduce` in server-download.ts):
  1. **Web-session Widevine lane** (`downloadSpotifyViaWebSession`) —
     `tools/spotify-widevine.py`: the web player's own acquisition path.
     Proven end-to-end 2026-12-18: Spotify's license service keys its answer
     on SESSION CLASS — a token minted from a real `sp_dc` browser cookie
     (`open.spotify.com/api/token`, TOTP-signed) receives REAL Widevine keys;
     every AP/keymaster/librespot-class token receives DECOY keys (license
     200, key decrypts to garbage AAC) regardless of scope, device, or
     headers. The tool registers the play over the dealer WebSocket (the
     web player's own registration — populates `file_ids_mp4` and keeps the
     account off the enforcement radar), then `clienttoken` (bound to the
     `sp_t` cookie via `js_sdk_data.device_id`) → `widevine-license/v1/audio/
     license` → storage-resolve → `ffmpeg -decryption_key` → full decode scan
     (decoy keys demux fine — only decoding exposes them). Premium sessions
     serve fmt 11 (256k AAC, full track); free sessions serve fmt 10 (128k).
     **Lossless**: FLAC entries (fmt 22 = 24-bit, 17 = 16-bit ~700kbps) live
     in a SEPARATE manifest — `track-playback/v1/media/...?manifestFileFormat=
     file_ids_mp4flac` (the dealer-pushed manifest never carries them). The
     account IS lossless-eligible (entries + CDN download both work) but the
     license service grants FLAC keys ONLY to L1-certified devices — every
     L3 WVD gets a bare 403 (verified across 40+ devices). The tool probes
     FLAC first, falls back to AAC with a `note` field in its result, and
     automatically produces real `.flac` the moment an L1 `spotify-device.wvd`
     is supplied. FLAC file PSSHs come from the file's moov box, not the
     seektable — the tool Range-fetches the head for it before paying the
     full download. CDN fetches must send a browser UA (Python-urllib is
     403'd). OGG Vorbis is unreachable regardless — the legacy AP audiokey
     is dead on migrated accounts and PlayPlay tokens are burned.
     Inputs: `data/spdc-web-session.json` (`{sp_dc, sp_t, account}` — named
     without the `spotify-` prefix so the librespot cred scan ignores it; from
     env `SPOTIFY_WEB_SESSION_JSON`, Redis `session:spotify-web`, or admin
     action `import-spotify-web-session`) + `data/spotify-device.wvd`
     (`SPOTIFY_DEVICE_WVD_B64` / `session:spotify-wvd`; an emulator-extracted
     Amazon .wvd is 403-refused — use a real Samsung device file). `sp_dc`
     lasts ~1 year but CAN be revoked; death surfaces as `spotify_web_auth`
     → 6h `webSession` evidence block + operator re-import. Re-login path
     used originally: Spotify email OTP to the account's Gmail (6-digit code,
     no password) driven through CDP on a phone.
  2. **PlayPlay lane** (`downloadSpotifyViaSpotirip`) — `bin/spotirip-lossless`
     (mcbabel/SpotiRip-Lossless, provisioned at build time by
     `tools/provision-spotirip.mjs` — pinned version + sha256, never committed;
     `npm run provision:spotirip` for local dev). Spotify migrates accounts off
     the legacy audio-key protocol onto PlayPlay licenses server-side; this lane
     performs the license flow official clients use, so migrated accounts are
     exactly what it serves. Credentials auto-derive from the connected
     librespot session blob (same reusable-credentials bytes, go-librespot file
     shape) into `data/playplay-creds.json` during hydration — deliberately NOT
     named `spotify-*` so the librespot session scan never picks it up.
     Explicit device-code creds can be imported via admin action
     `import-spotify-playplay` (Redis `session:spotify-playplay` wins over the
     derivation). Error taxonomy: license refusal → entitlement (terminal,
     honest preview), rate limit/transport → network (queue retry), session
     rejection → auth. Refusal verdicts skip the lane for 6h (`playPlay`
     evidence axis — independent from the legacy `fullAudio` axis; enforcement
     flaps in waves, so do not use the 24h legacy TTL here). The lane is
     serialized with the legacy daemon through `withLibrespotLock` — parallel
     license requests on one account are the 429 trigger. Note the binary is
     CGo/glibc-linked: musl images need `gcompat + libstdc++` (worker
     Dockerfile already installs them).
     **Client-identity override**: the embedded (version, token) pair inside the
     binary burns in waves. `data/playplay-client.json`
     ({client_version, app_version, playplay_version, token}) hex-patches that
     blob in place before each run (`lib/spotirip-client-meta.ts`, applied
     inside the lane lock). Ship a new pair via admin action
     `import-playplay-client`, kv `session:spotify-playplay-client`, or
     `SPOTIRIP_CLIENT_JSON` env at provision time — no release needed.
     `tools/probe-playplay.mjs` probes any candidate triple against the live
     endpoint (403 empty = refused, 403+`0803` = burned token, 500 = invalid,
     200 = granted).
     **Scoped-auth rewrite proxy** (proven 2026-12-18, real OGG_VORBIS_320):
     playplay also keys its grant on the *auth-token class*. SpotiRip sends
     the raw `login5.AccessToken()` → migrated accounts get bare 403 on
     `/playplay/v1/key`, while a keymaster `streaming`-scoped token minted on
     a live AP session gets 200 + real key. `downloadSpotifyViaSpotirip`
     therefore mints that token (`tools/spotify-km-token.py`, needs the
     librespot session blob — falls back to a plain run when mint fails) and
     spawns `tools/spotify-pp-proxy.py`, a loopback CONNECT proxy that
     TLS-terminates `*-spclient.spotify.com` with a local CA + `*.spotify.com`
     leaf (certs in `data/pp-proxy/`, generated once via `cryptography`) and
     rewrites only `/playplay/` Authorization headers; everything else is
     raw-tunneled. Go's http.DefaultTransport honors `HTTPS_PROXY`; trust is
     `certutil -user -addstore Root` on Windows, `SSL_CERT_FILE=<bundle>`
     (CA + system roots) on unix — do NOT set SSL_CERT_FILE on Windows, the
     bundle there carries no system roots so every real cert fails. The
     proxy de-chunks request bodies (Go streams protobuf POSTs with
     `Transfer-Encoding: chunked`). Proxy lifetime = one download, loopback
     only. FLAC stays entitlement-gated server-side (`hifi_status: NONE` —
     market/account rollout) so the lane requests `best` and SpotiRip falls
     back to OGG_VORBIS_320 itself; that refusal is per-format, not a lane
     failure.
  3. **Legacy lane** — persistent librespot daemon
     (`tools/spotify-native.py --daemon` + `SpotifyDaemon`) — session stays
     warm; per-track cost is just the CDN fetch. Still serves accounts Spotify
     has not yet migrated; `drm_migrated` verdicts skip it for 24h.
  When the lanes fail, a deterministic verdict (DownloadError) wins over a
  plain legacy-lane error.
- **Quality is always max** — internal tier `'27'`, mapped per provider
  (Spotify→VERY_HIGH/320kbps Ogg Vorbis through the current librespot path,
  Amazon→Max, Apple→alac-hi, Tidal→HI_RES_LOSSLESS…). There is
  intentionally no user-facing quality setting; users pick **platform → codec**
  in Settings (`SOURCE` = keep the native format is the default).
- **Admin panel** — invisible: double-click the tiny dot bottom-right →
  `ADMIN_PASSWORD`. Manages the credential pool (`lib/token-pool.ts`, persisted
  in `data/token-pool.json`) and the Spotify OAuth connect flow. Pool entries
  carry best-effort region/tier/full-audio capability metadata learned from
  provider sessions and real download attempts. Qobuz/Deezer/Tidal/Apple/Amazon
  playback accounts rotate per download; known free-tier accounts are
  deprioritized and full-audio-blocked accounts are last-resort preview
  candidates. Spotify `clientId:secret` pool entries are metadata credentials,
  not playback accounts — Spotify full audio still uses the single connected
  OAuth/native session.

## Theme CSS

- Theme variable scopes (`.dark`, `.purple`, `.pink`, etc.) in `app/globals.css`
  must remain outside Tailwind's `@layer` blocks. Tailwind v3 tree-shakes custom
  layered selectors according to scanned content, while these classes are applied
  dynamically by `next-themes` and the admin-controlled default. When the color
  names stopped appearing in scanned TSX files, `.purple` and `.pink` were omitted
  from production CSS and those themes silently fell back to the light `:root`
  variables. Do not move the theme scopes back into `@layer` unless every dynamic
  theme class is explicitly safelisted and the compiled CSS is checked.

## Local run quirks (Windows, apostrophe in path)

- The project path contains `'`. The upstream `next-metadata-route-loader`
  apostrophe bug is patched by `tools/apply-patches.mjs` during `postinstall`;
  build from the real checkout root. Do **not** map the checkout itself to a
  `subst` drive root (`Q:\`) and build there: Next then emits manifest keys with
  a doubled drive separator, omits the stylesheet link from prerendered HTML,
  and the UI appears completely unstyled. If a subst workaround is ever needed,
  map the parent directory and build from a nested project path instead.
- `C:\Users\*\AppData\Local\Temp\msdtadmin` is unreadable → a glob over Temp fails
  the build. Set `$env:TEMP="$PWD\.tmp"; $env:TMP="$PWD\.tmp"` for builds.
- If `npm install` stalls on `ffmpeg-static`'s postinstall (GitHub download),
  run `npm install --ignore-scripts` then copy `ffmpeg.exe` from a sibling
  install, or just re-run `npm install` later.
- Windows can transiently deny deletion of ffmpeg/stream temp directories after
  an abort (`EPERM` on `stage-*`) because process/AV handles close slightly
  later. Worker/abort/finally cleanup must use `rmrfSafe` from
  `lib/temp-cleanup.ts`; a raw throwing `fs.rmSync` in those paths can kill the
  worker and strand every queued download.

## Global recent-downloads feed + radio player

- **Server-side global registry** (`lib/recent-downloads-server.ts`): Redis list
  `recent-downloads` in queue mode, `data/recent-downloads.json` otherwise. NOT
  per-user, NOT clearable — whatever anyone downloads appears for every visitor.
- **Recording is server-side only**, at two authoritative points sharing one
  extraction helper `recordGlobalFromJob(j)`: (1) the worker completion hook in
  `worker/index.ts` (covers live-handoff jobs the browser never re-requests),
  (2) the artifact redirect in `app/api/download-file/route.ts` (covers
  direct/non-queue mode). Dedupe is by `source:trackId` at read time; repeat
  downloads bump the entry to the top. Entries carry `artifactKey` (the R2
  object key) so playback URLs can be re-presigned long after job hashes expire.
- **Public read API**: `GET /api/recent-downloads` (no-store). Client library
  `lib/recent-downloads.ts` only fetches — there is intentionally no client
  write/clear path anymore.
- **Playback**: `GET /api/radio-stream?key=<source:trackId>` is the radio
  resolver. A full MP3 artifact is streamed directly from R2 (zero web
  bandwidth). Preview artifacts and browser-incompatible masters — notably
  Apple ALAC-in-MP4 — are resolved again by recording match through
  `RADIO_SOURCES` (default `deezer,tidal,qobuz`) in lazy priority order.
  Matching/scoring is centralized in `lib/track-match.ts` (fresh-test title
  noise is stripped); Deezer is proxied/decrypted as lightweight MP3, while
  Tidal/Qobuz are redirected only after full-length entitlement/size checks.
  The exact artifact remains the final fallback. This is playback-only:
  download jobs remain strictly single-platform. Player is
  `components/recent-player.tsx`, a hidden HTML5 `<audio>` engine that follows
  the newest feed item, retries transient failures, and waits for a real user
  gesture when autoplay is blocked. Browser-class mobile devices pause radio
  playback while their page is hidden/backgrounded and resume only playback that
  was actually playing when the user returns; desktop background playback is
  unchanged. `components/player-volume.tsx` is the
  compact always-visible header mute control persisted through
  `lib/player-store.ts`: fine-pointer devices reveal the slider on
  hover/focus like YouTube, while coarse-pointer devices reveal it on tap and
  auto-hide it after 3s without interaction; iOS shows a device-volume hint
  because software volume is unavailable there.
- **Artwork**: recent-feed artwork is restricted to approved provider artwork
  hosts and rendered through the validated image proxy. `GET
  /api/recent-downloads` also repairs missing/broken artwork server-side via
  `lib/recent-artwork-repair.ts` when same-platform metadata has usable art.
- **Progress UX**: the bar completes at 100% the moment the finished artifact
  is handed to the browser (`liveStarted` handoff in download-job.tsx) — the
  cloud publish afterwards is invisible plumbing and must not reintroduce
  upload wording or percent regression.

## Verification

```bash
npx tsc --noEmit && npx eslint .          # types + lint
$env:TEMP="$PWD\.tmp"; $env:TMP="$PWD\.tmp"; npx next build   # prod build
npx next start -p 3100                    # prod server
$env:BASE="http://localhost:3100"; node tools/smoke-test.mjs   # credential-light smoke
$env:BASE="http://localhost:3100"; node tools/test-suite.mjs  # strict e2e suite (needs provider credentials)
```

The suite exercises search/album/artist/download (incl. ffprobe container +
embedded-art checks), admin auth, and the album-zip flow for every platform.

## Apple pipeline (native-lite decryptor fleet + amdl)

- **Downloads**: `bin/amdl.exe` / `bin/amdl` (zhaarey apple-music-downloader)
  produces ALAC/AAC from Apple's own CDN. It needs a service speaking the
  wrapper HTTP API (`/m3u8 /key /license /lyrics /status /token`) plus a
  media-user-token. Use upstream amdl v0.1.4+ binaries (hashes in
  `bin/checksums.txt`); verify release assets before replacing.
- **The decryptor fleet is the ONLY source of decryption capacity.** The legacy
  QEMU wrapper-lite and the static `APPLE_WRAPPER_URL` endpoint configuration
  are gone entirely — dead static entries burned their full probe timeout in
  every download's preparation phase. Decryptors are standalone services
  (repo `apple-decryptor-max-tune`) that run AMDL-Web native-lite on loopback,
  front it with a Bearer-authenticated proxy, and self-register through the
  authenticated `/api/fleet` control plane with 45s heartbeats. Registration
  lives in Redis hash `applewrappers`; entries staler than ~120s are ignored.
  There is no admin-panel wrapper URL setting anymore — a decryptor joins by
  heartbeating, leaves by stopping.
- **Per-download flow** (all in `downloadAppleNative`, lib/platforms/native-tools.ts):
  registered decryptors are probed in parallel (a dead/sleeping one must not
  serialize its timeout), a fresh media-user-token is fetched live from a
  healthy decryptor when no job/pool token exists (decryptor sessions rotate
  tokens continuously, so a live answer is always fresher than any copied
  snapshot; the static `APPLE_MEDIA_USER_TOKEN` env is merely a fallback),
  serveability is probed per region, an atomic Redis lease is acquired per
  decryptor (capacity = each registration's maxConcurrency, clamped 1-8), and
  amdl talks to the decryptor through a short-lived loopback proxy
  (`openWrapperProxy`) that injects Bearer auth — amdl itself cannot send
  custom headers. Leases are renewed while the job lives and released in
  finally; the lane-wide admission cap is `appleLaneInflightCap` in
  apple-capacity.ts (sum of registered capacity, floor 1).
- **Region locks**: each decryptor decrypts only what its account's storefront
  licenses (`/status` → regions). On a lock the track is re-resolved under a
  different per-region adamId (equivalents → ISRC → title search); genuinely
  absent means an honest region error, never cross-platform substitution.
- amdl needs `media.get-m3u8-mode: "all"` and canonical
  `…/album/<collectionId>?i=<trackId>` URLs — bare `/song/<id>` 404s. Keep
  `general.max-memory-limit` tiny (default 1MB) so large hi-res jobs stream
  to disk instead of buffering in memory.
- The quality ladder is metadata-aware: amp-api audioTraits decides whether a
  hi-res probe is even meaningful. Decode validation remains mandatory; corrupt
  renditions are remembered for 24h and AAC fallback is warmed in parallel.
- **Decryptor service internals** live in the separate repo: session files ARE
  the Apple credential (created by a one-time local login), synced as an
  AES-256-GCM archive through additive `/api/fleet` relay actions into R2 —
  the main system stores ciphertext it cannot read, and boot-time restore makes
  redeploys/restarts zero-touch. The Apple account session is never configured
  in this repo or its env; the fleet shared key only authenticates Max Tune's
  own services to each other.

## Upstream API architecture (per platform)

- **Spotify** — primary path is the web-player's own federation gateway
  (`api-partner.spotify.com/pathfinder/v2/query`) behind an **anonymous
  web-player token** (`lib/platforms/spotify-partner.ts`): server-time →
  rotating TOTP secrets (`secretDict.json`, XOR `(i%33)+9`, latest version) →
  `open.spotify.com/api/token`. Persisted ops used: `searchDesktop`,
  `getAlbum`, `getTrack`, `queryArtistOverview`, `queryArtistDiscography(All)`
  — one call returns complete artist discography/top-tracks/bio; no dev-app
  429s. The public Web API (`client_credentials`) remains as fallback — op
  hashes that go stale get auto-disabled (`pfOpDead`) after 'Invalid query
  hash' responses. Search rows lack `isrc`/`trackNumber`; bounded `getAlbum`
  calls per unique album fill album stats AND piggyback track positions.
  Federation returns partial `errors[]` alongside data — only fail when
  `data` is absent entirely.
- **Deezer** — primary is `www.deezer.com/ajax/gw-light.php` methods
  (`deezer.pageSearch/pageAlbum/pageArtist`) with an anonymous session
  (cookie + checkForm from `deezer.getUserData`). One call = full metadata.
  `pageSearch` album/track nodes lack duration+genre → bounded `pageAlbum`
  enrichment per unique album. Artist discography pagination stays on the
  public REST API (`/artist/{id}/albums`) — `pageArtist`'s ALBUMS section
  ignores paging params.
- **Apple** — metadata is the official catalog API
  `api.music.apple.com/v1/catalog/{storefront}` with a dev JWT scraped from
  music.apple.com's JS bundle (`apple-index.js`, `iss: AMPWebPlay`). Real
  totals/pagination, genres, ISRC, durations. Gaps filled by bounded detail
  calls: album duration = sum of `/albums/{id}` tracklist (cached), artist
  ids via `/songs/{id}` relationships (search rows carry neither). iTunes
  Search API kept as fallback. Artist images do not exist anywhere in Apple's
  APIs — honest placeholder.
- **Tidal** — public metadata uses legacy v1 catalog endpoints authenticated with
  an OAuth client-credentials token (`TIDAL_CLIENT_ID`/`TIDAL_CLIENT_SECRET`, or
  the compatibility device client when unset). User bearer sessions are still
  required for playback. Genre is genuinely absent from Tidal's catalog API —
  don't fabricate.
- **Amazon** DIRECT-PATH UPDATE (current): metadata/search/albums and download
  resolution now use the direct signed mobile API first (amazonSearchDirect/
  amazonMuseLookup in lib/platforms/amazon.ts + tools/amz-manifest.py):
  textsearch/muse/getDashManifestsV2 POSTs signed with the session ADP token +
  RSA key (x-adp-signature over method/path/date/body/adp_token; the exact
  signed bytes and the full coral header set incl. content-encoding: amz-1.0
  are required or Amazon answers UnknownOperationException). AMAZON_SESSION_JSON
  must be the FULL mobile export (adp_token, device_private_key_pem,
  customer_id, device_serial/type, website_cookies). MPD init/media ranges
  often have one-off-box gaps; amz-manifest.py normalizes them into a
  contiguous byte-exact cover. Widevine keys prefer the local pywidevine path
  when data/amazon-device.wvd exists. The hosted gateway is fallback-only
  behind a 5-minute circuit breaker. Original gateway notes:
**Amazon** (legacy gateway) — hosted gateway (`amz.dezalty.com`) + optional mobile session JSON.
  Gateway JWT expiry is detected locally; refresh uses the exported website
  cookies, then the fresh credential is mirrored through the Redis-backed token
  pool for web/worker sharing. The admin `import-amazon-session` action stores
  a full session export in the encrypted Redis bridge when env provisioning is
  impractical; malformed/partial env or file copies must not shadow that valid
  shared copy. Widevine licenses use the signed mobile
  `getLicenseForPlaybackV2` path in `tools/amz-license.py` and are validated
  before media bytes download. `CUSTOMER_NOT_ELIGIBLE`/`REQUEST_BLOCKED` are
  honest plan or per-track availability failures, not token-refresh bugs.
  Track rows lack ISRC — honest gap.
- **Downloads** — upstream byte fetches retry transient net errors
  (`axiosBuf` in server-download.ts: ECONNRESET/ETIMEDOUT/5xx, 8 backoff-spaced
  tries by default). Plain-URL streams default to 16 Range reconnects with a
  120s idle watchdog; completed live-lane artifacts remain available for 5min
  and dead lanes redirect browser retries to the durable R2 artifact. A CDN
  mid-read reset previously killed whole album zips.

## Known credential-dependent behavior

- **Spotify audio downloads** (librespot via `tools/spotify-native.py` +
  OAuth session) are independent of the metadata path — unaffected by any
  pathfinder hash rotation.
- **Apple** first tries the decryptor-fleet+amdl native path when a decryptor
  is registered in the fleet. If that path is
  unavailable or fails terminally, the same-provider iTunes preview may be
  served as a clearly labeled degraded artifact; it is never represented as a
  full track. With a decryptor + media token on an active Apple Music subscription,
  amdl decrypts at the account's region; cross-region adamIds get re-resolved
  in the serving wrapper's storefront (itunes `country=<region>`) — still the
  same platform, never another provider's audio.
- **Tidal** may similarly serve its own anonymous/web preview when full-track
  entitlement is absent. OAuth refresh tokens are client-bound: manually copied
  web-player/other-app refresh tokens cannot be renewed with Max Tune's
  device-link client (`invalid_client` is diagnostic, not a transient outage).
  Use Admin → Connect Tidal so the access and refresh tokens are issued to the
  same client; the device flow requests `r_usr w_usr w_sub`, and refresh grants
  inherit scope rather than re-sending it. Tidal retired the old Android TV
  device client: playback sessions minted through it fail with HTTP 404
  subStatus 4022 even while `/sessions` still succeeds. After a client update,
  the user must reconnect once; refreshing cannot migrate a refresh token
  across OAuth clients. This operator-actionable auth failure deliberately
  bypasses preview fallback so the reconnect instruction is not hidden behind
  a 30-second artifact. Playback resolution now prefers the current v2
  `openapi.tidal.com/v2/trackManifests/{id}` JSON:API endpoint with one
  format per request (`FLAC_HIRES`/`FLAC`/`AACLC`/`HEAACV1`,
  `manifestType=MPEG_DASH`, `uriScheme=DATA`, `usage=PLAYBACK`,
  `Accept: application/vnd.api+json`). The endpoint returns
  `data.attributes.uri` as a data URL; format-specific requests keep one DASH
  representation so the legacy segment assembler remains valid. The legacy v1
  postpaywall endpoint is only a compatibility fallback. Some high tiers may
  answer `application/vnd.tidal.emu` with a license token — treat that as a
  deterministic DRM boundary and descend only to lower authorized unprotected
  tiers. **Amazon** free-tier tokens surface
  the platform's own eligibility/entitlement error — honest failure, not a bug.

## Normalization pitfalls (hard-won)

- **`getType` must not rely on `albums_count` alone** — `JSON.stringify` drops
  `undefined` fields, so an artist card whose count is unknown arrives with no
  `albums_count` key at all → got misclassified as an album → `album.genre.name`
  crashed the whole page on the artists tab. `getType` now also matches artists
  structurally (`name` without `title`). Keep undefined-count semantics on
  `QobuzArtist.albums_count` (`undefined` = unknown → "Releases"; `0` = real
  zero → "0 Releases") — don't revert it to always-0 or this recurs.
- **`parseArtistData` is Qobuz-array-only** — adapters return `releases` as a
  keyed object; guard with `Array.isArray` before touching `.length`/`.forEach`
  or every non-Qobuz artist dialog throws into the catch toast.

## Production queue architecture (current)

- Queue mode is active when `UPSTASH_REDIS_URL` + `UPSTASH_REDIS_TOKEN` (or
  their `UPSTASH_REDIS_REST_*` aliases) are set. Optional indexed standbys
  (`UPSTASH_REDIS_URL_2`/`TOKEN_2`, up to 16) or `UPSTASH_REDIS_ACCOUNTS` JSON
  form a per-process failover pool. Only deterministic quota/auth rejections
  fail over long-term; generic transient rate limits use a much shorter cooldown,
  and ambiguous network errors never fail over because the accounts are
  independent databases and replaying a possibly committed write would create
  split-brain state. Failover is sticky for a cooldown and preserves availability
  for new work, but it cannot migrate jobs already stored in the exhausted
  account. Job enqueue is a single Lua script so the critical
  create+push transition is atomic across that boundary. Job state lives in
  Redis hashes `job:<id>`; queue lists contain only ids. Claims, cancellation,
  delayed retry, heartbeats, and stale recovery are Lua scripts in
  `lib/queue.ts` — do not replace them with non-atomic RPOP/ZADD sequences.
- Workers use file-backed production (`stageToFile`) and streamed R2 uploads
  (`cachePutFile`). Do not reintroduce `produceTrackBytes`/`tagAndEncode` in
  worker hot paths; those buffer whole tracks and tagged outputs in memory.
- Stale-lease recovery is bounded by `JOB_MAX_ATTEMPTS`. Once the final claimed
  attempt loses its lease, the job must fail terminally instead of requeueing
  forever; otherwise one repeatedly crashing worker job can restart-loop the
  whole service.
- Album ZIPs are queue jobs too (`kind=zip`) and are written by
  `lib/album-zip-produce.ts` as valid store-only ZIPs on disk. Python
  `zipfile.testzip()` validation passed locally; keep CRC/central-directory
  validation before publishing.
- R2 cache keys are stable output recipes (`cacheKeyFor`/`zipCacheKeyFor`), not just
  provider+id+codec. User/operator-controlled output choices (codec, bitrate,
  metadata enabled, artwork processing) are part of the identity, but mutable
  provider metadata snapshots are not: light search rows are enriched later, and
  treating label/UPC/artwork/display strings as identity made the same recording
  miss cache merely because the second request carried fuller metadata. New track
  writes use v8 stable recipes; `legacyCacheKeyFor` remains a read-only fallback
  for exact pre-v8 artifacts. Raw credentials must never appear in keys;
  request-supplied audio credentials contribute only an opaque credential-scope
  hash so one user's entitled artifact cannot become another user's cache hit.
  Pool/env credential jobs intentionally share the pool-scoped cache.
- Track and album-zip POSTs reserve Redis dedupe keys derived from those output
  recipes for the job-state lifetime; duplicate browser/client submissions attach
  to the existing job instead of occupying another queue slot. `GLOBAL_MAX_INFLIGHT`
  (default 3) is enforced atomically inside the claim Lua across all worker
  processes, and multi-capability workers claim the oldest head across their
  capability queues rather than priority-starving one platform. Autocomplete searches
  pass `light=1`, which skips nonessential per-item enrichment; submitted
  searches render light rows first and merge the fully enriched response when
  it arrives. Homepage "recently downloaded" entries come from the server-side
  global registry described above, not per-browser localStorage.
- Queue-mode GET endpoints are intentionally non-blocking. Clients poll
  `/api/job-status` and only call GET after `stage=done`; the GET redirects to
  a freshly presigned artifact URL. Long-polling the web service defeats the
  split. Browser clients use navigation for queue artifacts because cross-origin
  R2 redirects are not fetchable without bucket CORS; do not regress this into
  a `fetch()`-only path.
- Track workers expose a tokenized `/live/<job>` endpoint only after the output
  file is completely produced and duration/size-validated. The browser may read
  that exact finished temp file while `cachePutFile` uploads it to R2 in
  parallel. This is a complete-artifact fast lane, not partial-object streaming:
  do not move the handoff earlier into production unless cancellation, partial
  download failure, backpressure, and container finalization are redesigned
  deliberately. `WORKER_PUBLIC_URL` and the shared job-encryption secret derive
  the HMAC URL token; `LIVE_MAX_STREAMS` bounds direct streams and normal R2
  delivery remains the fallback. Browser handoff must go through the same-origin
  `/api/download-file?job=<id>&live=1` redirect without a client-side probe:
  the endpoint already falls back to the published artifact when appropriate,
  while slow production probes can suppress the handoff entirely. A
  programmatically clicked direct cross-origin worker anchor can be ignored by
  Chrome even when the CORS HEAD probe succeeds, leaving no download at all.
  Once accepted, live streams must not be killed merely because the session TTL
  used for new handoffs expires; use the separate idle/maximum stream limits so
  slow large downloads can finish. Workers clear `liveReady` on terminal success,
  and the web endpoint must prefer the published R2 artifact once it exists —
  the worker lane is only a pre-publication fast path, not a replacement for CDN
  delivery.
- The legacy `/api/stream-audio` route performs provider work in the web process
  and is disabled in production unless `ENABLE_LEGACY_STREAM_AUDIO=1`. Keep new
  download work in queue workers.
- Request-supplied Apple wrapper URLs are ignored in production unless
  `ALLOW_USER_APPLE_WRAPPER=1`; arbitrary wrapper endpoints are a blind-SSRF
  primitive. Prefer operator env/admin configuration.
- Redis-inline results are development-only. Production workers fail if R2 is
  absent unless `ALLOW_INLINE_RESULTS=1` is explicitly set; `/ready` also fails
  in production when artifact storage is absent rather than accepting jobs that
  cannot complete. `cache:meta` entries intentionally share the lifetime of the
  LRU index (no independent 30d TTL); expiring size metadata separately made
  `cache:total` drift upward. Eviction falls back to an R2 HEAD for legacy
  entries missing size metadata before subtracting bytes.
- `/api/health` is Render's continuous liveness probe. Its queue-depth portion
  is cached for 5 minutes per web process (`HEALTH_QUEUE_SNAPSHOT_TTL_MS`);
  never make every health probe perform uncached Redis reads, because the probe
  volume itself can exhaust free Upstash command budgets. `/api/metrics` remains
  the fresh detailed view.
- `/api/metrics` is closed by default in both web and worker: without
  `METRICS_TOKEN` it returns 503, and with it requires Bearer auth. Catalog
  read/search endpoints share a modest process-local per-IP limiter
  (`catalog:<ip>`, 180/min) so scraping cannot burn provider quotas while
  normal platform switching remains comfortable. Do not move this high-volume
  read limiter onto Redis: every catalog request would spend the same scarce
  free-tier Redis command budget that the download queue itself needs.
- Set `JOB_PAYLOAD_ENCRYPTION_KEY` in production. It encrypts job payloads,
  result URLs/metadata, sensitive errors, and Redis-bridged credential pool
  values with AES-GCM. Losing/rotating it makes existing encrypted jobs unreadable.
- Admin has no default password. If `ADMIN_PASSWORD` is absent the admin API is
  disabled by design. Correct passwords reset the per-IP failure limiter.
- Worker provisioning is shared by Docker and Render: `tools/provision-worker.sh`
  creates `.venv-worker` and downloads pinned Linux `bin/amdl`. Docker copies
  `worker.mjs`; Render builds it with `npm run build:worker`.
- Tidal public metadata uses OAuth client-credentials tokens; configure
  `TIDAL_CLIENT_ID`/`TIDAL_CLIENT_SECRET` for production. Playback still requires
  a user session/refresh token and remains entitlement/region gated; do not
  fabricate metadata or substitute another provider.


## Fleet scaling, resync + push (current)

- **Hard-refresh resync**: `lib/pending-downloads.ts` is a localStorage registry
  of in-flight job ids (24h TTL matching server jobs). `components/download-resumer.tsx`
  runs once per page load, re-enters unfinished jobs into the status-bar queue through
  `resumePendingDownload` in `lib/download-job.tsx` — the same monitor/deliver lifecycle
  fresh downloads use. Cross-tab double delivery is prevented by the `claimDelivery`
  write-then-verify lock. Entries are removed when the browser download manager owns
  the file, on terminal error, or on cancel.
- **Multi-worker fleet**: workers heartbeat `publicUrl` (env `WORKER_SELF_URL`, falling
  back to `WORKER_PUBLIC_URL`) into the Redis `workers` hash. Live-artifact handoffs are
  routed per-job to the producing worker via `liveUrlForJobRouted` in `lib/live-download.ts`;
  stale entries (>90s) fall back to the static single-worker URL. Inflight caps are
  per-capability: the claim Lua counts inflight jobs per queue lane and enforces
  measured lane caps. Generic capacity auto-sums fresh registered workers'
  `WORKER_CONCURRENCY` unless `GLOBAL_MAX_INFLIGHT_GENERIC` is explicitly set;
  apple capacity is the lower of worker Apple slots and registered/static decryptor
  capacity unless `GLOBAL_MAX_INFLIGHT_APPLE` is explicitly set. Static wrapper
  endpoints are `/status`-probed before being counted, so dead loopback entries
  left over from a development env do not inflate the production lane. Atomic wrapper
  leases remain the correctness boundary; `GLOBAL_MAX_INFLIGHT` is only the
  cold-start/static fallback. One weak GCP decryptor therefore means one Apple
  decryption, while two 3-slot workers can run up to six generic jobs.
- **`worker-standalone/`** is a self-contained deployable artifact repo: prebuilt
  `worker.mjs` (its only non-builtin runtime dependencies are `ffmpeg-static` and
  `sharp`; both are esbuild externals — verify boot after changing dynamic imports),
  slim package.json+lock, the three python tools,
  `provision-worker.sh`, Dockerfile, render.yaml, `.env.example`. It contains no
  TypeScript source BY DESIGN — lib/ is shared with the web app, so copying source
  would create version drift; the bundle is the atomic artifact.
  `npm run sync:worker-standalone` rebuilds the bundle and copies everything in one
  step (`tools/sync-worker-standalone.mjs`) — sync + commit + push is the entire
  worker-update workflow.
- **Apple decryptor fleet**: `lib/apple-wrapper-registry.ts` — decryptor services
  self-register in the Redis `applewrappers` hash through the authenticated
  `/api/fleet` control plane (heartbeats every 45s, deregistration on shutdown;
  entries go stale after ~120s). `downloadAppleNative` uses registered decryptors
  exclusively (re-probed in parallel per job), prefers un-leased decryptors, and
  holds a Redis lease (renewed during long amdl runs) for the decryption duration
  so parallel jobs spread across instances. The current decryptor implementation
  is the Render-hosted native-lite service in the separate `apple-decryptor-max-tune`
  repo — see the Apple pipeline section above; this bullet's predecessors (GCP
  QEMU sidecar, static endpoints) are fully retired.
- **Web push**: `public/sw.js` + `components/push-manager.tsx` + `app/api/push-subscribe`.
  Permission is asked lazily inside the real download-click gesture (`__maxtuneAskPush`),
  never on page load. Each browser generates a random local `pushDevice` id
  (`lib/push-device.ts`); subscriptions live in Redis (`pushsub:<hash>`, indexed in
  `pushsubs:index` and `pushsubs:device:<hash>`, 30d TTL), while each queued job
  records its waiting browser ids in `jobpush:<jobId>` (`lib/push-targeting.ts`).
  The worker fans completion pushes via `lib/push-notify.ts` only to matching
  device subscriptions; legacy exact-job subscriptions are honored while old
  jobs age out, but an empty job list is never a broadcast wildcard. Dead
  subscriptions (404/410) are pruned. Honest model: the push is a doorbell — tapping
  it opens the app and the resumer delivers the file. Silent background file writes
  are impossible by browser design.


## Progress UX + full-audio verification (latest pass)

- `tools/test-fresh.py` - fresh-track e2e test: downloads never-cached tracks
  per platform and compares ffmpeg-probed duration against metadata duration.
  Use it to distinguish full-length audio from previews (R2 cache hits would
  otherwise mask regressions - always test with tracks never downloaded before).
- Verified with a paid Apple Music account: amdl produces FULL-LENGTH ALAC
  (258.4s vs 258s meta, 44.1kHz/1032kbps) on the first attempt. If users report
  previews, the cause is account entitlement or transient wrapper slowness - the
  pipeline itself is correct. Free-tier Qobuz/Spotify/Deezer accounts yield
  correctly flagged previews or tier-limited bitrates by design.
- Status bar stage vocabulary is platform-aware (`stageVisual` in
  lib/download-job.tsx): explicitly DRM-protected platforms (apple/amazon/
  spotify) use protected-stream/decryption wording, tidal only says it is
  checking stream protection, and deezer/qobuz use ordinary source/fetch
  wording. Amazon decrypts in its processing/ffmpeg stage rather than during
  the encrypted byte fetch. Progress is
  client-side interpolated (280ms ticker, per-stage caps, monotonic) - never
  runs backwards, never sits frozen.
- Worker emits "Verifying artifact" once the R2 upload stream hits 100% -
  the remaining time is integrity verification + cache accounting, not upload.
- amdl retries transient network failures up to 3 attempts per quality tier;
  configured wrapper order is respected (local wrappers are dramatically faster
  for per-fragment decryption round-trips than remote TCG instances - do not
  re-randomize the probe order).
- The Apple resolver in server-download.ts additionally retries the WHOLE
  native resolution once on transient network-class failure before any preview
  fallback is considered - large-file decrypt stalls through the remote TCG
  wrapper are intermittent (the same track failed at the same fragment position
  twice, then a fresh job produced the full 69.6MB hi-res ALAC first-try).
  Deterministic failures (region/entitlement/auth) must never retry. The error
  taxonomy is regex-based for untyped errors, so wording matters: the Apple
  region-exhaustion message once mentioned the "wrapper storefront", the bare
  `/wrapper/` network heuristic in classifyDlError matched first, and the queue
  retried a permanently-failing job 5 times over minutes before telling the
  user. Strong region evidence (`storefront`, `region-lock`, `not available in`,
  geo/market restriction) now classifies before every transport heuristic, and
  region throw sites use structured `DownloadError('region', …)` — keep both
  layers intact when touching error messages or the classifier.
- Native Apple resolutions remain bounded inside each worker process, and are
  serialized across the fleet by atomic decryptor leases. Each decryptor service
  reports its own `WRAPPER_MAX_CONCURRENCY` (the Render native-lite service runs
  comfortably at 3 on the free tier); extra Apple jobs are deferred in the queue
  instead of piling onto the same decryptor. Scale the Apple lane with the
  number/capacity of decryptors — each with its own Apple account — never by
  pushing one account harder.
- Dedupe keys must never capture terminal PREVIEW jobs. A preview is a degraded
  placeholder; attaching re-downloads to it for 24h locked users into 30s clips
  even after the native path recovered (this was the user-visible "always a
  preview" bug for Such a Whore). `isPreview` lives inside resultJson in the
  job hash - check there, not top level.
- Preview fallback is restricted to deterministic account-level answers
  (`entitlement`/`auth` kinds only). Infrastructure failures - wrapper down,
  network loss, decrypt timeouts - are `network`/`unavailable` and surface
  honest errors; `network` kinds auto-retry in the queue (JOB_MAX_ATTEMPTS)
  so jobs self-heal when the wrapper recovers. amdl's "Failed to get token"
  means the lite-server is unreachable (infrastructure), NOT an account
  problem - the classifier maps wrapper/lite-server/decrypt-stall messages
  to `network` deliberately. Never reintroduce infra-to-preview degradation:
  a 30s clip masquerading as success is worse than an honest retryable error.
- Progress UX contract: the bar tracks MUSIC PRODUCTION ONLY. R2
  upload/verification is internal and renders as "Finalizing your download"
  without byte details; the bar hits exactly 100% at the moment the browser
  handoff fires (liveReady) - never before, never after. The collapsed pill
  shows shortDesc (verb + downloaded MB) only. DRM resolution/decryption shows
  the Cube3D component, not a static icon.

## Fleet scheduling + simplified setup (current)

- `lib/account-scheduler.ts` is the authoritative distributed account scheduler.
  Playback accounts are leased atomically in Redis sorted sets using unique
  holder fencing tokens, TTL expiry, compare-and-renew, compare-and-release,
  cooldowns, and hashed credential fingerprints. Never replace these operations
  with non-atomic GET/DEL sequences and never silently use a leased account.
- Stream-producing providers keep the account lease until the stream closes;
  file-producing native paths release after the file is fully produced. Spotify
  full audio is represented as one virtual connected-OAuth account because one
  librespot session cannot safely carry parallel streams. Account capacity is
  scheduling backpressure, not provider failure: workers call
  `deferJobForCapacity` and do not consume provider retry attempts for it.
- Standalone workers should use bootstrap mode: `MAXTUNE_MAIN_URL` plus a
  32-byte/256-bit `FLEET_SHARED_KEY` (or split `WORKER_SHARED_KEY`). The worker
  bootstrap entrypoint must dynamically initialize the worker only after env is
  filled because `lib/queue.ts` captures Redis/encryption env at module load.
  Direct env vars still override bootstrap for advanced isolated workers.
- Free-tier Redis budget is part of the queue architecture. Job enqueue routes
  POST authenticated `/wake` notifications to fresh worker URLs (static
  `WORKER_PUBLIC_URL`/`WORKER_WAKE_URLS` plus the worker registry); idle workers
  then use a slow adaptive backstop (`WORKER_IDLE_POLL_MAX_MS`, default 60s)
  instead of tight polling. Never reintroduce multi-command periodic recovery:
  delayed-job rearming and stale-lease recovery are folded into the single
  claim Lua script, and REST billing counts that EVAL as one request. Worker
  config/session/pool mirrors are versioned through `worker:configVersion`;
  workers check that one key at job start and on a 5-minute safety interval
  rather than polling every credential key. Worker registry heartbeats default
  to 45s (`WORKER_REGISTRY_HEARTBEAT_MS`).
- Shared settings reads (`getSettingShared`) are process-cached for 60s
  (`SHARED_SETTING_CACHE_MS`) because Tidal metadata/site-config requests are
  high-volume reads. Refresh-lock paths deliberately bypass the cache.
- Browser job polling and worker progress mirroring are smoothed rather than
  Redis-precision streams: production byte counters mirror at most 1/sec/job,
  capacity snapshots cache for 5s, queue positions for 3s, and browser polling
  uses 1s/2s intervals. Do not tighten these without accounting for the
  500k commands/month free-tier ceiling.
- Render free-tier workers default to `WORKER_CONCURRENCY=3`. Do not lower that
  default; document conservative measurement-based increases for larger hosts.
- `/api/fleet` is machine-to-machine only: constant-time Bearer comparison,
  rate limiting, no-store responses, worker bootstrap allowlist, and decryptor
  registry writes. It must never expose `ADMIN_PASSWORD`, VAPID keys, metrics
  tokens, or arbitrary environment variables. Completion pushes therefore use
  the authenticated `push-complete` relay: workers report only a terminal job
  id/title, and the web service re-checks `stage=done` before using its private
  VAPID keys. Wrapper registrations carry a secret-holder hash so one fleet
  credential cannot overwrite/deregister another machine's existing wrapper.
- Admin `/api/admin` stats now include fleet workers, decryptors, queue depths,
  counters, and occupied/cooling account state. Output must remain masked —
  never return raw provider tokens in fleet snapshots.


## Public account-status + donation UX (current)

- `/api/account-status` is public-safe aggregate evidence only. It must never expose provider tokens, donor labels, wrapper URLs, or credential-identifying metadata. Expensive provider probes are cached for one hour, but worker-learned capability evidence is shared through `lib/account-evidence.ts` (credential-hash keys, non-secret values) and merged into responses without waiting for the next hourly probe. Qobuz/Deezer/Tidal/Apple are cheaply revalidated where their account endpoints allow it, Spotify uses OAuth `/v1/me` when OAuth material exists, and Amazon otherwise relies on learned download evidence. Env playback credentials must also gain learned full-audio evidence; they are intentionally not copied into the mutable token pool merely for display. Unknown is honest — do not present inferred tiers as certain.
- Spotify token-pool entries are metadata client credentials, not playback accounts; public Spotify playback status represents only the connected OAuth/native session.
- Front-page statuses live in `components/account-status-panel.tsx`, below the platform/filter row and outside the select menu. The developer note is `siteNote` in admin settings and renders through `components/site-notice.tsx` only in the clean home state. The donate-account entry point remains visible in search/result states.
- `components/account-modals.tsx` owns donation and limited-tier confirmation modals through `lib/ui-events.ts`; download orchestration should use that bridge rather than duplicating modal state.
- `/api/account-donation` is a contact-offer form, never a credential-collection form. It rate-limits, strips control characters, rejects obvious pasted secrets, stores privately, and sends mail only through SMTP env vars. Never commit mailbox passwords; Gmail normally requires an app password or SMTP relay.


## Front-page reports/status UX (current)

- User reports are submitted through Settings ? Make a report ? `POST /api/reports`; storage is Redis plus local JSONL fallback in `lib/reports.ts`. Admin management lives in `/api/admin` actions `report-status` and `report-delete` and the Operations admin report inbox. Reports may contain contact details: never expose them publicly.
- `/api/account-status` must remain fast and evidence-based. Slow provider probes refresh in the background; stale or persisted evidence may be served while probes finish. Do not make the home page or download clicks wait for unbounded hourly probes.
- Gmail SMTP app passwords are often pasted with spaces in four-character groups. `app/api/account-donation` strips whitespace for Gmail authentication; never hardcode or print the mailbox secret.
- The free-tier/limited-download warning is per platform. Cancelling must never suppress later attempts; only the explicit "don't show again" checkbox may persist suppression in localStorage. Deezer has distinct full-freemium wording; other platforms use 30-second-preview wording.
