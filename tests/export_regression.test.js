import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';

describe('Export/Import Regression Tests', () => {
    const TEST_EXPORT_PASSWORD = 'exportpassword123';
    const TEST_PROVIDER_PASSWORD = 'providerpassword456';
    const TEST_PROVIDER_PLAINTEXT = 'plaintextpassword';
    const previousDataDir = process.env.DATA_DIR;
    let db;
    let openDbConnection;
    let systemController;
    let encrypt;
    let decrypt;
    let decryptWithPassword;
    let encryptWithPassword;
    let testDataDir;
    let tempFilePath;

    beforeAll(async () => {
        testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iptv-export-regression-'));
        tempFilePath = path.join(testDataDir, 'export.bin');
        process.env.DATA_DIR = testDataDir;
        vi.resetModules();

        const dbModule = await import('../src/database/db.js');
        db = dbModule.default;
        openDbConnection = dbModule.openDbConnection;
        systemController = await import('../src/controllers/systemController.js');
        const cryptoModule = await import('../src/utils/crypto.js');
        encrypt = cryptoModule.encrypt;
        decrypt = cryptoModule.decrypt;
        decryptWithPassword = cryptoModule.decryptWithPassword;
        encryptWithPassword = cryptoModule.encryptWithPassword;

        const { initDb } = dbModule;
        initDb(true);
        // Clean up previous runs
        db.prepare('PRAGMA foreign_keys = OFF').run();
        db.prepare('DELETE FROM user_channels').run();
        db.prepare('DELETE FROM user_categories').run();
        db.prepare('DELETE FROM provider_channels').run();
        db.prepare('DELETE FROM providers').run();
        db.prepare('DELETE FROM users').run();
        db.prepare('PRAGMA foreign_keys = ON').run();

        if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath);
    });

    afterAll(() => {
        if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath);
        db?.close();
        if (testDataDir) fs.rmSync(testDataDir, { recursive: true, force: true });
        if (previousDataDir === undefined) {
            delete process.env.DATA_DIR;
        } else {
            process.env.DATA_DIR = previousDataDir;
        }
    });

    it('removes the temporary import file when an administrator omits the password', async () => {
        fs.writeFileSync(tempFilePath, '{}');
        const res = { status: vi.fn().mockReturnThis(), json: vi.fn() };

        await systemController.importData({
            user: { is_admin: true }, body: {}, file: { path: tempFilePath }
        }, res);

        expect(res.status).toHaveBeenCalledWith(400);
        expect(fs.existsSync(tempFilePath)).toBe(false);
    });

    it('restores ownerless providers and their channels even with no users, without converting unknown owners', async () => {
        expect(db.prepare('SELECT id FROM users').all()).toEqual([]);
        const provider = db.prepare(`
            INSERT INTO providers (name, url, username, password)
            VALUES ('Unassigned', 'http://example.com', 'provider', ?)
        `).run(encrypt(TEST_PROVIDER_PASSWORD)).lastInsertRowid;
        db.prepare("INSERT INTO provider_channels (provider_id, remote_stream_id, name) VALUES (?, 1, 'News')").run(provider);
        const user = { is_admin: true };
        const body = { password: TEST_EXPORT_PASSWORD };
        const res = { setHeader: vi.fn(), send: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() };
        systemController.exportData({ user, body, query: {} }, res);
        const data = JSON.parse(zlib.gunzipSync(decryptWithPassword(res.send.mock.calls[0][0], body.password)));
        expect(data.providers).toMatchObject([{ user_id: null, password: TEST_PROVIDER_PASSWORD }]);
        data.providers.push({ ...data.providers[0], id: 99, user_id: 999 });
        fs.writeFileSync(tempFilePath, encryptWithPassword(zlib.gzipSync(JSON.stringify(data)), body.password));
        db.prepare('DELETE FROM provider_channels').run();
        db.prepare('DELETE FROM providers').run();
        await systemController.importData({ user, body, file: { path: tempFilePath } }, res);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
        const restored = db.prepare('SELECT * FROM providers').all();
        expect(restored).toMatchObject([{ user_id: null }]);
        expect(decrypt(restored[0].password)).toBe(TEST_PROVIDER_PASSWORD);
        expect(db.prepare('SELECT provider_id, name FROM provider_channels').all())
            .toEqual([{ provider_id: restored[0].id, name: 'News' }]);
        db.prepare('DELETE FROM provider_channels').run();
        db.prepare('DELETE FROM providers').run();
    });

    it('exports one snapshot while another worker commits catalog changes', () => {
        const userId = db.prepare("INSERT INTO users (username, password) VALUES ('snapshot_before', 'pass')").run().lastInsertRowid;
        const categoryId = db.prepare("INSERT INTO user_categories (user_id, name) VALUES (?, 'Before')").run(userId).lastInsertRowid;
        const otherWorker = openDbConnection();
        otherWorker.pragma('busy_timeout = 0');
        const update = otherWorker.transaction(() => {
            otherWorker.prepare("UPDATE users SET username = 'snapshot_after' WHERE id = ?").run(userId);
            otherWorker.prepare("UPDATE user_categories SET name = 'After' WHERE id = ?").run(categoryId);
        });
        const prepare = db.prepare.bind(db);
        const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(sql => {
            if (sql.startsWith('SELECT * FROM providers')) update();
            return prepare(sql);
        });
        const res = { status: vi.fn().mockReturnThis(), json: vi.fn(), setHeader: vi.fn(), send: vi.fn() };

        try {
            systemController.exportData({ user: { is_admin: true }, body: { user_id: userId, password: TEST_EXPORT_PASSWORD }, query: {} }, res);
        } finally {
            prepareSpy.mockRestore();
            otherWorker.close();
        }

        expect(res.send).toHaveBeenCalledOnce();
        const snapshot = JSON.parse(zlib.gunzipSync(decryptWithPassword(res.send.mock.calls[0][0], TEST_EXPORT_PASSWORD)));
        expect(snapshot.users[0].username).toBe('snapshot_before');
        expect(snapshot.categories[0].name).toBe('Before');
        expect(db.prepare('SELECT name FROM user_categories WHERE id = ?').get(categoryId).name).toBe('After');
    });

    it('should export and import correctly (standard workflow)', async () => {
        // 1. Create User
        const userRes = db.prepare(`
            INSERT INTO users (username, password, provider_access, max_connections, expiry_date, allowed_countries, notes)
            VALUES (?, ?, 1, 2, 1, ?, ?)
        `).run('testuser_std', 'userpass', '["DE"]', 'Preserve account restrictions');
        const userId = userRes.lastInsertRowid;

        // 2. Create Provider with Encrypted Password
        const encryptedPass = encrypt(TEST_PROVIDER_PASSWORD);
        const providerId = db.prepare(`
            INSERT INTO providers (name, url, username, password, user_id, timeshift_timezone, use_mapped_epg_icon)
            VALUES (?, ?, ?, ?, ?, ?, 1)
        `).run('TestProvider', 'http://example.com', 'user', encryptedPass, userId, 'Europe/Berlin').lastInsertRowid;
        const channelId = db.prepare(`
            INSERT INTO provider_channels (provider_id, remote_stream_id, name, epg_channel_id)
            VALUES (?, 1, 'Guide channel', 'provider.default')
        `).run(providerId).lastInsertRowid;
        db.prepare('INSERT INTO epg_channel_mappings (provider_channel_id, epg_channel_id) VALUES (?, ?)')
            .run(channelId, 'Manual.MixedCase');

        // 3. Export Data
        const reqExport = {
            user: { is_admin: true },
            body: { password: TEST_EXPORT_PASSWORD, user_id: 'all' },
            query: {}
        };

        let exportedBuffer = null;
        const resExport = {
            setHeader: vi.fn(),
            status: vi.fn().mockReturnThis(),
            json: vi.fn((data) => console.log("Export JSON error:", data)),
            send: vi.fn((buffer) => { exportedBuffer = buffer; })
        };

        systemController.exportData(reqExport, resExport);

        expect(exportedBuffer).not.toBeNull();
        fs.writeFileSync(tempFilePath, exportedBuffer);
        const exportedFormat = JSON.parse(zlib.gunzipSync(decryptWithPassword(exportedBuffer, TEST_EXPORT_PASSWORD)).toString('utf8'));
        expect(exportedFormat.version).toBe(2);
        expect(exportedFormat.assignment_provenance_version).toBe(1);
        expect(exportedFormat.epg_channel_mappings).toEqual([{ provider_channel_id: channelId, epg_channel_id: 'Manual.MixedCase' }]);

        // 4. Import Data (Clear DB first)
        db.prepare('PRAGMA foreign_keys = OFF').run();
        db.prepare('DELETE FROM user_channels').run();
        db.prepare('DELETE FROM user_categories').run();
        db.prepare('DELETE FROM epg_channel_mappings').run();
        db.prepare('DELETE FROM provider_channels').run();
        db.prepare('DELETE FROM providers').run();
        db.prepare('DELETE FROM users').run();
        db.prepare('PRAGMA foreign_keys = ON').run();

        const reqImport = {
            user: { is_admin: true },
            body: { password: TEST_EXPORT_PASSWORD },
            file: { path: tempFilePath }
        };

        const resImport = {
            status: vi.fn().mockReturnThis(),
            json: vi.fn()
        };

        await systemController.importData(reqImport, resImport);
        expect(resImport.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));

        // 5. Verify Provider Password
        const importedUser = db.prepare('SELECT * FROM users WHERE username = ?').get('testuser_std');
        const importedProvider = db.prepare('SELECT * FROM providers WHERE user_id = ?').get(importedUser.id);

        expect(importedUser.provider_access).toBe(1);
        expect(importedUser).toMatchObject({
            max_connections: 2,
            expiry_date: 1,
            allowed_countries: '["DE"]',
            notes: 'Preserve account restrictions',
        });
        const decryptedImportedPass = decrypt(importedProvider.password);
        expect(decryptedImportedPass).toBe(TEST_PROVIDER_PASSWORD);
        expect(importedProvider.timeshift_timezone).toBe('Europe/Berlin');
        expect(importedProvider.use_mapped_epg_icon).toBe(1);
        const restoredChannel = db.prepare('SELECT id, epg_channel_id FROM provider_channels WHERE provider_id = ?').get(importedProvider.id);
        expect(restoredChannel.id).not.toBe(channelId);
        expect(restoredChannel.epg_channel_id).toBe('provider.default');
        expect(db.prepare('SELECT epg_channel_id FROM epg_channel_mappings WHERE provider_channel_id = ?').get(restoredChannel.id))
            .toEqual({ epg_channel_id: 'Manual.MixedCase' });
        db.prepare('DELETE FROM epg_channel_mappings WHERE provider_channel_id = ?').run(restoredChannel.id);
    });

    it('should fallback to plaintext export if decryption fails (plaintext password in DB)', () => {
        // Clear DB
        db.prepare('PRAGMA foreign_keys = OFF').run();
        db.prepare('DELETE FROM user_channels').run();
        db.prepare('DELETE FROM user_categories').run();
        db.prepare('DELETE FROM provider_channels').run();
        db.prepare('DELETE FROM providers').run();
        db.prepare('DELETE FROM users').run();
        db.prepare('PRAGMA foreign_keys = ON').run();

        // 1. Create User
        const userRes = db.prepare('INSERT INTO users (username, password) VALUES (?, ?)').run('testuser_plain', 'userpass');
        const userId = userRes.lastInsertRowid;

        // 2. Create Provider with Plaintext Password
        db.prepare(`
            INSERT INTO providers (name, url, username, password, user_id)
            VALUES (?, ?, ?, ?, ?)
        `).run('TestPlain', 'http://example.com', 'user', TEST_PROVIDER_PLAINTEXT, userId);

        // 3. Export Data
        const reqExport = {
            user: { is_admin: true },
            body: { password: TEST_EXPORT_PASSWORD, user_id: 'all' },
            query: {}
        };

        let exportedBuffer = null;
        const resExport = {
            setHeader: vi.fn(),
            status: vi.fn().mockReturnThis(),
            json: vi.fn((data) => console.log("Export JSON error:", data)),
            send: vi.fn((buffer) => { exportedBuffer = buffer; })
        };

        systemController.exportData(reqExport, resExport);

        expect(exportedBuffer).not.toBeNull();

        // 4. Verify Export Content manually
        const compressed = decryptWithPassword(exportedBuffer, TEST_EXPORT_PASSWORD);
        const jsonStr = zlib.gunzipSync(compressed).toString('utf8');
        const exportData = JSON.parse(jsonStr);

        const exportedProvider = exportData.providers.find(p => p.username === 'user');
        expect(exportedProvider).toBeDefined();

        // Should contain plaintext because decrypt(plaintext) returns null, so it falls back to original
        expect(exportedProvider.password).toBe(TEST_PROVIDER_PLAINTEXT);
    });

    it.each([false, true])('normalizes imported grants against the rebuilt ownership relationships (ownerless shared provider %s)', async (ownerless) => {
        db.prepare('PRAGMA foreign_keys = OFF').run();
        for (const table of ['user_channels', 'category_mappings', 'sync_configs', 'provider_channels', 'providers', 'user_categories', 'users']) {
            db.prepare(`DELETE FROM ${table}`).run();
        }
        db.prepare('PRAGMA foreign_keys = ON').run();

        const ownerId = db.prepare("INSERT INTO users (username, password) VALUES ('import_owner', 'pass')").run().lastInsertRowid;
        const targetId = db.prepare("INSERT INTO users (username, password) VALUES ('import_target', 'pass')").run().lastInsertRowid;
        const providerId = db.prepare(`
            INSERT INTO providers (name, url, username, password, user_id)
            VALUES ('Shared Provider', 'http://shared.example', 'u', ?, ?)
        `).run(encrypt('provider-pass'), ownerless ? null : ownerId).lastInsertRowid;
        const sameOwnerProviderId = db.prepare(`
            INSERT INTO providers (name, url, username, password, user_id)
            VALUES ('Owner Provider', 'http://owner.example', 'u', ?, ?)
        `).run(encrypt('provider-pass'), ownerId).lastInsertRowid;
        const channelA = db.prepare(`
            INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type)
            VALUES (?, 101, 'Series A', 'series')
        `).run(providerId).lastInsertRowid;
        const channelB = db.prepare(`
            INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type)
            VALUES (?, 102, 'Series B', 'series')
        `).run(providerId).lastInsertRowid;
        const sameCategory = db.prepare("INSERT INTO user_categories (user_id, name, type) VALUES (?, 'Same owner', 'series')").run(ownerId).lastInsertRowid;
        const grantedCategory = db.prepare("INSERT INTO user_categories (user_id, name, type) VALUES (?, 'Cross granted', 'series')").run(targetId).lastInsertRowid;
        const ungrantedCategory = db.prepare("INSERT INTO user_categories (user_id, name, type) VALUES (?, 'Cross ungranted', 'series')").run(targetId).lastInsertRowid;

        const ownChannel = db.prepare(`
            INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type)
            VALUES (?, 103, 'Series C', 'series')
        `).run(sameOwnerProviderId).lastInsertRowid;
        db.prepare('INSERT INTO user_channels (user_category_id, provider_channel_id, granted_by_admin) VALUES (?, ?, 1)').run(sameCategory, ownChannel);
        db.prepare('INSERT INTO user_channels (user_category_id, provider_channel_id, granted_by_admin) VALUES (?, ?, 1)').run(grantedCategory, channelA);
        db.prepare('INSERT INTO user_channels (user_category_id, provider_channel_id, granted_by_admin) VALUES (?, ?, 0)').run(ungrantedCategory, channelB);
        db.prepare("INSERT INTO sync_configs (provider_id, user_id, enabled, granted_by_admin) VALUES (?, ?, 1, 1)").run(providerId, targetId);
        db.prepare("INSERT INTO sync_configs (provider_id, user_id, enabled, granted_by_admin) VALUES (?, ?, 1, 1)").run(sameOwnerProviderId, ownerId);

        if (ownerless) {
            const send = vi.fn();
            systemController.exportData(
                { user: { is_admin: true }, body: { password: TEST_EXPORT_PASSWORD, user_id: targetId }, query: {} },
                { setHeader: vi.fn(), send }
            );
            const scoped = JSON.parse(zlib.gunzipSync(decryptWithPassword(send.mock.calls[0][0], TEST_EXPORT_PASSWORD)));
            expect(scoped.providers).toEqual([]);
        }

        let exportedBuffer;
        systemController.exportData(
            { user: { is_admin: true }, body: { password: TEST_EXPORT_PASSWORD, user_id: 'all' }, query: {} },
            { setHeader: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn(), send: vi.fn(buffer => { exportedBuffer = buffer; }) }
        );

        const exportedData = JSON.parse(zlib.gunzipSync(decryptWithPassword(exportedBuffer, TEST_EXPORT_PASSWORD)).toString('utf8'));
        exportedData.channels.push({
            id: 999999,
            type: 'user_assignment',
            user_category_id: grantedCategory,
            provider_channel_id: 999999,
            granted_by_admin: 1,
            is_hidden: 0,
        });
        exportedBuffer = encryptWithPassword(zlib.gzipSync(JSON.stringify(exportedData)), TEST_EXPORT_PASSWORD);
        fs.writeFileSync(tempFilePath, exportedBuffer);

        db.prepare('PRAGMA foreign_keys = OFF').run();
        for (const table of ['user_channels', 'category_mappings', 'sync_configs', 'provider_channels', 'providers', 'user_categories', 'users']) {
            db.prepare(`DELETE FROM ${table}`).run();
        }
        db.prepare('PRAGMA foreign_keys = ON').run();

        const failClosedImport = { status: vi.fn().mockReturnThis(), json: vi.fn() };
        await systemController.importData(
            { user: { is_admin: true }, body: { password: TEST_EXPORT_PASSWORD }, file: { path: tempFilePath } },
            failClosedImport
        );
        expect(failClosedImport.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
        expect(db.prepare(`
          SELECT uc.granted_by_admin, uc.authorization_revoked
          FROM user_channels uc
          JOIN user_categories cat ON cat.id = uc.user_category_id
          WHERE cat.name = 'Cross granted'
        `).get()).toEqual({ granted_by_admin: 0, authorization_revoked: 1 });
        expect(db.prepare(`
          SELECT sc.enabled, sc.granted_by_admin
          FROM sync_configs sc
          JOIN providers p ON p.id = sc.provider_id
          WHERE p.name = 'Shared Provider'
        `).get()).toEqual({ enabled: 0, granted_by_admin: 0 });

        db.prepare('PRAGMA foreign_keys = OFF').run();
        for (const table of ['user_channels', 'category_mappings', 'sync_configs', 'provider_channels', 'providers', 'user_categories', 'users']) {
            db.prepare(`DELETE FROM ${table}`).run();
        }
        db.prepare('PRAGMA foreign_keys = ON').run();
        fs.writeFileSync(tempFilePath, exportedBuffer);

        const resImport = { status: vi.fn().mockReturnThis(), json: vi.fn() };
        await systemController.importData(
            {
              user: { is_admin: true },
              body: { password: TEST_EXPORT_PASSWORD, allow_cross_owner: 'true' },
              file: { path: tempFilePath }
            },
            resImport
        );

        expect(resImport.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
        const assignments = db.prepare(`
            SELECT cat.name, uc.is_hidden, uc.granted_by_admin, uc.authorization_revoked
            FROM user_channels uc
            JOIN user_categories cat ON cat.id = uc.user_category_id
            ORDER BY cat.name
        `).all();
        expect(assignments).toEqual([
            { name: 'Cross granted', is_hidden: 0, granted_by_admin: 1, authorization_revoked: 0 },
            { name: 'Cross ungranted', is_hidden: 0, granted_by_admin: 0, authorization_revoked: 1 },
            { name: 'Same owner', is_hidden: 0, granted_by_admin: 0, authorization_revoked: 0 },
        ]);

        const configs = db.prepare(`
            SELECT p.name, sc.enabled, sc.granted_by_admin
            FROM sync_configs sc JOIN providers p ON p.id = sc.provider_id
            ORDER BY p.name
        `).all();
        expect(configs).toEqual([
            { name: 'Owner Provider', enabled: 1, granted_by_admin: 0 },
            { name: 'Shared Provider', enabled: 1, granted_by_admin: 1 },
        ]);
    });

    it('preserves validated modern mapping provenance after ID remapping', async () => {
        db.prepare('PRAGMA foreign_keys = OFF').run();
        for (const table of ['user_channels', 'category_mappings', 'sync_configs', 'provider_channels', 'providers', 'user_categories', 'users']) {
            db.prepare(`DELETE FROM ${table}`).run();
        }
        db.prepare('PRAGMA foreign_keys = ON').run();

        const userId = db.prepare("INSERT INTO users (username, password) VALUES ('mapped_import', 'pass')").run().lastInsertRowid;
        const providerId = db.prepare(`
            INSERT INTO providers (name, url, username, password, user_id)
            VALUES ('Mapped Provider', 'http://mapped.example', 'u', ?, ?)
        `).run(encrypt('provider-pass'), userId).lastInsertRowid;
        const channelId = db.prepare(`
            INSERT INTO provider_channels (provider_id, remote_stream_id, name, original_category_id, stream_type)
            VALUES (?, 701, 'Mapped Series', 77, 'series')
        `).run(providerId).lastInsertRowid;
        const categoryId = db.prepare("INSERT INTO user_categories (user_id, name, type) VALUES (?, 'Mapped', 'series')").run(userId).lastInsertRowid;
        const mappingId = db.prepare(`
            INSERT INTO category_mappings
              (provider_id, user_id, provider_category_id, provider_category_name, user_category_id, category_type)
            VALUES (?, ?, 77, 'Mapped', ?, 'series')
        `).run(providerId, userId, categoryId).lastInsertRowid;
        db.prepare(`
            INSERT INTO user_channels (user_category_id, provider_channel_id, assignment_origin, mapping_id)
            VALUES (?, ?, 'mapping', ?)
        `).run(categoryId, channelId, mappingId);

        let exportedBuffer;
        systemController.exportData(
            { user: { is_admin: true }, body: { password: TEST_EXPORT_PASSWORD, user_id: 'all' }, query: {} },
            { setHeader: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn(), send: vi.fn(buffer => { exportedBuffer = buffer; }) }
        );
        const exportedData = JSON.parse(zlib.gunzipSync(decryptWithPassword(exportedBuffer, TEST_EXPORT_PASSWORD)).toString('utf8'));
        const sourceMappingId = exportedData.mappings.find(mapping => mapping.id === Number(mappingId)).id;
        fs.writeFileSync(tempFilePath, encryptWithPassword(zlib.gzipSync(JSON.stringify(exportedData)), TEST_EXPORT_PASSWORD));

        db.prepare('PRAGMA foreign_keys = OFF').run();
        for (const table of ['user_channels', 'category_mappings', 'sync_configs', 'provider_channels', 'providers', 'user_categories', 'users']) {
            db.prepare(`DELETE FROM ${table}`).run();
        }
        db.prepare('PRAGMA foreign_keys = ON').run();
        const resImport = { status: vi.fn().mockReturnThis(), json: vi.fn() };
        await systemController.importData(
            { user: { is_admin: true }, body: { password: TEST_EXPORT_PASSWORD }, file: { path: tempFilePath } },
            resImport
        );

        const restored = db.prepare('SELECT assignment_origin, mapping_id FROM user_channels').get();
        expect(restored.assignment_origin).toBe('mapping');
        expect(Number(restored.mapping_id)).not.toBe(Number(sourceMappingId));
        expect(db.prepare('SELECT provider_category_id FROM category_mappings WHERE id = ?').get(restored.mapping_id))
            .toEqual({ provider_category_id: 77 });
    });

    it('uses existing defaults when an older backup omits user restrictions', async () => {
        const data = { version: 1, users: [{ id: 1, username: 'legacy_defaults', password: 'pass' }] };
        fs.writeFileSync(tempFilePath, encryptWithPassword(zlib.gzipSync(JSON.stringify(data)), TEST_EXPORT_PASSWORD));
        const response = { status: vi.fn().mockReturnThis(), json: vi.fn() };

        await systemController.importData(
            { user: { is_admin: true }, body: { password: TEST_EXPORT_PASSWORD }, file: { path: tempFilePath } },
            response
        );

        expect(response.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
        expect(db.prepare('SELECT max_connections, expiry_date, allowed_countries, notes FROM users WHERE username = ?').get('legacy_defaults'))
            .toEqual({ max_connections: 0, expiry_date: null, allowed_countries: null, notes: null });
    });

    it('exports only the selected providers’ EPG mappings and targets imported channels on replay', async () => {
        const addUser = db.prepare('INSERT INTO users (username, password) VALUES (?, ?)');
        const selected = addUser.run('epg_export_selected', 'pass').lastInsertRowid;
        const other = addUser.run('epg_export_other', 'pass').lastInsertRowid;
        const addProvider = db.prepare(`
            INSERT INTO providers (name, url, username, password, user_id) VALUES (?, 'http://example.com', 'u', ?, ?)
        `);
        const addChannel = db.prepare('INSERT INTO provider_channels (provider_id, remote_stream_id, name) VALUES (?, 1, ?)');
        const mapChannel = db.prepare('INSERT INTO epg_channel_mappings (provider_channel_id, epg_channel_id) VALUES (?, ?)');
        const selectedChannel = addChannel.run(addProvider.run('EPG scoped', encrypt('pass'), selected).lastInsertRowid, 'Scoped').lastInsertRowid;
        const otherChannel = addChannel.run(addProvider.run('EPG unrelated', encrypt('pass'), other).lastInsertRowid, 'Unrelated').lastInsertRowid;
        mapChannel.run(selectedChannel, 'Selected.Guide');
        mapChannel.run(otherChannel, 'Other.Guide');
        const res = { status: vi.fn().mockReturnThis(), json: vi.fn(), setHeader: vi.fn(), send: vi.fn() };
        systemController.exportData({ user: { is_admin: true }, body: { user_id: selected, password: TEST_EXPORT_PASSWORD }, query: {} }, res);

        const archive = JSON.parse(zlib.gunzipSync(decryptWithPassword(res.send.mock.calls[0][0], TEST_EXPORT_PASSWORD)));
        expect(archive.epg_channel_mappings).toEqual([{ provider_channel_id: selectedChannel, epg_channel_id: 'Selected.Guide' }]);
        archive.epg_channel_mappings.push({ provider_channel_id: otherChannel, epg_channel_id: 'Unresolved.Reference' });
        const buffer = encryptWithPassword(zlib.gzipSync(JSON.stringify(archive)), TEST_EXPORT_PASSWORD);
        db.prepare('UPDATE epg_channel_mappings SET epg_channel_id = ? WHERE provider_channel_id = ?')
            .run('Destination.Updated', selectedChannel);

        try {
            for (let attempt = 0; attempt < 2; attempt++) {
                fs.writeFileSync(tempFilePath, buffer);
                const imported = { status: vi.fn().mockReturnThis(), json: vi.fn() };
                await systemController.importData({
                    user: { is_admin: true }, body: { password: TEST_EXPORT_PASSWORD }, file: { path: tempFilePath }
                }, imported);
                expect(imported.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
            }
            expect(db.prepare(`
                SELECT m.provider_channel_id, m.epg_channel_id FROM epg_channel_mappings m
                JOIN provider_channels pc ON pc.id = m.provider_channel_id WHERE pc.name = 'Scoped'
                ORDER BY m.provider_channel_id
            `).all()).toEqual([
                { provider_channel_id: selectedChannel, epg_channel_id: 'Destination.Updated' },
                { provider_channel_id: expect.any(Number), epg_channel_id: 'Selected.Guide' },
                { provider_channel_id: expect.any(Number), epg_channel_id: 'Selected.Guide' }
            ]);
            expect(db.prepare('SELECT epg_channel_id FROM epg_channel_mappings WHERE provider_channel_id = ?').get(otherChannel))
                .toEqual({ epg_channel_id: 'Other.Guide' });
        } finally {
            db.prepare(`DELETE FROM epg_channel_mappings WHERE provider_channel_id IN (
                SELECT id FROM provider_channels WHERE name IN ('Scoped', 'Unrelated')
            )`).run();
        }
    });

    it('merges duplicate assignments during system import and reports unique counts', async () => {
        db.prepare('PRAGMA foreign_keys = OFF').run();
        for (const table of ['user_channels', 'category_mappings', 'sync_configs', 'provider_channels', 'providers', 'user_categories', 'users']) {
            db.prepare(`DELETE FROM ${table}`).run();
        }
        db.prepare('PRAGMA foreign_keys = ON').run();

        const userId = db.prepare("INSERT INTO users (username, password) VALUES ('duplicate_import', 'pass')").run().lastInsertRowid;
        const providerId = db.prepare(`
            INSERT INTO providers (name, url, username, password, user_id)
            VALUES ('Duplicate Provider', 'http://duplicate.example', 'u', ?, ?)
        `).run(encrypt('provider-pass'), userId).lastInsertRowid;
        const channelId = db.prepare(`
            INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type)
            VALUES (?, 501, 'Duplicate Channel', 'series')
        `).run(providerId).lastInsertRowid;
        const categoryId = db.prepare("INSERT INTO user_categories (user_id, name, type) VALUES (?, 'Duplicate', 'series')").run(userId).lastInsertRowid;
        db.prepare(`
            INSERT INTO user_channels
              (user_category_id, provider_channel_id, sort_order, assignment_origin, custom_name, is_hidden)
            VALUES (?, ?, 4, 'legacy', '', 0)
        `).run(categoryId, channelId);

        let exportedBuffer;
        systemController.exportData(
            { user: { is_admin: true }, body: { password: TEST_EXPORT_PASSWORD, user_id: 'all' }, query: {} },
            { setHeader: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn(), send: vi.fn(buffer => { exportedBuffer = buffer; }) }
        );
        const exportedData = JSON.parse(zlib.gunzipSync(decryptWithPassword(exportedBuffer, TEST_EXPORT_PASSWORD)).toString('utf8'));
        const sourceAssignment = exportedData.channels.find(channel => channel.type === 'user_assignment');
        exportedData.channels.push({
            ...sourceAssignment,
            id: 9999,
            assignment_origin: 'mapping',
            mapping_id: 123456,
            sort_order: 0,
            custom_name: 'Imported name',
            is_hidden: 1,
        });
        fs.writeFileSync(tempFilePath, encryptWithPassword(zlib.gzipSync(JSON.stringify(exportedData)), TEST_EXPORT_PASSWORD));

        db.prepare('PRAGMA foreign_keys = OFF').run();
        for (const table of ['user_channels', 'category_mappings', 'sync_configs', 'provider_channels', 'providers', 'user_categories', 'users']) {
            db.prepare(`DELETE FROM ${table}`).run();
        }
        db.prepare('PRAGMA foreign_keys = ON').run();

        const resImport = { status: vi.fn().mockReturnThis(), json: vi.fn() };
        await systemController.importData(
            { user: { is_admin: true }, body: { password: TEST_EXPORT_PASSWORD }, file: { path: tempFilePath } },
            resImport
        );

        expect(resImport.json).toHaveBeenCalledWith({
            success: true,
            stats: expect.objectContaining({ channels: 1, channels_merged: 1, channels_skipped: 0 })
        });
        expect(db.prepare(`
            SELECT assignment_origin, mapping_id, sort_order, custom_name, is_hidden
            FROM user_channels
        `).get()).toEqual({
            assignment_origin: 'legacy', mapping_id: null, sort_order: 0,
            custom_name: 'Imported name', is_hidden: 1
        });
    });
});
