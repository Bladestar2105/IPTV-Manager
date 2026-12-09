import { EPG_DB_PATH } from '../config/constants.js';
import { openDbConnection } from '../database/db.js';
import { immediateTransaction } from '../database/sqliteWrites.js';

// Use a private connection so ordinary requests never inherit an attachment.
// BEGIN IMMEDIATE blocks new lease claims while both databases are changed.
// A statement failure rolls both back. SQLite WAL cannot guarantee a joint
// commit across files in the event of a machine crash.
export function withGuideWrite(operation, options) {
    const db = openDbConnection(options);
    try {
        db.prepare('ATTACH DATABASE ? AS guide').run(EPG_DB_PATH);
        return immediateTransaction(db, () => operation(db))();
    } finally {
        db.close();
    }
}

function removeGuideRows(db, type, id) {
    const key = type ? `epg:${type}:${id}` : 'epg:*';
    if (db.prepare('SELECT 1 FROM provider_locks WHERE lock_key GLOB ? AND expires_at > unixepoch()').get(key)) {
        throw Object.assign(new Error('EPG update in progress. Retry after it finishes.'), { status: 409 });
    }
    const where = type ? ' WHERE source_type = ? AND source_id = ?' : '';
    const params = type ? [type, id] : [];
    // An expired lease can still have a delayed download. Keep its claim
    // superseded so promotion cannot restore deleted rows.
    db.prepare(`UPDATE guide.epg_import_state SET promoted_seq = MAX(promoted_seq, claimed_seq)${where}`).run(...params);
    db.prepare(`DELETE FROM guide.epg_programs${where}`).run(...params);
    db.prepare(`DELETE FROM guide.epg_channels${where}`).run(...params);
}

export function removeProviderGuide(db, id) {
    removeGuideRows(db, 'provider', id);
    db.prepare('DELETE FROM guide.epg_archive_programs WHERE provider_id = ?').run(id);
}

export function removeCustomGuide(id) {
    withGuideWrite(db => {
        removeGuideRows(db, 'custom', id);
        db.prepare('DELETE FROM epg_sources WHERE id = ?').run(id);
    });
}

export function clearEpgData() {
    withGuideWrite(db => {
        removeGuideRows(db);
        db.prepare('DELETE FROM guide.epg_archive_programs').run();
        // Invalidate pending archive downloads. Completed lookups retain their cooldown.
        db.prepare("DELETE FROM provider_locks WHERE lock_key GLOB 'archive:*' AND operation = 'archive'").run();
        // Keep manual mappings and let both schedulers rebuild on their next run.
        db.prepare('UPDATE epg_sources SET last_update = 0, last_attempt = 0, is_updating = 0').run();
        db.prepare('UPDATE providers SET last_epg_update = 0, last_epg_attempt = 0').run();
    });
}
