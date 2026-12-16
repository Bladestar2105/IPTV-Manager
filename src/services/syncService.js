import { createHash } from 'node:crypto';
import { clearChannelsCache } from '../services/cacheService.js';
import db from '../database/db.js';
import { discardBody, fetchSafe, readBodyWithLimit } from '../utils/network.js';
import { decrypt } from '../utils/crypto.js';
import { isAdultCategory, sanitizeErrorMessage } from '../utils/helpers.js';
import { normalizeContainerExtension } from '../utils/containerExtension.js';
import { playlistMediaUrl } from '../utils/playlistChannel.js';
import { prePopulateProviderIconCache } from './logoResolver.js';
import { isTrustedMappingAssignment } from './userChannelAssignmentService.js';
import { describeCatalogFailures, fetchProviderCatalog, isPlaylistChannel } from './providerCatalogSyncService.js';
import { captureSyncSnapshot, recordSyncSnapshot, scheduleSyncFollowups } from './ai/syncHistory.js';
import { acquireProviderLock, describeLockConflict } from './providerLockService.js';
import { immediateTransaction } from '../database/sqliteWrites.js';
import { resolveBusyTimeoutMs } from '../database/sqliteConnection.js';

/**
 * Delete one provider channel without violating the dependent foreign keys.
 * The caller owns the surrounding transaction.
 *
 * Nothing in the application calls this any more — both removal paths are
 * set-based below — but it is the row-level statement of what a cascade has to
 * do, and the equivalence tests hold both of those to it.
 */
export function deleteProviderChannelCascade(database, providerId, providerChannelId) {
  const channel = database.prepare(`
    SELECT id
    FROM provider_channels
    WHERE id = ? AND provider_id = ?
  `).get(providerChannelId, providerId);
  if (!channel) return 0;

  database.prepare('DELETE FROM epg_channel_mappings WHERE provider_channel_id = ?').run(channel.id);
  database.prepare('DELETE FROM stream_stats WHERE channel_id = ?').run(channel.id);
  database.prepare('DELETE FROM user_channels WHERE provider_channel_id = ?').run(channel.id);

  const deleted = database.prepare(
    'DELETE FROM provider_channels WHERE id = ? AND provider_id = ?'
  ).run(channel.id, providerId).changes;
  if (deleted !== 1) {
    throw new Error(`Provider channel cleanup removed ${deleted} rows instead of one`);
  }
  return deleted;
}

// SQLite's default parameter limit is 999 on older builds; stay well under it.
const CHANNEL_DELETE_BATCH = 400;

/**
 * Every stored channel of one provider, for change detection against the
 * catalog that was just fetched.
 *
 * Deliberately unordered. This read moved inside the write transaction so the
 * catalog is applied to the state it was compared against, which is correct —
 * but it also means its cost is now write-lock time, and this is the longest
 * lock the application takes. `ORDER BY COALESCE(stream_type, 'live'), id`
 * cannot use an index because of the COALESCE, so SQLite sorted the whole
 * result in a temp B-tree: measured on the affected deployment, 295,327 rows
 * took 2489ms with the sort and 1857ms without it.
 *
 * Nothing consumes the order. The rows go into a Map keyed by
 * remote_stream_id, into a per-stream-type count, and into
 * selectStaleProviderChannels, whose output is deduplicated into a Set by
 * deleteProviderChannelsByIds before anything is deleted.
 */
export const EXISTING_CHANNELS_SQL = `
  SELECT id, remote_stream_id, name, original_category_id, logo, stream_type, epg_channel_id,
         original_sort_order, tv_archive, tv_archive_duration, metadata, mime_type,
         rating, rating_5based, added, plot, "cast", director, genre, releaseDate,
         youtube_trailer, episode_run_time
  FROM provider_channels
  WHERE provider_id = ?
`;

/**
 * Remove a known set of a provider's channels and their dependants.
 *
 * The per-channel cascade above compiles five statements and runs five per row.
 * The catalog transaction called it once per stale row, and a VOD catalog that
 * rotates produces tens of thousands of those on an ordinary sync — inside the
 * one transaction every other worker is blocked on, which is the contention
 * this module keeps trying to shorten. Set-based, in batches, it compiles at
 * most eight statements in total: one group for a full batch and one for the
 * remainder.
 *
 * Dependants are scoped through provider_channels, as in the bulk delete below,
 * so an id that does not belong to this provider takes nothing with it.
 *
 * The caller owns the surrounding transaction.
 */
export function deleteProviderChannelsByIds(database, providerId, channelIds) {
  const unique = [...new Set(
    Array.from(channelIds, id => Number(id)).filter(id => Number.isInteger(id) && id > 0)
  )];
  if (unique.length === 0) return 0;

  const groups = new Map();
  const groupFor = size => {
    if (!groups.has(size)) {
      const list = new Array(size).fill('?').join(',');
      const scope = `SELECT id FROM provider_channels WHERE provider_id = ? AND id IN (${list})`;
      groups.set(size, {
        owned: database.prepare(`SELECT COUNT(*) AS c FROM provider_channels WHERE provider_id = ? AND id IN (${list})`),
        mappings: database.prepare(`DELETE FROM epg_channel_mappings WHERE provider_channel_id IN (${scope})`),
        stats: database.prepare(`DELETE FROM stream_stats WHERE channel_id IN (${scope})`),
        assignments: database.prepare(`DELETE FROM user_channels WHERE provider_channel_id IN (${scope})`),
        channels: database.prepare(`DELETE FROM provider_channels WHERE provider_id = ? AND id IN (${list})`),
      });
    }
    return groups.get(size);
  };

  let removed = 0;
  let owned = 0;
  for (let from = 0; from < unique.length; from += CHANNEL_DELETE_BATCH) {
    const batch = unique.slice(from, from + CHANNEL_DELETE_BATCH);
    const group = groupFor(batch.length);
    owned += group.owned.get(providerId, ...batch).c;
    group.mappings.run(providerId, ...batch);
    group.stats.run(providerId, ...batch);
    group.assignments.run(providerId, ...batch);
    removed += group.channels.run(providerId, ...batch).changes;
  }
  // The per-row cascade threw when a delete did not remove exactly its one row,
  // which rolled the whole synchronization back. Keep that: the caller passes
  // ids it read inside this same transaction, so removing fewer than it owns
  // means the set and the table disagree, and continuing would write a catalog
  // built on a stale reading of it. Ids of another provider are counted out
  // rather than counted wrong — that case removes nothing and is not an error.
  if (removed !== owned) {
    throw new Error(`Provider channel cleanup removed ${removed} rows instead of ${owned}`);
  }
  return removed;
}

/**
 * Remove every channel of a provider and its dependants.
 *
 * The per-channel cascade above issues four statements per row, which meant
 * ~800k statements and a ~40s write transaction for a provider with 200k
 * channels — long enough to push every other writer past its busy timeout.
 * Set-based deletes keep the same order and the same single transaction.
 * The caller owns the surrounding transaction.
 */
export function deleteAllProviderChannels(database, providerId) {
  const scope = 'SELECT id FROM provider_channels WHERE provider_id = ?';
  database.prepare(`DELETE FROM epg_channel_mappings WHERE provider_channel_id IN (${scope})`).run(providerId);
  database.prepare(`DELETE FROM stream_stats WHERE channel_id IN (${scope})`).run(providerId);
  database.prepare(`DELETE FROM user_channels WHERE provider_channel_id IN (${scope})`).run(providerId);
  return database.prepare('DELETE FROM provider_channels WHERE provider_id = ?').run(providerId).changes;
}

export function selectStaleProviderChannels(existingChannels, seenRemoteIdsByType, cleanupTypes) {
  const stale = [];
  for (const row of existingChannels) {
    const type = row.stream_type || 'live';
    if (cleanupTypes.has(type) && !seenRemoteIdsByType.get(type)?.has(Number(row.remote_stream_id))) stale.push(row);
  }
  return stale;
}

function updateProviderSyncState(database, providerId, streamType, snapshotCount, localCount, timestamp) {
  const previous = database.prepare(`
    SELECT empty_snapshot_count, last_nonempty_count
    FROM provider_sync_state
    WHERE provider_id = ? AND stream_type = ?
  `).get(providerId, streamType);

  let emptySnapshotCount = Number(previous?.empty_snapshot_count) || 0;
  let lastNonemptyCount = Number(previous?.last_nonempty_count) || 0;
  let allowCleanup = false;

  if (snapshotCount > 0) {
    emptySnapshotCount = 0;
    lastNonemptyCount = snapshotCount;
    allowCleanup = true;
  } else if (localCount === 0) {
    // An empty catalog is valid when there is nothing local to destroy.
    emptySnapshotCount = 0;
    allowCleanup = true;
  } else {
    emptySnapshotCount += 1;
    allowCleanup = emptySnapshotCount >= 2;
    if (!allowCleanup) {
      console.warn(
        `Preserving ${localCount} ${streamType} provider channel(s) after one empty snapshot for provider ${providerId}`
      );
    }
  }

  database.prepare(`
    INSERT INTO provider_sync_state
      (provider_id, stream_type, empty_snapshot_count, last_nonempty_count, last_snapshot_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(provider_id, stream_type) DO UPDATE SET
      empty_snapshot_count = excluded.empty_snapshot_count,
      last_nonempty_count = excluded.last_nonempty_count,
      last_snapshot_at = excluded.last_snapshot_at
  `).run(providerId, streamType, emptySnapshotCount, lastNonemptyCount, timestamp);

  return allowCleanup;
}

export async function checkProviderExpiry(providerId) {
  try {
    const provider = db.prepare('SELECT * FROM providers WHERE id = ?').get(providerId);
      if (!provider || /[?#]/.test(provider.url)) return null; // direct playlist URL

    const password = decrypt(provider.password);
    const baseUrl = provider.url.replace(/\/+$/, '');
    const authParams = `username=${encodeURIComponent(provider.username)}&password=${encodeURIComponent(password)}`;

    // Use fetch directly to get user_info
    const resp = await fetchSafe(`${baseUrl}/player_api.php?${authParams}`, { timeout: 30000 });
    if (!resp.ok) { discardBody(resp); return null; }

    const data = await readBodyWithLimit(resp, { as: 'json', timeoutMs: 30000, maxBytes: 1024 * 1024 });
    if (data && data.user_info && data.user_info.exp_date !== undefined) {
      let expDate = data.user_info.exp_date;
      let expiry = null;

      if (expDate !== null && expDate !== 'null') {
          expiry = parseInt(expDate, 10);
          if (isNaN(expiry)) expiry = null;
      }

      db.prepare('UPDATE providers SET expiry_date = ? WHERE id = ?').run(expiry, providerId);
      console.info(`Updated expiry date for provider ${provider.name}: ${expiry}`);
      return expiry;
    }
  } catch (e) {
    console.error(`Failed to check expiry for provider ${providerId}:`, sanitizeErrorMessage(e));
  }
  return null;
}

export function calculateNextSync(interval) {
  const now = Math.floor(Date.now() / 1000);
  switch (interval) {
    case 'hourly': return now + 3600;
    case 'every_6_hours': return now + 21600;
    case 'every_12_hours': return now + 43200;
    case 'daily': return now + 86400;
    case 'weekly': return now + 604800;
    default: return now + 86400;
  }
}

// A run that fetched nothing must come back sooner than a full interval, but a
// permanently unreachable provider must not be retried every few minutes: each
// failed attempt costs several upstream timeouts.
const SYNC_RETRY_BASE_SECONDS = 900;
const SYNC_RETRY_MAX_DOUBLINGS = 5;
const SYNC_RETRY_JITTER_SECONDS = 300;

/**
 * Next attempt after a run that produced no usable catalog: exponential backoff
 * from the number of consecutive non-successful runs, never later than the
 * configured interval.
 */
export function calculateRetrySync(config, providerId, userId) {
  const now = Math.floor(Date.now() / 1000);
  const intervalNext = calculateNextSync(config.sync_interval);
  let consecutiveFailures = 0;
  try {
    const rows = db.prepare(
      'SELECT status FROM sync_logs WHERE provider_id = ? AND user_id = ? ORDER BY id DESC LIMIT ?'
    ).all(providerId, userId, SYNC_RETRY_MAX_DOUBLINGS + 1);
    for (const row of rows) {
      if (row.status === 'success') break;
      consecutiveFailures++;
    }
  } catch {
    consecutiveFailures = 0;
  }
  const backoff = SYNC_RETRY_BASE_SECONDS * Math.pow(2, Math.min(consecutiveFailures, SYNC_RETRY_MAX_DOUBLINGS));
  // Providers that fail together — everything behind one shared upstream —
  // would otherwise all come due in the same tick, and a catalog parse is
  // expensive enough that they should not. Deterministic in the provider, so a
  // retry time stays reproducible.
  const jitter = (Number(providerId) * 37 + Number(userId) * 11) % SYNC_RETRY_JITTER_SECONDS;
  return Math.min(intervalNext, now + backoff + jitter);
}

// A run refused by the lock never reaches finishSyncRun, so nothing moves
// next_sync. The scheduler selects on `next_sync <= now` every 60 seconds, so
// without this the same config is re-selected on every tick for as long as the
// conflict lasts, silently — no sync_logs row records the attempts. Worse, a
// lock refused because the lock table itself was contended would have every due
// provider retrying in lockstep, feeding the contention that caused it.
const SYNC_LOCK_RETRY_SECONDS = 300;

/**
 * Push a config's next attempt out after a refused lock.
 *
 * Deliberately not a failure: nothing was attempted, so last_sync stays put, no
 * sync_logs row is written, and the exponential backoff does not count this.
 *
 * @returns {number} rows updated
 */
export function deferSyncAfterLockConflict(providerId, userId, now = Math.floor(Date.now() / 1000)) {
  try {
    const config = db.prepare('SELECT id, sync_interval FROM sync_configs WHERE provider_id = ? AND user_id = ?')
      .get(providerId, userId);
    if (!config) return 0;
    const nextSync = Math.min(calculateNextSync(config.sync_interval), now + SYNC_LOCK_RETRY_SECONDS);
    return db.prepare('UPDATE sync_configs SET next_sync = ? WHERE id = ?').run(nextSync, config.id).changes;
  } catch (e) {
    console.warn(`Could not defer provider ${providerId} after a lock conflict [${e.code || 'Error'}]:`, e.message);
    return 0;
  }
}

// Compare stored credentials, before decrypting a separate fetch copy. Runtime
// bookkeeping (expiry/EPG timestamps) does not change the catalog configuration.
function catalogConfigurationFingerprint(provider) {
  return createHash('sha256').update(JSON.stringify([
    provider.url, provider.username, provider.password, provider.user_agent, provider.backup_urls,
  ])).digest('hex');
}

function assertManualSyncActor(options) {
  if (options?.mode !== 'manual') return;
  const actor = options.actor;
  const admin = actor?.is_admin === true && db.prepare(
    'SELECT is_active, token_version FROM admin_users WHERE id = ?'
  ).get(actor.id);
  if (!admin || Number(admin.is_active) !== 1 || admin.token_version !== actor.token_version) {
    throw new Error('Administrator authorization was revoked or is missing');
  }
}

function assertQueuedSyncExpectation(provider, config, options) {
  const expected = options?.queuedExpectation;
  if (!expected) return;
  const currentOwner = provider.user_id == null ? null : Number(provider.user_id);
  if (currentOwner !== expected.owner || (expected.grant &&
    (Number(config?.granted_by_admin) !== 1 || config?.id !== expected.config_id))) {
    throw new Error('Queued sync authorization changed');
  }
}

// Call only after BEGIN IMMEDIATE has acquired the writer lock. A check before
// it can become stale while SQLite waits for another worker to commit.
function assertSyncTargetStillValid(providerId, userId, provider, options, initialConfig) {
  const current = db.prepare('SELECT * FROM providers WHERE id = ?').get(providerId);
  if (!current) throw new Error('Provider was removed while its catalog was being fetched');
  // providers.user_id is nullable, so normalize before comparing owners.
  const ownerOf = row => (row?.user_id === null || row?.user_id === undefined ? null : Number(row.user_id));
  if (ownerOf(current) !== ownerOf(provider)) {
    throw new Error('Provider ownership changed while its catalog was being fetched');
  }
  if (catalogConfigurationFingerprint(current) !== catalogConfigurationFingerprint(provider)) {
    throw new Error('Provider configuration changed while its catalog was being fetched');
  }
  if (!db.prepare('SELECT 1 AS ok FROM users WHERE id = ?').get(userId)) {
    throw new Error('Target user was removed while the catalog was being fetched');
  }
  assertManualSyncActor(options);

  const currentConfig = db.prepare('SELECT * FROM sync_configs WHERE provider_id = ? AND user_id = ?').get(providerId, userId);
  assertQueuedSyncExpectation(current, currentConfig, options);
  if (Number(current.user_id) !== Number(userId)) {
    const hasPersistedGrant = Number(currentConfig?.granted_by_admin) === 1;
    const hasManualGrant = options?.mode === 'manual' && options.allowCrossOwner === true;
    // An explicit manual approval must not resurrect a persisted grant that was
    // revoked after this request started. A later request can approve anew.
    if (!hasPersistedGrant && (Number(initialConfig?.granted_by_admin) === 1 || !hasManualGrant)) {
      throw new Error('Cross-owner approval was revoked or is missing');
    }
  }
  return currentConfig;
}

/**
 * Persist the outcome of a run.
 *
 * Order matters. sync_configs is written first so that a failing log insert can
 * never leave next_sync in the past and make the scheduler restart the provider
 * every minute. The log insert is guarded and its own failure is reported
 * separately, so bookkeeping problems never replace the original error.
 */
/**
 * Say so when applying a catalog held the write lock longer than anyone waits.
 *
 * The catalog has to be applied atomically — half a catalog is worse than none
 * — so this is the longest write lock the application takes, and any other
 * connection that wants to write during it waits out its busy_timeout and then
 * reports "database is locked". Nothing connected the two: the operator saw the
 * symptom in one worker and the cause in another, minutes apart, with no shared
 * identifier and nothing naming the setting that decides how long the others
 * are willing to wait.
 */
export function reportCatalogWriteDuration(providerId, applyMs) {
  const busyTimeoutMs = resolveBusyTimeoutMs();
  if (applyMs >= busyTimeoutMs) {
    console.warn(`Applying provider ${providerId}'s catalog held the write lock for ${applyMs}ms, `
      + `longer than SQLITE_BUSY_TIMEOUT_MS (${busyTimeoutMs}ms): any other worker writing in that window `
      + 'reports "database is locked". Raise the timeout, or sync fewer providers at once.');
  } else if (applyMs >= busyTimeoutMs / 2) {
    console.info(`Applying provider ${providerId}'s catalog held the write lock for ${applyMs}ms `
      + `(SQLITE_BUSY_TIMEOUT_MS is ${busyTimeoutMs}ms)`);
  }
}

export function finishSyncRun({
  providerId, userId, startTime, config, status, errorMessage,
  channelsAdded = 0, channelsUpdated = 0, categoriesAdded = 0,
}) {
  const progressed = status === 'success' || status === 'partial';

  try {
    if (config) {
      if (progressed) {
        const nextSync = calculateNextSync(config.sync_interval);
        db.prepare('UPDATE sync_configs SET last_sync = ?, next_sync = ? WHERE id = ?')
          .run(startTime, nextSync, config.id);
      } else {
        // last_sync stays put: it records the last run that actually delivered.
        const nextSync = calculateRetrySync(config, providerId, userId);
        db.prepare('UPDATE sync_configs SET next_sync = ? WHERE id = ?').run(nextSync, config.id);
      }
    }
  } catch (e) {
    console.error(`Failed to update sync schedule for provider ${providerId} [${e.code || 'Error'}]:`, e.message);
  }

  let targetsExist = true;
  try {
    const row = db.prepare(
      'SELECT (SELECT 1 FROM providers WHERE id = ?) AS provider_ok, (SELECT 1 FROM users WHERE id = ?) AS user_ok'
    ).get(providerId, userId);
    targetsExist = Boolean(row?.provider_ok) && Boolean(row?.user_ok);
  } catch {
    // Fixture schemas without a users table: fall through and let the insert decide.
  }

  if (!targetsExist) {
    console.warn(`Skipping sync log for provider ${providerId} / user ${userId}: removed during the run`);
    return;
  }

  try {
    // Defence in depth: whatever produced the message, nothing unsafe reaches
    // the column that the admin UI renders.
    const safeMessage = errorMessage ? sanitizeErrorMessage(errorMessage) : null;
    db.prepare(`
      INSERT INTO sync_logs (provider_id, user_id, sync_time, status, channels_added, channels_updated, categories_added, error_message)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(providerId, userId, startTime, status, channelsAdded, channelsUpdated, categoriesAdded, safeMessage);
  } catch (e) {
    console.error(`Failed to write sync log for provider ${providerId} [${e.code || 'Error'}]:`, e.message);
  }
}

export async function performSync(providerId, userId, options = {}) {
  const startTime = Math.floor(Date.now() / 1000);
  let channelsAdded = 0;
  let channelsUpdated = 0;
  let categoriesAdded = 0;
  let errorMessage = null;
  let config = null;
  let aiSnapshot = null;
  let status = 'error';
  let catalogFailures = [];

  // One provider at a time, across every cluster worker. A manual sync used to
  // be able to start while the scheduler was already syncing the same provider,
  // and a provider deletion could run while its own sync was still in flight.
  const lock = acquireProviderLock(providerId, 'sync');
  if (!lock) {
    errorMessage = describeLockConflict(providerId);
    console.warn(`${errorMessage}; skipping this run`);
    // A manual run reports the conflict to its caller and is not retried by
    // anybody, so only a scheduled one needs its next attempt moved.
    if (options?.mode !== 'manual') deferSyncAfterLockConflict(providerId, userId);
    return { channelsAdded, channelsUpdated, categoriesAdded, errorMessage, status: 'locked' };
  }

  try {
    config = db.prepare('SELECT * FROM sync_configs WHERE provider_id = ? AND user_id = ?').get(providerId, userId);
    const isManual = options?.mode === 'manual';
    if ((!config || Number(config.enabled) !== 1) && !isManual) {
      return { channelsAdded, channelsUpdated, categoriesAdded, errorMessage, status: 'skipped' };
    }

    const provider = db.prepare('SELECT * FROM providers WHERE id = ?').get(providerId);
    if (!provider) throw new Error('Provider not found');
    assertManualSyncActor(options);
    assertQueuedSyncExpectation(provider, config, options);
    const crossOwner = Number(provider.user_id) !== Number(userId);
    const hasPersistedGrant = Number(config?.granted_by_admin) === 1;
    const hasManualGrant = isManual && options?.allowCrossOwner === true;

    if (crossOwner && !hasPersistedGrant && !hasManualGrant) {
      const disabled = config
        ? db.prepare('UPDATE sync_configs SET enabled = 0 WHERE id = ? AND enabled = 1').run(config.id).changes
        : 0;
      db.prepare('INSERT INTO security_logs (ip, action, details, timestamp) VALUES (?, ?, ?, ?)').run(
        'scheduler',
        'cross_owner_sync_blocked',
        `Blocked unapproved cross-owner sync for provider ${providerId}; disabled ${disabled} config(s)`,
        startTime
      );
      console.warn(`Blocked unapproved cross-owner sync for provider ${providerId}; disabled ${disabled} config(s)`);
      errorMessage = 'Cross-owner sync requires explicit administrator approval';
      return { channelsAdded, channelsUpdated, categoriesAdded, errorMessage, status: 'error' };
    }

    // Refresh provider expiry before fetching its catalog.
    await checkProviderExpiry(providerId);

    // Decrypt password for usage
    const fetchProvider = { ...provider, password: decrypt(provider.password) };

    console.info(`Starting sync for provider ${provider.name} (user ${userId})`);

    // Fetch and normalize the provider catalog before applying local mappings.
    const { allChannels, allCategories, completeStreamTypes, snapshotStates, failures, m3uMode = false, seriesBaseUrl, backupPlaylist } =
      await fetchProviderCatalog(fetchProvider);
    catalogFailures = failures || [];

    const applyStartedAt = Date.now();
    const applied = immediateTransaction(db, () => {
      const currentConfig = assertSyncTargetStillValid(providerId, userId, provider, options, config);
      // A schedule can be disabled, deleted or replaced during the download.
      if (!isManual && (currentConfig?.id !== config.id || Number(currentConfig?.enabled) !== 1)) return null;
      config = currentConfig;
      // Publish counts only after SQLite commits the entire catalog.
      const pending = { channelsAdded: 0, channelsUpdated: 0, categoriesAdded: 0 };
      const crossOwner = Number(provider.user_id) !== Number(userId);
      const hasPersistedGrant = Number(config?.granted_by_admin) === 1;
      const assignmentGrant = crossOwner ? 1 : 0;
      const restoreRevokedAssignments = crossOwner && (
        (isManual && options?.restoreRevokedAssignments === true) || (!isManual && hasPersistedGrant)
      );

      // Process categories and create mappings
      // Performance Optimization: Pre-fetch all mappings to avoid N+1 queries
      const allMappings = db.prepare(`
        SELECT cm.*,
               cm.user_category_id AS mapping_user_category_id,
               uc.user_id AS target_user_id,
               COALESCE(uc.type, 'live') AS target_category_type
        FROM category_mappings cm
        LEFT JOIN user_categories uc ON uc.id = cm.user_category_id
        WHERE cm.provider_id = ? AND cm.user_id = ?
      `).all(providerId, userId);

      const isFirstSync = allMappings.length === 0;

      // Create lookup map
      const mappingLookup = new Map(); // Key: "catId_type"
      let invalidMappingCount = 0;
      for (const m of allMappings) {
        const mappingType = m.category_type || 'live';
        const key = `${m.provider_category_id}_${mappingType}`;
        const targetId = Number(m.mapping_user_category_id) || 0;
        const targetValid = !targetId || (
          Number(m.target_user_id) === Number(m.user_id) &&
          (m.target_category_type || 'live') === mappingType
        );
        if (targetId > 0 && !targetValid) invalidMappingCount++;
        mappingLookup.set(key, {
          ...m,
          user_category_id: targetValid && targetId ? targetId : null,
          target_valid: targetValid
        });
      }
      if (invalidMappingCount > 0) {
        console.warn(`Ignored ${invalidMappingCount} invalid category mapping target(s) for provider ${providerId}`);
      }

      // Prepare channel statements
      const insertChannel = db.prepare(`
        INSERT INTO provider_channels
        (provider_id, remote_stream_id, name, original_category_id, logo, stream_type, epg_channel_id, original_sort_order, tv_archive, tv_archive_duration, metadata, mime_type, rating, rating_5based, added, plot, "cast", director, genre, releaseDate, youtube_trailer, episode_run_time)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const updateChannel = db.prepare(`
        UPDATE provider_channels
        SET name = ?, original_category_id = ?, logo = ?, epg_channel_id = ?, original_sort_order = ?, tv_archive = ?, tv_archive_duration = ?, stream_type = ?, metadata = ?, mime_type = ?, rating = ?, rating_5based = ?, added = ?, plot = ?, "cast" = ?, director = ?, genre = ?, releaseDate = ?, youtube_trailer = ?, episode_run_time = ?
        WHERE provider_id = ? AND remote_stream_id = ?
      `);
      const updateChannelOrder = db.prepare('UPDATE provider_channels SET original_sort_order = ? WHERE id = ?');

      // A fallback playlist and the API share the provider's unique remote-ID
      // space. Neither source can remove or take over the other's assignments.
      const existingMap = new Map();
      const localCounts = new Map();
      const otherSourceIds = new Set();
      for (const row of db.prepare(EXISTING_CHANNELS_SQL).all(providerId)) {
        const remoteId = Number(row.remote_stream_id);
        if (isPlaylistChannel(row) !== m3uMode) {
          otherSourceIds.add(remoteId);
          continue;
        }
        const type = row.stream_type || 'live';
        localCounts.set(type, (localCounts.get(type) || 0) + 1);
        existingMap.set(remoteId, row);
      }

      if (backupPlaylist) {
        // An exact URL always wins. Never collapse two entries from the
        // same playlist, or give a mirror the ID of an existing API row.
        const exactIds = new Set(allChannels.map(ch => ch.stream_id));
        for (const ch of allChannels) {
          if (ch.primaryId && !exactIds.has(ch.primaryId) && !existingMap.has(ch.stream_id) &&
              !otherSourceIds.has(ch.primaryId)) ch.stream_id = ch.primaryId;
        }
      }

      const seenRemoteIdsByType = new Map();
      const selectedChannelIndexByRemoteId = new Map();
      for (let i = 0; i < allChannels.length; i++) {
        const channel = allChannels[i];
        const remoteId = Number(channel.stream_id || channel.series_id || channel.id || 0);
        if (remoteId > 0 && !otherSourceIds.has(remoteId)) {
          const existingRow = existingMap.get(remoteId);
          const existingType = existingRow?.stream_type || 'live';
          // A parser upgrade can recognize a movie extension in a URL that
          // used to be classified as live. Keep the existing assignment type
          // only for the identical playlist URL, never for a reused ID alone.
          if (m3uMode && existingRow && existingType !== channel.stream_type &&
              playlistMediaUrl(existingRow) === channel.original_url) {
            channel.stream_type = existingType;
            channel.category_type = existingType;
          }
          const streamType = channel.stream_type || 'live';
          const selectedIndex = selectedChannelIndexByRemoteId.get(remoteId);
          const selectedType = selectedIndex === undefined ? null : (allChannels[selectedIndex].stream_type || 'live');
          // Overlapping live/VOD IDs must not retarget an existing playback identity.
          if (!existingRow || selectedType !== existingType || streamType === existingType) {
            selectedChannelIndexByRemoteId.set(remoteId, i);
          }
          if (!seenRemoteIdsByType.has(streamType)) seenRemoteIdsByType.set(streamType, new Set());
          seenRemoteIdsByType.get(streamType).add(remoteId);
        }
      }

      aiSnapshot = captureSyncSnapshot(providerId);

      const cleanupTypes = new Set();
      // Unknown CDN/path changes on a mirror are not evidence of a removal.
      // Only a primary playlist may advance its empty counters or delete rows.
      for (const streamType of backupPlaylist ? [] : completeStreamTypes) {
        const snapshot = snapshotStates.get(streamType);
        if (!snapshot) continue;
        const localCount = localCounts.get(streamType) || 0;
        const stateKey = m3uMode ? `m3u:${streamType}` : streamType;
        const count = m3uMode ? (seenRemoteIdsByType.get(streamType)?.size || 0) : snapshot.count;
        if (updateProviderSyncState(db, providerId, stateKey, count, localCount, startTime)) {
          cleanupTypes.add(streamType);
        }
      }

      // A remote ID can be reused by an unrelated stream type. Retire confirmed
      // losses first so replacements get fresh IDs and cannot inherit grants.
      const staleRows = selectStaleProviderChannels(existingMap.values(), seenRemoteIdsByType, cleanupTypes);
      deleteProviderChannelsByIds(db, providerId, staleRows.map(row => row.id));
      for (const row of staleRows) existingMap.delete(Number(row.remote_stream_id));

      // Optimization: Pre-fetch user channel assignments and sort orders to avoid N+1 queries
      const existingAssignmentsByChannel = new Map();
      const maxSortMap = new Map();

      // Prepare statement unconditionally to avoid potential undefined issues
      const insertUserChannel = db.prepare(`
        INSERT INTO user_channels
          (user_category_id, provider_channel_id, sort_order, assignment_origin, mapping_id, granted_by_admin, authorization_revoked)
        VALUES (?, ?, ?, 'mapping', ?, ?, 0)
        ON CONFLICT DO NOTHING
      `);
      const authorizeExistingAssignment = db.prepare(`
        UPDATE user_channels
        SET granted_by_admin = ?, authorization_revoked = 0
        WHERE id = ?
      `);
      const updateAssignmentMapping = db.prepare(`
        UPDATE user_channels
        SET mapping_id = ?, assignment_origin = 'mapping'
        WHERE id = ? AND assignment_origin = 'mapping'
      `);
      const deleteMappedAssignment = db.prepare(`
        DELETE FROM user_channels
        WHERE id = ? AND mapping_id = ? AND assignment_origin = 'mapping'
      `);

      if (config && config.auto_add_channels) {
        // Keep assignments before catalog lookups to avoid category × catalog probes under the write lock.
        const existingAssignmentsRows = db.prepare(`
          SELECT uc.id, uc.user_category_id, uc.provider_channel_id,
                 uc.mapping_id, uc.assignment_origin, uc.granted_by_admin, uc.authorization_revoked
          FROM user_categories cat
          CROSS JOIN user_channels uc ON uc.user_category_id = cat.id
          CROSS JOIN provider_channels pc ON pc.id = uc.provider_channel_id
          WHERE pc.provider_id = ? AND cat.user_id = ?
        `).all(providerId, userId);

        for (const r of existingAssignmentsRows) {
          const channelId = Number(r.provider_channel_id);
          if (!existingAssignmentsByChannel.has(channelId)) existingAssignmentsByChannel.set(channelId, new Map());
          existingAssignmentsByChannel.get(channelId).set(Number(r.user_category_id), r);
        }

        const sortRows = db.prepare(`
          SELECT user_category_id, MAX(sort_order) as max_sort
          FROM user_channels
          WHERE user_category_id IN (SELECT id FROM user_categories WHERE user_id = ?)
          GROUP BY user_category_id
        `).all(userId);

        for (const r of sortRows) {
          maxSortMap.set(r.user_category_id, r.max_sort);
        }
      }

      const insertUserCategory = db.prepare('INSERT INTO user_categories (user_id, name, is_adult, sort_order, type) VALUES (?, ?, ?, ?, ?)');
      const insertCategoryMapping = db.prepare(`
        INSERT INTO category_mappings (provider_id, user_id, provider_category_id, provider_category_name, user_category_id, auto_created, category_type)
        VALUES (?, ?, ?, ?, ?, 1, ?)
      `);
      // Compiled here, with the others, rather than inside the loops below. Both
      // of these ran per category and per channel assignment *inside* the write
      // transaction, so on a catalog with hundreds of thousands of entries the
      // lock was held for hundreds of thousands of extra SQL compilations —
      // lengthening exactly the transaction every other worker is waiting on.
      const insertFirstSyncMapping = db.prepare(`
        INSERT INTO category_mappings (provider_id, user_id, provider_category_id, provider_category_name, user_category_id, auto_created, category_type)
        VALUES (?, ?, ?, ?, NULL, 0, ?)
      `);
      const selectAssignment = db.prepare(`
        SELECT id, user_category_id, provider_channel_id, mapping_id,
               assignment_origin, granted_by_admin, authorization_revoked
        FROM user_channels
        WHERE user_category_id = ? AND provider_channel_id = ?
      `);

      const getMappedTargets = (categoryId, categoryType) => {
        const keys = [`${categoryId}_${categoryType}`];
        if (categoryType === 'live') keys.push(`${categoryId}_radio`);
        return keys.map(key => ({ key, mapping: mappingLookup.get(key) })).filter(({ key, mapping }) => {
          if (!mapping?.user_category_id || !mapping.id || mapping.target_valid === false) return false;
          const expectedType = key.endsWith('_radio') ? 'radio' : categoryType;
          return (mapping.category_type || 'live') === expectedType;
        }).map(({ mapping }) => mapping);
      };

      // Pre-calculate max sort order for optimization
      const maxSortRow = db.prepare('SELECT COALESCE(MAX(sort_order), -1) as max_sort FROM user_categories WHERE user_id = ?').get(userId);
      let currentSortOrder = maxSortRow?.max_sort ?? -1;

      // 1. Process Categories
      for (const provCat of allCategories) {
        const catId = Number(provCat.category_id);
        const catName = provCat.category_name;
        const catType = provCat.category_type || 'live';
        const lookupKey = `${catId}_${catType}`;

        // Check if mapping exists using lookup
        let mapping = mappingLookup.get(lookupKey);

        // Auto-create categories if:
        // 1. No mapping exists AND not first sync AND auto_add enabled
        // This means it's a NEW category from the provider
        const shouldAutoCreate = config && config.auto_add_categories && !mapping && !isFirstSync;

        if (shouldAutoCreate) {
          // Create new user category
          const isAdult = isAdultCategory(catName) ? 1 : 0;
          currentSortOrder++;
          const newSortOrder = currentSortOrder;

          const catInfo = insertUserCategory.run(userId, catName, isAdult, newSortOrder, catType);
          const newCategoryId = catInfo.lastInsertRowid;

          // Create new mapping (only for new categories)
          const mappingInfo = insertCategoryMapping.run(providerId, userId, catId, catName, newCategoryId, catType);

          // Update lookup to prevent duplicates in current run
          mappingLookup.set(lookupKey, {
            provider_id: providerId,
            user_id: userId,
            provider_category_id: catId,
            provider_category_name: catName,
            user_category_id: newCategoryId,
            id: Number(mappingInfo.lastInsertRowid),
            auto_created: 1,
            category_type: catType
          });

          pending.categoriesAdded++;
          console.debug(`  Created category: ${catName} (${catType}) (id=${newCategoryId})`);
        } else if (!mapping && isFirstSync) {
          // First sync: Create mapping without user category
          const mappingInfo = insertFirstSyncMapping.run(providerId, userId, catId, catName, catType);

          // Update lookup to prevent duplicates in current run
          mappingLookup.set(lookupKey, {
            provider_id: providerId,
            user_id: userId,
            provider_category_id: catId,
            provider_category_name: catName,
            user_category_id: null,
            id: Number(mappingInfo.lastInsertRowid),
            auto_created: 0,
            category_type: catType
          });

          console.debug(`  Registered category: ${catName} (${catType})`);
        }
      }

      // 2. Process Channels
      for (let i = 0; i < allChannels.length; i++) {
        const ch = allChannels[i];
        const sid = Number(ch.stream_id || ch.series_id || ch.id || 0);
        if (sid > 0) {
          if (selectedChannelIndexByRemoteId.get(sid) !== i) continue;
          const existingRow = existingMap.get(sid);
          const existingId = existingRow ? existingRow.id : undefined;
          let provChannelId;

          const tvArchive = Number(ch.tv_archive) === 1 ? 1 : 0;
          const tvArchiveDuration = Number(ch.tv_archive_duration) || 0;
          const streamType = ch.stream_type || 'live';
          // A surviving row of another type is still protected by its snapshot.
          if (existingRow && (existingRow.stream_type || 'live') !== streamType) continue;
          const catId = Number(ch.category_id || 0);
          const catType = ch.category_type || 'live';
          const mappingTargets = getMappedTargets(catId, catType);
          const mimeType = normalizeContainerExtension(
            ch.container_extension,
            streamType === 'live' ? 'ts' : 'mp4'
          );

          // Construct metadata
          let meta = {};
          // If we already have metadata (from M3U parsing), parse it first
          if (ch.metadata) {
              try {
                  const existing = typeof ch.metadata === 'string' ? JSON.parse(ch.metadata) : ch.metadata;
                  meta = { ...existing };
              } catch {}
          }

          // Extract values for columns (prioritize direct fields, fall back to metadata)
          const plot = ch.plot || meta.plot || '';
          const cast = ch.cast || meta.cast || '';
          const director = ch.director || meta.director || '';
          const genre = ch.genre || meta.genre || '';
          const releaseDate = ch.releaseDate || meta.releaseDate || '';
          const rating = ch.rating || meta.rating || '';
          const rating_5based = Number(ch.rating_5based || meta.rating_5based) || 0;
          const youtube_trailer = ch.youtube_trailer || meta.youtube_trailer || '';
          const episode_run_time = ch.episode_run_time || meta.episode_run_time || '';
          const added = ch.added || meta.added || '';

          // Clean up metadata to avoid duplication
          delete meta.plot;
          delete meta.cast;
          delete meta.director;
          delete meta.genre;
          delete meta.rating;
          delete meta.rating_5based;
          delete meta.added;
          delete meta.releaseDate;
          delete meta.youtube_trailer;
          delete meta.episode_run_time;

          if(ch.backdrop_path) meta.backdrop_path = ch.backdrop_path;
          if (ch.original_url) meta.original_url = ch.original_url;
          // Both sources can supply a URL. Never take the source from provider metadata.
          if (meta.original_url) meta._catalog_source = m3uMode ? 'm3u' : 'xtream';
          else delete meta._catalog_source;
          // last_modified from get_series gates the per-series episode sync
          if(ch.last_modified !== undefined && ch.last_modified !== null && ch.last_modified !== '') meta.last_modified = String(ch.last_modified);

          const metaStr = JSON.stringify(meta);

          if (existingId) {
            // Optimization: Check if update is needed
            // Normalize values for comparison (DB returns numbers/nulls, inputs might be different types)
            const newName = ch.name || 'Unknown';
            const newCatId = Number(ch.category_id || 0);
            const newLogo = ch.stream_icon || ch.cover || '';
            const newEpgId = ch.epg_channel_id || '';
            const newSort = i;
            const newTvArchive = tvArchive;
            const newTvArchiveDur = tvArchiveDuration;
            const newMetaStr = metaStr;
            const newMime = mimeType;
            const newRating = rating;
            const newRating5 = rating_5based;
            const newAdded = added;
            const newPlot = plot;
            const newCast = String(cast);
            const newDirector = String(director);
            const newGenre = String(genre);
            const newRelease = releaseDate;
            const newTrailer = youtube_trailer;
            const newRuntime = episode_run_time;

            const hasMetadataChanges =
              existingRow.name !== newName ||
              existingRow.original_category_id !== newCatId ||
              (existingRow.logo || '') !== newLogo ||
              (existingRow.epg_channel_id || '') !== newEpgId ||
              existingRow.tv_archive !== newTvArchive ||
              existingRow.tv_archive_duration !== newTvArchiveDur ||
              (existingRow.metadata || '{}') !== newMetaStr ||
              (existingRow.mime_type || '') !== newMime ||
              (existingRow.rating || '') !== newRating ||
              (existingRow.rating_5based || 0) !== newRating5 ||
              (existingRow.added || '') !== newAdded ||
              (existingRow.plot || '') !== newPlot ||
              (existingRow.cast || '') !== newCast ||
              (existingRow.director || '') !== newDirector ||
              (existingRow.genre || '') !== newGenre ||
              (existingRow.releaseDate || '') !== newRelease ||
              (existingRow.youtube_trailer || '') !== newTrailer ||
              (existingRow.episode_run_time || '') !== newRuntime;

            const categoryChanged = existingRow.original_category_id !== newCatId;

            const sortChanged = existingRow.original_sort_order !== newSort;
            if (hasMetadataChanges) {
              // If the provider moved this channel to a different category,
              // remove it from the old user category (if auto_add_channels is enabled).
              // The subsequent logic will add it to the new user category if applicable.
              if (categoryChanged && config && config.auto_add_channels) {
                const oldCategoryId = Number(existingRow.original_category_id || 0);
                const oldCategoryType = existingRow.stream_type || 'live';
                const oldKeys = [`${oldCategoryId}_${oldCategoryType}`];
                if (oldCategoryType === 'live') oldKeys.push(`${oldCategoryId}_radio`);
                const oldMappingIds = new Set(oldKeys
                  .map(key => mappingLookup.get(key))
                  .filter(mapping => mapping?.target_valid !== false)
                  .map(mapping => mapping?.id)
                  .filter(Boolean)
                  .map(Number));

                const channelAssignments = existingAssignmentsByChannel.get(Number(existingId));
                for (const [categoryId, assignment] of channelAssignments || []) {
                  if (!oldMappingIds.has(Number(assignment.mapping_id)) ||
                      !isTrustedMappingAssignment(assignment, assignment.mapping_id)) continue;
                  deleteMappedAssignment.run(assignment.id, assignment.mapping_id);
                  channelAssignments.delete(categoryId);
                  console.debug(`  Removed mapped assignment for moved channel "${newName}"`);
                }
              }

              // Update existing channel - preserves ID and user_channels relationships
              updateChannel.run(
                newName,
                newCatId,
                newLogo,
                newEpgId,
                newSort,
                newTvArchive,
                newTvArchiveDur,
                streamType,
                newMetaStr,
                newMime,
                newRating,
                newRating5,
                newAdded,
                newPlot,
                newCast,
                newDirector,
                newGenre,
                newRelease,
                newTrailer,
                newRuntime,
                providerId,
                sid
              );
              pending.channelsUpdated++;
            } else if (sortChanged) {
              updateChannelOrder.run(newSort, existingId);
              pending.channelsUpdated++;
            }
            provChannelId = existingId;
          } else {
            // Insert new channel
            const info = insertChannel.run(
              providerId,
              sid,
              ch.name || 'Unknown',
              Number(ch.category_id || 0),
              ch.stream_icon || ch.cover || '',
              streamType,
              ch.epg_channel_id || '',
              i, // original_sort_order
              tvArchive,
              tvArchiveDuration,
              metaStr,
              mimeType,
              rating,
              rating_5based,
              added,
              plot,
              String(cast),
              String(director),
              String(genre),
              releaseDate,
              youtube_trailer,
              episode_run_time
            );
            pending.channelsAdded++;
            provChannelId = info.lastInsertRowid;
          }

          // Auto-add to user categories if enabled
          if (config && config.auto_add_channels && mappingTargets.length > 0) {
            const channelId = Number(provChannelId);
            const channelAssignments = existingAssignmentsByChannel.get(channelId) || new Map();
            existingAssignmentsByChannel.set(channelId, channelAssignments);
            for (const mapping of mappingTargets) {
              const userCatId = Number(mapping.user_category_id);
              const mappingId = Number(mapping.id);
              // Check if already added (Optimized in-memory check)
              const existingAssignment = channelAssignments.get(userCatId);
              if (!existingAssignment) {
                // Optimized sort order calculation
                let currentMax = maxSortMap.get(userCatId);
                if (currentMax === undefined) currentMax = -1;
                const newSortOrder = currentMax + 1;

                const assignmentInfo = insertUserChannel.run(userCatId, provChannelId, newSortOrder, mappingId, assignmentGrant);
                const resolvedAssignment = selectAssignment.get(userCatId, provChannelId);
                const assignmentId = Number(resolvedAssignment?.id || 0);
                if (!assignmentId) throw new Error('Unable to resolve synchronized user-channel assignment');

                // Update in-memory state
                channelAssignments.set(userCatId, resolvedAssignment);
                if (assignmentInfo.changes === 1) maxSortMap.set(userCatId, newSortOrder);
              } else {
                if (isTrustedMappingAssignment(existingAssignment, existingAssignment.mapping_id) &&
                    Number(existingAssignment.mapping_id) !== mappingId) {
                  updateAssignmentMapping.run(mappingId, existingAssignment.id);
                  existingAssignment.mapping_id = mappingId;
                }
                const canAuthorize = !crossOwner || Number(existingAssignment.granted_by_admin) === 1 || restoreRevokedAssignments;
                if (canAuthorize && (Number(existingAssignment.granted_by_admin) !== assignmentGrant ||
                    Number(existingAssignment.authorization_revoked) !== 0)) {
                  authorizeExistingAssignment.run(assignmentGrant, existingAssignment.id);
                  existingAssignment.granted_by_admin = assignmentGrant;
                  existingAssignment.authorization_revoked = 0;
                }
              }
            }
          }
        }
      }
      return pending;
    })();
    if (!applied) return { channelsAdded, channelsUpdated, categoriesAdded, errorMessage, status: 'skipped' };
    ({ channelsAdded, channelsUpdated, categoriesAdded } = applied);

    reportCatalogWriteDuration(providerId, Date.now() - applyStartedAt);

    // A catalog the provider could not fully deliver is never a success: an
    // empty or half-fetched catalog must not look like "nothing changed
    // upstream". `error` means the provider returned nothing usable at all,
    // `partial` means some of it arrived.
    if (catalogFailures.length === 0) {
      status = 'success';
    } else {
      errorMessage = describeCatalogFailures(catalogFailures);
      status = (allChannels.length === 0 && allCategories.length === 0) ? 'error' : 'partial';
    }

    // Invalidate cache since channels might have been added/updated
    clearChannelsCache(userId);

    // Pre-populate provider icon cache for faster logo lookups
    prePopulateProviderIconCache(providerId);

    finishSyncRun({
      providerId, userId, startTime, config, status, errorMessage,
      channelsAdded, channelsUpdated, categoriesAdded
    });

    const summary = `${channelsAdded} added, ${channelsUpdated} updated, ${categoriesAdded} categories`;
    if (status === 'success') {
      console.info(`Sync completed: ${summary}`);
    } else if (status === 'partial') {
      console.warn(`Sync partially completed: ${summary} — ${errorMessage}`);
    } else {
      console.error(`Sync delivered no catalog for provider ${providerId}: ${errorMessage}`);
    }

    scheduleSyncFollowups(recordSyncSnapshot(providerId,aiSnapshot));

    // Fetch series episodes in the background so get.php can expand series
    // into per-episode entries. Fire-and-forget: manual syncs return fast.
    const episodesEnabled = !config || config.sync_series_episodes === undefined || Number(config.sync_series_episodes) !== 0;
    if (episodesEnabled && status === 'success' && !m3uMode && completeStreamTypes.has('series')) {
      syncSeriesEpisodes(providerId, seriesBaseUrl).catch(err =>
        console.error(`Episode sync failed for provider ${providerId}:`, sanitizeErrorMessage(err)));
    }

  } catch (e) {
    status = 'error';
    errorMessage = sanitizeErrorMessage(e);
    console.error(`Sync failed for provider ${providerId} [${e.code || e.name || 'Error'}]:`, e);

    finishSyncRun({
      providerId, userId, startTime, config, status, errorMessage,
      channelsAdded, channelsUpdated, categoriesAdded
    });
  } finally {
    lock.release();
  }

  return { channelsAdded, channelsUpdated, categoriesAdded, errorMessage, status };
}

import { parseSeriesInfoEpisodes, syncSeriesEpisode, syncSeriesEpisodes } from './seriesSyncService.js';

export { parseSeriesInfoEpisodes, syncSeriesEpisode, syncSeriesEpisodes };
