import { clearChannelsCache } from './cacheService.js';
import { formatDbError, immediateTransaction, isRetryableSqliteError, runWriteWithRetry } from '../database/sqliteWrites.js';
import { acquireSourceLock, describeLock, isCooldownHolder, sourceLockKey } from './providerLockService.js';
import db from '../database/db.js';
import { discardBody, fetchSafe, readBodyWithLimit } from '../utils/network.js';
import { decrypt } from '../utils/crypto.js';
import { normalizeContainerExtension } from '../utils/containerExtension.js';
import { providerSourceKey, sanitizeErrorMessage } from '../utils/helpers.js';
import { resolveBudget } from '../utils/env.js';
import { providerBaseUrls } from '../utils/providerUrls.js';

// --- Series episode sync ----------------------------------------------------
// Xtream get.php playlists list every episode of every series. Episodes are
// not included in get_series, so they are fetched per series via
// get_series_info and cached in provider_series_episodes. The last_modified
// value from get_series (stored in provider_channels.metadata) avoids refetching
// unchanged series; series without that value are checked again weekly.
//
// Episode data is stored per upstream panel and series. Playable URLs use a
// persistent compact alias bound to the exact authorized series assignment;
// a raw series assignment ID is never treated as an episode ID. Legacy IDs
// remain usable only when they resolve to one authorized cached episode.

const EPISODE_SYNC_CONCURRENCY = 3;
// Stop repeated failures against an unresponsive account instead of spending
// one timeout per queued series; a later sync can retry.
const EPISODE_SYNC_MAX_CONSECUTIVE_FAILURES = resolveBudget(
  process.env.EPISODE_SYNC_MAX_CONSECUTIVE_FAILURES, 5, 1, Number.MAX_SAFE_INTEGER,
  'EPISODE_SYNC_MAX_CONSECUTIVE_FAILURES');
// Giving up says the panel is down, and the panel is shared: every provider row
// pointing at it would otherwise take the freed lock in turn and spend its own
// full budget against the same dead host, multiplying the cost of the breaker
// by the number of siblings. Keep the source locked until it is worth retrying.
// Seconds, in a configuration surface that is otherwise milliseconds, so it is
// capped as well as floored: the lease is written into the lock table with
// nobody renewing it, survives every restart and can only be waited out, so an
// operator who writes 1800000 out of habit would lose episode sync on that panel
// for three weeks.
const EPISODE_SYNC_GIVE_UP_COOLDOWN_SECONDS = resolveBudget(
  process.env.EPISODE_SYNC_GIVE_UP_COOLDOWN_SECONDS, 1800, 60, 6 * 3600,
  'EPISODE_SYNC_GIVE_UP_COOLDOWN_SECONDS');
const EPISODE_SYNC_RETRY_AGE = 7 * 86400; // re-check series lacking last_modified weekly

const episodeSyncLocks = new Set();
const episodeSyncRequests = new Map();

export function parseSeriesInfoEpisodes(data) {
  const episodes = [];
  if (!data || !data.episodes) return episodes;
  const seasons = Array.isArray(data.episodes) ? data.episodes : Object.values(data.episodes);
  for (const seasonEps of seasons) {
    if (!Array.isArray(seasonEps)) continue;
    for (const ep of seasonEps) {
      const remoteEpisodeId = Number(ep && ep.id);
      if (!remoteEpisodeId) continue;
      episodes.push({
        remote_episode_id: remoteEpisodeId,
        season: Number(ep.season) || 0,
        episode_num: Number(ep.episode_num) || 0,
        title: ep.title ? String(ep.title) : '',
        container_extension: normalizeContainerExtension(ep.container_extension),
        logo: (ep.info && (ep.info.movie_image || ep.info.cover_big)) || '',
        added: ep.added ? String(ep.added) : ''
      });
    }
  }
  return episodes;
}

function sameAccount(current, original) {
  return current && current.url === original.url && current.username === original.username &&
    current.password === original.password && current.backup_urls === original.backup_urls;
}

function createSeriesEpisodeWriter(sourceKey) {
  const currentProvider = db.prepare('SELECT * FROM providers WHERE id = ?');
  const upsertEpisode = db.prepare(`
    INSERT INTO provider_series_episodes
      (source_key, series_remote_id, remote_episode_id, season, episode_num, title, container_extension, logo, added)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(source_key, series_remote_id, remote_episode_id) DO UPDATE SET
      season = excluded.season,
      episode_num = excluded.episode_num,
      title = excluded.title,
      container_extension = excluded.container_extension,
      logo = excluded.logo,
      added = excluded.added
  `);
  const selectExistingEpisodes = db.prepare('SELECT remote_episode_id FROM provider_series_episodes WHERE source_key = ? AND series_remote_id = ?');
  const deleteEpisode = db.prepare('DELETE FROM provider_series_episodes WHERE source_key = ? AND series_remote_id = ? AND remote_episode_id = ?');
  const upsertState = db.prepare(`
    INSERT INTO provider_series_state (source_key, series_remote_id, last_modified, synced_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(source_key, series_remote_id) DO UPDATE SET
      last_modified = excluded.last_modified,
      synced_at = excluded.synced_at
  `);

  // BEGIN IMMEDIATE: this body upserts, then reads the existing episodes, then
  // deletes. A deferred transaction failed here with "database is locked" while
  // a catalog sync was writing.
  return immediateTransaction(db, (provider, sid, lastModified, episodes) => {
    // A confirmed move can transfer this cache while the response is in flight.
    if (!sameAccount(currentProvider.get(provider.id), provider)) return false;
    const keep = new Set();
    for (const ep of episodes) {
      upsertEpisode.run(sourceKey, sid, ep.remote_episode_id, ep.season, ep.episode_num, ep.title, ep.container_extension, ep.logo, ep.added);
      keep.add(ep.remote_episode_id);
    }
    for (const row of selectExistingEpisodes.all(sourceKey, sid)) {
      if (!keep.has(Number(row.remote_episode_id))) deleteEpisode.run(sourceKey, sid, row.remote_episode_id);
    }
    upsertState.run(sourceKey, sid, lastModified, Math.floor(Date.now() / 1000));
    return true;
  });
}

async function fetchSeriesEpisodes({ provider, baseUrl, authParams }, sid, lastModified, applySeries) {
  const resp = await fetchSafe(`${baseUrl}/player_api.php?${authParams}&action=get_series_info&series_id=${sid}`, { timeout: 30000 });
  if (!resp.ok) {
    discardBody(resp);
    // A panel answering 401/429/5xx fast is exactly the case the breaker is
    // for. Returning null here made it a silent per-series skip, so a refusing
    // panel still received one request for every queued series.
    const error = new Error(`HTTP ${resp.status}`);
    error.upstreamStatus = resp.status;
    throw error;
  }
  // One series document; bounded so a stalled body cannot hold a worker slot.
  const data = await readBodyWithLimit(resp, { as: 'json', timeoutMs: 30000, maxBytes: 32 * 1024 * 1024 });
  // Only an explicit, well-formed episode list can replace a cached season.
  if (!data?.episodes || typeof data.episodes !== 'object') return null;
  if (Object.values(data.episodes).some(season => !Array.isArray(season) ||
      season.some(ep => !Number.isSafeInteger(Number(ep?.id)) || Number(ep.id) <= 0))) return null;
  const episodes = parseSeriesInfoEpisodes(data);
  for (const episode of episodes) {
    if (!episode.logo) continue;
    try {
      const logo = new URL(episode.logo, resp.url || `${baseUrl}/player_api.php`);
      episode.logo = /^https?:$/.test(logo.protocol) ? logo.href : '';
    } catch { episode.logo = ''; }
  }
  // The write is short and fully repeatable: it rebuilds the episode set for
  // this series from the payload that is already in memory.
  try {
    const saved = await runWriteWithRetry(() => applySeries(provider, sid, lastModified, episodes), { label: `series ${sid} episodes` });
    if (!saved) return undefined;
  } catch (e) {
    // Tag it at the one place that knows where the failure came from. Deciding
    // by "is this one of the three retryable SQLite codes" made SQLITE_FULL, an
    // I/O error and a driver TypeError all look like an unanswering panel, so a
    // full disk could cool a perfectly healthy upstream down for half an hour.
    if (e && typeof e === 'object') e.localFailure = true;
    throw e;
  }
  return episodes.length;
}

function fetchSeriesEpisodesOnce(sourceKey, sid, fetcher) {
  const requestKey = `${sourceKey}:${sid}`;
  if (episodeSyncRequests.has(requestKey)) return episodeSyncRequests.get(requestKey);
  const request = Promise.resolve().then(fetcher)
    .finally(() => episodeSyncRequests.delete(requestKey));
  episodeSyncRequests.set(requestKey, request);
  return request;
}

export async function syncSeriesEpisode(providerId, seriesRemoteId) {
  const sid = Number(seriesRemoteId);
  if (!Number.isSafeInteger(sid) || sid <= 0) return { error: 'Invalid series ID' };

  const series = db.prepare(`
    SELECT p.*, pc.metadata
    FROM providers p
    JOIN provider_channels pc ON pc.provider_id = p.id
    WHERE p.id = ? AND pc.remote_stream_id = ? AND pc.stream_type = 'series'
  `).get(providerId, sid);
  if (!series) return { error: 'Series not found' };

  let lastModified = '';
  try {
    const metadata = JSON.parse(series.metadata || '{}');
    if (metadata.original_url && metadata._catalog_source !== 'xtream') return { skipped: true };
    if (metadata.last_modified !== undefined && metadata.last_modified !== null) {
      lastModified = String(metadata.last_modified);
    }
  } catch { /* ignore malformed metadata */ }

  const sourceKey = providerSourceKey(series.url);
  if (!sourceKey) return { error: 'Provider has no URL' };
  const [baseUrl] = providerBaseUrls(series);
  if (!baseUrl) return { skipped: true };
  const password = decrypt(series.password);
  const authParams = `username=${encodeURIComponent(series.username)}&password=${encodeURIComponent(password)}`;
  let episodeCount;
  try {
    episodeCount = await fetchSeriesEpisodesOnce(sourceKey, sid, () =>
      fetchSeriesEpisodes(
        { provider: series, baseUrl, authParams },
        sid,
        lastModified,
        createSeriesEpisodeWriter(sourceKey)
      )
    );
  } catch (e) {
    // The on-demand path reports a failed refresh; only the batch run counts
    // failures toward its breaker.
    console.debug(`Episode fetch failed for series ${sid}: ${sanitizeErrorMessage(e)}`);
    return { synced: 0, failed: 1 };
  }
  if (episodeCount == null) return { synced: 0, failed: 1 };
  if (episodeCount > 0) clearChannelsCache();
  return { synced: 1, failed: 0, episodes: episodeCount };
}

// Read membership and prune in the same transaction. Otherwise a move into
// this source between those steps could lose the freshly transferred series.
function pruneRemovedSeries(provider, sourceKey) {
  return immediateTransaction(db, () => {
    const siblings = db.prepare('SELECT * FROM providers').all()
      .filter(p => providerSourceKey(p.url) === sourceKey);
    if (!siblings.some(p => p.id === provider.id && sameAccount(p, provider))) return null;
    const ids = siblings.map(p => p.id);
    for (const table of ['provider_series_episodes', 'provider_series_state']) {
      db.prepare(`
        DELETE FROM ${table} WHERE source_key = ? AND series_remote_id NOT IN (
          SELECT remote_stream_id FROM provider_channels
          WHERE provider_id IN (${ids.map(() => '?').join(',')}) AND stream_type = 'series')
      `).run(sourceKey, ...ids);
    }
    return siblings;
  })();
}

// Serialize only the starts, so slow responses can overlap. Sibling retries
// share the same interval and count toward the same request limit.
function createEpisodeBudget(eligible, givenUpProviders) {
  const limit = resolveBudget(process.env.EPISODE_SYNC_MAX_REQUESTS_PER_RUN, 1000, 1, 100000, 'EPISODE_SYNC_MAX_REQUESTS_PER_RUN');
  const interval = resolveBudget(process.env.EPISODE_SYNC_MIN_INTERVAL_MS, 250, 1, 60000, 'EPISODE_SYNC_MIN_INTERVAL_MS');
  let requests = 0;
  let nextStart = 0;
  let turn = Promise.resolve();
  const suspended = new Set();
  return {
    get exhausted() { return requests >= limit; },
    get requests() { return requests; },
    reserve(account) {
      turn = turn.then(async () => {
        if (requests >= limit || givenUpProviders.has(account.id) || suspended.has(account.id)) return false;
        const delay = Math.ceil(nextStart - performance.now());
        if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
        if (givenUpProviders.has(account.id)) return false;
        if (!sameAccount(eligible.get(account.id), account)) {
          suspended.add(account.id);
          return false;
        }
        requests++;
        nextStart = performance.now() + interval;
        return true;
      });
      return turn;
    },
  };
}

function saveEpisodeProgress(providerId, sourceKey, credentials, eligible, givenUpProviders, givenUp, nextSeriesId) {
  // Keep short runs from resetting the failure count. Only the affected
  // account pauses on a mixed panel. A full outage uses the source lease.
  const saveProgress = db.prepare(`
    INSERT INTO provider_episode_sync (provider_id, source_key, next_series_id, failures, retry_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(provider_id) DO UPDATE SET source_key = excluded.source_key,
      next_series_id = excluded.next_series_id, failures = excluded.failures, retry_at = excluded.retry_at
  `);
  const retryAt = Math.floor(Date.now() / 1000) + EPISODE_SYNC_GIVE_UP_COOLDOWN_SECONDS;
  immediateTransaction(db, () => {
    for (const [id, credential] of credentials) {
      if (!sameAccount(eligible.get(id), credential.provider)) continue;
      const paused = givenUpProviders.has(id);
      saveProgress.run(id, sourceKey, id === providerId ? nextSeriesId : credential.nextSeriesId ?? null,
        paused ? 0 : credential.failures, paused && !givenUp ? retryAt : 0);
    }
  })();
}

export async function syncSeriesEpisodes(providerId, seriesBaseUrl) {
  const provider = db.prepare('SELECT * FROM providers WHERE id = ?').get(providerId);
  if (!provider) return { error: 'Provider not found' };

  const sourceKey = providerSourceKey(provider.url);
  if (!sourceKey) return { error: 'Provider has no URL' };

  if (episodeSyncLocks.has(sourceKey)) {
    console.debug(`Episode sync already running for source ${sourceKey}, skipping`);
    return { skipped: true };
  }

  // Provider rows commonly share one upstream panel, and the in-process Set
  // above cannot see a run in another cluster worker. Without a shared lock each
  // provider of the same panel starts its own run with its own request
  // concurrency against that single host.
  const sourceLock = acquireSourceLock(sourceKey, 'episodes');
  if (!sourceLock) {
    const holder = describeLock(sourceLockKey(sourceKey));
    const why = isCooldownHolder(holder)
      ? 'the panel stopped answering and the source is cooling down'
      : `a run is already in progress${holder ? ` in pid ${holder.owner_pid}` : ''}`;
    console.debug(`Episode sync for source ${sourceKey} skipped: ${why}`);
    return { skipped: true };
  }
  episodeSyncLocks.add(sourceKey);

  // Set when the run establishes that the upstream is not answering; see the
  // constant above for why that outcome has to outlive the run.
  let cooldownSeconds = 0;

  try {
    const siblings = pruneRemovedSeries(provider, sourceKey);
    if (!siblings) return { skipped: true };

    // Episodes are stored per source, and this run holds the source lock, so it
    // is the only run that will touch this panel. A queue filtered to the
    // triggering provider therefore leaves every series that only a sibling
    // carries unfetched — and because the provider whose catalog sync finishes
    // first wins the lock, that tends to be the same provider every cycle, so
    // those series are never fetched at all. Queue the union of all siblings and
    // fetch each series with the credentials of a provider that actually carries
    // it; a sibling's login is not necessarily entitled to another's packages.
    const nowSec = Math.floor(Date.now() / 1000);
    const progress = db.prepare('SELECT * FROM provider_episode_sync WHERE provider_id = ? AND source_key = ?');
    const eligible = db.prepare(`
      SELECT * FROM providers p WHERE p.id = ?
        AND NOT EXISTS (SELECT 1 FROM sync_configs WHERE provider_id = p.id AND sync_series_episodes = 0)
        AND COALESCE((SELECT status FROM sync_logs WHERE provider_id = p.id ORDER BY id DESC LIMIT 1), 'success') = 'success'
    `);
    const credentials = new Map();
    const workingBase = seriesBaseUrl && URL.canParse(seriesBaseUrl) ? new URL(seriesBaseUrl).href : null;
    for (const sib of siblings) {
      const state = progress.get(sib.id, sourceKey);
      if (state?.retry_at > nowSec || !sameAccount(eligible.get(sib.id), sib)) continue;
      // Reuse a working backup only when this account also trusts it.
      const bases = providerBaseUrls(sib);
      if (!bases.length) continue;
      credentials.set(sib.id, {
        provider: sib,
        baseUrl: (workingBase && bases.find(base => new URL(base).href === workingBase)) || bases[0],
        authParams: `username=${encodeURIComponent(sib.username)}&password=${encodeURIComponent(decrypt(sib.password))}`,
        failures: state?.failures || 0,
        nextSeriesId: state?.next_series_id,
      });
    }

    const stateRows = db.prepare('SELECT series_remote_id, last_modified, synced_at FROM provider_series_state WHERE source_key = ?').all(sourceKey);
    const stateMap = new Map(stateRows.map(s => [Number(s.series_remote_id), s]));

    const queue = [];
    const seen = new Map();
    let totalSeries = 0;

    // The triggering provider decides first, so a series it carries is fetched
    // with its own credentials. Two passes rather than one query ordered by
    // `CASE WHEN provider_id = ?`: that ordering made SQLite sort the whole
    // union in a temp B-tree before yielding a row — on the deployment this was
    // written for, 403,763 rows carrying 87.6 MiB of metadata — which also
    // defeated the point of iterating instead of materializing. Two plain index
    // scans need no sort at all.
    const passes = credentials.has(provider.id) ? [[provider.id]] : [];
    const otherSiblingIds = [...credentials.keys()].filter(id => id !== provider.id);
    if (otherSiblingIds.length > 0) passes.push(otherSiblingIds);

    for (const ids of passes) {
      const seriesRows = db.prepare(`
        SELECT provider_id, remote_stream_id, metadata FROM provider_channels
        WHERE provider_id IN (${ids.map(() => '?').join(',')}) AND stream_type = 'series'
      `).iterate(...ids);
      for (const row of seriesRows) {
        const sid = Number(row.remote_stream_id);
        if (!sid || seen.get(sid) === null) continue;
        let lastModified = '';
        let fromM3u = false;
        try {
          const meta = JSON.parse(row.metadata || '{}');
          if (meta.last_modified !== undefined && meta.last_modified !== null) lastModified = String(meta.last_modified);
          // Entries parsed from an M3U playlist have no Xtream API behind them;
          // get_series_info would fail on every sync, so never queue them.
          if (meta.original_url && meta._catalog_source !== 'xtream') fromM3u = true;
        } catch { /* ignore malformed metadata */ }
        // Skip the row, not the series: a sibling may carry the same series as a
        // real Xtream entry that can be fetched.
        //
        // Claiming the id here would not be an entitlement boundary. Episodes are
        // read back by source_key alone (see xtreamController), so the moment any
        // provider of this panel fetches the series, every provider of it resolves
        // those episodes — whether this run fetched them or not. Claiming would
        // only decide which provider happens to trigger the fetch, at the price of
        // never fetching the series at all whenever the M3U row sorts first.
        if (fromM3u) continue;
        const credential = credentials.get(row.provider_id);
        if (!credential) continue;
        const candidate = { credential, providerId: row.provider_id, lastModified };
        if (seen.has(sid)) {
          // Keep only accounts carrying this Xtream series as fallbacks. A bad
          // first login must not hide the same series from a healthy sibling.
          seen.get(sid)?.candidates.push(candidate);
          continue;
        }

        totalSeries++;
        const state = stateMap.get(sid);
        const needsSync = !state || (lastModified
          ? (state.last_modified || '') !== lastModified
          : (nowSec - (state.synced_at || 0)) >= EPISODE_SYNC_RETRY_AGE);
        const item = needsSync ? { sid, candidates: [candidate] } : null;
        seen.set(sid, item);
        if (item) queue.push(item);
      }
    }

    if (queue.length === 0) {
      console.debug(`Episode sync for source ${sourceKey}: everything up to date (${totalSeries} series)`);
      return { synced: 0, failed: 0, total: 0 };
    }
    console.info(`Episode sync for source ${sourceKey} (triggered by ${provider.name}): ${queue.length}/${totalSeries} series to update`);

    const applySeries = createSeriesEpisodeWriter(sourceKey);

    let processed = 0;
    let failed = 0;
    let abandoned = 0;
    let episodeCount = 0;
    let cursor = 0;
    let dbFailures = 0;

    // The breaker counts per provider account, not per panel. One sibling whose
    // subscription lapsed answers every request with an error while the panel
    // itself is healthy; counting those against the panel would end the run for
    // every other account on it. And because a failed series never gets a state
    // row, that sibling's series are re-queued every cycle, so the panel would
    // be held back again and again on account of one dead login.
    const queuedProviders = new Set();
    for (const item of queue) {
      for (const candidate of item.candidates) queuedProviders.add(candidate.providerId);
    }
    const givenUpProviders = new Set();
    const noteUpstreamFailure = credential => {
      if (++credential.failures >= EPISODE_SYNC_MAX_CONSECUTIVE_FAILURES) givenUpProviders.add(credential.provider.id);
      return credential.failures;
    };

    const budget = createEpisodeBudget(eligible, givenUpProviders);

    // Resume after the last batch even if some early series always fail or
    // become due again before a large catalog has been covered once.
    const resumeId = credentials.get(provider.id)?.nextSeriesId;
    const offset = resumeId ? Math.max(0, queue.findIndex(item => item.sid === resumeId)) : 0;
    let resumeAt = queue.length;
    const worker = async () => {
      while (cursor < queue.length && !budget.exhausted && givenUpProviders.size < queuedProviders.size) {
        const position = cursor++;
        const item = queue[(offset + position) % queue.length];
        let attempted = false;
        let synced = false;
        for (const candidate of item.candidates) {
          if (!await budget.reserve(candidate.credential.provider)) {
            if (budget.exhausted || givenUpProviders.size === queuedProviders.size) {
              if (!attempted) resumeAt = Math.min(resumeAt, position);
              break;
            }
            continue;
          }
          attempted = true;
          try {
            const count = await fetchSeriesEpisodesOnce(sourceKey, item.sid, () =>
              fetchSeriesEpisodes(candidate.credential, item.sid, candidate.lastModified, applySeries)
            );
            if (count === undefined) break; // account changed while in flight
            if (count === null) {
              // A 200 carrying an invalid episode list is an account failure,
              // so try another entitled account just as for an HTTP error.
              noteUpstreamFailure(candidate.credential);
              continue;
            }
            episodeCount += count;
            processed++;
            synced = true;
            candidate.credential.failures = 0;
            if (processed % 250 === 0) {
              console.info(`Episode sync progress (${sourceKey}): ${processed}/${queue.length} series`);
            }
            break;
          } catch (e) {
            // A local failure cannot be fixed by another account and must not
            // count against the upstream breaker.
            if (e?.localFailure || isRetryableSqliteError(e)) {
              dbFailures++;
              console.debug(`Episode write failed for series ${item.sid}: ${formatDbError(e)}`);
              break;
            }
            const count = noteUpstreamFailure(candidate.credential);
            if (count <= EPISODE_SYNC_MAX_CONSECUTIVE_FAILURES) {
              console.debug(`Episode fetch failed for series ${item.sid}: ${sanitizeErrorMessage(e)}`);
            }
          }
        }
        // Outcomes are per series, even when several credentials were tried.
        if (!synced) {
          if (attempted) failed++;
          else abandoned++;
        }
      }
    };
    // A failed eligibility read must not release the source lock under other workers.
    const results = await Promise.allSettled(Array.from({ length: Math.min(EPISODE_SYNC_CONCURRENCY, queue.length) }, () => worker()));
    const error = results.find(result => result.status === 'rejected');
    if (error) throw error.reason;
    abandoned += queue.length - cursor;

    if (processed > 0) clearChannelsCache();
    // Only a panel that refused every account on it is the panel's fault, and
    // only that justifies holding the shared source back.
    const givenUp = queuedProviders.size > 0 && [...queuedProviders].every(id => givenUpProviders.has(id));
    if (givenUp) {
      cooldownSeconds = EPISODE_SYNC_GIVE_UP_COOLDOWN_SECONDS;
      console.warn(`Episode sync for source ${sourceKey} gave up: every one of its ${queuedProviders.size} provider account(s)` +
        ` hit ${EPISODE_SYNC_MAX_CONSECUTIVE_FAILURES} consecutive upstream failures (${processed}/${queue.length} series updated).` +
        ` Holding the source back for ${cooldownSeconds}s so its providers do not repeat the run`);
    } else if (givenUpProviders.size > 0) {
      console.warn(`Episode sync for source ${sourceKey}: ${givenUpProviders.size} of ${queuedProviders.size} provider account(s)` +
        ` stopped answering and were skipped (${processed}/${queue.length} series updated); the panel itself still answers`);
    } else {
      console.info(`Episode sync completed for source ${sourceKey}: ${processed} series updated (${episodeCount} episodes), ${failed} failed`);
    }
    if (dbFailures > 0) {
      console.warn(`Episode sync for provider ${provider.name}: ${dbFailures} write(s) lost to database contention`);
    }
    resumeAt = Math.min(resumeAt, cursor);
    const nextSeriesId = resumeAt < queue.length ? queue[(offset + resumeAt) % queue.length].sid : null;
    if (nextSeriesId) console.info(`Episode sync for provider ${provider.id}: stopped after ${budget.requests} requests, continuing next sync`);

    saveEpisodeProgress(provider.id, sourceKey, credentials, eligible, givenUpProviders, givenUp, nextSeriesId);
    return {
      synced: processed, failed, abandoned, dbFailures, requests: budget.requests, total: queue.length,
      gaveUp: givenUp, gaveUpProviders: givenUpProviders.size,
    };
  } finally {
    episodeSyncLocks.delete(sourceKey);
    sourceLock.release(cooldownSeconds);
  }
}
