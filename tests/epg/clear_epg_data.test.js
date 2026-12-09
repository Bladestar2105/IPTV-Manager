import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Readable } from 'node:stream';

const directory = mkdtempSync(join(tmpdir(), 'iptv-guide-clear-'));
process.env.DATA_DIR = directory;
vi.mock('../../src/utils/network.js', async original => ({ ...(await original()), fetchSafe: vi.fn() }));
const { fetchSafe } = await import('../../src/utils/network.js');
const { default: db, initDb } = await import('../../src/database/db.js');
const { default: guide, initEpgDb } = await import('../../src/database/epgDb.js');
const { clearEpg } = await import('../../src/controllers/epgController.js');
const { deleteProvider } = await import('../../src/controllers/providerController.js');
const { deleteUser } = await import('../../src/controllers/userController.js');
const { importEpgFromUrl, pruneOldEpgData } = await import('../../src/services/epgService.js');
const { acquireLock } = await import('../../src/services/providerLockService.js');

const req = { user: { is_admin: true, id: 8 }, params: { id: '7' } };
const response = () => ({ status: vi.fn().mockReturnThis(), json: vi.fn() });
beforeAll(() => { initDb(true); initEpgDb(); });
afterAll(() => { guide.close(); db.close(); rmSync(directory, { recursive: true, force: true }); });
beforeEach(() => {
    db.exec(`
        INSERT OR IGNORE INTO users (id, username, password) VALUES (7, 'owner', 'pass');
        INSERT OR IGNORE INTO providers (id,name,url,username,password,user_id,last_epg_update,last_epg_attempt)
            VALUES (7,'Panel','https://panel.test','u','p',7,123,456);
        INSERT OR REPLACE INTO epg_sources (id,name,url,last_update,last_attempt,is_updating)
            VALUES (7,'Guide','https://guide.test',123,456,1);
    `);
    guide.exec(`
        DELETE FROM epg_channels;
        DELETE FROM epg_archive_programs;
        INSERT INTO epg_archive_programs (provider_id,provider_channel_id,remote_stream_id,channel_id,start,stop)
            VALUES (7,11,101,'news',1,2), (8,12,102,'news',1,2);
        INSERT INTO epg_channels (id,source_type,source_id) VALUES ('news','custom',7),('news','provider',7);
        INSERT INTO epg_programs (channel_id,source_type,source_id,start,stop)
            SELECT id,source_type,source_id,1,2 FROM epg_channels;
    `);
});

it('refuses to clear during a live refresh and resets both retry schedules on success', async () => {
    const lock = acquireLock('epg:custom:7', 'epg');
    const res = response();
    try {
        await clearEpg(req, res);
        expect(res.status).toHaveBeenCalledWith(409);
        expect(guide.prepare('SELECT * FROM epg_programs').all()).toHaveLength(2);
    } finally { lock.release(); }
    await clearEpg(req, res);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({success: true}));
    expect(guide.prepare('SELECT * FROM epg_programs').all()).toEqual([]);
    expect(guide.prepare('SELECT * FROM epg_channels').all()).toEqual([]);
    expect(guide.prepare('SELECT * FROM epg_archive_programs').all()).toEqual([]);
    expect(db.prepare('SELECT * FROM epg_sources WHERE id = 7').get()).toMatchObject({last_update: 0, last_attempt: 0, is_updating: 0});
    expect(db.prepare('SELECT * FROM providers WHERE id = 7').get()).toMatchObject({last_epg_update: 0, last_epg_attempt: 0});
});

it('prunes expired channel history alongside guide programmes', () => {
    guide.exec('UPDATE epg_archive_programs SET start = unixepoch() - 7200, stop = unixepoch() - 3600 WHERE provider_id = 8');
    pruneOldEpgData(7);
    expect(guide.prepare('SELECT provider_id FROM epg_archive_programs').all()).toEqual([{provider_id: 8}]);
    expect(guide.prepare('SELECT * FROM epg_programs').all()).toEqual([]);
});

it('prevents a previously claimed import from restoring cleared programmes', async () => {
    let finish;
    fetchSafe.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const importRun = importEpgFromUrl('https://guide.test', 'custom', 7);
    await clearEpg(req, response());
    finish({ ok: true, body: Readable.from(['<tv><channel id="news"><display-name>News</display-name></channel><programme channel="news" start="20990101000000 +0000" stop="20990101010000 +0000"><title>Old</title></programme></tv>']) });
    await expect(importRun).resolves.toMatchObject({superseded: true});
    expect(guide.prepare('SELECT * FROM epg_channels').all()).toEqual([]);
});

it.each([['provider', deleteProvider], ['user', deleteUser]])('removes only the deleted %s provider guides and respects active refreshes', async (_, remove) => {
    const lock = acquireLock('epg:provider:7', 'epg');
    const res = response();
    try {
        await remove(req, res);
        expect(res.status).toHaveBeenCalledWith(409);
        expect(db.prepare('SELECT id FROM providers WHERE id = 7').get()).toBeDefined();
        expect(guide.prepare('SELECT * FROM epg_programs').all()).toHaveLength(2);
    } finally { lock.release(); }
    await remove(req, res);
    expect(res.json).toHaveBeenCalledWith({success: true});
    expect(guide.prepare('SELECT source_type FROM epg_programs').all()).toEqual([{source_type: 'custom'}]);
    expect(guide.prepare('SELECT source_type FROM epg_channels').all()).toEqual([{source_type: 'custom'}]);
    expect(guide.prepare('SELECT provider_id FROM epg_archive_programs').all()).toEqual([{provider_id: 8}]);
});

it('rolls back both databases if the main deletion fails', () => {
    db.exec("CREATE TRIGGER refuse BEFORE DELETE ON providers BEGIN SELECT RAISE(ABORT, 'refused'); END");
    try {
        const res = response();
        deleteProvider(req, res);
        expect(res.status).toHaveBeenCalledWith(500);
        expect(guide.prepare('SELECT * FROM epg_archive_programs').all()).toHaveLength(2);
        expect(guide.prepare('SELECT * FROM epg_programs').all()).toHaveLength(2);
        expect(db.prepare('SELECT id FROM providers WHERE id = 7').get()).toBeDefined();
    } finally { db.exec('DROP TRIGGER refuse'); }
});
