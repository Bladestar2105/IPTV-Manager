import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const dataDir = mkdtempSync(join(tmpdir(), 'iptv-archive-'));
const fetchSafe = vi.fn(), readBodyWithLimit = vi.fn(), discardBody = vi.fn();
vi.mock('../src/config/constants.js', async original => ({
  ...(await original()), DATA_DIR: dataDir, EPG_DB_PATH: join(dataDir, 'epg.db'),
}));
vi.mock('../src/utils/network.js', () => ({ fetchSafe, readBodyWithLimit, discardBody }));
const dbModule = await import('../src/database/db.js');
const { default: db, initDb, openDbConnection } = dbModule;
const { default: epg, initEpgDb } = await import('../src/database/epgDb.js');
const { encrypt } = await import('../src/utils/crypto.js');
const { clearEpgData } = await import('../src/services/epgCleanupService.js');
initDb(true);
initEpgDb();
db.exec(`
  INSERT INTO users (id, username, password) VALUES (7, 'viewer', 'test');
  INSERT INTO providers (id, name, url, username, password, user_id)
    VALUES (1, 'Provider', 'https://provider.invalid', 'upstream-user', '', 7);
  INSERT INTO provider_channels (id, provider_id, remote_stream_id, name, stream_type, epg_channel_id, tv_archive, tv_archive_duration)
    VALUES (11, 1, 789, 'News', 'live', 'news', 1, 30), (12, 1, 790, 'Regional', 'live', 'news', 1, 30);
  INSERT INTO user_categories (id, user_id, name, type) VALUES (21, 7, 'Live', 'live');
  INSERT INTO user_channels (id, provider_channel_id, user_category_id) VALUES (101, 11, 21), (102, 12, 21);
`);
db.prepare('UPDATE providers SET password = ?').run(encrypt('upstream-secret'));

const { refreshProviderArchive } = await import('../src/services/providerArchiveService.js');
const now = Math.floor(Date.now() / 1000);
const oldStart = now - 20 * 86400;
const encoded = value => Buffer.from(value).toString('base64');
const archive = () => ({ start_timestamp: oldStart, stop_timestamp: oldStart + 3600,
  title: encoded('Twenty days ago'), description: encoded('Historic show'), channel_id: 'upstream-identity',
  url: 'https://provider.invalid/upstream-user/upstream-secret', stream_icon: 'https://provider.invalid/private.jpg' });
const stored = () => epg.prepare('SELECT * FROM epg_archive_programs ORDER BY start, provider_channel_id').all();
const shared = () => epg.prepare('SELECT title FROM epg_programs ORDER BY start').all().map(row => row.title);

describe('lazy provider archive backfill', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
    db.exec(`UPDATE user_channels SET is_hidden = 0, authorization_revoked = 0;
      UPDATE provider_channels SET tv_archive = 1, tv_archive_duration = 30;
      DELETE FROM provider_locks; DELETE FROM epg_channel_mappings;`);
    epg.exec('DELETE FROM epg_archive_programs; DELETE FROM epg_programs; DELETE FROM epg_channels;');
    fetchSafe.mockResolvedValue({ ok: true });
    readBodyWithLimit.mockResolvedValue({ epg_listings: [archive()] });
  });

  afterAll(() => { vi.restoreAllMocks(); db.close(); epg.close(); rmSync(dataDir, { recursive: true, force: true }); });

  it('recovers older upstream history without replacing current or custom source programmes', async () => {
    db.prepare('INSERT INTO epg_channel_mappings (provider_channel_id, epg_channel_id) VALUES (11, ?)').run('manual-news');
    epg.prepare("INSERT INTO epg_channels VALUES ('manual-news', 'Custom News', '', 'custom', 99, ?)").run(now);
    const seed = epg.prepare(`INSERT INTO epg_programs (channel_id, source_type, source_id, start, stop, title)
      VALUES ('manual-news', 'custom', 99, ?, ?, ?)`);
    seed.run(oldStart + 7200, oldStart + 10800, 'Custom past');
    seed.run(now - 60, now + 3600, 'Local current');
    readBodyWithLimit.mockResolvedValue({ epg_listings: [archive(), {
      ...archive(), title: encoded('Duplicate in the same source'),
    }, {
      ...archive(), start_timestamp: now - 60, stop_timestamp: now + 3600, title: encoded('Upstream current'),
    }, {
      ...archive(), start_timestamp: oldStart + 7200, stop_timestamp: oldStart + 10800, title: encoded('Overlapping custom past'),
    }] });

    expect(await refreshProviderArchive(101, 7, async () => true)).toBe(true);

    expect(fetchSafe).toHaveBeenCalledWith(expect.stringContaining('action=get_simple_data_table'), expect.objectContaining({ timeout: 10000, maxDurationMs: 10000 }));
    const url = new URL(fetchSafe.mock.calls[0][0]);
    expect(url.searchParams.get('stream_id')).toBe('789');
    expect(url.searchParams.get('username')).toBe('upstream-user');
    expect(readBodyWithLimit).toHaveBeenCalledWith(expect.anything(), { as: 'json', timeoutMs: 10000, maxBytes: 8 * 1024 * 1024 });
    expect(shared()).toEqual(['Custom past', 'Local current']);
    expect(stored().map(row => row.title)).toEqual(['Twenty days ago', 'Overlapping custom past']);
    expect(stored()[0]).toMatchObject({ channel_id: 'manual-news', provider_id: 1, desc: 'Historic show' });
    expect(JSON.stringify(stored())).not.toContain('upstream-secret');
    expect(db.prepare('SELECT operation, expires_at FROM provider_locks').get())
      .toEqual({ operation: 'archive:cooldown', expires_at: now + 60 });
  });

  it('keeps distinct archives for two streams from the same provider sharing an XML ID and start time', async () => {
    await refreshProviderArchive(101, 7, async () => true);
    readBodyWithLimit.mockResolvedValue({ epg_listings: [{ ...archive(), title: encoded('Regional history') }] });
    await refreshProviderArchive(102, 7, async () => true);
    expect(stored()).toMatchObject([
      { provider_id: 1, provider_channel_id: 11, remote_stream_id: 789, channel_id: 'news', title: 'Twenty days ago' },
      { provider_id: 1, provider_channel_id: 12, remote_stream_id: 790, channel_id: 'news', title: 'Regional history' },
    ]);
    expect(shared()).toEqual([]);
    expect(epg.prepare('SELECT * FROM epg_channels').all()).toEqual([]);
  });

  it.each(['hidden', 'revoked', 'other-user', 'archive-disabled'])('does not fetch a %s channel', async scenario => {
    if (scenario === 'hidden') db.exec('UPDATE user_channels SET is_hidden = 1');
    if (scenario === 'revoked') db.exec('UPDATE user_channels SET authorization_revoked = 1');
    if (scenario === 'archive-disabled') db.exec('UPDATE provider_channels SET tv_archive = 0');

    await refreshProviderArchive(101, scenario === 'other-user' ? 8 : 7, async () => true);

    expect(fetchSafe).not.toHaveBeenCalled();
    expect(stored()).toEqual([]);
  });

  it('discards a result when another worker revokes access just before the write transaction', async () => {
    const opening = vi.spyOn(dbModule, 'openDbConnection').mockImplementationOnce(options => {
      db.exec('UPDATE user_channels SET authorization_revoked = 1');
      return openDbConnection(options);
    });
    try {
      expect(await refreshProviderArchive(101, 7, async () => true)).toBe(false);
      expect(stored()).toEqual([]);
    } finally {
      opening.mockRestore();
    }
  });

  it.each(['clear', 'expired', 'replaced'])('discards a pending response after its archive lease is lost (%s)', async reason => {
    let downloadFinished = false;
    readBodyWithLimit.mockImplementation(async () => {
      if (reason === 'clear') clearEpgData();
      if (reason === 'expired') db.exec('UPDATE provider_locks SET expires_at = 0');
      if (reason === 'replaced') db.exec("UPDATE provider_locks SET owner_token = 'another-worker'");
      downloadFinished = true;
      return { epg_listings: [archive()] };
    });

    expect(await refreshProviderArchive(101, 7, async () => true)).toBe(true);
    expect(downloadFinished).toBe(true);
    expect(stored()).toEqual([]);
    expect(epg.prepare('SELECT * FROM epg_channels').all()).toEqual([]);
    if (reason === 'replaced') {
      expect(db.prepare('SELECT owner_token FROM provider_locks').get()).toEqual({ owner_token: 'another-worker' });
    }
  });

  it('ignores expired, incomplete and invalid upstream rows', async () => {
    readBodyWithLimit.mockResolvedValue({ epg_listings: [archive(),
      { ...archive(), start_timestamp: now - 31 * 86400, stop_timestamp: now - 31 * 86400 + 60 },
      { ...archive(), start_timestamp: now - 1, stop_timestamp: now + 1 },
      { ...archive(), stop_timestamp: 'invalid' },
      { ...archive(), stop_timestamp: oldStart - 1 },
    ] });

    await refreshProviderArchive(101, 7, async () => true);

    expect(stored()).toHaveLength(1);
    expect(stored()[0].title).toBe('Twenty days ago');
  });

  it.each(['title', 'description', 'lang'].flatMap(field => [
    ['raw', 'https://provider.invalid/upstream-user/upstream-secret'],
    ['encoded', encoded('https://provider.invalid/upstream-user/upstream-secret')],
    ['embedded', 'Mehr dazu: https://provider.invalid/upstream-user/upstream-secret heute.'],
    ['encoded embedded', encoded('Mehr dazu: https://provider.invalid/upstream-user/upstream-secret heute.')],
    ['protocol relative', '//provider.invalid/upstream-user/upstream-secret'],
  ].map(([kind, value]) => [field, kind, value])))('redacts %s containing a %s resource before storage', async (field, _kind, value) => {
    readBodyWithLimit.mockResolvedValue({ epg_listings: [{ ...archive(), [field]: value }] });

    await refreshProviderArchive(101, 7, async () => true);

    expect(stored()).toHaveLength(1);
    expect(JSON.stringify(stored())).not.toMatch(/provider\.invalid|upstream-user|upstream-secret/);
    if (field === 'lang') expect(stored()[0].lang).toBe('');
  });

  it('preserves Unicode prose and valid language tags while retaining only policy-approved public links', async () => {
    readBodyWithLimit.mockResolvedValue({ epg_listings: [{ ...archive(),
      title: encoded('Über die Welt – 東京'), description: encoded('Café für alle \u{1F3AC} https://www.imdb.com/title/tt123/'), lang: encoded('de-DE'),
    }] });

    await refreshProviderArchive(101, 7, async () => true);

    expect(stored()[0]).toMatchObject({ title: 'Über die Welt – 東京', desc: 'Café für alle \u{1F3AC} https://www.imdb.com/title/tt123/', lang: 'de-DE' });
  });

  it('deduplicates simultaneous lookups and honors the shared cooldown lock', async () => {
    let resolveBody;
    readBodyWithLimit.mockReturnValue(new Promise(resolve => { resolveBody = resolve; }));
    const first = refreshProviderArchive(101, 7, async () => true);
    const second = refreshProviderArchive(101, 7, async () => true);
    await Promise.resolve();
    resolveBody({ epg_listings: [archive()] });
    await Promise.all([first, second]);
    expect(fetchSafe).toHaveBeenCalledTimes(1);
    clearEpgData();
    expect(stored()).toEqual([]);

    expect(await refreshProviderArchive(101, 7, async () => true)).toBe(true);
    expect(fetchSafe).toHaveBeenCalledTimes(1);
  });

  it('keeps available local history when a bounded provider lookup fails', async () => {
    epg.prepare("INSERT INTO epg_channels VALUES ('news', 'News', '', 'provider', 1, ?)").run(now);
    epg.prepare(`INSERT INTO epg_programs (channel_id, source_type, source_id, start, stop, title)
      VALUES ('news', 'provider', 1, ?, ?, 'Available local')`).run(now - 7200, now - 3600);
    fetchSafe.mockRejectedValue(new Error('https://provider.invalid?password=upstream-secret'));
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(await refreshProviderArchive(101, 7, async () => true)).toBe(true);

    expect(shared()).toEqual(['Available local']);
    expect(JSON.stringify(warning.mock.calls)).not.toContain('upstream-secret');
    expect(db.prepare('SELECT operation, expires_at FROM provider_locks').get())
      .toEqual({ operation: 'archive:cooldown', expires_at: now + 60 });
    warning.mockRestore();
  });
});
