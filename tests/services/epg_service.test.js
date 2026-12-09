import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Readable } from 'stream';

const { exportPrepare } = vi.hoisted(() => ({ exportPrepare: vi.fn() }));

// Mock the databases before importing the service
vi.mock('../../src/database/epgDb.js', () => ({
    default: {
        prepare: vi.fn()
    }
}));

vi.mock('../../src/database/db.js', () => ({
    default: {
        prepare: vi.fn()
    }
}));

vi.mock('better-sqlite3', () => ({
    default: vi.fn(function MockDatabase(_path, options) {
        return {
            pragma: vi.fn(),
            // The EPG import creates per-source staging tables, so the double
            // needs DDL support as well.
            exec: vi.fn(),
            prepare: options?.readonly ? exportPrepare : vi.fn(() => ({
                run: vi.fn(() => ({ changes: 0 })),
                // Covers both the COUNT probes and the claimed_seq the import
                // asks the database to issue.
                get: vi.fn(() => ({ c: 0, claimed_seq: 1 })),
                all: vi.fn(() => []),
                iterate: vi.fn()
            })),
            transaction: vi.fn((fn) => (...args) => fn(...args)),
            close: vi.fn()
        };
    })
}));

// Mock other dependencies if necessary
vi.mock('../../src/utils/network.js', async importOriginal => ({
  ...(await importOriginal()),
    fetchSafe: vi.fn()
}));

import { getEpgXmlForChannels, getLastEpgUpdate, importEpgFromUrl } from '../../src/services/epgService.js';
import db from '../../src/database/epgDb.js';
import mainDb from '../../src/database/db.js';
import { fetchSafe } from '../../src/utils/network.js';

describe('epgService - getLastEpgUpdate', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('should return the last update time when data exists', () => {
        const mockRow = { last_update: 123456789 };
        const mockGet = vi.fn().mockReturnValue(mockRow);
        db.prepare.mockReturnValue({ get: mockGet });

        const result = getLastEpgUpdate('custom', 1);

        expect(db.prepare).toHaveBeenCalledWith(expect.stringContaining('SELECT MAX(updated_at)'));
        expect(mockGet).toHaveBeenCalledWith('custom', 1);
        expect(result).toBe(123456789);
    });

    it('should return 0 when no data is found (row.last_update is null)', () => {
        // In SQLite, MAX() on an empty set returns NULL
        const mockRow = { last_update: null };
        const mockGet = vi.fn().mockReturnValue(mockRow);
        db.prepare.mockReturnValue({ get: mockGet });

        const result = getLastEpgUpdate('custom', 1);

        expect(result).toBe(0);
    });

    it('should return 0 when row.last_update is 0', () => {
        const mockRow = { last_update: 0 };
        const mockGet = vi.fn().mockReturnValue(mockRow);
        db.prepare.mockReturnValue({ get: mockGet });

        const result = getLastEpgUpdate('custom', 1);

        expect(result).toBe(0);
    });

    it('should return 0 when row is undefined', () => {
        const mockGet = vi.fn().mockReturnValue(undefined);
        db.prepare.mockReturnValue({ get: mockGet });

        const result = getLastEpgUpdate('custom', 1);

        expect(result).toBe(0);
    });

    it('should allow self-signed HTTPS certificates for EPG imports', async () => {
        const stream = Readable.from(['<?xml version="1.0" encoding="UTF-8"?><tv></tv>']);
        fetchSafe.mockResolvedValue({
            ok: true,
            body: stream
        });
        mainDb.prepare.mockImplementation(sql => sql.includes('AS archive_days')
            ? { get: () => ({ archive_days: 14 }) } : { run: vi.fn(), all: () => [] });

        await importEpgFromUrl('https://mock.url/self-signed.xml', 'custom', 3);

        expect(fetchSafe).toHaveBeenCalledWith('https://mock.url/self-signed.xml', {
            allowSelfSigned: true
        });
    });
});

describe('epgService XMLTV client icon mapping', () => {
    beforeEach(() => {
        mainDb.prepare.mockReturnValue({ all: () => [{ source: 'custom:3' }, { source: 'provider:9' }] });
    });
    it('maps and XML-escapes exported logos while retaining the default export behavior', async () => {
        exportPrepare.mockImplementation(sql => sql.includes('FROM epg_channels')
            ? { all: () => [{ id: 'channel', name: 'Name', coverage: 0, source_type: 'custom', source_id: 3, logo: 'https://provider.test/logo.png' }] }
            : { iterate: function* () {} });
        const collect = async mapper => {
            let xml = '';
            for await (const chunk of getEpgXmlForChannels(new Set(['channel']), mapper)) xml += chunk;
            return xml;
        };
        expect(await collect()).toContain('https://provider.test/logo.png');
        const mapper = vi.fn(() => 'https://manager.test/icon?token=opaque&v=1');
        const xml = await collect(mapper);
        expect(mapper).toHaveBeenCalledWith('https://provider.test/logo.png', expect.objectContaining({ id: 'channel' }));
        expect(xml).toContain('https://manager.test/icon?token=opaque&amp;v=1');
        expect(xml).not.toContain('provider.test');
    });

    it('passes the selected duplicate XMLTV row provenance to its icon mapper', async () => {
        const { default: Sqlite } = await vi.importActual('better-sqlite3');
        const sourceDb = new Sqlite(':memory:');
        try {
            sourceDb.exec(`
                CREATE TABLE epg_channels (id TEXT, name TEXT, logo TEXT, source_type TEXT, source_id INTEGER);
                CREATE TABLE epg_programs (channel_id TEXT, source_type TEXT, source_id INTEGER, start INTEGER, stop INTEGER, title TEXT, desc TEXT, lang TEXT, guide_verified INTEGER DEFAULT 0);
                INSERT INTO epg_channels VALUES ('duplicate', 'Custom', 'icons/custom.png', 'custom', 3);
                INSERT INTO epg_channels VALUES ('duplicate', 'Provider', 'icons/provider.png', 'provider', 9);
            `);
            exportPrepare.mockImplementation(sql => sourceDb.prepare(sql));
            const selected = [];
            for await (const chunk of getEpgXmlForChannels(new Set(['duplicate']), (logo, row) => {
                selected.push({ logo, type: row.source_type, sourceId: row.source_id });
                return logo;
            })) expect(chunk).toContain('<channel id="duplicate">');
            expect(selected).toHaveLength(1);
            expect(selected[0]).toEqual({ logo: 'icons/custom.png', type: 'custom', sourceId: 3 });
        } finally { sourceDb.close(); }
    });

});
