# Development Notes

## Local Setup

- Primary package manager: `npm`.
- Install locked dependencies with `npm ci`. Install Chromium for browser
  checks with `npx playwright install chromium`.
- Run app: `npm start`.
- Run checks:
  - `npm run lint` checks `src/` and `tests/` and requires zero warnings.
  - `npm test`
  - `npm run build`
  - `npm run test:playwright:smoke` (starts an ephemeral app server and requires
    a Playwright browser runtime; not part of the default CI validation job)

The Docker image, production installers/updater and release workflow use
`package-lock.json` and `npm ci`; production installations omit dev dependencies. GitHub Actions use the current
Node 24 patch release (`check-latest`), refresh the Docker base image (`pull`)
and verify file-backed SQLite temporary tables as the container runtime user
before publication. The release archive excludes `sqlite-tmp/`.
Pin every external action to a full commit SHA. When updating an action,
verify the release tag in its upstream repository, review the changes and
update the SHA and version comment together in both workflows where used.
If dependencies change, keep `package.json` and `package-lock.json` in sync.
Do not commit a separate `pnpm-lock.yaml`: npm is the supported package manager,
and a second lockfile can retain vulnerable versions that deployments do not use.

EPG download scheduling regressions are covered by
`tests/epg_download_attempts.test.js` and `tests/scheduler/epg_scheduler.test.js`:
HTTP/import failures persist the attempt before fetching, retain last-success
state and delay automatic retries across scheduler restarts. Timestamp migrations
are idempotent. `tests/sqlite_temp_directory.test.js` starts fresh Node processes
with file-backed SQLite temporary tables and verifies explicit overrides and
unusable temp paths. The shared connection factory runs this setup for every
installation variant before SQLite opens.
`tests/epg_update_lock.test.js` also uses independent database connections to
verify a fresh attempt suppresses a stale scheduled update under the source lock.

## Pull Request Validation

Dependency security regressions:

```bash
npm test -- tests/trust_proxy_dependency.test.js tests/upload_middleware.test.js tests/stalker.test.js
```
The proxy test makes real HTTP requests through Express: IPv6 ranges that do
not trust the IPv4 socket peer must ignore its `X-Forwarded-For` header, while
an explicitly trusted mapped IPv4 subnet must continue to accept it.

Manual-load regressions:

```bash
npm test -- tests/provider_lock_latency.test.js tests/provider_lock.test.js tests/maintenance_queue.test.js tests/maintenance_queue_connection.test.js tests/maintenance_queue_api.test.js tests/maintenance_queue_ui.test.js
```
`tests/channel_cache_cluster.test.js` uses real Node cluster workers to verify
user/guest channel invalidation and completed-import logo invalidation through
the primary process. The lock tests hold a real SQLite writer and race four worker threads to verify
short bookkeeping waits and the cluster-wide sync cap. Queue tests use independent
SQLite connections for claims. Jobs run in order of readiness, then insertion.
When a source is locked, its retry moves behind work already waiting.
Tests also cover deduplication, revocation, restart recovery, bounded history
and combined catalog and EPG warnings. UI tests distinguish acceptance
from completion and clear polling on logout. Production-load latency still needs
verification with the deployment's real catalogs after updating the image.

EPG-logo cache and checkpoint regressions can be run with
`npm test -- tests/epg_logo_cache.test.js tests/wal_maintenance.test.js`.

Client resource proxy regressions cover opaque grants and revocation, live
catalog icon resolution, disk-cache revalidation/fallback, nested HLS/DASH,
license relaying, scoped cookies/redirects, public metadata exceptions, safe
TTML, legacy HLS redirects, stream-session reuse and frontend same-origin image
handling. The redirect-cache regression uses the actual SSRF-safe fetch path:

```bash
npm test -- tests/services/clientResourceService.test.js tests/services/imageCacheService.test.js tests/services/image_cache_redirect.test.js tests/controllers/legacy_segment_privacy.test.js tests/proxy/picon_cache.test.js tests/client_manifests.test.js tests/client_resource_policy.test.js tests/client_cookies.test.js tests/client_ttml.test.js tests/client_playready.test.js
```

Binary PlayReady coverage also exercises unchanged MP4 sizes and sample offsets,
partial metadata ranges, cancellation, compact SQLite grants and exact binary
license POST bodies with `SOAPAction`:

```bash
npm test -- tests/client_mp4.test.js tests/services/clientMediaRelayService.test.js tests/services/compactLicenseGrants.test.js tests/controllers/stream_response_privacy.test.js
```

The cache tests use independent module instances with real SQLite connections,
a 33,331-row catalog and a controlled clock; unchanged catalogs must avoid full
rescans while committed changes still become visible. They also cover explicit
invalidation, local writes, failed reads and transaction rollback. WAL tests
hold a real reader open to distinguish pending frames from the `busy` flag and
verify that maintenance remains passive. These local checks do not measure
production playback latency or establish the cause of production WAL peaks.

Pull requests to `main` and `codex/ki-integration` must pass the Node.js 24 validation job before merge.
It installs from `package-lock.json` with `npm ci`, runs ESLint, executes the
full test suite with an isolated temporary `DATA_DIR`, runs the build command,
and fails on high or critical vulnerabilities in both the complete dependency
tree and the production-only audit. The
temporary test directory is removed even when a test fails. Pull-request Docker
builds run only after validation and verify the image without logging in to the
registry or publishing it. Tagged release archives depend on both validation
and the Docker job, so failed lint, tests, builds, or audits block publishing.

Validation also provisions the pinned native ChatGPT runtime and requires
`npm run check:ai-runtime` to pass as the non-root runner. The Docker job runs
the same preflight with `node scripts/check-ai-runtime.mjs` in the built image
with the supplied restricted profiles
before publishing. Neither check signs in or submits a model request. This
prevents a missing/blocked real sandbox from being mistaken for passing mock
tests. A real Proxmox host remains a separate manual acceptance requirement.
The package workflow pins Ubuntu 24.04 so a rolling `ubuntu-latest` image
change cannot silently replace the native sandbox validation environment.

Node.js 24 or newer is the supported runtime. `better-sqlite3` is a native
dependency and `geoip-lite` requires Node.js 24+, so reinstall dependencies with
`npm install` after changing Node versions to keep native bindings aligned with
the active Node ABI. The Docker image and release workflow build against Node.js
24 with `npm ci`.

For bare-metal runtime upgrades, follow the
[update procedure](../README.md#automated-updates). Run the refreshed updater
from a temporary file so the installed Git checkout stays clean.

## Maintainer Documentation

### EPG identity refresh regressions

EPG source downloads update `epg.db`; they do not overwrite mappings in
`db.sqlite`. Promotion keeps referenced legacy XMLTV IDs usable across unique
case/name identity changes by copying incoming metadata and programmes under the
selected ID in the same EPG transaction. Candidates come only from the original
incoming catalog, before generated aliases and retained provider API history are
added. Only currently referenced IDs are copied, and an ID already served by
another source is left there. This can duplicate programme rows for legacy IDs;
repeated downloads must not accumulate additional aliases or multiply rows.

Automatic mapping performs conservative repairs of missing selected IDs within
the requested authorized scope. Fuzzy matching remains for unmapped channels.
Existing valid IDs and differing manual choices are preserved. Tests cover case
collisions, programme-empty placeholders, authorization changes, manual edits
during a worker run, consecutive ID rotations, provider archive retention and
failed/superseded promotion:

```bash
npm exec vitest run tests/channel_matcher_id_identity.test.js tests/epg_mapping_repair.test.js tests/epg_import_identity.test.js tests/controllers/epg_mapping_category.test.js tests/controllers/epg_mapping_race.test.js tests/epg/provider_xmltv_archive_retention.test.js
```

### Releases and GHCR retention

The Docker workflow accepts `v*` and `Stable-YY.MM.DD[-hotfix.N]` tags.
Its validation job rejects other `Stable-*` names before dependency installation
or publication, including `Stable-Latest`, which is reserved for the image alias.
Dates must be real UTC calendar dates in 2000–2099, and the complete tag must
fit Docker's 128-character limit, including any hotfix suffix.
Stable releases receive the exact release tag as a Docker tag; existing semver
tags remain supported. Only builds from `main` update `latest`. Both release
archives and image publication remain gated by validation and container runtime
verification.

After successful Stable release publication, `Stable-Latest` points to the most
recently published non-draft, non-prerelease `Stable-*` release, ordered by
`published_at`. Rerunning an older release selects that same latest published
release, so the alias cannot roll back to the rerun's tag. The alias is distinct
from `latest`, which continues to track `main`. The manifest format is preserved
with Docker's documented
[`imagetools create --prefer-index=false`](https://docs.docker.com/reference/cli/docker/buildx/imagetools/create/)
option.

Alias publication requires the triggering stable release to be present in the
published release inventory. The helper retries inventory retrieval five times,
10 seconds apart, then fails without changing the alias if it cannot validate
that release. Logs include the stable release tags, publication dates and final
selection. Before publishing, it resolves the selected Git tag to a commit and
checks the versioned image's OCI revision label. It copies the verified manifest
by digest and verifies that both the source tag and `Stable-Latest` still resolve
to that digest afterward. A failed verification requires investigation before a
retry; external registry writers must be paused during publication.

To repair the alias for an already published release, run **Docker & Release**
manually on `main` and provide its exact stable tag in `stable_tag`. This uses the
current helper from `main`, requires that release to be published and final, and
still selects the latest stable by publication time. It only updates
`Stable-Latest`: it does not rebuild images, recreate releases, change versioned
image tags, or run retention. The normal validation, build and release jobs are
skipped for this manual operation. Check the logged selected tag, commit and
verified digest before treating the repair as successful.

Use the manual **Container release retention** workflow with `mode: dry-run`
first. Download its `container-retention-plan` artifact and inspect the published
release tags/commits, chosen image digests, retained IDs and deletion IDs. No
registry mutation occurs during a dry-run. To apply that exact plan, dispatch
again with `mode: apply` and the artifact's `container-retention-plan.sha256` value.
Any inventory, release, or selection change invalidates the hash and requires a
new reviewed dry-run. The artifact is retained for 30 days. Resolved releases and
the inspected inventory are saved before planning in
`container-retention-inventory.json`, including when a missing historical image
mapping prevents a retention plan from being produced.

If an inspected historical release predates the available registry history and
has no exact-commit image, explicitly acknowledge that absence with the optional
`missing_release_tags` JSON array, for example `["Stable-26.01.29"]`. The default
is `[]`, which continues to reject every missing image. Use the same array in
dry-run and apply. Acknowledged releases appear as tag/commit pairs in the
hash-covered plan's `missingReleases`; no image is guessed or tagged for them.
Unknown tags, duplicate entries, releases whose image exists, and omission of
the latest published stable release are rejected. Inspect the new plan and hash
before applying this exception.

The helper uses the repository's existing `GITHUB_TOKEN` with `contents: read`
and `packages: write`; the linked GHCR package must grant this repository admin
access. No PAT is needed. It resolves every published release's Git tag to its
exact commit, matches actual image-config OCI revision labels, chooses an existing
release-tagged root or the newest matching root, and creates missing release tags
before deletion. Every published release must have a matching image unless its
historical absence is explicitly acknowledged as above; other missing or unknown
mappings stop cleanup rather than guessing by creation date. Prereleases
are included; draft releases are excluded.

Cleanup retains `latest`, selected release roots and their complete recursive
platform/attestation/subject dependencies. Its reviewed plan also includes any
`Stable-Latest` update needed to select the latest published stable release root;
the alias is synchronized before deletion. Untagged child manifests can be required
by a retained index and are preserved. Other versions, including duplicate builds
and label-free orphan artifacts, are deletion candidates. The helper reads only
manifests and config JSON, never media layers, and fails on unreadable or incomplete
graphs. Publication and maintenance share a concurrency group; the helper also
rechecks inventory/releases before mutation and `latest` before each write/delete.
External registry writers must be paused during apply: GHCR offers no atomic
transaction across tag creation and version deletion. A failure can leave a
partially applied cleanup; rerun a dry-run before retrying.

Run the planner's fixtures with
`npm exec vitest run tests/container_release_retention.test.js tests/stable_alias_publication.test.js`.

- API route inventory: `docs/API_REFERENCE.md`.
- Runtime environment and Docker configuration: `docs/CONFIGURATION.md`.
- Share companion integration details: `docs/SHARE_COMPANION_INTEGRATION.md`.
- Optional AI setup and bounds: `docs/AI_INTEGRATION.md`.

Update these files when routes, environment variables, setup, Docker behavior,
or integration behavior changes.

## Provider Sync Concurrency Regressions

`tests/sync_authorization_atomicity.test.js` uses the real migrated SQLite
schema and a second connection in a worker thread. A barrier holds the writer
lock until the catalog writer enters `BEGIN IMMEDIATE`; the other connection
then commits a revocation or configuration change. This tests SQLite's actual
busy wait, not just an async pause on a single connection. Manual service calls
must pass `options.actor` from the authenticated request (admin ID, `is_admin`
and `token_version`); callers cannot substitute request-body fields.

Catalog authorization, restoration decisions and mutable mapping/assignment
reads belong inside the final write transaction. The provider configuration
fingerprint uses stored credentials; decrypt a separate fetch copy, and add any
new fetch-relevant provider field to the fingerprint. Runtime expiry/EPG
timestamps are intentionally excluded.

The existing-assignment prefetch fixes SQLite's join order with `CROSS JOIN`:
user categories, their assignments, then provider channel primary-key lookups.
An unrestricted join can instead probe every category against the entire provider
catalog while holding the write lock. The real-schema query-plan regression in
`tests/provider_sort_order_preserved.test.js` prevents that catalog-first plan;
the reads remain inside the transaction for authorization and mapping consistency.

Assignment authorization updates run only when the stored grant or revocation
state differs. The snapshot is updated after each write so multiple mappings in
one sync do not repeat the update. Regression triggers count actual SQLite writes
for unchanged same-owner and approved cross-owner assignments and verify that
required restoration still occurs.

`channels_updated` also includes provider order changes: inserting or moving an
early catalog entry changes `original_sort_order` for subsequent rows, even when
their metadata is unchanged. The order-preservation regression checks both a
reordered catalog's update count and zero updates for an unchanged catalog.
Pure position changes update only `original_sort_order`, avoiding metadata and
unrelated index writes. Repeated remote IDs are applied once. When live, movie
or series entries overlap, the entry matching an existing row's stream type wins;
the last entry of that type is used. This keeps the existing channel ID and
playback endpoint stable and avoids transient metadata and assignment rewrites.
Without an existing matching type, the last entry wins. New IDs are inserted and
counted once. All incoming IDs/types still participate in safe stale-row checks.
Real SQLite triggers verify that position-only updates leave metadata untouched.

The background-task panel retains completed results for one minute, continues
polling during that interval, and hides itself when no visible jobs remain.
Historical queue records remain available through the API. EPG auto-mapping
records its accepted job ID in `sessionStorage`, scoped by login role and ID;
after a reload the UI resumes polling that same server-side job. Logout or an
identity change stops the old page's updates. Running mapping jobs are not
removed by the completed-job retention cleanup. Reloading does not cancel the
worker; container restarts do not resume worker execution.

Series episode queues retain eligible Xtream account candidates for each
source/series ID. A failing account can fall back to another account that
carries the series; M3U-only rows are not candidates. Outcomes are counted per
series, and local write failures do not trigger another upstream request or a
source cooldown. The existing source-shared episode format is unchanged.
`tests/series_episode_sync_backoff.test.js` covers these cases, while
`tests/series_episode_response_cleanup.test.js` verifies that real HTTP error
responses with unfinished bodies release sockets through both sync entry
points. Callers must consume or `discardBody` every response they abandon.

## Browser Player Audio Fix

The Web Player can request stereo AAC-LC at 48 kHz with `transcode=true&audio_stereo=true`.
FFmpeg copies the video. The browser still needs to support its codec. Live and
catch-up conversion require a transport stream from the provider. DASH, DRM and
Cast keep their original playback paths and disable the switch.

Some demuxers drop E-AC-3 without reporting an error. On live video, the player
also checks for five seconds of actual playback without decoded audio where
the browser exposes a byte counter or explicitly reports no audio track.
Muted playback, zero volume and missing browser diagnostics do not trigger this
check. A genuinely video-only channel can cause one unnecessary conversion.
If automatic conversion fails, the player drops its preference and retries the
original once. For movies and episodes this additional check requires a suspect
codec in the track probe and runs only in the first ten seconds. Changing playback
paths restarts the stream and can lose the current position. This check cannot
detect silence encoded in a working audio track.

Manual audio fix remains a global browser preference in `transcode_enabled`.
Turning it off restores the default audio track and blocks automatic retries for that playback. Automatic preferences
are saved only after the browser reports decoded audio bytes. The cache
`player_auto_transcode_streams` retains at most 100 numeric route IDs for seven
days. Opening the player discards old path keys that could contain credentials.
On browsers without a decoded byte counter a successful retry may be needed
again next time.

For unprotected live HLS on iOS, the Web Player uses the bundled Hls.js when
supported. Native Safari can stop when a refreshed playlist gives the same
segment a new proxy URL. Older iOS browsers without this support still use
native playback. Hls.js disables AirPlay during ManagedMediaSource playback.
The player restores remote playback when leaving Hls.js.

Run `node scripts/playwright_audio_smoke.mjs` with Playwright Chromium, ffprobe
and FFmpeg with libx264, MPEG-2, AAC, AC-3 and E-AC-3 encoders. It generates
media on loopback and uses an isolated Manager. Two browser contexts exercise
pairing, two-factor authentication, direct play, automatic fallback, forced
conversion, audio selection and revocation. The test checks decoded frames
and tone frequency and inspects real HLS segments with ffprobe. It simulates
blocked autoplay on one video element and checks that the player releases
the conversion despite ongoing playlist refreshes, then tests manual retry.

The Ubuntu validation job runs `node scripts/playwright_audio_smoke.mjs --live-smoke`
under a two-minute limit. This mode needs the system FFmpeg and ffprobe
but no installed browser. It sends paced MPEG-2 + E-AC-3 through the real
conversion endpoint and checks authenticated, advancing HLS output, cleanup
and return to direct playback. Set `FFMPEG_BIN` and `FFPROBE_BIN` to test
specific binaries.

For manual testing, run `node scripts/playwright_audio_smoke.mjs --demo`.
Use the printed local URL and temporary credentials. Choose Auto and 720p,
then switch from H.264 + AAC to MPEG-2 + AAC. For pairing use a second browser
profile on the same host to enter the displayed code at
`/player-login.html#approve`. A separate physical phone needs a shared HTTPS
deployment. Stop the demo with Ctrl+C to remove its temporary data.
See the [Web Player validation results](WEB_PLAYER_VALIDATION.md) for measured
startup, live delay, resource use and test limitations.

For VOD movie and series playback the Web Player can request server-side track
metadata with `tracks=true`. Selecting a server-side subtitle track adds an
external WebVTT `<track>` via `subtitle_track=<ffmpeg_stream_index>` and
`subtitle_format=vtt`, so the video URL remains seekable. Selecting a
server-side audio track still uses the FFmpeg MP4 output path with
`audio_track=<ffmpeg_stream_index>`.

For an explicit cross-owner channel grant, stream reservation always evaluates
the exact source provider first and applies that provider's connection limit and
backup URLs. A target-user provider account is eligible as account-level
failover only when its normalized primary URL appears in the exact source
provider's configured backup URL list. Merely sharing the same panel URL does
not make another account compatible. Movie URL suffixes remain accepted for
client compatibility, but the upstream extension comes only from stored channel
metadata and falls back to `mp4`.

## Local Data

By default the app stores runtime data in the repo root unless `DATA_DIR` is set.
Common generated files:

- `db.sqlite*`
- `epg.db*`
- `secret.key`
- `jwt.secret`
- `cache/`
- `temp_*`

These are ignored by Git. Do not commit runtime databases, secrets, cache data,
or test-generated temp directories.

Vitest automatically creates an isolated temporary `DATA_DIR` when none is
provided and removes it on normal exit. This also applies to direct targeted
`npm exec vitest run ...` commands. An explicit `DATA_DIR` is honored, so only
point it at a disposable test directory, never the application's runtime data.
For an explicitly controlled test directory:

```bash
DATA_DIR="$(mktemp -d)" npm test
```

The npm test scripts disable Vitest file parallelism because several integration
tests import the Express app and real SQLite databases from the same `DATA_DIR`.
Keep this behavior unless those tests are changed to create isolated databases
per test file.

The Playwright smoke test creates and removes a temporary `DATA_DIR` when the
variable is unset. It covers normal-user provider hiding, continued editing of
channel/movie/series lists and category-scoped EPG mappings, and the admin
provider-access toggle. Set `DATA_DIR` only when an existing test database is
intentionally required.

## AI Integration Checks

The experimental, opt-in AI service uses the existing SQLite migration chain and crypto
helpers. Additive `ai_*` tables use `admin:<id>` / `user:<id>` owner keys because
those account ID namespaces overlap. Account-deletion triggers remove private
and target-user records. Normal exports/clones do not copy AI keys or history.
No inference may run inside a database transaction or the playback/EPG path.
Sync records successful deterministic diffs and schedules optional follow-ups
after completion.

Focused checks:

```bash
DATA_DIR="$(mktemp -d)" npm exec vitest run tests/ai_connections.test.js tests/ai_features.test.js tests/ai_proposals.test.js tests/ai_jobs.test.js tests/ai_api.test.js tests/ai_sync_history.test.js tests/ai_epg_search.test.js tests/ai_diagnostics.test.js tests/ai_codex_provider.test.js tests/ai_codex_isolation.test.js
DATA_DIR="$(mktemp -d)" npm run test:playwright:ai
```

The AI Vitest fixtures create and remove isolated SQLite/EPG data directories.
Connection and API/job tests use synthetic local HTTP model servers; they do
not test a live external model. The API journey exercises actual Express
authentication, discovery/test contracts, proposal application, idempotency and
undo, and compares shared names/identities in M3U, Xtream and Stalker outputs.
Domain suites exercise authorization, revocation, stale data, source evidence,
protected positions and manual assignment semantics. Static smoke checks remain
distinct from these real local database/API checks.

Radio assignment regressions cover live-source compatibility, rejected content
types, stale/revoked access, Apply and Undo. A 100-rule/5,000-ID SQLite regression
counts actual eligible-assignment queries and checks ordered rule precedence,
exceptions, duplicate assignments, manual names, revocation, owner isolation and
complete Undo; it does not use a timing threshold as a performance assertion.

EPG regressions use real SQLite partitions, including a sole match after the old
101-row limit, shared start times, multiple channels/sources, the global work
budget, exact boundaries and source/revocation invalidation. Diagnosis tests
use SQLite `query_only=ON`, including hidden owned entries, local session limits,
unavailable stores and failed AI explanations. Model fixtures distinguish
capability rejection from outages and cover both token parameters with explicit
4xx rejections; they assert request counts and prevent uncertain retries.

`test:playwright:ai` runs the actual UI against a synthetic API: provided/own
setup, four languages, all eight function controls, safe rendering, explicit
apply/undo, rule previews, follow-ups, cancellation, history and session cleanup.
It also checks discovery ordering, sole/unknown candidates, preserved selections
and explicit adoption of tested token profiles, select-all/clear-selection
without writes, and text results without a misleading empty-result message.
It starts its own ephemeral server without touching the application's runtime
database. `AI_UI_SCREENSHOT=/absolute/path.png` optionally saves its screenshot.
The existing `test:playwright:smoke` continues to start an isolated real app.

### Personal ChatGPT connection checks

`ai_codex_provider.test.js` runs the whole adapter against
`tests/fixtures/fakeCodexAppServer.mjs`, a synthetic app server that speaks the
same newline-delimited JSON-RPC protocol as the pinned Codex release. The
manager's own JSON-RPC client, runtime lease, credential store and provider
adapter run unmodified; only the operating-system sandbox is replaced by a
passthrough, so the suite runs in CI without bubblewrap. It covers the
default-disabled adapter starting no process, version pinning, credential-
directory verification, the hardened launch arguments and a sanitized
environment, device-code success/decline/cancel/expiry, superseded and
mismatched completions, per-owner attempt limits, duplicate external identity,
sharing refusal on write and read, provider immutability, unattended-work
blocking, model pagination and recommendation, bounded turns, tool-action and
approval-request rejection, policy-echo verification, malformed answers, plan
limits, runtime ownership and disconnect behaviour. No credential and no live
model are involved.

Connection-removal regressions inject a failed final SQLite write after sign-out.
The removal intent is committed before destructive work, keeps new work blocked,
and permits retrying deletion. Startup finishes pending removals only after their
credential, staged credential and runtime records are gone; otherwise the owner
can retry deletion. Ordinary teardown failures before that intent still release
their temporary block. Direct discovery and compatibility tests also monitor
authorization during the request and abort when it is revoked.

Web UI logout acknowledges `/api/ai/codex/session/end` before dropping the
bearer. Session-end markers prevent a lease-waiting start or a sealing/crash
recovery completion from publishing after logout; they do not revoke unrelated
JWT sessions or delete completed links. Tests cover session/owner isolation,
completion races, and a delayed logout response arriving after a newer login.
The cancellation-only endpoint verifies the signed, unexpired bearer behind
the normal header/origin/JSON guards, before management-access checks. Regional
or account-access revocation therefore cannot prevent recording cancellation;
restoring access later cannot revive an attempt abandoned during logout.

`ai_codex_isolation.test.js` exercises the **real** backend for the host and
proves containment by trying to escape it: a canary outside the sandbox must be
unreadable, `DATA_DIR` unwritable, a neighbouring identity's credential
directory unreachable, and no inherited credential may appear in the runtime
environment. Where the host has no usable backend the containment cases are
reported as an unmet precondition with the specific reason and the suite asserts
the adapter stays unavailable — a green run on such a host is **not** evidence of
containment. Record which grade the validation host provided.

A synthetic app server is not evidence of a real ChatGPT sign-in, a real model
answer or real player playback. Live sign-in and model checks require an
explicitly provided test account and approved consumption; without one, record
that acceptance as still open.

Container shutdown is part of this feature's contract: the cluster primary
forwards the stop signal, suppresses worker restarts and drains the workers so
their Codex children are reaped and the credential files they hydrated are
removed. Check that a `docker stop` returns within the grace period and leaves no
`auth.json` under the runtime directory.

Run the normal lint, full test suite, build, production audit and Docker checks
as well. A synthetic model response is not evidence of live provider accuracy,
real stream quality or playback latency. Record the checked commit and any
unavailable Docker/live environment in the pull request's validation section.

## Docker Startup

Docker runs as the non-root `app` user. The entrypoint may fix `/data`
ownership for old root-owned volumes, but it should not recursively chown
`/app` on every start because `/app` contains `node_modules` and can make
container startup slow.

If startup is slow, check logs for:

- repeated ownership fixes on a large `/data` volume
- one-time database migration logs such as `Running VACUUM`
- GeoIP auto-update when a MaxMind license key is configured. The scheduler
  fetches MaxMind checksum files first and only starts the expensive
  `geoip-lite` update process when country or city data changed, or when local
  GeoIP data files are missing. Docker persists updated GeoIP files in
  `/data/geoip` by symlinking `geoip-lite/data` there before Node starts.

## Database Migrations

Migrations run from `initDb(true)` in the primary process before workers start.
Keep migrations idempotent and guarded by schema checks or marker rows in
`settings`. Avoid unbounded work on every restart.

Heavy one-time migrations should:

- log clearly before expensive work starts
- mark completion in `settings`
- avoid repeated `VACUUM`
- preserve existing user/provider data

The channel-authorization migration preserves assignment IDs and the existing
`is_hidden` value, adds `authorization_revoked`, and marks ungranted ownership
mismatches as revoked. Databases that ran the earlier pre-release grant
migration keep any rows that migration hid; an approved sync can clear only
their authorization revocation, while an administrator must explicitly restore
a selected channel to clear its hidden state. Re-running the migration is
idempotent and does not infer administrator grants.

Automatic category synchronization records ownership of new assignments with
`assignment_origin = 'mapping'` and the active `mapping_id`. Explicit channel
adds and re-adds use `assignment_origin = 'manual'` and clear `mapping_id`.
Rows created before trustworthy provenance, or by an old import, use
`legacy`/`imported`; mapping lifecycle code never moves or deletes those rows.
The origin column has a SQLite CHECK constraint and an origin/mapping index.

`user_channel_mapping_backfill_v1` is now a marker-only compatibility migration;
it never infers ownership from matching provider/category fields. The versioned
`user_channel_assignment_provenance_v2` migration runs after the origin column
exists and before deduplication. It converts all uncertain pre-V2 rows to
`legacy` with `mapping_id = NULL`, preserving IDs, visibility, names, grants,
sort order, and series aliases. Its marker makes the repair idempotent.

`user_channel_deduplication_v1`, backup restore, full-system import, cloning,
category import, and mapping retargeting share one deterministic merge helper.
The helper merges by category/provider-channel identity, prefers
manual > legacy/imported > mapping, keeps hidden state, selects a deterministic
custom name and lowest valid sort order, recalculates authorization, and
rebinds/de-duplicates series aliases before removing losers. Modern backup and
system formats may retain mapping ownership only after relationship validation;
legacy formats are imported as unowned.

The shared mapping validator checks mapping ownership, target category, provider
category, content type, and stream compatibility (including live-provider radio
categories). Reimporting a mapped provider category reuses its valid target and
reconciles mapping-owned assignments in one transaction; manual, legacy, and
imported rows are not moved or deleted. Backup and system-import assignments are
grouped before writes, preserving hidden state, aliases, merged fields, and the
lowest available source ID independently of payload order.

Provider sync state in `provider_sync_state` uses the stream type for Xtream
and `m3u:<type>` for playlist imports. Existing M3U rows have a stored
`metadata.original_url` whose hash matches the remote ID. Only the matching
source can update or remove a row. Cleanup of a whole type requires two
consecutive complete empty snapshots from that source. Non-empty snapshots
reset its counter. Failed or invalid fetches leave it unchanged. Provider
deletion removes the state through its foreign-key cascade.

## Guide identity and archive upgrades

Use the original XML ID for database joins and artwork authorization. Apply
`publicEpgId` once when serializing client identifiers, including schedule
keys. A URL-shaped identifier gets a stable HMAC tied to the installation.
The same input must match across playlists, XMLTV and player JSON.

The guide database stores new per-channel catch-up results separately in
`epg_archive_programs`. The idempotent upgrade marks existing programme rows
as unverified because older versions combined XMLTV and archive data.
New XMLTV imports identify verified rows. Guide deletion uses a private
SQLite connection with the guide database attached, so a failed statement
rolls back both changes. With WAL, a machine crash during commit can still
leave the two files out of sync.

## Series Episode Cache Identity

Series episode metadata is keyed by the normalized upstream panel URL. Provider
accounts that use the same normalized URL therefore share one episode catalog.
This assumes that series IDs, episode IDs, metadata, and container extensions
are panel-global and do not vary by account. The first successful sync remains
authoritative while its `last_modified` state is current; a later eligible and
successful refresh for the same panel and series becomes the new authoritative
record. Failed or unchanged sibling-account syncs do not overwrite cached
metadata.

`tests/series_multi_dns.test.js` exercises two distinct upstream panel URLs with
colliding series/episode IDs through real Express routes and SQLite. It checks
distinct managed episode aliases, suppressed upstream direct-play URLs, and
playback through each panel's own credentials and container extension. Only
upstream responses are synthetic; real-player playback is a separate check.

## Web Player Performance

The browser player renders the channel list before EPG schedule data is loaded.
Keep `/api/epg/schedule` scoped to the authenticated user's visible EPG channel
IDs so large global EPG imports do not block player startup or send unrelated
programme data to the browser.

## Production audit regressions

The 2026-11 audit regression suites exercise real SQLite account expiry and
catalog assignment contracts, cross-installation OTP archives, XMLTV truncation,
a delayed auto-map/manual-edit race, atomic stream reservations, final redirect
headers, and browser session/catalog behavior. Use an isolated `DATA_DIR` for
aggregate runs. `tests/controllers/stream_reservations_atomic.test.js` uses
independent connections for shared accounting; optional Redis integration tests
accept `REDIS_TEST_BINARY` pointing to a local `redis-server` and create their
own isolated socket/server. No upstream credentials or production Redis are
needed. Browser smoke tests retain their temporary-data isolation.

Stream reservations include a hash of the server-authenticated Web Player
device ID. Only sockets within the same device, account, IP, channel and
provider share capacity. Legacy requests keep an empty device context.
Keep this distinction in both the Redis reservation script and SQLite
queries, including cleanup and diagnostic counts. Never take the device ID
from playback parameters or return the hash in statistics.

The whole-source Ponytail follow-up also exercises malformed M3U headers in a
child process, M3U body limits/fallback promotion, hidden current grants, current
JWT schedule access, share-scope changes, cache byte/entry budgets and expiry,
actual owner invalidation, escaped administrator markup, wildcard CORS, and
updater rollback with real temporary Git repositories. Redis cleanup never
infers process death from a missing reply; explicit administrative orphan
recovery requires the exact recorded identity and prior operator confirmation
that the instance stopped. Redis accounting reads never wait for remote owner
acknowledgements; stale-owner termination attempts run in a bounded background
batch with a retry pause while unacknowledged rows remain counted.

### Web-player catalog loading

`xtream_player_contract.test.js` checks typed catalogs, series summaries with
local assignment IDs, zero eager episode-alias writes, unchanged expanded
companion defaults, cache-mode isolation and current share scope. Frontend
coverage exercises lazy tab loading, in-flight request reuse, failed-request
retry, stale-response isolation and series detail navigation. Credential/token
URL tests authenticate generated live/movie/DASH/series paths with the real
auth service; reserved credentials and query/fragment format lookalikes cannot
change playback or Cast format selection.

A local synthetic benchmark used real controller/auth/grant code and temporary
SQLite WAL/NORMAL on Node 26.8.2: 5,000 live channels plus 150 series with 100
episodes each. The old full cold catalog generated 20,000 rows / 10.93 MB and
15,000 aliases in 4,502 ms. The actual typed Live request generated 5,000 rows /
2.71 MB in 145 ms with no episode aliases; opening the 150 series folders took
5 ms / 72.5 kB. These measure catalog generation, not real-provider or browser
network latency. Timing is diagnostic; regression tests assert work avoided
and complete output rather than machine-dependent time thresholds.
