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

import { getEpgXmlForChannels, getEpgProgramsPage, getEpgProgramsForChannels, getLastEpgUpdate, getProgramsScheduleForChannels, importEpgFromUrl } from '../../src/services/epgService.js';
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

    it('should return scoped schedule JSON only for requested EPG channels', () => {
        const mockGet = vi.fn()
            .mockReturnValueOnce({ json_data: '{"ch1":[{"title":"Now","start":10,"stop":20}],"ch2":[{"title":"Next","start":20,"stop":30}]}' });
        const mockPrepare = vi.fn().mockReturnValue({ get: mockGet });
        db.prepare.mockImplementation(mockPrepare);

        const result = getProgramsScheduleForChannels(10, 30, ['ch1', 'ch2']);

        expect(mockPrepare).toHaveBeenCalledWith(expect.stringContaining('WHERE channel_id IN (?,?) AND stop >= ? AND start <= ?'));
        expect(mockGet).toHaveBeenCalledWith('ch1', 'ch2', 10, 30);
        expect(JSON.parse(result.json_data)).toEqual({
            ch1: [{ title: 'Now', start: 10, stop: 20 }],
            ch2: [{ title: 'Next', start: 20, stop: 30 }]
        });
    });

    it('should return an empty schedule without querying EPG when no channel IDs are supplied', () => {
        const result = getProgramsScheduleForChannels(10, 30, []);

        expect(result).toEqual({ json_data: '{}' });
        expect(db.prepare).not.toHaveBeenCalled();
    });

    it('should group batch Xtream EPG programs by EPG channel ID', () => {
        const rows = [
            { channel_id: 'ch1', start: 10, stop: 20, title: 'A' },
            { channel_id: 'ch2', start: 30, stop: 40, title: 'B' },
            { channel_id: 'ch1', start: 50, stop: 60, title: 'C' }
        ];
        const mockIterate = vi.fn().mockReturnValue(rows);
        const mockPrepare = vi.fn().mockReturnValue({ iterate: mockIterate });
        db.prepare.mockImplementation(mockPrepare);

        const result = getEpgProgramsForChannels(new Set(['ch1', 'ch2']), 1, 100, 10);

        expect(mockPrepare).toHaveBeenCalledWith(expect.stringContaining('WHERE channel_id IN (?,?) AND stop > ? AND start < ?'));
        expect(mockIterate).toHaveBeenCalledWith('ch1', 'ch2', 1, 100);
        expect(result.get('ch1')).toEqual([rows[0], rows[2]]);
        expect(result.get('ch2')).toEqual([rows[1]]);
    });

    it('should cap batch Xtream EPG programs per channel', () => {
        const rows = [
            { channel_id: 'ch1', start: 10, stop: 20, title: 'A' },
            { channel_id: 'ch1', start: 20, stop: 30, title: 'B' }
        ];
        db.prepare.mockReturnValue({ iterate: vi.fn().mockReturnValue(rows) });

        const result = getEpgProgramsForChannels(['ch1'], 1, 100, 1);

        expect(result.get('ch1')).toEqual([rows[0]]);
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

describe('epgService - paged batch response', () => {
    it('reads a stable bounded page and releases the statement before returning', () => {
        const rows = [{ channel_id: 'news', start: 10, stop: 20, title: 'News' }];
        const all = vi.fn().mockReturnValue(rows);
        db.prepare.mockReturnValue({ all });
        expect(getEpgProgramsPage('news', 1, 100, 128, 256)).toEqual(rows);
        expect(all).toHaveBeenCalledWith('news', 1, 100, 128, 256);
        expect(db.prepare).toHaveBeenCalledWith(expect.stringContaining('ORDER BY start ASC, rowid ASC'));
    });
});


describe('epgService XMLTV client icon mapping', () => {
    it('maps and XML-escapes exported logos while retaining the default export behavior', async () => {
        exportPrepare.mockImplementation(sql => sql.includes('FROM epg_channels')
            ? { all: () => [{ id: 'channel', name: 'Name', logo: 'https://provider.test/logo.png' }] }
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
                CREATE TABLE epg_programs (channel_id TEXT, start INTEGER, stop INTEGER, title TEXT, desc TEXT);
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
            expect(selected[0]).toEqual(selected[0].type === 'custom'
                ? { logo: 'icons/custom.png', type: 'custom', sourceId: 3 }
                : { logo: 'icons/provider.png', type: 'provider', sourceId: 9 });
        } finally { sourceDb.close(); }
    });

});
