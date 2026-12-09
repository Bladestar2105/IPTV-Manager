import mainDb from '../database/db.js';
import { getArchiveDays } from '../utils/archive.js';

// Shared by the authorized assignment queries (provider channel pc, mapping map).
export const guideChannelFields = `pc.provider_id, pc.id AS provider_channel_id, pc.remote_stream_id,
    pc.name, pc.tv_archive, pc.tv_archive_duration, map.epg_channel_id AS manual_epg_id`;

// Only authorized assignments may supply a native preference or catch-up
// history. XMLTV and the web schedule share a single key per public ID.
// Stream-specific responses can distinguish assignments with the same ID.
export function guideRequests(channels, byAssignment = false) {
    const requests = new Map();
    for (const channel of channels) {
        const id = channel.epg_id;
        if (!id) continue;
        const key = byAssignment ? channel.id : id;
        if (!requests.has(key)) requests.set(key, { id, native: new Set(), channelId: channel.provider_channel_id });
        const request = requests.get(key);
        if (!channel.manual_epg_id) request.native.add(channel.provider_id);
        const days = getArchiveDays(channel);
        // A public ID shared by distinct channels cannot represent either
        // channel's private archive. Stream-specific requests remain separate.
        if (request.channelId !== channel.provider_channel_id) request.channelId = null;
        if (days && request.channelId && channel.remote_stream_id != null) {
            request.archive = {
                provider: channel.provider_id, channel: request.channelId, remote: channel.remote_stream_id,
                name: channel.name || id, days
            };
        } else request.archive = null;
    }
    return requests;
}

// Keep shared catalogue visibility, excluding rows orphaned by older releases.
export function currentSources() {
    return new Set(mainDb.prepare(`
        SELECT 'provider:' || id AS source FROM providers
        UNION ALL SELECT 'custom:' || id FROM epg_sources
    `).all().map(row => row.source));
}

const matchingProgramme = `p.channel_id = c.id AND p.source_type = c.source_type AND p.source_id = c.source_id`;
export const hasProgrammes = `EXISTS (SELECT 1 FROM epg_programs p WHERE ${matchingProgramme}
    AND p.stop > unixepoch() AND p.stop > p.start)`;

// Prefer current/future programmes, then retained history over empty listings.
// Within a tier prefer native providers, then custom feeds, then other providers.
// SQL orders ties by lowest source ID, independently of refresh order.
export function* selectedChannels(database, requests) {
    if (!requests) return;
    if (!(requests instanceof Map)) requests = guideRequests(Array.from(requests, epg_id => ({ epg_id })));
    if (!requests.size) return;
    const sources = currentSources();
    const entries = Array.from(requests);
    let hasArchive;
    const now = Math.floor(Date.now() / 1000);
    for (let i = 0; i < entries.length; i += 900) {
        const batch = entries.slice(i, i + 900);
        const ids = [...new Set(batch.map(([, request]) => request.id))];
        const candidates = new Map();
        for (const row of database.prepare(`
            SELECT id, name, logo, source_type, source_id,
                CASE WHEN ${hasProgrammes} THEN 2
                     WHEN EXISTS (SELECT 1 FROM epg_programs p WHERE ${matchingProgramme}
                         AND (c.source_type <> 'provider' OR p.guide_verified = 1)) THEN 1
                     ELSE 0 END AS coverage
            FROM epg_channels c WHERE id IN (${ids.map(() => '?').join(',')})
            ORDER BY id, source_type, source_id
        `).all(ids)) {
            if (!sources.has(`${row.source_type}:${row.source_id}`)) continue;
            if (!candidates.has(row.id)) candidates.set(row.id, []);
            candidates.get(row.id).push(row);
        }
        for (const [key, request] of batch) {
            let best, rank = -1;
            for (const row of candidates.get(request.id) || []) {
                const provider = row.source_type === 'provider';
                const score = 2 * row.coverage + (provider && request.native.has(row.source_id) ? 1 : 0);
                if (score > rank) { best = row; rank = score; }
            }
            const archive = request.archive;
            const since = archive ? now - archive.days * 86400 : null;
            if (!best) {
                if (!archive || !sources.has(`provider:${archive.provider}`)) continue;
                hasArchive ??= database.prepare(`SELECT 1 FROM epg_archive_programs
                    WHERE provider_id = ? AND provider_channel_id = ? AND remote_stream_id = ? AND channel_id = ?
                    AND start >= ? AND stop <= ? AND stop > start LIMIT 1`);
                if (!hasArchive.get(archive.provider, archive.channel, archive.remote, request.id, since, now)) continue;
                best = { id: request.id, name: archive.name, source_type: null, source_id: null };
            }
            yield { ...best, key, archive, since };
        }
    }
}

// Eight bindings per selection, below SQLite's conservative 999-variable cap.
export function* programmeBatches(channels) {
    let batch = [];
    for (const channel of channels) {
        batch.push(channel);
        if (batch.length === 120) { yield batch; batch = []; }
    }
    if (batch.length) yield batch;
}

const fields = 's.key AS guide_key, p.rowid AS programme_id, p.channel_id, p.start, p.stop, p.title, p.desc, p.lang';
const primary = p => `${p}.channel_id = s.id AND ${p}.source_type = s.type AND ${p}.source_id = s.source`;
const scoped = p => `${p}.provider_id = s.provider AND ${p}.provider_channel_id = s.channel
    AND ${p}.remote_stream_id = s.remote AND ${p}.channel_id = s.id`;
const inWindow = p => `${p}.start >= s.since AND ${p}.stop <= unixepoch() AND ${p}.stop > ${p}.start`;
// Older provider rows did not distinguish guide imports from private stream
// history. Removing a conflicting assignment cannot restore that provenance.
// Keep current/future listings until they end or a fresh import verifies them.
const trusted = p => `(s.type <> 'provider' OR ${p}.guide_verified = 1 OR ${p}.stop > unixepoch())`;

// The selected guide wins, then scoped backfills. A different guide from the
// authorized provider may fill remaining gaps with verified catch-up history.
const noOverlap = (table, predicate) => `NOT EXISTS (
    SELECT 1 FROM ${table} other WHERE ${predicate}
        AND other.start < p.stop AND other.stop > p.start
)`;
const noScoped = noOverlap('epg_archive_programs', `${scoped('other')} AND ${inWindow('other')}`);
const noTrusted = noOverlap('epg_programs', `${primary('other')} AND ${trusted('other')}`);

export function programmeQuery(database, batch, sql) {
    const supplement = batch.some(row => row.archive);
    const statement = database.prepare(`
        WITH selected(key,id,type,source,provider,channel,remote,since) AS
            (VALUES ${batch.map(() => '(?,?,?,?,?,?,?,?)').join(',')}),
        programmes AS (
            SELECT ${fields} FROM selected s JOIN epg_programs p ON ${primary('p')}
            WHERE ${trusted('p')}
            ${supplement ? `
            UNION ALL
            SELECT ${fields} FROM selected s JOIN epg_archive_programs p ON ${scoped('p')}
            WHERE ${inWindow('p')} AND ${noTrusted}
            UNION ALL
            SELECT ${fields} FROM selected s JOIN epg_programs p
              ON p.channel_id = s.id AND p.source_type = 'provider' AND p.source_id = s.provider
            WHERE p.guide_verified = 1 AND (s.type <> 'provider' OR s.source <> s.provider)
                AND ${inWindow('p')} AND ${noScoped} AND ${noTrusted}
            ` : ''}
        )
        ${sql}
    `);
    const bindings = batch.flatMap(row => [
        row.key, row.id, row.source_type, row.source_id,
        row.archive?.provider ?? null, row.archive?.channel ?? null, row.archive?.remote ?? null,
        row.since
    ]);
    return { statement, bindings };
}
