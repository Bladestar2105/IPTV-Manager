# Configuration

This file documents runtime configuration used by the server, Docker image, and
tests. Keep it in sync when environment variables or startup behavior changes.

Every numeric setting in this document takes a **plain integer, with no unit
suffix**. `30s`, `10m` and `512MB` are refused outright and the default is used
— not read as 30, 10 and 512, which is what `parseInt` would do and which would
silently turn a five minute budget into one second. A value that is a clean
integer is honoured and only clamped when it falls outside the supported range.
Every refusal and every clamp is logged, naming the variable: an operator should
never have to infer a typo from the symptom.

## Core Runtime

- `PORT`: HTTP port. Defaults to `3000`.
- `NODE_ENV`: Use `production` for deployment. The web player's cookie follows
  the request protocol. See [HTTPS and player sessions](#https-and-player-sessions).
- `DATA_DIR`: Directory for runtime databases, secrets, uploads, and cache.
  Defaults to the repository root in local runs. Docker sets `DATA_DIR=/data`.
- `FFMPEG_BIN`: Path to the FFmpeg executable. Docker uses `/usr/bin/ffmpeg`
  from Alpine's package repositories. Bare-metal installs default to `ffmpeg`
  on `PATH`. The Debian/Ubuntu installer and updater install the latest FFmpeg
  package available from the system's configured repositories. Set `FFMPEG_BIN`
  to use a specific installed executable. An installation updated with an older
  updater can temporarily use the bundled fallback until system FFmpeg is installed.
- `JWT_EXPIRES_IN`: Admin JWT lifetime. Defaults to `30d`.
- `BCRYPT_ROUNDS`: Bcrypt cost factor. Defaults to `10`, minimum `4`, maximum
  `31` — bcrypt's own bounds, which it otherwise applies silently. A value
  below the default is honoured and weakens every password hash, so set it
  only deliberately; anything that is not a plain integer is refused and
  logged, because a typo here is invisible in the resulting hashes.
- `JWT_SECRET`: Optional static JWT secret. If empty or set to the old sample
  `your_jwt_secret_here`, Manager uses a private persistent `jwt.secret` under
  `DATA_DIR`. Empty/sample signing-key files are replaced. Existing sessions
  signed with the sample key become invalid on upgrade; sign in again.
  Other configured keys and the encryption key are preserved.
- `ENCRYPTION_KEY`: Optional static encryption key. If omitted, `secret.key` is
  created under `DATA_DIR`.
- `INITIAL_ADMIN_PASSWORD`: Optional first admin password. If omitted, a random
  password is generated and printed on first startup — it exists nowhere else,
  so it has to be. A password supplied here is *not* printed: the operator
  already has it, and echoing it would copy a deliberately chosen secret into
  the container log for as long as that log is kept.

## SQLite

Before opening its first SQLite connection, every application process sets
`SQLITE_TMPDIR` to `${DATA_DIR}/sqlite-tmp` (normally `/data/sqlite-tmp` in Docker),
creates the directory as its runtime user and verifies actual file creation.
This applies to Docker/Compose/Portainer, bare-metal/systemd, Proxmox and manual
`npm start` installations, including existing service definitions after an update.
SQLite retains file-backed sort/import temporary storage independent of broken
`/tmp` or `/var/tmp` paths. An explicit `SQLITE_TMPDIR` overrides the default;
its parent must be writable by the runtime user. Startup stops before opening
SQLite if the directory cannot be used. XMLTV downloads also use this directory
to prepare response files, which occupy disk space until their downloads finish.
Do not include `sqlite-tmp` in backups or source/build archives.

Every SQLite connection in the process is opened through
`src/database/sqliteConnection.js` so the lock behavior is identical in the
request path, the schedulers, and the EPG import. Both databases run in WAL
mode.

- `SQLITE_BUSY_TIMEOUT_MS`: How long a statement waits for a lock held by
  another connection or worker. Defaults to `30000`, clamped to
  `1000`–`300000`. It must stay above the longest write transaction the
  application performs; a provider sync or a provider deletion can hold the
  write lock for tens of seconds. Too low a value turns ordinary contention
  into `database is locked`.
- `SQLITE_LATENCY_BUSY_TIMEOUT_MS`: Lock wait for connections on latency
  critical paths: stream activity heartbeats and provider/source lock bookkeeping.
  Defaults to `250`
  and is never longer than `SQLITE_BUSY_TIMEOUT_MS`. better-sqlite3 is
  synchronous and its busy handler sleeps on the main thread, so a long wait
  blocks the whole worker — including every stream it is pumping. Losing one
  activity update or refusing a sync start is cheaper than stalling playback.
  Contended lock releases retry without holding the worker in a long wait.
- `SQLITE_WAL_SIZE_LIMIT_BYTES`: Upper bound for a `-wal` file after a
  checkpoint when a writer can restart/reuse the log. Defaults to `67108864`
  (64 MiB), minimum `1048576`. This is not a hard cap during imports or while
  readers retain older snapshots; the size can exceed the limit temporarily.
- `SQLITE_CHECKPOINT_INTERVAL_MS`: How often the primary process runs a passive
  WAL checkpoint on both databases. It runs in the primary because a checkpoint
  is synchronous and can copy a large WAL; the primary serves no traffic. Defaults to `300000` (5 minutes), minimum
  `30000`. SQLite only auto-checkpoints at the end of a write transaction and a
  checkpoint cannot reclaim frames an active reader still needs, so without this
  the WAL of a busy instance can grow past the size of the database itself. The
  checkpoint is `PASSIVE` and therefore never waits for a reader.

Checkpoint diagnostics distinguish allocated WAL bytes from the `log`,
`checkpointed` and `pending` frame counts. A passive checkpoint can leave pending
frames even with `busy=0`; `busy` alone does not identify a long-running reader.
A large, fully checkpointed WAL can remain allocated until it is reused. The
maintenance task never escalates to `RESTART`, `FULL` or `TRUNCATE`, which can
block other writers. Main database and EPG checkpoints concern separate files:
EPG-logo reads of `epg.db` do not directly retain the `db.sqlite` WAL.

## EPG Logo Cache

Each worker retains its own EPG-logo map and checks SQLite change counters on
the first lookup after five minutes. An unchanged database needs only the small
counter query, not another full `epg_channels` scan. Commits from other workers
and writes on the same connection are both detected; existing explicit local
invalidation remains immediate. Other workers see changes at their next
freshness check, preserving the previous five-minute bound.

These counters cover all of `epg.db`, so unrelated EPG writes can also cause a
reload. No shared cache service, schema migration or additional configuration is
required. This reduces redundant EPG reads; it is not evidence that the cause of
main-database WAL growth has been removed.

## Per-User Provider Access

Administrators can enable the stored `provider_access` setting separately for
each normal user. It is disabled by default and controls only upstream provider
management and connection-details visibility. A user without it still receives
their own provider names/options and catalog rows so they can edit channel,
movie, and series lists, including category-scoped EPG mappings. Administrators
are not restricted by this setting.

## Optional AI

The AI integration is **experimental**, including both API and ChatGPT connections.
API connections are configured in the **AI Assistant** Web UI, without additional
environment variables or services. Personal ChatGPT connections also need the
runtime described below. The central policy is stored in `settings.ai_policy`;
it defaults to disabled. Administrators explicitly select allowed users by name and allowed functions,
may share an admin connection with selected users, and can allow private user
connections. A user must also activate their own AI preferences.

Automatic cleanup rules recheck account and Web UI access, the applicable user
and function allowlists, and both server and personal AI enablement before
applying. Revoked access skips application without deleting the stored rule.
Already confirmed literal rules do not require a model connection to run.

Public API targets require HTTPS. `internal_targets` allows exact normalized
base URLs (including proxy prefixes) for administrator-approved internal
services; it never allows CIDR ranges, metadata addresses, redirects or insecure
TLS. An approved internal endpoint may use HTTP and no key. This policy does
not change IPTV provider/EPG networking. See [AI setup](AI_INTEGRATION.md).

Connection API keys use the existing `ENCRYPTION_KEY`/`secret.key` AES-GCM
encryption. Keep that key backed up separately from the database; access to both
allows decryption. Ordinary user backups, clones and system exports do not
include AI connections. Re-enter credentials and retest after importing a user.

## Optional personal ChatGPT connection

A second, separate AI connection type lets each user and each administrator link
**their own** ChatGPT account through the official Codex sign-in, without an
OpenAI platform API key. Packaged installations enable the runtime; AI access
still requires the administrator's policy and each user's preferences. It is offered only when
the server can prove that the Codex runtime is contained by an operating-system
sandbox. It never replaces the API connection type described above.

| Variable | Default | Purpose |
| --- | --- | --- |
| `AI_CODEX_ENABLED` | `false` in the standard Compose stack; `true` in the ChatGPT overlay, image, installer and example environment; otherwise `false` | Master switch. While false, nothing is started and the connection type is not offered. Existing explicit settings are preserved by the updater. |
| `AI_CODEX_BIN` | `codex` | Path to the pinned Codex CLI, or a bare name resolved once against `PATH`. A relative path is resolved against the manager's working directory. The resolved absolute path is both version-probed and launched; the executable, the target of a symlinked launcher and the interpreter of a script launcher are bound read-only as individual files, and a resolved package root as a directory, so a global npm install works without carrying a launcher's unrelated neighbours into the sandbox. A launcher placed in or above `DATA_DIR` is refused (`AI_CODEX_BINARY_UNSAFE_LOCATION`), because mounting it would expose the database and the encryption key; keep it in a normal system location. Its reported version must fall inside the tested range (see [AI setup](AI_INTEGRATION.md)). |
| `AI_MODEL_TEST_BATCH_MS` | `300000` | Budget for one whole compatibility test, however many models and probes it contains (clamped to 1 s – 15 min). Set it to the timeout of the proxy in front of the manager: there is no point in still making billable calls for a request nothing is waiting for. Models the batch could not reach are reported as untested. |
| `AI_CODEX_RUNTIME_DIR` | `$DATA_DIR/ai-codex` | Root for per-identity runtime directories, created with mode `0700`. A relative path — including one inherited from a relative `DATA_DIR` — is resolved against the working directory, because the sandbox needs absolute paths. Wherever it is placed, the sandbox masks the whole root and restores only the identity that is running, so one identity never reaches another's. |
| `AI_CODEX_SANDBOX` | `auto` | Isolation backend: `auto`, `bwrap`, `sandbox-exec`, or `none` to keep the adapter disabled. |
| `AI_CODEX_ALLOW_DEV_SANDBOX` | `false` | Accept a development-grade backend (macOS `sandbox-exec`). Not intended for hosted multi-user operation. |
| `AI_CODEX_VERSION_OVERRIDE` | unset | Accept one exact Codex version outside the tested range. Use only for a deliberate, separately validated upgrade. |

On Linux the supported backend is **bubblewrap** (`bwrap`), which gives the
runtime its own mount, PID, IPC, UTS and cgroup namespaces with only its own
identity directory writable. Install it in the image or host (`apt-get install
-y bubblewrap`) and keep the web process unprivileged; no Docker socket and no
host administration rights are required or granted. On startup the server runs a
canary self-test that must fail to read a file outside the sandbox and fail to
write into `DATA_DIR`. If the backend is missing, the self-test fails, or the
grade is only development, the adapter stays unavailable with a specific reason
and the connection type is not offered.

Credentials are stored encrypted with the same `ENCRYPTION_KEY`/`secret.key`.
The Codex credential file exists in clear text only inside the identity's own
`0700` directory while its runtime is live and is removed when it stops. The
server operator can read the application key by design; this is not encryption
against the operator.

### AI installation verification

The standard Docker image and Debian/Ubuntu installer provision Codex **0.154.0**
and bubblewrap. Manual Debian/Ubuntu installations run
`sudo bash scripts/install-ai-runtime.sh` after installing Node.js and npm.
Proxmox delegates to that same installer inside its unprivileged, nesting-enabled
container. Existing explicit `AI_CODEX_ENABLED=false` settings are not changed.
If optional ChatGPT provisioning fails during install/update, a warning is
reported and the core server installation/restart continues. Correct the reported
dependency problem and rerun the helper before using ChatGPT.

Run `npm run check:ai-runtime` on bare metal or `node scripts/check-ai-runtime.mjs`
inside Docker **as the non-root application user**. It uses
temporary data, checks real filesystem containment, probes the installed
version, starts the app-server with the production restrictions and completes
its protocol handshake. It never signs in, loads existing credentials, or calls
a model. A missing/blocked runtime produces a nonzero exit code. Install/update
run it with `--if-enabled`; a failure warns rather than stopping the ordinary
server and API connection path.

Personal ChatGPT connections in Docker need the optional `docker-compose.chatgpt.yml`
overlay and the supplied `docker/ai-seccomp.json` and, on AppArmor hosts, the
loaded `iptv-manager-ai` profile in `docker/ai-apparmor`. Keep Docker's default
masked/read-only paths, capability set and PID isolation. Do **not** use
`privileged`, `SYS_ADMIN`, `seccomp=unconfined`, `apparmor=unconfined` or
`systempaths=unconfined`. The runtime uses a read-only synthetic `/proc` containing
only its fixed executable link; it exposes no process tree and does not need
to mount procfs inside Docker. The profile provenance and permissions are in
[docker/SECURITY-PROFILES.md](../docker/SECURITY-PROFILES.md).
The standard Compose/Portainer stack uses Docker defaults with
`AI_CODEX_ENABLED=false`; AI API connections remain available. Missing sandbox
files cannot be repaired by replacing the image, since Docker reads them before
container startup. See the [Portainer repair steps](../README.md#using-docker-compose-or-portainer).

On AppArmor-enabled Debian/Ubuntu hosts the helper installs a private,
root-owned bubblewrap executable under `/usr/local/lib/iptv-manager/bwrap`
and its enforced `iptv-manager-bwrap` profile. The application selects that
executable when present, otherwise the system bubblewrap. This leaves the
system-wide unprivileged-user-namespace restriction and other applications'
bubblewrap unchanged. A container that cannot load this profile needs its host
administrator; the helper reports that restriction rather than disabling it.

After a green preflight, configure the AI policy/preferences and complete a real
Web UI account link, model discovery/test, and disconnect. API-key connections
require their own endpoint/key/model test. These account-dependent checks are
separate from installation verification. Proxmox remains runtime-unverified
until this is exercised on a real Proxmox host.

## Network and Proxy

### HTTPS and player sessions

Standalone sign-in and QR approval require HTTPS. The only development exception
is HTTP on localhost, 127.0.0.1 or [::1] from a loopback client. Use a valid
certificate, preserve the public host and protocol and forward the browser's
Origin header unchanged. Both devices must reach the same origin. A loopback
address on a phone points to the phone itself.

The player-only device cookie uses `HttpOnly`, `SameSite=Strict` and, on HTTPS,
`Secure` with the `__Host-` prefix. Without **Remember this device**, the
browser receives a session cookie and the server allows at most six hours.
`PLAYER_DEVICE_DAYS` sets the absolute lifetime of newly remembered devices,
default 30 days, range 1–30. Account expiry can shorten either lifetime.
Logging out or revoking a device ends only that session. Password or OTP
changes, account deactivation and loss of Web UI access invalidate device sessions.

The existing Manager launcher pairs a temporary token with a six-hour `player_session` cookie.
It always sets `HttpOnly` and `SameSite=Strict`. Express sets `req.secure` for
direct TLS or HTTPS reported by a trusted proxy. Only those requests receive
the `Secure` cookie attribute. Setting `NODE_ENV=production` alone does not
change the protocol.

| Deployment | Backend access | Proxy trust |
| --- | --- | --- |
| Direct LAN | Bind to the intended LAN interface and restrict port 3000 to trusted clients. Plain HTTP leaves traffic unencrypted. | Leave `TRUST_PROXY` unset. |
| Proxy on the Docker host | Set `IPTV_BIND_ADDRESS=127.0.0.1` in the Compose project’s `.env` or stack variables. Point the proxy at `http://127.0.0.1:3000`. | Set `TRUST_PROXY` to the peer address seen **inside** the container. Docker may present its bridge gateway. |
| Proxy in another container | Put both services on a dedicated network, remove the Manager’s host `ports` mapping and proxy to `http://iptv-manager:3000`. | Trust the proxy container’s stable address or a tightly controlled proxy subnet. |

`IPTV_BIND_ADDRESS` is a Compose variable. It defaults to `0.0.0.0` for
existing LAN installations, publishing port 3000 on every host IPv4 interface.
In Compose, set `TRUST_PROXY` in the service's `environment` list. On bare
metal, set it in the server's `.env`. Use specific IP addresses or CIDR ranges
instead of trusting every peer. Restrict direct access to the backend and
configure the last trusted proxy to overwrite `X-Forwarded-For`,
`X-Forwarded-Host` and `X-Forwarded-Proto`. Redirect public HTTP to HTTPS.

After redeploying, open the player through its HTTPS address. In the browser's
network panel, confirm that the response to `POST /api/player/token` sets
`Secure` on `player_session`. If it is missing, verify the peer address and
forwarded protocol. Keep the token and cookie values private.

### HDHomeRun discovery

Manual device URLs work without multicast. SSDP is off by default, including
on upgrades. To advertise **one** enabled account on a trusted LAN, set both
variables and restart the server.

- `HDHR_SSDP_USER_ID` is the positive numeric ID shown next to the selected
  username. Verify this ID again after restoring or replacing the database.
- `HDHR_SSDP_INTERFACE` is the server's private IPv4 address on that LAN, for
  example `192.168.1.10`. It must be assigned to an interface visible to the
  server process. A host address outside the container will not work. The
  default Docker bridge does not provide direct LAN multicast discovery.

Missing or invalid settings leave discovery off. The scheduler joins the
SSDP group on the selected interface (UDP 1900, multicast TTL 1), replies to
searches from that private subnet and announces the device every minute.
Only active, unexpired users with HDHomeRun enabled are eligible. This is
UPnP discovery. Clients requiring the native tuner discovery protocol may
still need a manual URL.

**Anyone receiving the announcement can copy the playback token.** Use only
a trusted, isolated LAN. Keep UDP 1900 off the Internet and limit access to
the Manager HTTP port. To revoke a previously distributed URL, remove the
SSDP settings, restart the service, disable HDHomeRun for the account and
save. Enabling it again creates a fresh URL. Update authorized clients.
Simply removing SSDP settings leaves existing URLs valid.

### Live video conversion

`LIVE_COMPATIBILITY_MAX` limits simultaneous encoders per installation
(default 2, range 1–16). Each user gets at most one. Regular provider and
user stream limits still apply. All server workers must use the same local
`DATA_DIR` and SQLite database, including when Redis tracks connections.
Keep `DATA_DIR/cache/live-hls` private. Do not serve it through the proxy
or cache responses from `/player/compatibility/`.

The system FFmpeg needs the software libx264 and AAC encoders and HLS muxer.
The output is 8-bit H.264 Main, up to 30 fps, with 128 kbit/s stereo AAC-LC.
The original profile fits within 1920×1080 at 6 Mbit/s video. Mobile fits
within 1280×720 at 2.5 Mbit/s. At the target rates that is about 2.76 or
1.18 GB per hour respectively before transport overhead. The encoder preserves
aspect ratio and does not upscale small sources.

Allow at least 25 seconds for the start request through a reverse proxy.
The server times out after 25 seconds at startup, 15 seconds without a new
playlist during playback or about 30 seconds without media requests. A
conversion lasts at most six hours and ends sooner if authorization expires.
Once the start request succeeds, the Web Player waits up to 20 seconds for
video frames and an advancing playback clock. This includes the time to tap
**Play** if autoplay is blocked. Playlist refreshes do not extend the startup
deadline. Pausing after successful playback does not restart this timer.
Each encoder uses two video encoding threads and two decoder threads. The
server checks a 64 MiB rolling disk budget per conversion. FFmpeg limits
individual allocations to 64 MiB and input pictures to 8,850,000 pixels.
Use container limits for a hard cap on total memory and CPU.

Only authorized clear live MPEG-TS input is eligible. A provider with an HLS
option must also supply TS. HLS-only playlists, detected HDR, DASH, DRM,
audio-only sources, catch-up, VOD and Cast are outside the video converter.
Use the existing playback paths for these formats. Decoder support and
autoplay policy vary across browsers. Only use vehicle displays where permitted.

### Provider resources

IPTV clients receive Manager URLs for provider artwork and dependent playback resources.
No client-specific proxy setting is required. Configure the public Manager host
and `TRUST_PROXY` correctly so generated absolute URLs are reachable by clients.
The bundled browser UI restricts images, media and network requests to its own
origin (plus inline images/blob media); external provider resources must use the
Manager proxy.
Unknown external/CDN hosts also use the proxy. The centralized public metadata
policy allows YouTube, IMDb, TMDB and TVDB links/artwork to remain direct;
credential-bearing URLs and DRM licenses remain proxied. YouTube trailers are
direct and are not cached by Manager. Approved domains are maintained in
`src/utils/clientResourcePolicy.js` and documented in `AGENTS.md`.
Direct exceptions require no upstream authentication/custom request headers and
no secrets or embedded provider URLs in paths, query parameters or fragments,
including repeatedly encoded values.
Optional DASH telemetry/callbacks and URL-query extensions are removed; required
URL-query extensions fail closed. DASH TTML/stpp subtitle tracks are omitted to
prevent unvalidated external image requests; audio, video and WebVTT remain.
HLS manifests declaring TTML/stpp fail closed. Separately fetched static TTML
remains supported with external dependencies rejected.

The image cache under `DATA_DIR/cache/picons` checks the provider on every
request. It uses conditional requests where supported, atomically replaces
changed images, and serves the last good file during upstream failures. A
provider changing its icon URL is discovered by the normal catalog sync;
changing image bytes at the same URL is discovered on the next image request.
When a redirect changes its image target, the new target is fetched without the
previous target's conditional validators.
There is no permanent-file-hit mode or additional cache freshness setting.
Upstream failure fallback can be identified through `X-Cache: STALE`.
Images are limited to 5 MiB and a 30-second body-read budget. SVG is limited to
self-contained static drawing elements; active SVG/external references and
HTML responses are rejected. A client's independent image cache may still
require a list refresh if it ignores HTTP cache directives.

### Browser origins and request limits

- `ALLOWED_ORIGINS`: Comma-separated CORS allowlist. By default cross-origin
  browser requests are blocked. `*` allows all origins and is not recommended
  for production.
- `API_RATE_LIMIT_MAX`: Maximum requests per IP for general `/api`,
  Xtream API, XMLTV, and playlist endpoints within
  `API_RATE_LIMIT_WINDOW_MS`. Defaults to `1000`. Validated media and DRM license
  grants under `/api/proxy/resource` and compact license grants under `/r`
  do not consume this API quota; image grants
  and invalid grants remain subject to it.
  When the shared counter cannot confirm an increment, the worker returns
  HTTP 503 with `Retry-After: 1` before running the route. The primary may
  have already counted the request. A confirmed quota violation returns HTTP 429.
- `API_RATE_LIMIT_WINDOW_MS`: General API rate limit window in milliseconds.
  Defaults to `60000` (1 minute).
- `AUTH_RATE_LIMIT_MAX`: Maximum requests per IP for login, password changes,
  user creation/update, and backup restore/create endpoints within
  `AUTH_RATE_LIMIT_WINDOW_MS`. Defaults to `100`.
- `AUTH_RATE_LIMIT_WINDOW_MS`: Authentication-sensitive rate limit window in
  milliseconds. Defaults to `900000` (15 minutes).
  Invalid passwords and incorrect second-factor codes also count toward the
  shared Web UI IP-block threshold.
- `CLIENT_LOG_RATE_LIMIT_MAX`: Maximum unauthenticated client log submissions
  per IP within `CLIENT_LOG_RATE_LIMIT_WINDOW_MS`. Defaults to `120`.
- `CLIENT_LOG_RATE_LIMIT_WINDOW_MS`: Client log rate limit window in
  milliseconds. Defaults to `3600000` (1 hour).

The API, authentication and client-log limits each use their own counter per
IP, shared across every worker of an IPTV-Manager instance. Counters live in
the primary process and survive worker replacement. Each server instance has
its own counters, which reset when that instance restarts.
Requests subject to a limit fail if the worker cannot obtain a counter from
the primary process.

- `HTTP_MAX_REQUEST_MS`: Upper bound for the wait for response headers of one
  outgoing request through the SSRF-safe fetch path, across the whole redirect
  chain. Defaults to `600000` (10 minutes), minimum `1000`. The per-call
  `timeout` bounds each single hop, but never beyond what is left of this
  budget — so setting this low shortens every hop too.
  The **body is not bounded here**. Most bodies this path returns are media
  proxied to a player, and a healthy live session legitimately outlives any
  fixed duration — bounding them by default means one missed call site cuts a
  viewer's stream. Callers that buffer a finite document (provider catalogs,
  series info, EPG metadata, proxied images) bound the read themselves with
  `readBodyWithLimit()`, which owns both the time and the size cap.
- `CATALOG_BODY_TIMEOUT_MS`: Budget for reading one provider catalog document
  (live/VOD/series lists and their categories). Defaults to `300000`
  (5 minutes), minimum `1000`; a large VOD catalog is hundreds of megabytes.
- `CATALOG_BODY_MAX_BYTES`: Size cap for the same read. Defaults to
  `536870912` (512 MB), minimum `1048576`, far above a real catalog: buffering,
  decoding and parsing one costs several times its wire size in heap at the same
  moment, so a body that never ends has to be refused on size as well as on
  time.
- `MANIFEST_BODY_TIMEOUT_MS` / `MANIFEST_MAX_BYTES`: Budget and size cap for
  reading an MPD or M3U8 manifest in the stream proxy. Default `30000` and
  `33554432`, minimum `1000` and `65536`. Without them an upstream that sends
  manifest headers and then stalls holds the request and its stream session open
  indefinitely.

- `EPG_IMPORT_BODY_TIMEOUT_MS`: Total budget for receiving and parsing one EPG
  feed. Defaults to `1800000` (30 minutes), minimum `1000`. The EPG body is streamed into the
  parser rather than buffered, so it needs its own deadline; without one an
  import has no upper bound and no age can tell a live one from an abandoned
  one.

## Stream Tracking

- `REDIS_URL`: Optional Redis connection URL for active stream tracking across
  workers or instances. When Redis is unavailable or not configured, the
  SQLite `current_streams` table is used instead.
- `STREAM_MAX_AGE_MS`: Hard safety cap for stale stream sessions. Defaults to
  `86400000` (24 hours), minimum `1000`.
- `STREAM_INACTIVITY_TIMEOUT_MS`: Inactivity timeout for stream sessions.
  Defaults to `120000` (2 minutes), minimum `1000`. `0` switches the inactivity
  sweep off entirely — the age cap above still applies — which is the setting
  for sessions that are meant to run for hours without a heartbeat.
- `STREAM_TOUCH_MIN_INTERVAL_MS`: Smallest gap between two activity updates of
  the same session. Defaults to a quarter of `STREAM_INACTIVITY_TIMEOUT_MS`,
  minimum `1000`, and is clamped to at most half of the timeout, so a session
  can never time out because its refresh was throttled. Without this, every
  ffmpeg progress event became an `UPDATE current_streams`, which collided with
  long write transactions. With the timeout set to `0` there is nothing to stay
  under, so the default is a quarter of `120000` rather than the `1000` floor —
  switching the reaper off must not switch the flood back on.

## Scheduled Jobs and GeoIP

- `CLUSTER_WORKERS`: How many worker processes the primary forks. Defaults to
  `os.availableParallelism()`, minimum `1`, maximum `64`. Every worker opens its
  own SQLite connections and competes for the single write lock, so this is the
  most direct control over write contention. It matters most in a container:
  neither `availableParallelism()` nor `os.cpus()` reads a cgroup CPU quota, so
  an image limited to a fraction of a large host still forks one worker per host
  core, multiplying lock contention without adding throughput.
- `IS_SCHEDULER`: Internal cluster flag used by the primary process when
  starting the scheduler worker.
- `SYNC_MAX_CONCURRENT`: How many provider syncs may run at the same time across all
  workers, including manual UI/API starts. Defaults to `2`, range `1`–`64`.
  The web UI queues manual provider syncs and EPG updates durably and processes
  them one at a time. A queued sync waits for a free shared sync slot. Legacy
  synchronous API calls without `enqueue: true` still return HTTP `409` when
  the shared limit is reached. Configs above the limit keep their
  `next_sync` and are picked up by a later tick, longest overdue first, so no
  provider can be starved by the order of the table. Without the cap every due
  config started at once, and `next_sync` values cluster — after a restart, or
  when a shared upstream failed them together — so several hundred-megabyte
  catalogs were decoded and parsed concurrently in one container.

  The scheduler starts at most this many per 60-second tick, so the sustainable
  throughput is `SYNC_MAX_CONCURRENT` syncs per `max(sync duration, 60s)`. If
  that is below what the configured intervals demand, the backlog grows and the
  scheduler says so — `⏳ N due provider sync(s) waiting` — at most once every
  15 minutes. Raise the cap, or lengthen the intervals.
Manual UI provider syncs and EPG updates (including **Update all**) enter a
persistent maintenance queue in `db.sqlite`. One manual job runs at a time;
scheduled provider syncs still share `SYNC_MAX_CONCURRENT` with manual syncs.
Queued, scheduled and synchronous EPG updates share a renewable per-source lock;
a contended queued import waits without starting another download.
The UI shows queued, running and completed outcomes. Channel-cache invalidations
are relayed through the primary to every HTTP worker; completed queue imports
also invalidate their EPG logo caches. Identical active requests
from the same administrator/session are deduplicated. Queued jobs survive
restarts and reloads; permissions and ownership are checked again on execution.
An interrupted running job is marked failed after its 15-minute lease expires,
rather than replayed automatically when its outcome is uncertain. Review its
sync log before retrying. Completed queue history is retained for seven days;
at most 1,000 jobs can be queued or running. Admission waits asynchronously
through brief SQLite contention and only reports acceptance after persistence.

The retention sweep — client and security logs, expired blocks and shares, EPG
programmes past the 7-day window — runs in the scheduler worker 60 seconds after
it starts and hourly after that. The first run matters: with an hourly timer and
nothing at startup, an instance whose scheduler worker was restarted more often
than once an hour never swept at all. The two log tables are deleted in batches,
because a sweep after a long gap removes whatever accumulated in it, and
better-sqlite3 blocks that worker's event loop for as long as it holds the write
lock.

- `MAXMIND_LICENSE_KEY`: Optional MaxMind license key for GeoLite2 updates.
  The Web UI security settings can also provide this value. Startup checks
  MaxMind checksum files first and skips the heavy `geoip-lite` updater when
  the local GeoIP database is already current.

## Background episode downloads

After a complete Xtream catalog sync, Manager can fetch episode details for
M3U exports. Disable **Sync series episodes** in the provider sync settings
to skip these downloads. The following limits apply to background work.
Interactive client requests remain independent.

| Environment variable | Default | Effect |
| --- | --- | --- |
| `EPISODE_SYNC_MAX_REQUESTS_PER_RUN` | `1000` | Maximum requests per source and run, including attempts through other accounts. Range 1–100000. |
| `EPISODE_SYNC_MIN_INTERVAL_MS` | `250` | Minimum time between request starts in a run. Range 1–60000 ms. At most three requests can be in flight. |
| `EPISODE_SYNC_MAX_CONSECUTIVE_FAILURES` | `5` | Consecutive upstream failures before pausing an account, including failures from previous runs. Minimum 1. |
| `EPISODE_SYNC_GIVE_UP_COOLDOWN_SECONDS` | `1800` | Pause in seconds. Range 60–21600. If every queued account reaches the threshold, the entire source pauses. |

Large catalogs continue during later successful syncs. For example, 2,500
new series with one request each require three runs at the default limit.
Manager remembers progress and pauses across restarts. A successful fetch
resets the account's failure count. Local database errors do not count as
provider failures. Requests already in flight can finish after a pause starts.

## EPG Downloads

EPG history retention is at least seven days and automatically grows to the
longest enabled provider channel's valid `tv_archive_duration` (in whole days).
The import filter and hourly cleanup use the same window; a provider advertising
14 or 30 days is not reduced to one or seven days. Since EPG IDs and custom
sources can be shared across providers, this retention window applies to all
EPG sources. Longer advertised windows increase `epg.db` storage accordingly.
Rolling XMLTV imports preserve completed programmes inside that window for
channels still present in the feed. New feed rows replace matching historical
entries, and current/future schedules follow the new snapshot. Removed channels
and expired history are deleted. XMLTV exports include retained history.
Provider XMLTV refreshes also keep completed API history and its cached channel
identity for current effective EPG mappings whose IDs are absent from the feed.
This exception ends when the mapping or provider channel is removed or changed,
or when the last completed programme expires.
An immediate manual EPG refresh imports any older history the feed still offers.
When a client requests an authorized channel's Xtream simple EPG table, Manager
also supplements missing completed history from that provider's EPG API. These
lookups are limited to one per provider channel per minute across workers, with
10-second header and body budgets and an 8 MiB body limit. Successful results
are saved without replacing custom EPG entries or the current/future schedule,
and later XMLTV exports include them. XMLTV downloads themselves trigger no
per-channel provider requests. Failed lookups preserve the local guide; Manager
cannot recreate programmes missing from both the upstream feed and its EPG API.
Providers without an XMLTV URL also retain completed cached history during their
channel-only refresh, using the current effective manual or native EPG mapping.
That refresh removes expired history, removed mappings and stale current/future
rows atomically; a failed refill preserves the previous rows. Backfill rechecks
account, token and share access before saving or returning results, redacts
non-public resource URLs from text and accepts only bounded language tags.

Every EPG download attempt is recorded in the main database immediately before
the upstream request, including attempts that receive HTTP errors or fail during
local parsing/import. Automatic updates wait the configured source/provider
interval after the later of the last attempt and last successful import. A
six-hour interval therefore also applies after failures and scheduler/container
restarts. Custom sources and providers have independent attempt timestamps.
Scheduling rechecks the interval under the source lock, so an older scheduler
snapshot cannot immediately repeat a manual refresh performed by another worker.

Failures before a download starts retain a minimum 15-minute worker-local retry
cooldown. Failed imports preserve previous EPG data and the last-success
timestamp. Other sources continue normally. Explicit manual updates remain
available and bypass the automatic interval, but also record their attempts so
the scheduler will not immediately download again. There is no daily quota
counter; configure the interval to match the upstream allowance and avoid
repeated manual refreshes. Upstream account/IP quotas can include other clients.
Clearing EPG data does not reset the download cooldown; use an explicit manual
refresh if an immediate refill is required.

- `EPG_STAGE_SWEEP_INTERVAL_MS`: How often the primary looks for the leftovers
  of a killed EPG import — staging tables and an `epg_sources.is_updating` flag
  nothing will clear. Defaults to `3600000` (1 hour), minimum `60000`. Imports
  run in a worker and the stale threshold below is hours, so a worker killed
  mid-import is restarted long before the next cold start could reclaim
  anything; sweeping only at startup meant, in practice, never.
- `EPG_STAGE_STALE_MS`: Age after which a leftover EPG staging table counts as
  abandoned, and after which the `is_updating` flag of a source with no fresher
  table is cleared. Both are done at startup and by the periodic sweep above. Defaults to `21600000` (6 hours). The
  effective value is never below four times `EPG_IMPORT_BODY_TIMEOUT_MS`,
  because that is how long a live import of another process may legitimately
  run, and the sweep must not classify it as stale during an overlapping
  restart.

EPG imports still validate URLs with the SSRF-safe fetch path, including
redirect re-checks and DNS rebinding protection. HTTPS EPG sources may use
self-signed certificates; this exception is scoped to EPG downloads and does
not disable TLS certificate validation globally or for stream proxy requests.

## Logging

Application console lines use `[<timestamp>] [w<pid>] <icon> <level> <message>`.
Each icon is paired with a level label (`LOG`, `INFO`, `WARN`, `ERROR`, or
`DEBUG`) in plain UTF-8. The process ID identifies the worker or primary
process when their output is interleaved. HTTP access logs use their own
request format. SQLite failures additionally carry the error code
(`database is locked [SQLITE_BUSY]`), because the same message is produced by a
writer that waited out its busy timeout and by a deferred transaction whose
read snapshot went stale.

The Compose file configures `json-file` log rotation (`max-size: 20m`,
`max-file: 5`). Without it Docker keeps one unbounded file, and a past incident
can no longer be reconstructed once it has been truncated or lost.

## Docker Notes

The Docker image builds on Node.js 24 with Alpine 3.25 and uses `/data` for mutable
runtime files and `/app` for application code and dependencies. The entrypoint
may recursively fix ownership of `/data` for older root-owned volumes, but it
must not recursively chown `/app` because `/app/node_modules` can be large and
make startup slow. GeoIP updates are persisted under `/data/geoip` by symlinking
`/app/node_modules/geoip-lite/data` there at container start, so updated MaxMind
data survives container recreation.

The build fetches only the signed bubblewrap 0.12.x package from Alpine
3.24/main. All dependencies, including FFmpeg, come from 3.25. Bubblewrap
0.13 uses `mount_setattr`, which the current container seccomp policy rejects.
Keep the restricted profiles and recheck this exception against the real
container sandbox preflight when upgrading Alpine or bubblewrap.

Build with `docker build --pull --no-cache -t iptv-manager:local .` to refresh
both the base image and Alpine packages. The image upgrades installed packages
before adding FFmpeg and removes the temporary native build toolchain after
`npm ci --omit=dev`. It also removes npm and npx. Remove custom `npm start`
overrides or use `node src/server.js`. Rebuild and replace the container to
apply updates, keeping the existing `/data` mount.

Keep runtime files out of Git and Docker build context:

- `db.sqlite*`
- `epg.db*`
- `secret.key`
- `jwt.secret`
- `cache/`
- `temp_*`
- `temp_uploads/`

## Backup portability

System exports have the same limits as imports. The encrypted file can be
at most 50 MiB and the uncompressed JSON at most 200 MiB. For a larger
installation, export individual users where possible. Individual exports
only include providers owned by the selected user, so they omit unowned
providers.

Protect the archive and use a strong, unique archive password. Anyone who
can decrypt a new export can read the included client passwords, provider
credentials and OTP secrets. On import, Manager checks each available
client password against the login hash and encrypts the copy with the
destination installation key. Existing users retain their credentials.

Older client password copies require the original installation key. A
missing or invalid copy leaves the login hash intact. The optional copy
check skips bcrypt costs above 12 unless the destination's `BCRYPT_ROUNDS`
is at least that high. Client login also trims leading and trailing spaces.
If the admin interface cannot generate client links, set the user's password
again without surrounding whitespace.

New password-encrypted system exports carry portable OTP secrets inside the
archive and encrypt them with the destination installation key on import.
Older exports with enabled OTP are accepted
only if their OTP ciphertext can be decrypted on the importing installation;
otherwise import returns `otp_secret_unavailable` and rolls back. Re-export on
the source installation after upgrading to move those accounts to another key.
OTP is never silently disabled to make an import succeed.

Bare-metal installation and update keep `.env` private (mode `0600`). The updater
uses `runuser` without requiring `sudo`, fetches before stopping the service,
and prepares dependencies for the exact fetched commit before stopping the
service. This requires space for a second dependency copy. Local tracked edits
or diverged history abort before stopping. Failed staging leaves the running
version intact; failed swaps restore previous dependencies. If restarting fails,
private `.update.*` recovery files are retained and the path is reported.
