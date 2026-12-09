import { publicEpgId } from '../utils/clientEpgId.js';
import { sanitizeClientMetadataText } from '../utils/clientResourcePolicy.js';
import { currentSources, guideRequests, hasProgrammes, programmeBatches, programmeQuery, selectedChannels } from './epgSelection.js';
import { acquireLock } from './providerLockService.js';
import db from '../database/epgDb.js';
import mainDb from '../database/db.js';
import { EPG_DB_PATH } from '../config/constants.js';
import { openSqliteConnection } from '../database/sqliteConnection.js';
import { deleteInBatches, formatDbError, immediateTransaction } from '../database/sqliteWrites.js';
import { invalidateEpgLogosCache } from './logoResolver.js';
import { getEpgRetentionDays, getProviderEpgChannels } from './epgRetentionService.js';

import { importEpgFromUrl } from './epgImportService.js';

export { importEpgFromUrl };

async function withEpgUpdateLock(type, id, operation) {
    const lock = acquireLock(`epg:${type}:${id}`, 'epg');
    if (!lock) throw Object.assign(new Error('EPG update is already running or the database is busy'), {code: 'EPG_UPDATE_LOCKED'});
    try { return await operation(); }
    finally { lock.release(); }
}

export async function updateEpgSource(sourceId, skipPrune = false, { scheduled = false } = {}) {
    return withEpgUpdateLock('custom', sourceId, async () => {
        const source = mainDb.prepare('SELECT * FROM epg_sources WHERE id = ?').get(sourceId);
        if (!source) throw new Error('EPG source not found');
        // Scheduler snapshots can predate a manual refresh, so recheck under the source lock.
        if (scheduled && (!source.enabled || Math.max(source.last_update || 0, source.last_attempt || 0)
            + source.update_interval > Math.floor(Date.now() / 1000))) return;

        await importEpgFromUrl(source.url, 'custom', sourceId);
        if (!skipPrune) pruneOldEpgData();
    });
}

export async function updateProviderEpg(providerId, skipPrune = false, { scheduled = false } = {}) {
    return withEpgUpdateLock('provider', providerId, async () => {
        const provider = mainDb.prepare('SELECT * FROM providers WHERE id = ?').get(providerId);
        if (!provider) throw new Error('Provider not found');

        // Explicitly check if EPG syncing is enabled for this provider
        if (!provider.epg_enabled) {
            console.debug(`Skipping EPG update for disabled provider ${providerId}`);
            return;
        }

        const now = Math.floor(Date.now() / 1000);
        if (scheduled && Math.max(provider.last_epg_update || 0, provider.last_epg_attempt || 0)
            + (provider.epg_update_interval || 86400) > now) return;

        try {
            if (provider.epg_url && provider.epg_url.trim() !== '') {
                const result = await importEpgFromUrl(provider.epg_url, 'provider', providerId);
                if (result?.superseded) return;
            } else {
                await importChannelsFromProvider(providerId);
            }

            mainDb.prepare('UPDATE providers SET last_epg_update = ? WHERE id = ?').run(now, providerId);
        } catch (e) {
            // Preserve the last successful update; scheduled retries use last_epg_attempt.
            throw e;
        }

        if (!skipPrune) pruneOldEpgData();
    });
}

async function importChannelsFromProvider(providerId) {
    const channels = getProviderEpgChannels(providerId);

    // Foreign keys stay OFF for the same reason as in epgImportService:
    // `INSERT OR REPLACE INTO epg_channels` would cascade into epg_programs.
    const importDb = openSqliteConnection(EPG_DB_PATH, { foreignKeys: false });
    const now = Math.floor(Date.now() / 1000);
    const retentionCutoff = now - getEpgRetentionDays() * 86400;
    const sourceType = 'provider';
    const sourceId = providerId;

    try {
        const deletePrograms = importDb.prepare(`DELETE FROM epg_programs WHERE source_type = ? AND source_id = ?
            AND (stop > ? OR stop < ? OR stop <= start OR channel_id NOT IN (
                SELECT id FROM epg_channels WHERE source_type = ? AND source_id = ?))`);
        const deleteChannels = importDb.prepare('DELETE FROM epg_channels WHERE source_type = ? AND source_id = ?');
        const insertChannel = importDb.prepare(`
            INSERT OR REPLACE INTO epg_channels (id, name, logo, source_type, source_id, updated_at)
            VALUES (@id, @name, @logo, @sourceType, @sourceId, @updatedAt)
        `);

        // One transaction for the clear and the refill. They used to be
        // separate — two autocommitted deletes, then the inserts — so an insert
        // that failed, on SQLITE_BUSY as easily as anything else, left this
        // provider with no EPG channels at all until the next daily run
        // succeeded. The rows come from a local query, so the whole thing is
        // repeatable and belongs in one transaction.
        const replaceChannels = immediateTransaction(importDb, () => {
            deleteChannels.run(sourceType, sourceId);
            for (const ch of channels) {
                insertChannel.run({
                    id: ch.epg_channel_id,
                    name: ch.name,
                    logo: ch.logo,
                    sourceType,
                    sourceId,
                    updatedAt: now
                });
            }
            deletePrograms.run(sourceType, sourceId, now, retentionCutoff, sourceType, sourceId);
        });
        replaceChannels();

        // Invalidate EPG logos cache after importing channels
        invalidateEpgLogosCache();

        console.info(`Imported ${channels.length} channels from provider ${providerId} into EPG DB`);
    } catch (e) {
        console.error(`Failed to import channels from provider ${providerId}:`, formatDbError(e));
        throw e;
    } finally {
        importDb.close();
    }
}

/**
 * Drop programmes whose stop time is older than the retention window.
 *
 * Import completion and hourly maintenance can encounter a large backlog.
 * Short transactions bound each write lock and synchronous event-loop stall.
 */
export function pruneOldEpgData(days = 7) {
    const cutoff = Math.floor(Date.now() / 1000) - getEpgRetentionDays(days) * 86400;
    const removed = deleteInBatches(db, 'epg_programs', 'stop < ?', [cutoff])
        + deleteInBatches(db, 'epg_archive_programs', 'stop < ?', [cutoff]);
    if (removed > 0) console.info(`Pruned ${removed} old EPG programs`);
}

export async function loadAllEpgChannels({ includeSourceId = false, includeProgrammeAvailability = false } = {}) {
    const sources = currentSources();
    const channels = db.prepare(`
        SELECT id, name, logo, source_type, source_id${includeProgrammeAvailability ? `, ${hasProgrammes} AS has_programmes` : ''}
        FROM epg_channels c ORDER BY name ASC
    `).all().filter(row => sources.has(`${row.source_type}:${row.source_id}`));
    if (!includeSourceId) for (const row of channels) delete row.source_id;
    return channels;
}

const programmeFields = `start, stop, title, desc, lang, channel_id,
    datetime(start, 'unixepoch') AS start_fmt, datetime(stop, 'unixepoch') AS stop_fmt`;

export function selectEpgChannels(requests) {
    return new Map(Array.from(selectedChannels(db, requests), row => [row.key, row]));
}

export function getEpgPrograms(channelId, limit = 1000, options = {}) {
    const rowLimit = Math.min(Math.max(Number(limit) || 1000, 1), 10000);
    const requests = guideRequests([{ ...options.channel, epg_id: channelId }]);
    const channel = selectEpgChannels(requests).get(channelId);
    if (!channel) return [];
    const { statement, bindings } = programmeQuery(db, [channel], `
        SELECT ${programmeFields} FROM programmes
        ${options.includePast ? '' : 'WHERE stop > unixepoch()'}
        ORDER BY start ASC LIMIT ?
    `);
    return statement.iterate(...bindings, rowLimit);
}

export function getEpgProgramAtStart(channel, start) {
    const selected = selectEpgChannels(guideRequests([channel])).get(channel.epg_id);
    if (!selected) return null;
    const { statement, bindings } = programmeQuery(db, [selected], `
        SELECT start, stop FROM programmes WHERE start = ? LIMIT 1
    `);
    return statement.get(...bindings, start);
}

export function getEpgProgramsForChannels(requests, start, end, limitPerChannel = 500, totalLimit = Infinity) {
    const result = new Map();
    let total = 0;
    for (const batch of programmeBatches(selectedChannels(db, requests))) {
        const { statement, bindings } = programmeQuery(db, batch, `
            SELECT guide_key, ${programmeFields} FROM programmes
            WHERE stop > ? AND start < ? ORDER BY guide_key, start
        `);
        for (const { guide_key, ...row } of statement.iterate(...bindings, start, end)) {
            if (!result.has(guide_key)) result.set(guide_key, []);
            const rows = result.get(guide_key);
            if (rows.length >= limitPerChannel) continue;
            rows.push(row);
            if (++total >= totalLimit) return result;
        }
    }
    return result;
}

export function getEpgProgramsPage(channel, start, end, limit, offset) {
    if (!channel) return [];
    const { statement, bindings } = programmeQuery(db, [channel], `
        SELECT ${programmeFields} FROM programmes
        WHERE stop > ? AND start < ?
        ORDER BY start ASC, programme_id ASC LIMIT ? OFFSET ?
    `);
    return statement.all(...bindings, start, end, limit, offset);
}

function guideJson(requests, sql, params) {
    const fragments = [];
    for (const batch of programmeBatches(selectedChannels(db, requests))) {
        const { statement, bindings } = programmeQuery(db, batch, sql);
        const json = statement.get(...bindings, ...params)?.json_data;
        if (json && json !== '{}') fragments.push(json.slice(1, -1));
    }
    return { json_data: `{${fragments.join(',')}}` };
}

// Keep ordinary guide rows inside SQLite when building large JSON schedules.
const programmeJson = `json_object(
    'title', CASE WHEN instr(title, '//') THEN client_metadata_text(title) ELSE title END,
    'desc', CASE WHEN instr(desc, '//') THEN client_metadata_text(desc) ELSE IFNULL(desc, '') END,
    'start', start, 'stop', stop
)`;

// The authenticated overview covers the shared catalogue, independently of
// user assignments. Break simultaneous ties by source, then latest start.
export function getProgramsNow() {
    return db.prepare(`
        SELECT json_group_object(public_epg_id(channel_id), ${programmeJson}) AS json_data
        FROM (
            SELECT channel_id, title, desc, start, stop,
                ROW_NUMBER() OVER (PARTITION BY channel_id ORDER BY source_type, source_id, start DESC) AS position
            FROM epg_programs
            WHERE start <= unixepoch() AND stop > unixepoch()
                AND source_type || ':' || source_id IN (SELECT value FROM json_each(?))
        )
        WHERE position = 1
    `).get(JSON.stringify([...currentSources()]));
}

export function getProgramsScheduleForChannels(start, end, requests) {
    return guideJson(requests, `
        SELECT json_group_object(public_epg_id(channel_id), json(programs)) AS json_data
        FROM (
            SELECT channel_id, json_group_array(
                ${programmeJson}
            ) AS programs
            FROM (
                SELECT channel_id, title, desc, start, stop FROM programmes
                WHERE stop >= ? AND start <= ? ORDER BY channel_id, start
            )
            GROUP BY channel_id
        )
    `, [start, end]);
}

export function getLastEpgUpdate(sourceType, sourceId) {
    const row = db.prepare('SELECT MAX(updated_at) as last_update FROM epg_channels WHERE source_type = ? AND source_id = ?').get(sourceType, sourceId);
    return row && row.last_update ? row.last_update : 0;
}

export async function* getEpgXmlForChannels(requests, mapLogo = logo => logo) {
    if (!requests?.size) return;

    // File backpressure can pause the cursor while other requests write to the guide.
    const exportDb = openSqliteConnection(EPG_DB_PATH, { readonly: true });
    try {
        yield* generateEpgXml(exportDb, requests, mapLogo);
    } finally {
        exportDb.close();
    }
}

function* generateEpgXml(exportDb, requests, mapLogo) {
    const selected = [];
    let buffer = '';
    const FLUSH_LIMIT = 65536;

    for (const ch of selectedChannels(exportDb, requests)) {
        const { name, logo, ...selection } = ch;
        selected.push(selection);
        buffer += `<channel id="${escapeXml(publicEpgId(ch.id))}">\n    <display-name>${escapeXml(sanitizeClientMetadataText(name))}</display-name>\n    <icon src="${escapeXml(mapLogo(logo || '', ch))}" />\n  </channel>\n`;
        if (buffer.length >= FLUSH_LIMIT) {
            yield buffer;
            buffer = '';
        }
    }

    // Retain the selected channel provenance even if a refresh runs mid-export.
    for (const batch of programmeBatches(selected)) {
        const { statement, bindings } = programmeQuery(exportDb, batch, `
            SELECT
                strftime('%Y%m%d%H%M%S +0000', start, 'unixepoch') as xmltv_start,
                strftime('%Y%m%d%H%M%S +0000', stop, 'unixepoch') as xmltv_stop,
                title, desc, channel_id
            FROM programmes ORDER BY start ASC
        `);

        for (const prog of statement.iterate(...bindings)) {
            buffer += `<programme start="${prog.xmltv_start}" stop="${prog.xmltv_stop}" channel="${escapeXml(publicEpgId(prog.channel_id))}">\n    <title>${escapeXml(sanitizeClientMetadataText(prog.title))}</title>\n    <desc>${escapeXml(sanitizeClientMetadataText(prog.desc))}</desc>\n  </programme>\n`;
            if (buffer.length >= FLUSH_LIMIT) {
                yield buffer;
                buffer = '';
            }
        }
    }

    if (buffer.length > 0) {
        yield buffer;
    }
}

// Helper: Escape XML
const matchHtmlRegExp = /["'&<>]/;

function escapeXml(unsafe) {
  if (!unsafe) return '';
  const str = String(unsafe);
  const match = matchHtmlRegExp.exec(str);

  if (!match) {
    return str;
  }

  let escape;
  let html = '';
  let index = 0;
  let lastIndex = 0;

  for (index = match.index; index < str.length; index++) {
    switch (str.charCodeAt(index)) {
      case 34: // "
        escape = '&quot;';
        break;
      case 38: // &
        escape = '&amp;';
        break;
      case 39: // '
        escape = '&apos;';
        break;
      case 60: // <
        escape = '&lt;';
        break;
      case 62: // >
        escape = '&gt;';
        break;
      default:
        continue;
    }

    if (lastIndex !== index) {
      html += str.substring(lastIndex, index);
    }

    lastIndex = index + 1;
    html += escape;
  }

  return lastIndex !== index
    ? html + str.substring(lastIndex, index)
    : html;
}
