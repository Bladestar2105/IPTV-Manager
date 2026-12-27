# API Reference

This file is a route inventory for maintainers and integration authors. Keep it
in sync when `src/routes/` changes.

Most `/api/*` endpoints require a valid JWT unless noted otherwise. Xtream,
stream, share, and HDHomeRun endpoints use their own token or credential checks.

## Auth

- `POST /api/login`
- `GET /api/verify-token`
- `POST /api/auth/otp/generate`
- `POST /api/auth/otp/verify`
- `POST /api/auth/otp/disable`
- `POST /api/change-password`
- `POST /api/player/token`

For a newly provisioned administrator, both login and verification report
`user.force_password_change`. While it is true, the Manager only accepts
that session for token verification and password change. Other protected
Manager routes return HTTP 403 with `force_password_change`. Reusing the
initial password returns HTTP 400 with `initial_password_reused` and leaves
the restriction in place. Sign in again after a successful password change.

`POST /api/player/token` returns a temporary playback token and sets the
matching `player_session` cookie for six hours. The browser needs both.
The cookie has `HttpOnly` and `SameSite=Strict`. The `Secure` attribute
depends on the [request protocol and proxy trust](CONFIGURATION.md#https-and-player-sessions).

### Web Player devices

These endpoints require HTTPS except for local development on loopback.
Use same-origin JSON POSTs with the browser's Origin header. Session and
pairing secrets are HttpOnly cookies. Times are Unix seconds. Only active
normal users with Web UI access can sign in or approve. Admins keep the
existing Manager launcher.

| Request | Contract |
| --- | --- |
| `POST /api/player/login` | Send `username`, `password`, optional `otp_code`, `label` (up to 64 characters) and boolean `remember`. Responds with `success` and a player cookie. A required OTP yields 401 with `require_otp`. |
| `GET /api/player/session` | Returns the signed-in user's `id`, `username` and `expires_at`, or 401. |
| `POST /api/player/logout` | Send an empty object to revoke the current device and clear its cookie. |
| `POST /api/player/pair` | Send optional `label` and `remember`. Returns `code`, a PNG data URL in `qr`, `origin`, `expires_at` and `expires_in`. The eight-character code expires in five minutes. |
| `POST /api/player/poll` | Send `code` with the initiating browser's pairing cookie at most once per three seconds. Honor 429 and Retry-After. The status is `pending`, `denied`, `expired` or `approved`. Approval sets a player cookie exactly once. |
| `POST /api/player/cancel` | Send `code` in the initiating browser. Regenerating also cancels its old request. |
| `POST /api/player/verify` | Manager bearer JWT required. Send `code` to bind the request to this account and preview the target and lifetime. |
| `POST /api/player/approve` | Same verified account and current MFA required. Send `code` and boolean `approve` after the user checks the screen. |
| `GET /api/player/devices` | Manager bearer JWT required. Returns the user's device IDs, labels, last use, expiry and remember flag. |
| `POST /api/player/revoke` | Manager bearer JWT required. Send the selected device's `id`. |

The standalone player opens `/player.html` without credentials. The literal
`token=device` selects device-cookie authentication for the player catalog,
schedule, series details and playback paths. This marker grants nothing by
itself. Resource grants are scoped to this device. A player cookie does not
authorize Manager routes. Use the existing launcher for legacy clients.

### Web Player live video

| Request | Contract |
| --- | --- |
| `POST /api/player/compatibility` | Same-origin JSON with numeric `channelId` (user channel), `profile` of `original` or `720p`, optional zero-based `audioTrack` (0–31) and `token` of `device` or a temporary player token with the matching cookie. Legacy username/password players can supply those two fields instead. |
| `GET /player/compatibility/:id/:file` | Only `index.m3u8` or `part<number>.ts` from the generated playlist. Every request needs the same authorized browser, an active lease, a valid channel assignment and current provider access. |
| `POST /player/compatibility/:id/stop` | Send an empty JSON object from the same origin. Releases the worker and stream slot. Returns 204. |

The start response contains `id`, `manifest`, `profile` and `audioTracks`.
All generated resources are private and non-cacheable. Failures include
400 for invalid options, 401/403 for authorization, 404 for missing channels
or files, 409/415 for incompatible sources, 410 for stopped workers, 429
for capacity and 502/503/504 for upstream, encoder or startup failures.
An opt-in direct TS request can include `browser_video=avc` or `hevc`.
Manager signals a recognized incompatible video codec with 415 before
streaming. No new conversion is started by a GET. See
[profiles and limits](CONFIGURATION.md#live-video-conversion).

### Password changes

A normal-user password change updates the encrypted credentials used for client
links and revokes temporary player tokens and Stalker sessions in the same
transaction. It also clears the handling worker's credential and token caches.
Admin password changes affect only the administrator account, even when a normal
user has the same numeric ID.

## Optional AI assistance

The AI integration is **experimental**, for API and personal ChatGPT connections.

All `/api/ai/*` routes require the current Web UI JWT in an
`Authorization: Bearer ...` header. Query, player, Stalker and share tokens
cannot authorize AI management. Mutations require same-origin browser requests
and JSON bodies (DELETE does not require a body). Responses are `no-store`.
The origin check respects `TRUST_PROXY` for forwarded host/protocol headers and
normalizes default ports. Forwarded headers from untrusted peers are ignored.
Concurrent connection edits check the stored version before writing. An edit
that loses this race returns `AI_CONNECTION_CHANGED` (409); reload before retrying.
See [setup, data boundaries and limits](AI_INTEGRATION.md).

| Method | Path | Purpose |
| --- | --- | --- |
| GET / PUT | `/api/ai/settings` | Read policy; administrators may change server enablement, own-connection permission, allowed users/functions and exact internal targets. |
| GET / PUT | `/api/ai/preferences` | Personal enablement, selected connection/model, language, timezone and automatic sync-summary opt-in. |
| GET / POST | `/api/ai/connections` | List usable connections or create an owned connection. |
| PUT / DELETE | `/api/ai/connections/:id` | Change/delete an owned connection. `api_key` is write-only; reads return `has_key` and `editable`. Deleting a `chatgpt_account` connection stops its runtime and signs out first, so the response never precedes the end of credential use. |
| POST | `/api/ai/connections/:id/discover` | Explicitly list models; no inference side effect. |
| POST | `/api/ai/connections/:id/test` | Test `model_ids` (one to three) with bounded synthetic chat/structured-output checks. |
| GET | `/api/ai/codex/status` | Read whether the personal ChatGPT adapter is offered on this host, with the pinned Codex version, isolation backend/grade, or a stable unavailability reason. |
| POST | `/api/ai/codex/session/end` | End unfinished account-link attempts belonging to this signed, unexpired bearer session before Web UI logout. Idempotent and available even after regional, account, WebUI, token-version or AI-policy access is revoked; it grants no management access. Completed links and other sessions are unchanged. |
| POST | `/api/ai/connections/:id/link` | Owner-only. Start the documented ChatGPT device-code sign-in for an owned `chatgpt_account` connection. Returns `verification_url`, `user_code` and `expires_at`; never a token. At most five attempts per owner and hour, and a new attempt supersedes the previous one. |
| GET | `/api/ai/connections/:id/link/:loginId` | Poll one own attempt: `pending`, `completed`, `failed`, `cancelled` or `expired` with a stable `error_code`. `completed` is only reported once the credential is stored; a sign-in that has been claimed but not yet stored still reads as `pending`. Only the session that started the attempt can read it, and its polling keeps the attempt alive; after two minutes without a poll a later success is discarded. |
| POST | `/api/ai/connections/:id/link/:loginId/cancel` | Cancel one own pending attempt through the documented cancel call. |
| POST | `/api/ai/connections/:id/unlink` | Block new work, cancel queued/running work, sign the runtime out and remove the local credential. Reports `remote_logout` separately from local removal. After AI access is withdrawn the owner's linked connections stay listed with `teardown_only: true`, offering only this call. |
| GET | `/api/ai/connections/:id/account` | Read the masked account label, plan and, where the documented interface reports it, remaining quota and reset time. Missing values stay unknown. A refresh that reports no account, or a different authentication mode, removes the stored link instead of reporting it as connected. |
| GET / POST | `/api/ai/jobs` | List up to 50 personal jobs or enqueue a feature request. |
| GET | `/api/ai/jobs/:id` | Read status and currently authorized result. |
| POST | `/api/ai/jobs/:id/cancel` | Best-effort cancellation without replaying a submitted request. |
| GET | `/api/ai/proposals/:id` | Read the stored before/after actions and dependencies. |
| POST | `/api/ai/proposals/:id/apply` | Apply selected `action_ids` and their dependencies with an `idempotency_key`. |
| GET | `/api/ai/changes/:id` | Read the authorized change record. |
| GET | `/api/ai/changes` | List up to 50 personal change records, including automatic rule applications; optional target `user_id`. |
| POST | `/api/ai/changes/:id/undo` | Conditionally restore only the recorded changed fields. |
| GET / POST | `/api/ai/rules` | List personal rules (`user_id` for administrators) or save a rule from an applied rename. |
| PUT / DELETE | `/api/ai/rules/:id` | Update/enable or delete a confirmed literal rule. Name and enabled-state updates survive history expiry; transformation changes require an available applied rename. |
| GET / DELETE | `/api/ai/conversations/:id` | Read a search or list conversation with current feature permission. Owners can still delete it after feature access is revoked. |
| POST | `/api/ai/conversations/:id/messages` | Enqueue a follow-up using the stored feature and target user. |
| GET | `/api/ai/enrichments/:id` | Read the marked derived description and its current original. |
| GET | `/api/ai/channels/:id/programs` | Select an authorized EPG description for a provider channel; optional `user_id`/`timezone`, up to 100 programs in the next 24 hours, no model request. |
| GET | `/api/ai/usage` | Up to 200 recent request records, token counts and explicit unknown prices. |
| DELETE | `/api/ai/history` | Cancel personal jobs and clear jobs, conversations and enrichments; retain change records and rules. |

Connection fields include `name`, `provider`, `base_url`, `api_key`, `shared`,
`allowed_user_ids`, `functions`, `enabled`, `model_id` and `token_parameter`.
`provider` is `openai_api` (default, including every connection stored before
this feature) or `chatgpt_account`. It is chosen at creation and can never be
changed on an existing connection. A `chatgpt_account` connection rejects
`base_url`, `api_key` and `token_parameter`, is always stored with
`shared=false` and an empty `allowed_user_ids`, and rejects a request that tries
to set either; it exposes an `account` object with `linked`, masked `label`,
`plan_type` and `auth_method` to its owner only. Its model catalog, quota and
requests come from the pinned Codex app server rather than a user-supplied
address.
Model selection requires a successful compatibility test. Shared-connection
users cannot edit, discover or test the owner's connection or retrieve its key.
Server policy defaults to disabled, and each user must opt in separately.

For administrators, `GET /api/ai/settings` also returns `system_prompt` (the
effective editable text), `default_system_prompt`, and `system_prompt_max_length`
(`4000`). These fields and custom text are omitted from normal-user responses.
Administrator `PUT /api/ai/settings` accepts optional plain-text `system_prompt`:
omission preserves it, and blank/whitespace-only text resets the default. Values
longer than 4,000 characters, non-strings, and control characters other than tab,
CR and LF are rejected with `AI_INVALID_INPUT`; text is never truncated. Derived
default/limit fields are read-only and are not persisted. The UI reset button
requires an explicit Save. Fixed trust/data, JSON, confirmation, authorization,
quota and server-validation rules remain mandatory for customized prompts.

Proposal Apply and rule POST/PUT operations do not require an available model
connection or tested model. They make no provider request and retain current
account, Web UI, server/personal AI and feature authorization, ownership,
confirmation and source/conflict checks. Removing model setup does not prevent
an authorized user from confirming stored work or disabling a confirmed rule.
Inference and connection setup retain their connection/model permission checks.

Discovery returns model IDs with a bounded `candidate` hint (`text`, `other`,
`unknown`), without changing saved selection. A compatibility profile includes
`chat`, `structured`, `status`, `token_parameter`, `tested_at`, and a stable
`error_code` on failure. `unverified` does not mean incompatible. Tests accept
at most three models and three requests/model (128 output tokens/request);
one alternate token profile is allowed only after an explicit 400/422
unsupported-parameter rejection. Adopt an alternate profile by explicitly
setting the successfully tested `model_id` and matching `token_parameter`
together, then saving the personal selection. Other profile changes invalidate
compatibility. Authentication, permission and rate errors stop a test batch;
there is no automatic retry after a timeout or uncertain response.
Connections expose/store at most 100 capability profiles, retaining the current
connection and owner-personal selections plus recent tests. Evicted unselected
models require another explicit test. Retesting retained IDs only replaces
their profiles; unrelated profiles are evicted only for added IDs. Existing
oversized maps are capped in read responses and trimmed on their next normal
connection write.
Discovery and tests also perform bounded usage retention through the shared
request reservation: up to 100 inactive records older than 30 days per request.

Error categories are `AI_AUTH_FAILED`, `AI_PERMISSION_DENIED`, `AI_RATE_LIMIT`,
`AI_UNAVAILABLE`/`AI_TIMEOUT`, `AI_MODEL_UNAVAILABLE`,
`AI_CAPABILITY_UNSUPPORTED`, and `AI_TOKEN_PARAMETER_UNSUPPORTED`.
`AI_PAUSED` is reserved for repeated connection outages. Error bodies from the
upstream service are never returned.

Job `feature` is one of `list`, `cleanup`, `duplicates`, `epg`, `sync`,
`search`, `diagnose`, `text`. Common inputs are `prompt`, `language`, `timezone`,
`connection_id`, `user_id`, `category_id`, `channel_ids` (provider channel IDs),
`selected_ids` / `pinned_ids` (user assignment IDs), and `keep_first`.
Administrators must specify `user_id` for catalog work; omitting it is allowed
for aggregate diagnosis. A normal user can target only their own account.

For example, POST `/api/ai/jobs` with header `Idempotency-Key: cleanup-example-1`:

```json
{"feature":"cleanup","prompt":"Remove country prefixes from my channel names","language":"en","timezone":"Europe/Berlin","keep_first":10}
```

The response contains `id`, `status`, `feature` and `created_at`. Poll the job;
statuses are `queued`, `running`, `completed`, `failed`, `cancelled`. Only an
explicit cancellation uses `cancelled`. Overall deadlines use `failed` with
`AI_TIMEOUT`; internal permission/connection aborts retain their error code in
polling, history and usage. Interrupted requests can still have unknown billing
status and are not automatically retried. A completed
result may include `proposal_id`, `conversation_id`, `enrichment_id`, findings
and coverage. Reading a persisted result requires current account, Web UI and
AI feature access plus renewed source/ownership checks. It does not require
the former model connection, its sharing grant or a usable model. New and
in-flight jobs retain connection/model authorization. Fetch a proposal before
applying its chosen action IDs. Reusing a job idempotency key with changed input returns 409. Application does not
repeat inference. Stale sources, revoked rights and undo conflicts reject the
operation rather than overwriting current data.

For reordering, confirm all companion moves needed to keep the affected positions
unique within each category. Collisions reject the whole application with
`AI_REORDER_CONFLICT` (409). Undo also rejects occupied original positions.
Every stored action must belong to its declared feature's closed contract,
including unselected actions. Invalid legacy proposals fail before any mutation.
EPG mappings require `feature: "epg"`, current EPG permission and source evidence;
list/cleanup cannot carry them. Feature revocation after preview rejects Apply.

For a prompted `list` request, one bounded planning call derives literal topic,
channel-brand and language/name clues. The server searches the authorized
catalog locally before limiting candidates. General edits without retrieval
filters can include the entire authorized scope within the review limits. The selection is based on naming clues, not verified audio
language, broadcasts or an exhaustive semantic classification.
`list` results include `selection`, `list_request` and `conversation_id`.
Send that conversation ID with a refinement and repeat the original explicit
scope (category, channel IDs and selected overrides). A changed scope requires
a new task without the conversation ID. Search and list conversations
are separate, user-bound states. A refinement creates a fresh proposal and
does not apply or merge a previous one.
For a list continuation with an empty `prompt`, the saved request and validated
selection are reused without another planning call. Ownership, explicit scope,
source references and current catalog authorization are rechecked.
Selection may include validated inclusive `year_from` / `year_to` movie bounds;
legacy selections without them remain valid. Dates come from valid provider
metadata or an unambiguous original-title year, with provenance. Relevant movie
items include `release_year`, `year_source`, `provider_rating` and `rating_source`.
Ratings are provider-supplied, not verified IMDb values. Metadata used by a
proposal is checked again on result/proposal reads and Apply.

List candidate review is bounded to 240 rows by default, or up to 2,000 with
`full_list:true`. The remaining owner/connection/function call budget further
limits candidate review to 80 candidates per remaining call for a new thematic
category, or 40 for a general editing plan. If the matching set exceeds this bound,
`coverage.requires_narrowing:true` reports the matching `total`, the
`candidate_limit` and zero `processed` rows. No candidate-review calls or
partial proposal are made; refine the request or explicitly raise the limit.
`review_limit` reports the configured 240/2,000 limit,
`expanded_candidate_limit` reports the expanded limit allowed by the remaining
budget, `required_review_calls` reports the number of candidate-review calls,
and `budget_limited` distinguishes inadequate hourly capacity from the configured
candidate limit. Cached continuations blocked by either limit make no model call.
Planned lists do not offer automatic next-page inference. Local retrieval has
no model-token cost; the planning and candidate-review requests consume the
existing connection budget and may incur provider usage.
New thematic category plans use a compact selected-ID answer and server-built
category/assignment actions. Only sources owned by the target user are eligible
for new assignments. For these plans, `coverage.skipped_shared` counts matching
shared rows excluded before candidate and budget checks. Other list edits retain
the full action contract and can still edit existing authorized assignments.
Loaded requests for both paths are partitioned to fit message limits before any
review call. Unusually long escaped labels or custom instructions can increase
`required_review_calls`. Counts for a set not yet loaded are an estimate.
Planned lists retain at most 2,000 characters of accumulated instruction. An invalid or oversized selection
fails validation rather than widening scope or replaying requests.
Stored proposals and Apply confirmations accept at most 4,000 actions, including
category creation. Repeated identical assignments to the same destination are
combined during planned-list aggregation; conflicting edits remain invalid.

For other paged features, `full_list:true` raises the bounded page size.
Follow `coverage.next_offset` with `offset`; retain the reported partial status
until the requested scope has actually been examined.
Search accepts `conversation_id` and explicit `filters`
patches with `query`, `type`, `genre`, `language`, `region`, `start`, `end`,
`max_duration` and `interests`. Null/empty values remove a filter. Program times
must have an explicit UTC offset; time windows are bounded to 14 days. Text
requests use `provider_channel_id`, `operation` and optionally an actual
`program` reference. Sync requests may select a recorded `snapshot_id`.
Sync `diff.counts` covers all currently authorized recorded changes. The
`diff.changes` preview is limited to 20 rows; `diff.preview.total`, `shown` and
`partial` describe its coverage. Revoking access to an off-preview change also
invalidates the bound result. Stored results using the former snapshot-only
evidence hash need a new analysis; requests are not automatically replayed.
Proposal responses may reference only existing channel, assignment and category
IDs supplied in that exact model request. This includes the bounded sync
candidates and EPG review cases; ownership alone does not admit an omitted ID.

Program search uses stable channel/source/start pagination. `truncated:true`
reports unexamined rows or a capped source catalog even when there are no
matches. Exact completed page/budget boundaries can return `truncated:false`.
Diagnosis accepts selected own editable hidden assignments without exposing
foreign/revoked entries. Findings carry `certainty: proven|possible|unknown`;
`channel_diagnostics` describes local assignment/export filters/EPG configuration,
and `local_user_connections` describes a timestamped local session/limit snapshot.
`explanation_unavailable:true` leaves those findings available if inference fails.
`coverage.diagnostic_entries_shown/total/partial` describes the bounded detail
preview. [Unimplemented diagnostic measurements](AI_INTEGRATION.md#local-diagnosis-coverage)
remain explicit unknowns; no diagnostic domain operation mutates state.

Errors contain a stable `code`/`error`, never upstream bodies or credentials.
Invalid input is 400, denied access 403, missing/expired private records 404,
stale/conflicting work 409, and rate/busy limits 429. Network/provider failures
have safe 5xx errors. Clients should translate the code and require explicit
retesting/selection after connection changes.

## Users

- `GET /api/users`
- `POST /api/users`
- `PUT /api/users/:id`
- `DELETE /api/users/:id`
- `GET /api/users/:userId/stalker-devices`
- `POST /api/users/:userId/stalker-devices`
- `PUT /api/users/:userId/stalker-devices/:deviceId`
- `DELETE /api/users/:userId/stalker-devices/:deviceId`

The admin response from `GET /api/users` includes `has_client_password`.
Use `plain_password` for client credentials and playlist links only when this
flag is true. When false, the field contains the compatibility placeholder
`********`. A user can also have eight literal asterisks as their password.

Stalker device create/update payloads accept an optional `parental_pin` containing
4–8 digits. An empty or `null` value clears it. Device responses never contain
the PIN or its encrypted value and expose only `parental_pin_configured`.

User create/update payloads accept an optional `provider_access` boolean. It is
disabled by default and controls whether the normal user may view provider
connection details and the provider management box. Provider names/options and
the user's own provider catalog remain available for editing channel, movie,
series, and category-scoped EPG lists.

Deleting a user removes user-owned providers and dependent runtime/configuration
rows first, including provider icon cache entries, share links, temporary
tokens, user backups, sync data, categories, channels, and mappings. This keeps
SQLite foreign-key enforcement enabled while preventing orphaned user data.

## Providers

- `GET /api/providers`
- `POST /api/providers`
- `POST /api/providers/bulk-url`
- `PUT /api/providers/:id`
- `DELETE /api/providers/:id`
- `POST /api/providers/:id/sync`
- `GET /api/maintenance-jobs`
- `GET /api/providers/:id/channels`
- `GET /api/providers/:id/categories`
- `POST /api/providers/:providerId/import-category`
- `POST /api/providers/:providerId/import-categories`

Provider create/update payloads accept `backup_urls` as an ordered array of
alternative base URLs for the same account and catalog. In the Web UI, enter one
base URL per line under **Backup URLs**. For playback requests using these
alternatives, Manager tries the primary URL first, then each backup in order on
HTTP errors, connection errors or response-header timeouts (normally 15 seconds
per redirect hop). Empty HTTP 200 bodies and responses that end, fail or send no
initial body data within 15 seconds also advance to the next address. This check
preserves every media byte and does not limit a stream after data starts arriving.
A caller cancellation stops further attempts. The same credentials
and stream IDs are used at each address; the selected backup does not replace the
saved primary URL. Once the first media bytes arrive, playback errors do not
trigger another attempt.

Catalog sync also starts with the primary URL. If a request fails or its
response is invalid, Manager tries the configured alternatives in order. Each
Xtream list and its categories must come from the same address. A valid empty
list can be a complete snapshot. A working address is tried first for the
remaining sections in that run. Direct playlist links with a query or fragment
are fetched intact. Manager skips these links when building Xtream requests
and automatic XMLTV URLs. If the primary address is such a link, the first
eligible backup supplies the panel base. Only configure addresses trusted
with the same account.
When an M3U mirror changes just the media host, Manager can keep the primary
channel ID and use the actual media URL. Exact entries take precedence when
both URLs appear. Only the primary playlist can remove missing entries or
advance the empty-snapshot counters.

For M3U live channels and movies, Manager proxies the playlist's media URL,
including its query string and playback headers. The assigned provider's
connection limit applies. A newly imported MP4 or MKV file uses the movie
playback route even under `/series/`. Each such URL identifies one playable
file and requires no episode lookup. A playlist mirror can supply a replacement
media URL during synchronization. When a parser update changes the inferred type
of an identical playlist URL, the existing channel keeps its original type
and assignments. Xtream entries keep their account-based playback URLs even
when the catalog also includes an `original_url`.

Background episode downloads start after a complete Xtream sync when
`sync_series_episodes` is enabled. A partial or failed sync and a direct M3U
import do not start a batch. If a backup delivered the series section, accounts
that also list that backup can use it for this batch with their own credentials.
The primary address still identifies the cache.
See [episode request limits](CONFIGURATION.md#background-episode-downloads).

Deleting a provider removes dependent channel assignments, EPG mappings, stream
stats, sync data, category mappings, and provider icon cache entries before the
provider row is deleted.

Manual provider sync and EPG update requests can opt into background processing
with JSON `{"enqueue": true}`. This applies to `POST /api/providers/:id/sync`
(include the existing `user_id` and optional ownership flags),
`POST /api/epg-sources/:id/update` (numeric custom source ID or `provider_<id>`),
and `POST /api/epg-sources/update-all`. Only administrators may enqueue or read
maintenance jobs. Target IDs must be positive integers and exist. Update-all
accepts the enabled provider and custom EPG sources as one batch; an empty batch
returns an empty `jobs` array.

Accepted requests return HTTP 202 with `{success: true, status: "queued", jobs}`.
This acknowledges queue acceptance, not successful completion. Repeated active
requests reuse the existing job, which may already be running. Requests without
`enqueue: true` retain the synchronous response contract. A busy database during
acceptance returns HTTP 503 rather than reporting that work was queued.

Poll `GET /api/maintenance-jobs` for an array of job records containing `id`,
`type` (`provider_sync`, `epg_source`, or `provider_epg`), `target_id`, optional
`user_id`, `status`, `created_at`, `updated_at`, and optional `result`/`error`.
Statuses are `queued`, `running`, `success`, `partial`, or `error`. Records omit
upstream URLs and credentials; permissions are checked again before execution.
Ready jobs run in order of availability, with ties broken by job ID. A lock
defers a job for five seconds so other ready jobs can run. If a partial
catalog import is followed by an EPG failure or deferral, `result.warning`
describes both outcomes.

`POST /api/providers/:id/sync` requires an existing `user_id` in the body and
reports the outcome of the run:

- `200 {success: true, status: "success", channels_added, channels_updated,
  categories_added}` — every catalog section was retrieved.
- `200 {success: true, status: "partial", warning, ...}` — part of the catalog
  arrived and was applied; `warning` names the sections that failed. Stream
  types whose list or categories failed are not marked complete and are
  therefore never used for stale-row cleanup.
- `400 {error}` — the body carries no usable `user_id`.
- `404 {error}` — no such user, or no such provider.
- `409 {error}` — another sync or a deletion of the same provider is still
  running. Sync and deletion of one provider are serialized through a lock in
  the database, so the guard also holds across cluster workers. A scheduled run
  refused this way writes no `sync_logs` row — nothing was attempted — but its
  `next_sync` is still moved on by up to five minutes, so the scheduler does not
  re-select the same config on every 60-second tick for as long as the conflict
  lasts.
- `500 {error}` — the provider delivered nothing usable, or the run failed.
  Previously such a run answered `200 {success: true}` with `0/0/0` counters.

Before publishing a downloaded catalog, the sync acquires the SQLite writer
lock and rechecks provider ownership, target-user existence, the current
provider/user sync grant and, for manual requests, the authenticated admin
account/session. Revoking a persisted grant during a request also invalidates
an earlier `allow_cross_owner` approval on that request. A later, explicitly
approved request can grant access again; no persistent sync grant is created
automatically. Mapping targets and assignment state are read under the same
lock, including after any wait for another writer.

Changes to the provider URL, username, password, user agent or backup URLs
during download invalidate the fetched catalog. The run reports `500 {error}`
and leaves the existing catalog and assignments intact; a subsequent run uses
the new configuration. Expiry bookkeeping does not invalidate a catalog.

`DELETE /api/providers/:id` answers `409` for the same reason while a sync of
that provider is in flight, and `400` for an unusable id.

`sync_logs.status` uses the same three values: `success`, `partial`, `error`.
A run that delivered nothing leaves `sync_configs.last_sync` untouched and
schedules the next attempt with an exponential backoff (from 15 minutes,
never later than the configured interval).

`sync_logs.error_message` is sanitized before it is stored: query strings are
removed from embedded URLs, credential-shaped pairs are masked, markup and
control characters are stripped and the text is bounded. The field carries
upstream-controlled text and the SSRF-safe fetch path embeds the request URL —
which holds the provider account — in some of its errors.

Provider synchronization treats a complete empty response conservatively: one
empty snapshot preserves an existing local catalog, while a second consecutive
authoritative empty snapshot permits cleanup. Failed, invalid, or incomplete
responses do not advance the empty-snapshot counter. A provider with no local
rows may accept an empty catalog immediately.

Live TV, movies and series are counted separately, including in mixed M3U
playlists. A movie-only playlist therefore counts as an empty live snapshot.
An M3U fallback only updates its own playlist entries. Xtream API results and
playlists have independent counters. A remote ID already in use stays with
its source. For entries with an original URL, sync records the source when
writing the entry. Older entries lack that marker, so the first sync infers
M3U ownership when the stored ID matches the playlist hash of the URL.

If several media types share a remote ID, the existing type keeps that ID
until its removal is confirmed. A replacement of a different type gets a new
internal channel ID. It cannot inherit the old channel's assignments or grants.

`POST /api/providers/bulk-url` is admin-only. It replaces matching provider
base URLs across all users, for example `from_url: "http://provider1.com"` to
`to_url: "http://provider2.com"`. Default provider EPG URLs under
`/xmltv.php` move to the new base URL. Custom EPG URLs stay unchanged.

Use this operation only to confirm that the same provider moved and retained
its series and episode IDs. It transfers cached episodes, refresh state and
playback aliases for affected series in the same transaction. An existing
destination series takes precedence as a whole, including an empty snapshot.
Accounts still using the old source retain their cache. Editing one provider
or temporarily using a backup does not transfer series between sources.

Provider create/update payloads accept an optional `timeshift_timezone` IANA
name (for example `Europe/Berlin` or `UTC`). Empty or null uses the server
runtime timezone; invalid names are rejected. Provider export/import and user
provider cloning preserve this setting.

Normal users receive only their own provider names/options and provider catalog
rows. With `provider_access` disabled, `GET /api/providers` omits connection
details and the provider management box is hidden; own provider catalog and
category-import operations remain available for list editing. Restricted
catalog responses omit raw stream metadata, including original URLs, HTTP
headers, and DRM data.

## Categories and Channels

- `GET /api/users/:userId/categories`
- `POST /api/users/:userId/categories`
- `PUT /api/users/:userId/categories/reorder`
- `PUT /api/user-categories/:id`
- `DELETE /api/user-categories/:id`
- `POST /api/user-categories/bulk-delete`
- `PUT /api/user-categories/:id/adult`
- `GET /api/user-categories/:catId/channels`
- `POST /api/user-categories/:catId/channels`
- `PUT /api/user-categories/:catId/channels/reorder`
- `DELETE /api/user-channels/:id`
- `POST /api/user-channels/bulk-delete`
- `PUT /api/user-channels/:id`
- `GET /api/category-mappings/:providerId/:userId`
- `PUT /api/category-mappings/:id`

Reorder requests accept unique positive integer IDs only. Category reorder IDs
must all belong to the route user, and channel reorder IDs must all belong to
the route category; otherwise the complete request is rejected without writes.
Category mappings accept `null` for an explicit unmap, or a category owned by
the mapping user with the same content type. Invalid, foreign, and mixed-type
targets are rejected without changing the mapping.

Assignments carry an explicit `user_channels.assignment_origin` constrained to
`manual`, `mapping`, `legacy`, or `imported`. Manual assignments are user-owned
and are never moved or removed by category mapping reconciliation. Mapping
assignments are owned by one `category_mappings.id` and may be moved, merged,
or removed. Legacy and imported assignments remain unmanaged until explicitly
adopted. A manual re-add of an existing assignment adopts it as `manual` and
clears `mapping_id`.

Mapping reconciliation requires both `assignment_origin = 'mapping'` and a
matching `mapping_id`; a non-null ID alone is not trusted. Each user category
can contain at most one assignment for a given provider channel. Bulk category
and channel requests accept at most 5,000 IDs per request.

Repeated provider-category imports reuse an existing valid mapping target and
merge missing mapping-owned assignments into it. Mapping ownership is retained
only when the user, target category, provider, provider category, content type,
and provider stream are compatible; invalid provenance remains unowned instead
of retaining a stale mapping reference. Backup and full-system import payloads
are grouped before insertion, so merged state and the lowest available
assignment ID do not depend on source row order.

## EPG and Mapping

- `GET /api/epg/now`
- `GET /api/epg/schedule`
- `GET /api/epg/channels`
- `GET /api/epg-sources`
- `POST /api/epg-sources`
- `PUT /api/epg-sources/:id`
- `DELETE /api/epg-sources/:id`
- `POST /api/epg-sources/:id/update`
- `POST /api/epg-sources/update-all`
- `POST /api/epg-sources/clear`
- `GET /api/epg-sources/available`
- `POST /api/mapping/manual`
- `DELETE /api/mapping/:id`
- `GET /api/mapping/:providerId`
- `GET /api/mapping/jobs/:id`
- `POST /api/mapping/reset`
- `POST /api/mapping/suggest`
- `POST /api/mapping/auto`

`GET /api/epg/now` covers the shared guide catalog. If several configured feeds
have a current programme for one ID, custom feeds take precedence and the
lowest source ID breaks ties.

`GET /api/epg/schedule` is scoped to the authenticated user's visible channels
and, for share guests, to the share's allowed channel list. The web player uses
this endpoint for timeline data after rendering the channel list.

Some upstream feeds use URLs as channel IDs. Playlists, guide responses and
non-admin mapping views replace IDs containing `//` with a stable
`mgr-epg-` alias. IDs that already match the reserved alias format also get
an alias. Ordinary IDs stay unchanged. Non-admin manual mapping resolves the
alias to the original guide ID. Admin management views and stored mappings
keep the originals. Refresh playlists together with guide data after upgrading
or rotating the installation encryption key.

Removing a guide source, provider, or provider owner also removes the affected
guide data. A conflicting guide refresh returns HTTP `409`. Retry after it
finishes. Clearing all guide data preserves manual mappings and resets both
provider and custom refresh schedules. Pending archive responses from before
the clear are discarded.

`POST /api/mapping/auto` accepts `background: true` and returns a `job_id`.
Poll `GET /api/mapping/jobs/:id` for `status`, `progress`, and `matched`.
The web UI resumes polling an accepted job after a reload in the same browser
tab. The job runs independently of the HTTP request; a reload does not cancel
it. A delayed automatic result is saved only if the mapping still matches its
starting state, so a newer manual correction is preserved. Running jobs are
retained even during long matching phases; completed and
failed job records expire after 30 minutes. This does not resume execution after
a server restart.
Admins may pass `all_providers: true` to auto-map or reset EPG mappings across
all providers.

Auto-mapping keeps existing valid selections, including temporarily programme-empty
IDs. A missing selected ID can be repaired when exactly one programme-backed ID
differs only in case. An exact full channel-name replacement is also allowed when
the selection was the provider's native ID; differing manual choices are preserved.
Case or name ambiguity is left for manual selection. New mappings prefer IDs with
current/future programmes when available; catalog-only provider API fallback remains
available for channels without a populated guide match. Full-catalog exact ID
spelling and ambiguity are preserved during that preference. `matched` counts changes actually saved.
Category/provider authorization and concurrent manual corrections are rechecked
before saving results. Shared mapping changes invalidate all channel-list caches.

Provider-scoped mapping reads require provider ownership and the
`provider_access` permission. Provider catalog reads used by a user's own list
editor do not require that setting.

Category-scoped EPG mapping remains available to normal users without
`provider_access`; it is limited to their own categories and authorized
channels. This also applies to manual mapping, reset, auto-mapping, and
category-mapping edits.

XMLTV imports replace existing guide data only after the `tv` root closes and
no channel or retained programme is left unfinished. Truncated downloads and
import errors retain the previous guide. When a source changes an ID, imports
preserve referenced legacy IDs if the incoming replacement is uniquely identified
by case or the same former source channel name and has current/future programmes.
Incoming IDs remain available too. Selected IDs and retained catch-up history stay
usable without rewriting manual mappings; ambiguous replacements are not guessed.
Catalog synchronization uses the safe HTTP transport with
response-header and body deadlines and a bounded response size.

## User Backups

- `GET /api/users/:userId/backups`
- `POST /api/users/:userId/backups`
- `POST /api/users/:userId/backups/:id/restore`
- `DELETE /api/users/:userId/backups/:id`

Restore recalculates channel authorization from current category and provider
ownership. An existing, currently authorized administrator grant is retained
for the same assignment identity; unchanged assignments also retain their
series episode aliases. A grant present only in the backup is not trusted.
A normal user's backup cannot recreate a historical administrator
grant: cross-owner rows are restored with `authorization_revoked = 1`, while
their user-selected `is_hidden` value remains separate and missing references
are skipped. An authenticated admin restore may deliberately create a current
cross-owner grant only by sending `allow_cross_owner: true`; omitted or false
values keep those rows revoked with grant `0`. The restore response
includes non-sensitive `channels_restored`, `channels_hidden`, and
`channels_skipped` counters.

New backups use `format_version: 2` and
`assignment_provenance_version: 1`. Only a mapping present in the backup,
belonging to the restored user, and targeting the restored category/provider
relationship may retain mapping ownership. Legacy or unversioned backups treat
all assignments as imported and unowned. Duplicate assignments are merged by
category/provider-channel identity: manual wins over legacy/imported, which
wins over mapping; hidden state wins; custom names and lowest valid sort order
are deterministic; authorization is recalculated fail-closed. The optional
`channels_merged` counter reports merged rows without inflating restored rows.

## System, Security, and Statistics

- `GET /api/settings`
- `POST /api/settings`
- `GET /api/client-logs`
- `POST /api/client-logs`
- `POST /api/client-logs/search`
- `DELETE /api/client-logs`

`POST /api/client-logs` accepts unauthenticated client log submissions and is
protected by the client-log rate limiter. New entries mask recognized URL
credentials before truncation. Existing entries are unchanged. Avoid sending
secrets in free text. The raw list, grouped search and deletion require an
admin JWT.

`POST /api/client-logs/search` reads retained logs without changing them. Send
a JSON object with optional fields. Use an empty object to search all logs.
The dashboard interprets the date filters in local time and includes the
entire final minute. Clearing the log deletes all entries, including any
hidden by the active filters.

- `level` accepts `debug`, `info`, `warn`, or `error`.
- `from` and `to` are inclusive nonnegative Unix timestamps in whole seconds.
- `search` matches literal, Unicode case-insensitive text in the message,
  stack, or browser user agent. It accepts up to 1000 UTF-16 code units.
- `offset` skips this many groups and defaults to `0`.
- `limit` is an integer from `1` to `100` and defaults to `50`.

The response contains `logs`, `hasMore`, and `snapshot`. Pass the same
nonnegative integer `snapshot` on subsequent pages to exclude newer inserts.
Deleted or expired rows disappear immediately. Omit it to refresh the results.

Each group contains `level`, `message`, `stack`, `user_agent`, `count`,
`first_seen`, and `last_seen`. The filters apply to individual entries before grouping. Groups use exact matches
on `level`, `message`, and `stack`, treating a missing stack as empty.
`first_seen` and `last_seen` are Unix timestamps in seconds. The user agent
comes from the latest matching entry. Groups are ordered by `last_seen` with
newest first. When timestamps match, the higher entry ID sorts first.

- `GET /api/security/logs`
- `DELETE /api/security/logs`
- `GET /api/security/blocked`
- `POST /api/security/block`
- `DELETE /api/security/block/:id`
- `GET /api/security/whitelist`
- `POST /api/security/whitelist`
- `DELETE /api/security/whitelist/:id`
- `POST /api/export`
- `POST /api/import`
- `GET /api/sync-configs`
- `GET /api/sync-configs/:providerId/:userId`
- `POST /api/sync-configs`
- `PUT /api/sync-configs/:id`
- `DELETE /api/sync-configs/:id`

`POST /api/export` and `POST /api/import` require an admin JWT. The import
checks permissions before reading the multipart upload. It expects a `file`
field and a `password` field. An unexpected file field returns HTTP `400`
with `{"error":"Unexpected field"}`.

The encrypted file may be up to 50 MiB and the uncompressed UTF-8 JSON up
to 200 MiB. If either limit would be exceeded, export returns HTTP `413`
with a JSON `error` explaining which limit was reached. No attachment is sent.
See [backup portability](CONFIGURATION.md#backup-portability) for details
on restoring OTP secrets and passwords for client links.

A full export includes providers without an owner, even on a system with no
regular users. A single-user export only includes that user's providers.
Import preserves an explicitly unowned provider and rechecks assignment
permissions against the destination's cross-owner policy.

Export archives include EPG channel overrides for the provider channels they
contain. A single-user export includes overrides for that user's providers.
Import reconnects overrides to the restored channels and accepts older archives
without the optional `epg_channel_mappings` field. The destination resolves the
stored guide IDs against its own EPG catalog.

Sync configs accept an optional `sync_series_episodes` flag (default `1`).
When enabled, a complete Xtream sync can start a background batch of
`get_series_info` requests (incremental, gated by each series'
`last_modified`) so `get.php` playlists can list every episode. Episode data
is stored once per upstream panel (keyed by the normalized provider URL):
provider entries that point at the same panel with different credentials
share the episode catalog instead of fetching and storing it per account.

Cross-owner sync configs require an explicit administrator approval. Send
`allow_cross_owner: true` when an admin intentionally creates or updates such a
config; the server persists this as `granted_by_admin = 1`. Unapproved
cross-owner creates are rejected with HTTP 400, existing unapproved configs
remain disabled, and scheduled syncs never infer approval from an owner
mismatch. Same-owner configs are always normalized to
`granted_by_admin = 0`.

Manual cross-owner provider syncs likewise require `allow_cross_owner: true`.
Adding `restore_revoked_assignments: true` clears only
`authorization_revoked` on assignments covered by that approved sync and sets
their administrator grant; it does not clear `is_hidden`. An administrator can
explicitly restore one legacy pre-release row through the normal channel
assignment endpoint, which clears both states for that selected channel only.

Full system imports validate stored grant and revocation flags against the
rebuilt ownership relationships. Imported cross-owner administrator grants are
restored only when the admin import request also includes
`allow_cross_owner: true`; otherwise their sync configs remain disabled and
their channel assignments remain authorization-revoked.

New full-system exports use `version: 2` with
`assignment_provenance_version: 1`. Modern mapping provenance is retained only
when the mapping was recreated for the imported user/category/provider. Older
or unversioned exports restore assignments as imported and unowned. Duplicate
assignments are merged with the same deterministic policy as backup restore;
`stats.channels` counts unique inserted assignments and `channels_merged` and
`channels_skipped` report the corresponding outcomes.

New exports include portable OTP data inside the password-encrypted archive.
Imports re-encrypt it for the destination. Legacy enabled OTP that cannot be
decrypted rejects the entire import with HTTP 400 `otp_secret_unavailable`;
re-export on the source installation after upgrading.

Full-system imports retain each user's connection limit, expiry date, country
restrictions, and notes. Older exports without these fields use the existing
defaults.

Radio categories are user-facing mappings of live provider channels. Xtream
providers expose live, VOD, and series streams, not a separate standard radio
stream/category action. A live provider category may be mapped to both live
and radio user categories, and automatic synchronization maintains both
mappings independently. The same provider channel record is reused while each
user-facing mapping has its own `user_channels` assignment.
- `GET /api/sync-logs`
- `GET /api/statistics`
- `POST /api/statistics/streams/:streamId/terminate`
- `POST /api/statistics/reset`

Statistics endpoints require an administrator. A missing system measurement
is returned as `null`. The top channels count recorded views, not unique
viewers. Activity on a channel within 60 seconds of its previous activity
extends the same view. Reset clears only channel view history. It leaves
active sessions and network counters intact. `top_channels[].channel_id`
identifies the provider channel across refreshes. Network totals measure
traffic since the reporting worker first sampled the current interface.
They restart on interface changes and counter resets.

Terminating a foreign stream waits for its owner's acknowledgement. An
unreachable owner keeps its slot and returns HTTP 503. After an operator has
confirmed that the entire old instance and its child playback processes have
stopped, an administrator may recover that one orphan with the same terminate
endpoint and JSON `{"confirm_owner_stopped":true,"owner_id":"<recorded-owner-id>"}`.
For pre-upgrade rows without `owner_id`, use `"legacy:<worker_pid>"` from the
statistics record. A mismatched owner, a negative reply, or a known live/local
owner cannot be bypassed. This removes stale accounting; it cannot stop an
unreachable process. Never use it for a paused or partitioned live instance.

- `POST /api/geoip/update`

`POST /api/geoip/update` stores a provided `license_key` when present, checks
MaxMind country/city checksums, and only starts the background updater when the
local GeoIP database is stale. It returns `up_to_date: true` when no download is
needed. Pass `force: true` to force the underlying updater.

## Shares

Share edits and deletion apply on the next authenticated request, including
requests handled by other workers. Shared player catalogs are rebuilt from
current scope; ordinary player JSON cache is bounded to 32 entries / 16 MiB per
worker and expires after 60 seconds. Account expiry, deactivation and password
revocation are also rechecked when credentials were cached. Expiry accepts ISO
dates, Unix seconds or Unix milliseconds; an unset expiry means unlimited.

- `POST /api/shares`
- `PUT /api/shares/:token`
- `GET /api/shares`
- `DELETE /api/shares/:token`
- `GET /share/:slug`

Share creation and updates accept optional `start_time` and `end_time` as ISO
dates, ISO timestamps, or numeric Unix milliseconds. Use a timezone offset
for unambiguous times. Omitted, null, and empty values leave that side open.
Bounds are inclusive and stored in seconds. Invalid dates, reversed intervals,
and bounds within Unix second zero return HTTP `400` without saving changes.

New short-link slugs keep a readable name prefix and add a cryptographically
random suffix. Existing stored slugs remain valid. Public slugs and share
management tokens are treated as bearer credentials and redacted from request
logs.

## Proxy

- `GET /api/proxy/image?url=<url>&provider_id=<id>` (`provider_id` optional)
- `GET|HEAD /api/proxy/resource/:data/:filename`
- `POST /api/proxy/resource/:data/:filename` (license grants only; raw body up to 1 MiB)
- `GET|HEAD|POST /r/:id` (compact license grants; raw POST body up to 1 MiB)
- `DELETE /api/proxy/picons`

Client-facing artwork URLs in Xtream, M3U, player JSON, XMLTV and Stalker/MAG
responses hide provider and unknown CDN URLs behind absolute Manager URLs.
Public metadata/artwork links on YouTube (including youtu.be/ytimg), IMDb
(including m.media-amazon.com), TMDB and TVDB may remain direct. This explicit
policy is centralized in `src/utils/clientResourcePolicy.js`. Unknown hosts,
credential-bearing URLs and DRM license endpoints remain proxied. YouTube
trailers are deliberately direct and are not cached by Manager.
When a private URL appears inside descriptive metadata, the client receives
`[redacted]` in its place. Approved public metadata links can remain in the text.
Public exceptions also require credential-free effective request headers and
path/query/fragment data without embedded provider URLs or secrets. Restricted WebUI
catalog, category and EPG mapping responses follow the same artwork policy;
authorized provider-management responses retain their connection details.
Resource grants encrypt the upstream URL
and required upstream headers; they authorize only that resource. Clients use
these ordinary HTTP URLs without custom headers or a WebUI login. Grants are
checked against the active account, token version, expiry, region lock and any
originating share/session token. Channel grants also check the current channel
assignment and share scope, including DRM licenses and nested JSON resources.
Source-token permissions are read fresh for each resource request, so removing
a shared channel or deleting a share revokes its grants immediately. Treat
opaque resource URLs as bearer credentials. Upstream URLs on the same origin
are still encrypted; only authenticated Manager grants can be reused unchanged.

Granted media requests reserve a session before contacting the upstream and
enforce the current user limit and the bound provider account's capacity.
Parallel segments from the same active session reuse its connection slot.
Provider-account pooling happens when issuing the manifest; an existing grant
cannot switch accounts without changing its encrypted upstream URL/headers.

Channel icon grants resolve the current catalog/EPG icon on each request, so a
provider-sync URL change also takes effect for clients keeping an older icon
URL. Relative provider icons use their provider URL; mapped EPG icons use the
selected EPG source URL. Relative artwork, subtitles and resource fields in
proxied JSON use the final upstream response URL as their base.
Image files are revalidated on every request using upstream `ETag` and
`Last-Modified`, or downloaded again when validators are unavailable. Responses
use `Cache-Control: private, no-cache, must-revalidate`; `X-Cache` is `MISS`,
`HIT` (upstream 304), `REVALIDATED` (replacement), or `STALE` (last good image
after an upstream failure). Parallel requests within a worker share one refresh.
Redirects to a different image URL drop the previous resource's conditional
validators, so equal ETags on different targets cannot preserve an obsolete icon.
Image requests retain the browser-like user agent and image Accept defaults;
explicit upstream headers override those defaults case-insensitively.

HLS and DASH resources, including nested manifests, keys, initialization data,
subtitles and HTTP DRM license URLs, stay behind the Manager. License POST
challenges and responses are relayed as bytes. Only the client challenge
headers `Content-Type` and `SOAPAction` are accepted on license POST requests;
browser credentials and arbitrary client headers are not forwarded. Upstream
credentials remain inside the grant. Kodi challenge/response transform suffixes
remain available to the client. Manifest cookies retain Domain, Path, Secure and expiry rules in
an encrypted cookie jar and are selected separately for every dependency and
redirect. Authorization and custom provider headers are limited to their
originating HTTP origin; only standard playback/negotiation headers cross origins.
Explicitly configured Cookie headers cover all paths on their upstream host;
cookies received through Set-Cookie retain their declared path scope. License
POST redirects use GET after 301/302/303, while 307/308 retain the POST body.
The cookie jar uses `tough-cookie` for standard scope and public-suffix handling.
Optional content steering is removed; unsupported external
protocols fail closed. DASH's resolve-to-zero XLink sentinel is preserved without
issuing a resource request. ClearKey license elements and embedded PlayReady
license URLs in manifest PRO/PSSH records are proxied; optional PlayReady
interactive license pages are removed. Malformed PlayReady data and embedded
license stores are rejected. Binary MP4 PlayReady PSSH records in `moov`,
`moof`, or top-level boxes also use Manager license addresses. Rewriting keeps
box sizes, byte offsets and media samples unchanged; malformed metadata or
insufficient space for a safe replacement fails closed. Metadata buffering is
limited to 32 MiB and 256 license addresses per metadata box.
External MP4 data references, compressed/reference QuickTime movies and
network-bearing movie/streaming/text sample formats are rejected so players
cannot fetch provider media outside the relay. Normal CENC audio/video sample
entries remain supported.
Playback cookie rotations are shared across sibling manifests, media ranges,
images (including cache revalidation), and license requests using an opaque
playback context. Context jars are encrypted in SQLite and shared across workers;
independent playback roots retain independent contexts. Rows are created or
updated only when cookie values/scope/expiry change, with bounded cleanup and a
seven-day lifetime since the last change. Every grant request rechecks current
authorization before loading its matching user/channel/provider/session context.
Standalone licenses use a keyed context identity derived from their initial
credentials so repeated compact grants retain their identity. Explicit license
Cookie overrides use a separate context seeded with the other parent cookies;
license renewals retain their own rotations without changing the media session.
Compact license grants are encrypted in SQLite, survive restarts and expire
after seven days. Every request rechecks current user and channel access.
Provider-only grants also require current provider ownership (or an active admin)
and stop working after provider deletion or transfer. Channel-bound grants use
current playback-pool authorization, including explicit admin channel grants.
Fixed-URL channel grants without a selected provider are rejected; dynamic
channel icons instead resolve artwork from the currently authorized assignment.
Shared EPG catalog artwork grants identify an exact EPG channel and source,
then read its current logo at request time. They stop working when that EPG row
or provider/custom source is deleted. Shared catalog browsing and mapping remain
available without provider-management access. XMLTV artwork also rechecks that
the EPG channel is still mapped to an authorized channel within the current
user or share scope.
Raw MP4 entry requests and initial binary range responses return HTTP `307` to a
fresh, opaque Manager resource URL. Clients must follow this standard redirect
and reuse its destination for later range requests in the same playback. Each
entry has its own upstream cookie context; rotating cookies within that resource
do not change embedded license addresses. Reopening the original entry URL starts
a separate playback. Continuous MPEG-TS responses keep their original connection.
Partial MP4 requests inspect complete metadata using bounded range reads,
skipping media payload boxes. Reads target the final upstream media URL while
retaining origin-scoped credentials and cookies. Strong ETags pin those reads
when available; ETags first observed during probing are also tracked and checked
on subsequent reads, including the byte-zero fallback. That fallback also uses
`If-Match` for an observed strong ETag and rejects missing or changed validators.
Without a strong validator, Manager assumes the provider file remains unchanged
between reads, as ordinary player range requests do. Returned intervals and total
lengths are checked, but same-length replacements without a reliable validator
cannot be ruled out. This compatibility policy preserves MP4/PlayReady playback
without downloading the entire movie before a late metadata request.
Matroska (`video/audio/application/x-matroska`,
or an effective response URL pathname ending in `.mkv`/`.mka` with an absent or
generic binary MIME type) is streamed unchanged through Manager, including range
requests without validators. Its embedded metadata is not rewritten or checked
for URLs. Explicit MP4 MIME types still receive MP4
inspection even under a `.mkv` filename. Unsupported or inconsistent range
responses fall back to reading from byte zero, as do unclassified binary ranges
without a trustworthy validator. In that fallback, a late seek in a
large file may need to read all preceding bytes and fail if it cannot reach the
requested position within the 30-second preparation budget. Cancellation stops
upstream reads.
HLS child playlists retain their manifest role even without an extension or a
correct upstream MIME type. Inline AES keys and supported DRM PSSH keys remain
supported; embedded data manifests and unsupported data dependencies fail closed.
Nonsemantic HLS/XML comments, inline SESSION-DATA values and URL-bearing
EXTINF titles are removed. Apple interstitial DATERANGE asset playlists and
asset-list JSON stay behind Manager grants, including nested asset URIs. Unknown
DATERANGE X-attributes containing HTTP URLs are removed; semantic IDs and
non-URL attributes remain available.
DASH sibling BaseURL choices and inherited segment descriptors retain their CDN
fallback paths inside encrypted Manager grants, including nested manifests and
template substitutions. Manager tries candidates in manifest order after network
or non-success HTTP responses, before sending response bytes. Each attempt keeps
Range headers and reselects origin-scoped credentials/cookies, including valid
Set-Cookie updates from failed candidates; SSRF and access
checks apply as usual. At most 64 distinct resolved candidates are accepted per
resource; larger BaseURL combinations fail closed. Failures after body streaming
starts are handled by the player retrying its Manager URL.
DASH bitstream-switching and DVB font URLs are relayed. XML stylesheets,
optional program-information links, telemetry, URL-query extensions and automatic
event callbacks are removed; required URL-query extensions fail closed rather than exposing their
credentials. HTTP UTC timing URLs, including encoded and fallback URLs, use
Manager grants; unsupported timing schemes are removed. Legacy HLS segment URLs redirect only to an authenticated Manager
resource URL and use the same content checks and connection limits.
Existing HLS playlists issued before channel-scoped
grants must be reloaded once after upgrading.
YouTube trailer IDs and official YouTube trailer links remain direct, without
Manager proxying or caching. Other URL/path-shaped trailer values are proxied.
DASH representation IDs are encoded as URL components, retaining
valid punctuation and Unicode while rejecting traversal/control sequences.
Unrecognized active HTML/XML/CSS documents are rejected instead of being passed
through with dependencies that clients could load directly.
Static TTML captions (`application/ttml+xml`) are supported; external references,
image/font/link extensions and malformed TTML remain rejected. DASH tracks
declaring TTML or fragmented MP4 TTML (`stpp`) are omitted while audio, video
and WebVTT remain available: inherited declarations and binary subtitle samples
can otherwise cause unvalidated external image requests. HLS manifests declaring
these subtitle codecs are rejected. TTML declarations outside supported DASH
track elements also fail closed.

The legacy image route remains authenticated for WebUI/player compatibility.
Cache pruning requires an administrator. Provider configuration and authorized
administrative import/export remain management data, not client playback URLs.

## Xtream and Player Compatibility

Failed password checks count toward login protection even when a token was
also supplied. Token-based player paths use reserved credential placeholders
so expired playback tokens do not generate repeated password failures.

The authentication response is also available through `action=get_profile` and
`action=get_server_info`. `user_info.exp_date` is a Unix-seconds string or `null`
for unlimited accounts. `server_info` uses the request's public host, port and
protocol (forwarded origin requires the configured trusted proxy). Its clock
and timezone are UTC. Series `last_modified` preserves the stored upstream
value, with a stable stored/empty fallback. VOD and series detail category IDs
refer to Manager categories; VOD extensions use the same normalized value as
catalog/playback responses. Movie detail and playback URLs require a movie
assignment.

- `GET /cpp`
- `GET /player_api.php`
- `GET /player_api.php?action=get_live_categories`
- `GET /player_api.php?action=get_live_streams&category_id=<id>`
- `GET /player_api.php?action=get_vod_categories`
- `GET /player_api.php?action=get_vod_streams&category_id=<id>`
- `GET /player_api.php?action=get_series_categories`
- `GET /player_api.php?action=get_series&category_id=<id>`
- `GET /player_api.php?action=get_short_epg&stream_id=<id>&limit=<n>`
- `GET /player_api.php?action=get_simple_date_table&stream_id=<id>`
- `GET /player_api.php?action=get_simple_data_table&stream_id=<id>`
- `GET /player_api.php?action=get_epg_batch&stream_ids=<ids>&date=<YYYY-MM-DD>`
- `GET /get.php`
- `GET /xmltv.php`
- `HEAD /xmltv.php`
- `GET /api/player/playlist`
- `GET /api/player/channels.json`

`GET /api/player/channels.json` accepts optional `type=live|movie|series` to
build only that catalog. `series=summary` returns one series folder with the
local assignment `series_id` and an empty playback `url`; open its episodes via
`get_series_info`. The default response still includes all types and expands
series into managed episode aliases for existing companion clients. Cache
entries distinguish these modes; all ownership and current-share filters apply.
The web player loads the selected catalog on demand and reuses already loaded
tabs, so opening Live does not expand unrelated series episodes. Playback URLs
preserve the supplied authentication mode: encoded Manager credential paths
for username/password login, or the supplied token for token login. These
authentication modes have separate cache entries.

Xtream EPG listings from `get_short_epg`, `get_simple_date_table`,
`get_simple_data_table` and `get_epg_batch` include numeric `now_playing`
and `has_archive` flags. `now_playing` is `1` from the programme's start
until (but not including) its stop time, otherwise `0`. `has_archive` is `1`
only for a valid completed programme whose start is inside that channel's
provider-advertised catch-up window. `tv_archive_duration` is measured in days;
positive whole-day windows are honored in full, including windows above 14 days.
Disabled catch-up, invalid durations, current/future programmes and expired
programmes have `has_archive: 0`.

For a visible authorized live channel with catch-up enabled,
`get_simple_data_table` and `get_simple_date_table` lazily supplement missing
completed history from that channel's provider. This also covers installations
whose older XMLTV imports discarded archive days. Provider identities and
resource URLs are not forwarded: responses keep the Manager EPG identity and
recompute archive flags from the current channel window. Saved history becomes
available in later XMLTV exports. Each lookup is limited to a 10-second header
budget and a 10-second, 8 MiB body budget, with one lookup per provider channel
per minute across workers. Concurrent requests share an in-flight lookup.
Provider failures retain the available local guide; providers may supply less
EPG history than the advertised playback window.
Account, token and current share access are revalidated before saving fetched
history and before returning the guide. Imported titles and descriptions redact
URLs unless the central public metadata policy permits them; language values
must be valid bounded language tags.

`get_epg_batch` returns all requested distinct positive stream IDs that have
an EPG mapping and are visible to the authenticated user or share. There is no
sender-count cutoff; large lists are split internally into SQLite queries.
The JSON response streams bounded EPG pages with backpressure instead of
materializing all sender programs in memory. Disconnecting stops the stream.
Invalid and duplicate IDs are ignored. For the requested UTC date, all linked
programs are returned by default. An explicit positive `limit` limits programs
per channel to the client's requested count, without a server-side maximum.

`xmltv.php` returns the XMLTV guide for the authenticated account or share.
When feeds reuse an XML ID, the export chooses one channel and logo. It prefers
a feed with current or upcoming programmes, then retained history, then an
empty listing. Within each tier it prefers the assigned channel's own provider
for native IDs, then a custom source, then another provider. The lowest source
ID breaks remaining ties. Existing manual mappings identify a channel by XML
ID only.

The web schedule also selects one primary feed per XML ID. Stream-specific
Xtream and Stalker responses can select a feed separately for each assignment.
With catch-up enabled, completed programmes inside the authorized channel's
archive window can fill gaps. New archive lookups are stored per provider
channel and guide ID. When several different channels share one XML ID, the
combined guide omits ambiguous archive supplements. Stream-specific requests
can still use their own history.

Older versions mixed downloaded archive entries and imported guide history.
The upgrade keeps the stored rows until normal expiry. Completed provider
entries of uncertain origin are excluded because they cannot be reliably
assigned to a channel. History may be shorter until the next guide import or
archive lookup. Programmes no longer supplied upstream may remain unavailable.

Send `Accept-Encoding: gzip` or use the Manager extension `?gzip=1` to request
gzip. Manager generates the requested representation in a temporary file before
sending headers, so large guides may take time to prepare. The `SQLITE_TMPDIR`
directory needs enough space for each concurrent export.

- `Content-Length` gives the exact number of response body bytes, including
  gzip encoding when used. Use it for progress measured in bytes transferred.
- `X-EPG-Uncompressed-Length` gives the exact number of UTF-8 XML bytes after
  decoding. Use it when the HTTP client automatically decompresses the body.
  Allowed cross-origin browser clients can read this header.

`HEAD /xmltv.php` prepares the current guide and returns the same size headers
for the requested encoding without a body. Use the headers from the actual
download for progress because the guide is generated separately for every
request and its contents can change between requests.

`get.php` expands each series into one playlist entry per episode
(`<Series Name> SXX EXX`) like a native Xtream panel, using episodes cached by
the provider episode sync (see `sync_series_episodes` on sync configs). Series
whose episodes have not been synced yet are omitted because a series assignment
ID is not a playable episode ID. Provider synchronization populates the episode
cache in the background; playlist requests never wait indefinitely for it.

Provider-controlled container extensions are normalized when stored and again
when a public or upstream URL is generated. Known MIME types are mapped to
their standard suffixes, and values containing path, query, fragment, percent,
control, or playlist-injection characters fall back to a safe extension.

M3U exports sanitize EPG identifiers as quoted attributes and keep DRM properties
on a single line. Quotes inside DRM values are preserved for JSON-based license
configuration.

Expanded episodes use compact persistent alias IDs from `900,000,001` through
`999,999,999`, safely within the signed 32-bit range and below the legacy ID
namespace. Each alias binds the upstream source, series, episode, and exact
authorized `user_channel_id`; `get_series_info`, generated M3U entries, normal
credentials, and token-authenticated share routes use the same IDs. Cached
provider- or assignment-based legacy IDs are accepted only when they resolve to
exactly one currently authorized series and episode, otherwise playback fails
closed.

`get_series_info` returns an empty episode `direct_source`, as live/movie
catalogs do. Clients therefore use the managed episode route and the selected
provider's credentials, including when providers use different DNS names.

Channel visibility requires `is_hidden = 0`, `authorization_revoked = 0`, and
either matching provider/category ownership or `granted_by_admin = 1`.
Ownership changes revoke ordinary assignments without changing the user's
hidden preference. Same-owner assignments normalize to grant `0`; explicit
cross-owner administrator assignments normalize to grant `1`.
Clients should refresh series metadata or playlists when a stale ID is
ambiguous. Live and movie stream IDs are unchanged.

The public episode URL suffix is compatibility metadata. Upstream and backup
requests use the normalized `container_extension` stored for the exact episode.
On first startup after upgrading, the rebuildable episode cache is recreated
when its old source-wide uniqueness key is detected; the next provider sync
repopulates it with series-scoped keys.

## Stream Proxy

- `GET /live/mpd/:username/:password/:stream_id/*`
- `GET /live/:username/:password/:stream_id.ts`
- `GET /live/:username/:password/:stream_id.m3u8`
- `GET /live/:username/:password/:stream_id.mp4`
- `GET /live/:username/:password/:stream_id.mp3`
- `GET /live/:username/:password/:stream_id.aac`
- `GET /live/segment/:username/:password/seg.ts`
- `GET /live/segment/:username/:password/seg.key`
- `GET /movie/:username/:password/:stream_id.:ext`
- `GET /series/:username/:password/:episode_id.:ext`
- `GET /movie/:username/:password/:stream_id.:ext?tracks=true`
- `GET /series/:username/:password/:episode_id.:ext?tracks=true`
- `GET /timeshift/:username/:password/:duration/:start/:stream_id.ts`
- `GET /timeshift/:username/:password/:duration/:start/:stream_id.m3u8`
- `GET /timeshift/:username/:password/:duration/:start/:stream_id.mp4`
- `GET /live/mpd/token/auth/:stream_id/*`
- `GET /live/token/auth/:stream_id.ts`
- `GET /live/token/auth/:stream_id.m3u8`
- `GET /live/token/auth/:stream_id.mp4`
- `GET /live/token/auth/:stream_id.mp3`
- `GET /live/token/auth/:stream_id.aac`
- `GET /movie/token/auth/:stream_id.:ext`
- `GET /series/token/auth/:episode_id.:ext`
- `GET /movie/token/auth/:stream_id.:ext?audio_track=<index>`
- `GET /series/token/auth/:episode_id.:ext?audio_track=<index>`
- `GET /movie/token/auth/:stream_id.:ext?subtitle_track=<index>&subtitle_format=vtt`
- `GET /series/token/auth/:episode_id.:ext?subtitle_track=<index>&subtitle_format=vtt`
- `GET /timeshift/token/auth/:duration/:start/:stream_id.ts`
- `GET /timeshift/token/auth/:duration/:start/:stream_id.m3u8`
- `GET /timeshift/token/auth/:duration/:start/:stream_id.mp4`

For live and timeshift playback, request `.mp4` for fragmented MP4 or
`.ts?transcode=true` for MPEG-TS with AAC audio. Both require a working
MPEG-TS source from the provider. A live HLS channel can use its equivalent
TS source when available. HLS-only and DASH manifests are outside this path.
Timeshift retains the same authorization and archive checks.

Add `audio_stereo=true` to an audio transcode (including a movie or episode
with `transcode=true` or an explicit `audio_track`) for AAC-LC stereo at
48 kHz. Live and timeshift stereo conversion selects the first video and
audio tracks. An explicit VOD audio selection takes priority. This flag alone
does not start transcoding. Other clients keep their
existing channel layout by default. Video is copied, so the player still needs
support for the original video codec.

Server-side track probes, subtitle extraction and movie or series transcoding
accept single-file media. Manager relays byte ranges for the selected file and
checks the upstream destination on every request and redirect. The native
process uses a short-lived loopback proxy with a fixed input, while Manager
keeps provider credentials and per-origin cookies. Playlists continue through
the normal HLS and DASH manifest endpoints.

## Stalker/MAG (Experimental)

- `GET|POST /portal.php`
- `GET|POST /server/load.php`
- `GET|POST /stalker_portal/server/load.php`
- `GET|POST /c/server/load.php`
- `GET /c/`
- `GET /stalker_portal/c/` (canonical portal URL)

The public compatibility endpoints implement MAC handshake/session
authentication plus `do_auth`, `get_profile`, `get_modules`, `get_localization`,
`get_main_info`, `get_time`, `get_genres`, `get_ordered_list`,
`get_all_channels`, `get_short_epg`, `get_epg_info`, `get_simple_data_table`,
and `create_link`.
`get_ordered_list` uses 1-based pages, with `p=0` accepted as a page-one
compatibility alias, and accepts either `genre` or `category`.
`get_all_channels` excludes adult categories; an authenticated explicit adult
genre request remains available through `get_ordered_list`.

An optional per-device 4–8 digit parental PIN is encrypted at rest and returned
only as `parent_password` in that device's authenticated profile. Without a
configured PIN, that profile field is empty. Adult channels are excluded from
the bulk all-channels list, but an authenticated session can explicitly request
an adult category. Enforcement is primarily the client's Stalker parental
control; the server does not currently challenge every adult `create_link`
request with the PIN. Profile timezone and `get_time` use the same server
timezone.

Content types are `itv` (live TV), `vod` (movies), `series`, and `radio`.
Series listings expose episodes synchronized into `provider_series_episodes`;
when a selected series has not reached the background sync yet, its episodes
are fetched on demand. Ambiguous duplicate season/episode numbers are not
published. Radio categories use live provider channels and can be created or
imported from the normal category-management UI. MP3/AAC radio sources pass
through directly; other radio sources use the authenticated MP3 transcode path.

`create_link` enforces the requested module: `itv`, `radio`, and `series`
commands must target the same type; `vod` accepts movies plus the documented
series episode command only when both its positive season and `series` episode
number are present. `tv_archive` accepts only the opaque archive command emitted
for an authorized EPG row. Cross-module commands return `nothing_to_play`.

Epoch-based internal catch-up links are accepted only for completed EPG
programmes inside the provider-advertised archive window, without a separate
14-day server cap. Formatted Xtream timeshift
starts remain supported.

Bulk EPG clamps `period` to 168 hours. The response window determines a maximum
of four programme rows per hour, capped at 500 rows per channel, with a global
20,000-row cap. Channel keys remain present with empty arrays. EPG channel IDs
and programme start times provide deterministic selection order; once the
global cap is reached, later rows remain omitted, `truncated: true` is returned,
and a counts-only warning is logged. Date-scoped pages and scoped bulk requests
can retrieve older days across the full advertised archive window. The application has no existing global HTTP compression middleware, so
this PR adds no isolated compression dependency; bounded database iteration and
response limits are used instead.

Clients can discover scoped bulk EPG through authenticated `get_profile`:
`epg_bulk: { version: 1, max_channels: 100, max_window_hours: 48 }`.
For `type=itv&action=get_epg_info`, supply all three parameters:
`channel_ids` (CSV of positive user-channel IDs, at most 100 distinct IDs),
`start_timestamp` and `stop_timestamp` (positive UTC epoch seconds, accepted as
query/form strings or JSON POST numbers, increasing,
at most 48 hours apart). The explicit overlap window replaces archive lookback.
Only requested, authorized live channels are returned, including the user's own
adult channels; hidden, revoked, and other users' channels remain excluded.
The response retains `{ js: { data: { channelId: [programmes] } } }` and existing
programme fields. `truncated: true` inside `js` reports actual clipping at 500
rows per channel or 20,000 overall; clients must not treat that as a complete
refresh. Empty authorized channels retain an empty array. Any partial or invalid
scope returns `{ js: { error: 'invalid_epg_request' } }` and never expands to all
channels. Without any of these parameters, the legacy bounded bulk response is used.

Archived EPG rows are marked only when the channel has catch-up enabled and the
programme remains inside its configured archive window. Their opaque
`/media/<id>.mpg` commands are resolved with
`type=tv_archive&action=create_link` into the normal token-authenticated
timeshift proxy after the exact EPG interval is revalidated.
`type=epg&action=get_simple_data_table` returns the authorized channel's
date-filtered programmes in deterministic 10-row pages for archive-capable
clients. Click-through archive playback has been validated with OTT Navigator
1.7.4.1 on Android 16 through the authenticated IPTV-Manager timeshift proxy.

Generated links for all content reuse the normal token-authenticated live,
movie, series, or timeshift proxies, so user channel grants, region locks,
session revocation, and connection limits remain in force. Device management is
admin-only. A hardware-specific MAG portal UI is not included.

## HDHomeRun Emulation

Use the complete per-user base URL `/hdhr/:token`. The path token must be
the current HDHomeRun token of an enabled, active and unexpired account.
Additional username/password credentials or a conflicting query token are
rejected. Saving a disabled account revokes its device URL. Enabling it again
issues a new one. [SSDP is opt-in](CONFIGURATION.md#hdhomerun-discovery).

The lineup contains visible, authorized live channels in category and channel
order with custom names. Play the supplied `URL` directly. `GuideNumber` is
the display position, while `/auto/v:channelId` expects the assigned user
channel ID. There is no hardware scan. Discovery advertises the account
connection limit (up to 255 tuners, or 3 for unlimited accounts). Provider
limits can further restrict simultaneous playback.

- `GET /hdhr/:token/discover.json`
- `GET /hdhr/:token/device.xml`
- `GET /hdhr/:token/lineup_status.json`
- `GET /hdhr/:token/lineup.json`
- `GET /hdhr/:token/auto/v:channelId`
- `GET /hdhr/:token/stream/:stream_id.ts`
- `GET /hdhr/:token/movie/:stream_id.:ext`
