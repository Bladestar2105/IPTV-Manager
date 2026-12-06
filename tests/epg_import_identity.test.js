import Database from 'better-sqlite3';
import { Readable } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchSafe } = vi.hoisted(() => ({ fetchSafe: vi.fn() }));
vi.mock('../src/utils/network.js', async original => ({ ...(await original()), fetchSafe }));
vi.mock('../src/database/db.js', () => ({ default: mainDb }));
vi.mock('../src/services/logoResolver.js', () => ({ invalidateEpgLogosCache: vi.fn() }));
const mainDb = new Database(':memory:');
mainDb.exec(`
  CREATE TABLE providers (id INTEGER PRIMARY KEY, last_epg_attempt INTEGER);
  CREATE TABLE provider_channels (id INTEGER PRIMARY KEY, provider_id INTEGER, epg_channel_id TEXT,
    stream_type TEXT DEFAULT 'live', name TEXT, logo TEXT, tv_archive INTEGER, tv_archive_duration INTEGER);
  CREATE TABLE epg_channel_mappings (provider_channel_id INTEGER PRIMARY KEY, epg_channel_id TEXT);
  CREATE TABLE epg_sources (id INTEGER PRIMARY KEY, last_attempt INTEGER, last_update INTEGER, is_updating INTEGER);
`);
const dataDir = mkdtempSync(join(tmpdir(), 'iptv-epg-identity-'));
process.env.DATA_DIR = dataDir;
const { default: epgDb, initEpgDb } = await import('../src/database/epgDb.js');
const { importEpgFromUrl } = await import('../src/services/epgImportService.js');
initEpgDb();
const now = 1800000000;
const date = seconds => new Date(seconds * 1000).toISOString().replace(/[-:T]/g, '').slice(0, 14) + ' +0000';
const xml = channels => `<?xml version="1.0"?><tv>${channels.map(channel => `
  <channel id="${channel.id}"><display-name>${channel.name ?? 'News'}</display-name><icon src="${channel.logo ?? 'new-logo.png'}"/></channel>
  ${(channel.programs ?? [{ title: 'Current', start: now - 60, stop: now + 3600 }]).map(program => `
    <programme channel="${channel.id}" start="${date(program.start)}" stop="${date(program.stop)}"><title>${program.title}</title><desc>Details</desc></programme>`).join('')}
`).join('')}</tv>`;
const importXml = (body, sourceType = 'custom', sourceId = 1) => {
  fetchSafe.mockResolvedValueOnce({ ok: true, body: Readable.from([body]) });
  return importEpgFromUrl('https://epg.invalid/guide.xml', sourceType, sourceId);
};
const importFeed = (channels, sourceType = 'custom', sourceId = 1) => importXml(xml(channels), sourceType, sourceId);
const reference = (id, native = 'native', streamType = 'live') => {
  mainDb.prepare(`INSERT INTO provider_channels
    (id, provider_id, epg_channel_id, stream_type, name, logo, tv_archive, tv_archive_duration)
    VALUES (11, 1, ?, ?, 'News', '', 1, 14)`).run(native, streamType);
  if (id !== null) mainDb.prepare('INSERT INTO epg_channel_mappings VALUES (11, ?)').run(id);
};
const channels = (sourceType = 'custom', sourceId = 1) => epgDb.prepare(`
  SELECT id, name, logo FROM epg_channels WHERE source_type = ? AND source_id = ? ORDER BY id
`).all(sourceType, sourceId);
const programs = (id, sourceType = 'custom', sourceId = 1) => epgDb.prepare(`
  SELECT title FROM epg_programs WHERE channel_id = ? AND source_type = ? AND source_id = ? ORDER BY start
`).all(id, sourceType, sourceId).map(row => row.title);
const snapshot = () => ({
  channels: epgDb.prepare('SELECT * FROM epg_channels ORDER BY source_type, source_id, id').all(),
  programs: epgDb.prepare('SELECT * FROM epg_programs ORDER BY source_type, source_id, channel_id, start').all(),
});

describe('EPG promotion preserves referenced guide identities', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
    mainDb.exec(`DELETE FROM epg_channel_mappings; DELETE FROM provider_channels; DELETE FROM providers; DELETE FROM epg_sources;
      INSERT INTO providers VALUES (1, 0); INSERT INTO epg_sources VALUES (1, 0, 0, 0);`);
    epgDb.exec('DELETE FROM epg_programs; DELETE FROM epg_channels; DELETE FROM epg_import_state;');
  });
  afterAll(() => {
    vi.restoreAllMocks();
    mainDb.close();
    epgDb.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('serves a referenced case-only ID from the incoming canonical channel without prior source metadata', async () => {
    reference('news.de');

    await importFeed([{ id: 'News.de', name: 'Updated News' }]);

    expect(channels()).toEqual([
      { id: 'News.de', name: 'Updated News', logo: 'new-logo.png' },
      { id: 'news.de', name: 'Updated News', logo: 'new-logo.png' },
    ]);
    expect(programs('news.de')).toEqual(['Current']);
    expect(mainDb.prepare('SELECT epg_channel_id FROM epg_channel_mappings').get().epg_channel_id).toBe('news.de');
  });

  it('preserves a native live provider ID even when a different manual ID is selected', async () => {
    reference('manual-choice', 'news.de');

    await importFeed([{ id: 'News.de' }]);

    expect(programs('news.de')).toEqual(['Current']);
    expect(programs('manual-choice')).toEqual([]);
  });

  it('uses the exact former same-source name after an ID rename', async () => {
    reference('old-news');
    await importFeed([{ id: 'old-news', name: 'News HD' }]);

    await importFeed([{ id: 'new-news', name: 'News HD' }]);

    expect(programs('old-news')).toEqual(['Current']);
    expect(channels().map(row => row.id)).toEqual(['new-news', 'old-news']);
  });

  it('keeps only incoming and referenced identities across consecutive rotations and repeated feeds', async () => {
    reference('selected');
    await importFeed([{ id: 'selected' }]);
    await importFeed([{ id: 'rotation-one' }]);
    await importFeed([{ id: 'rotation-two' }]);
    const afterRotation = snapshot();

    await importFeed([{ id: 'rotation-two' }]);
    await importFeed([{ id: 'rotation-two' }]);

    expect(channels().map(row => row.id)).toEqual(['rotation-two', 'selected']);
    expect(programs('selected')).toEqual(['Current']);
    expect(snapshot()).toEqual(afterRotation);
    expect(epgDb.prepare('SELECT COUNT(*) c FROM epg_programs').get().c).toBe(2);
  });

  it('does not preserve unreferenced IDs or native IDs belonging to non-live catalog rows', async () => {
    reference(null, 'unselected', 'movie');
    await importFeed([{ id: 'unselected' }]);

    await importFeed([{ id: 'renamed' }]);

    expect(channels().map(row => row.id)).toEqual(['renamed']);
    expect(programs('unselected')).toEqual([]);
  });

  it('removes generated aliases after their last mapping reference disappears', async () => {
    reference('selected');
    await importFeed([{ id: 'selected' }]);
    await importFeed([{ id: 'renamed' }]);
    expect(programs('selected')).toEqual(['Current']);
    mainDb.exec('DELETE FROM epg_channel_mappings');

    await importFeed([{ id: 'renamed' }]);

    expect(channels().map(row => row.id)).toEqual(['renamed']);
    expect(programs('selected')).toEqual([]);
  });

  it('does not use former names belonging to a different source', async () => {
    reference('selected');
    await importFeed([{ id: 'selected' }], 'custom', 2);
    await importFeed([{ id: 'selected', programs: [] }], 'custom', 2);

    await importFeed([{ id: 'renamed' }]);

    expect(channels().map(row => row.id)).toEqual(['renamed']);
  });

  it('treats duplicate incoming rows with the same exact ID as one identity', async () => {
    reference('news.de');

    await importFeed([{ id: 'News.de' }, { id: 'News.de' }]);

    expect(channels().map(row => row.id)).toEqual(['News.de', 'news.de']);
    expect(programs('news.de')).toEqual(['Current']);
  });

  it.each([
    { name: 'case collision even with a unique old name', incoming: [{ id: 'News.de', name: 'News' }, { id: 'NEWS.DE', name: 'Other' }] },
    { name: 'name collision', incoming: [{ id: 'new-one' }, { id: 'new-two' }] },
    { name: 'case-only name change', incoming: [{ id: 'new-one', name: 'NEWS' }] },
    { name: 'programme-empty case candidate', incoming: [{ id: 'News.de', programs: [] }, { id: 'by-name', name: 'News' }] },
    { name: 'completed-only replacement', incoming: [{ id: 'new-one', programs: [{ title: 'Past', start: now - 7200, stop: now - 3600 }] }] },
  ])('does not guess a replacement for $name', async ({ incoming }) => {
    reference('news.de');
    await importFeed([{ id: 'news.de' }]);

    await importFeed(incoming);

    expect(programs('news.de')).toEqual([]);
    expect(channels().some(row => row.id === 'news.de')).toBe(false);
  });

  it('never replaces an incoming exact ID even if another spelling has programmes', async () => {
    reference('news.de');
    await importFeed([{ id: 'news.de' }]);

    await importFeed([{ id: 'news.de', name: 'Exact', programs: [] }, { id: 'News.de' }]);

    expect(channels().find(row => row.id === 'news.de').name).toBe('Exact');
    expect(programs('news.de')).toEqual([]);
  });

  it('does not generate an alias while another source already serves current programmes for that exact ID', async () => {
    reference('news.de');
    await importFeed([{ id: 'news.de' }], 'custom', 2);

    await importFeed([{ id: 'News.de' }]);

    expect(channels().map(row => row.id)).toEqual(['News.de']);
    expect(programs('news.de', 'custom', 2)).toEqual(['Current']);
  });

  it('allows an alias when another source has only a catalog placeholder for the legacy ID', async () => {
    reference('news.de');
    await importFeed([{ id: 'news.de', programs: [] }], 'custom', 2);

    await importFeed([{ id: 'News.de' }]);

    expect(programs('news.de')).toEqual(['Current']);
  });

  it.each(['custom', 'provider'])('retains completed %s archive while attaching a renamed incoming schedule', async sourceType => {
    reference('selected');
    await importFeed([{ id: 'selected', programs: [
      { title: 'Archive', start: now - 13 * 86400, stop: now - 13 * 86400 + 3600 },
      { title: 'Stale current', start: now - 60, stop: now + 3600 },
    ] }], sourceType);

    await importFeed([{ id: 'renamed' }], sourceType);

    expect(programs('selected', sourceType)).toEqual(['Archive', 'Current']);
    expect(channels(sourceType).map(row => row.id)).toEqual(['renamed', 'selected']);
    expect(channels(sourceType).find(row => row.id === 'selected').logo).toBe('new-logo.png');
  });

  it.each(['empty', 'truncated'])('keeps live identities and archive unchanged after a failed %s feed', async failure => {
    reference('selected');
    await importFeed([{ id: 'selected' }]);
    const before = snapshot();
    const body = failure === 'empty' ? '<?xml version="1.0"?><tv/>' : xml([{ id: 'renamed' }]).replace('</tv>', '');

    await expect(importXml(body)).rejects.toThrow();

    expect(snapshot()).toEqual(before);
  });

  it('rolls back aliases and live replacement together when promotion fails after deleting old rows', async () => {
    reference('selected');
    await importFeed([{ id: 'selected' }]);
    const before = snapshot();
    epgDb.exec(`CREATE TRIGGER reject_identity_promotion BEFORE INSERT ON epg_channels
      WHEN NEW.id = 'selected' AND NEW.logo = 'reject.png'
      BEGIN SELECT RAISE(ABORT, 'fixture promotion failure'); END`);

    try {
      await expect(importFeed([{ id: 'renamed', logo: 'reject.png' }])).rejects.toThrow('fixture promotion failure');

      expect(snapshot()).toEqual(before);
    } finally {
      epgDb.exec('DROP TRIGGER reject_identity_promotion');
    }
  });

  it('keeps a newer promotion intact when a slower renamed feed is superseded', async () => {
    reference('selected');
    await importFeed([{ id: 'selected' }]);
    let release;
    let entered;
    const held = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { entered = resolve; });
    fetchSafe.mockImplementationOnce(async () => {
      entered();
      await held;
      return { ok: true, body: Readable.from([xml([{ id: 'superseded' }])]) };
    });
    const first = importEpgFromUrl('https://epg.invalid/slow.xml', 'custom', 1);
    await started;
    await importFeed([{ id: 'latest' }]);
    const before = snapshot();

    release();
    await expect(first).resolves.toMatchObject({ success: true, superseded: true });

    expect(snapshot()).toEqual(before);
    expect(programs('selected')).toEqual(['Current']);
  });
});
