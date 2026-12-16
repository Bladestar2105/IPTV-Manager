import { migrateSeriesEpisodes } from '../src/database/migrationCatalog.js';
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import Database from 'better-sqlite3';

const memDb = new Database(':memory:');

// Mock dependencies before importing the module under test
vi.doMock('../src/database/db.js', () => ({
  default: memDb,
  initDb: () => {}
}));

vi.mock('node-fetch', () => ({
  default: vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [],
      headers: { get: () => 'application/json' }
  })
}));

vi.mock('../src/utils/crypto.js', () => ({
  decrypt: (val) => val,
  encrypt: (val) => val
}));

vi.mock('../src/utils/helpers.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    isAdultCategory: () => false,
    safeLookup: vi.fn(),
    isSafeUrl: vi.fn().mockResolvedValue(true)
  };
});

vi.mock('../src/utils/playlistParser.js', () => ({
    parseM3uStream: () => ({ isM3u: false })
}));

vi.mock('../src/services/cacheService.js', () => ({
    clearChannelsCache: vi.fn()
}));

vi.mock('../src/services/logoResolver.js', () => ({
    prePopulateProviderIconCache: vi.fn()
}));

const { fetchSafeMock } = vi.hoisted(() => ({ fetchSafeMock: vi.fn() }));
vi.mock('../src/utils/network.js', async importOriginal => ({
  ...(await importOriginal()),
    fetchSafe: fetchSafeMock
}));

const seriesInfoResponse = (episodesBySeason) => ({
  ok: true,
  json: async () => ({ info: { name: 'Test Show' }, episodes: episodesBySeason })
});

// providerSourceKey('http://prov.example') — episodes are keyed by upstream URL
const SOURCE = 'http://prov.example:80';

describe('Series episode sync', () => {
  let parseSeriesInfoEpisodes, syncSeriesEpisode, syncSeriesEpisodes;

  beforeAll(async () => {
    memDb.exec(`
      CREATE TABLE providers (
        id INTEGER PRIMARY KEY,
        name TEXT, url TEXT, username TEXT, password TEXT
      );
      CREATE TABLE provider_channels (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        provider_id INTEGER NOT NULL,
        remote_stream_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        stream_type TEXT DEFAULT 'live',
        metadata TEXT,
        UNIQUE(provider_id, remote_stream_id)
      );
      CREATE TABLE user_channels (id INTEGER PRIMARY KEY);
      CREATE TABLE sync_configs (provider_id INTEGER UNIQUE);
      CREATE TABLE sync_logs (id INTEGER PRIMARY KEY, provider_id INTEGER, status TEXT);
    `);
    migrateSeriesEpisodes(memDb);
    // Two provider rows for the SAME upstream panel (different users/credentials)
    memDb.prepare('INSERT INTO providers (id, name, url, username, password) VALUES (1, ?, ?, ?, ?)')
      .run('Account A', 'http://prov.example', 'userA', 'passA');
    memDb.prepare('INSERT INTO providers (id, name, url, username, password) VALUES (2, ?, ?, ?, ?)')
      .run('Account B', 'http://prov.example/', 'userB', 'passB');

    const mod = await import('../src/services/syncService.js');
    parseSeriesInfoEpisodes = mod.parseSeriesInfoEpisodes;
    syncSeriesEpisode = mod.syncSeriesEpisode;
    syncSeriesEpisodes = mod.syncSeriesEpisodes;
  });

  beforeEach(() => {
    fetchSafeMock.mockReset();
    memDb.prepare('DELETE FROM provider_episode_sync').run();
    memDb.prepare('DELETE FROM provider_channels').run();
    memDb.prepare('DELETE FROM provider_series_episodes').run();
    memDb.prepare('DELETE FROM provider_series_state').run();
  });

  describe('parseSeriesInfoEpisodes', () => {
    it('parses object-of-seasons payloads', () => {
      const eps = parseSeriesInfoEpisodes({
        episodes: {
          '1': [
            { id: '10', episode_num: 1, season: 1, title: 'Pilot', container_extension: 'mkv', info: { movie_image: 'ep.jpg' }, added: '123' },
            { id: '11', episode_num: 2, season: 1 }
          ],
          '2': [ { id: '20', episode_num: '1', season: '2', title: 'S2E1' } ]
        }
      });
      expect(eps).toHaveLength(3);
      expect(eps[0]).toEqual({
        remote_episode_id: 10, season: 1, episode_num: 1, title: 'Pilot',
        container_extension: 'mkv', logo: 'ep.jpg', added: '123'
      });
      expect(eps[2].season).toBe(2);
      expect(eps[2].container_extension).toBe('mp4');
    });

    it('parses array-of-seasons payloads and skips invalid entries', () => {
      const eps = parseSeriesInfoEpisodes({
        episodes: [
          [
            { id: 5, episode_num: 1, season: 1, container_extension: 'mp4\r\n#EXTINF:-1,Injected' },
            { title: 'no id' }
          ],
          'garbage'
        ]
      });
      expect(eps).toHaveLength(1);
      expect(eps[0].remote_episode_id).toBe(5);
      expect(eps[0].container_extension).toBe('mp4');
    });

    it('returns empty for missing/invalid payloads', () => {
      expect(parseSeriesInfoEpisodes(null)).toEqual([]);
      expect(parseSeriesInfoEpisodes({})).toEqual([]);
    });
  });

  describe('syncSeriesEpisodes', () => {
    it.each([
      ['https://cdn.example/details/series.json', 'logo.png', 'https://cdn.example/details/logo.png'],
      [undefined, 'logo.png', 'http://prov.example/logo.png'],
      ['http://cdn.example/series.json', '//art.example/episode.png', 'http://art.example/episode.png'],
      ['https://cdn.example/series.json', 'https://image.tmdb.org/poster.png', 'https://image.tmdb.org/poster.png'],
      ['https://cdn.example/series.json', 'javascript:alert(1)', ''],
    ])('persists episode artwork against the actual response origin (%s, %s)', async (url, logo, expected) => {
      memDb.prepare("INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type) VALUES (1, 555, 'Test', 'series')").run();
      fetchSafeMock.mockResolvedValue({ ...seriesInfoResponse({ 1: [{ id: 100, season: 1, episode_num: 1, info: { movie_image: logo } }] }), url });
      expect(await syncSeriesEpisode(1, 555)).toMatchObject({ synced: 1, episodes: 1 });
      expect(memDb.prepare('SELECT logo FROM provider_series_episodes WHERE remote_episode_id = 100').get().logo).toBe(expected);
    });

    it('fetches one selected series without waiting for the bulk sync', async () => {
      memDb.prepare(`INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type, metadata)
        VALUES (1, 555, 'Test Show', 'series', '{"last_modified":"1000"}')`).run();
      fetchSafeMock.mockResolvedValue(seriesInfoResponse({
        '1': [{ id: 100, episode_num: 1, season: 1, container_extension: 'mkv' }]
      }));

      const result = await syncSeriesEpisode(1, 555);

      expect(result).toEqual({ synced: 1, failed: 0, episodes: 1 });
      expect(fetchSafeMock).toHaveBeenCalledTimes(1);
      expect(fetchSafeMock.mock.calls[0][0]).toContain('action=get_series_info&series_id=555');
      expect(memDb.prepare(`
        SELECT source_key, series_remote_id, remote_episode_id
        FROM provider_series_episodes
      `).get()).toEqual({
        source_key: SOURCE,
        series_remote_id: 555,
        remote_episode_id: 100
      });
    });

    it('deduplicates overlapping bulk and selected-series fetches', async () => {
      memDb.prepare(`INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type, metadata)
        VALUES (1, 555, 'Test Show', 'series', '{"last_modified":"1000"}')`).run();
      let releaseFetch;
      fetchSafeMock.mockImplementation(() => new Promise(resolve => {
        releaseFetch = () => resolve(seriesInfoResponse({
          '1': [{ id: 100, episode_num: 1, season: 1 }]
        }));
      }));

      const bulk = syncSeriesEpisodes(1);
      await vi.waitFor(() => expect(fetchSafeMock).toHaveBeenCalledTimes(1));
      const selected = syncSeriesEpisode(1, 555);
      expect(fetchSafeMock).toHaveBeenCalledTimes(1);
      releaseFetch();

      const [bulkResult, selectedResult] = await Promise.all([bulk, selected]);
      expect(bulkResult.synced).toBe(1);
      expect(selectedResult).toEqual({ synced: 1, failed: 0, episodes: 1 });
      expect(fetchSafeMock).toHaveBeenCalledTimes(1);
    });

    it('fetches and stores episodes for new series under the source key', async () => {
      memDb.prepare(`INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type, metadata)
        VALUES (1, 555, 'Test Show', 'series', '{"last_modified":"1000"}')`).run();

      fetchSafeMock.mockResolvedValue(seriesInfoResponse({
        '1': [
          { id: 100, episode_num: 1, season: 1, container_extension: 'mkv' },
          { id: 101, episode_num: 2, season: 1, container_extension: 'mkv' }
        ]
      }));

      const result = await syncSeriesEpisodes(1);
      expect(result.synced).toBe(1);
      expect(fetchSafeMock).toHaveBeenCalledTimes(1);
      expect(fetchSafeMock.mock.calls[0][0]).toContain('action=get_series_info&series_id=555');
      expect(fetchSafeMock.mock.calls[0][0]).toContain('username=userA');

      const rows = memDb.prepare('SELECT * FROM provider_series_episodes ORDER BY remote_episode_id').all();
      expect(rows).toHaveLength(2);
      expect(rows[0].source_key).toBe(SOURCE);
      expect(rows[0].series_remote_id).toBe(555);

      const state = memDb.prepare('SELECT * FROM provider_series_state').get();
      expect(state.source_key).toBe(SOURCE);
      expect(state.last_modified).toBe('1000');
    });

    it('does not refetch for a second provider of the same upstream panel', async () => {
      // Same series visible in both accounts
      memDb.prepare(`INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type, metadata)
        VALUES (1, 555, 'Test Show', 'series', '{"last_modified":"1000"}')`).run();
      memDb.prepare(`INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type, metadata)
        VALUES (2, 555, 'Test Show', 'series', '{"last_modified":"1000"}')`).run();

      fetchSafeMock.mockResolvedValue(seriesInfoResponse({
        '1': [ { id: 100, episode_num: 1, season: 1 } ]
      }));

      await syncSeriesEpisodes(1);
      expect(fetchSafeMock).toHaveBeenCalledTimes(1);

      // Account B syncs the same panel: everything is already up to date
      const second = await syncSeriesEpisodes(2);
      expect(second.synced).toBe(0);
      expect(fetchSafeMock).toHaveBeenCalledTimes(1);

      // Only ONE copy of the episode exists
      expect(memDb.prepare('SELECT COUNT(*) as c FROM provider_series_episodes').get().c).toBe(1);
    });

    it('keeps the first current panel record authoritative across conflicting sibling metadata', async () => {
      memDb.prepare(`INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type, metadata)
        VALUES (1, 555, 'Account A Show', 'series', '{"last_modified":"1000"}'),
               (2, 555, 'Account B Show', 'series', '{"last_modified":"1000"}')`).run();
      fetchSafeMock.mockResolvedValueOnce(seriesInfoResponse({
        '1': [{ id: 100, episode_num: 1, season: 1, title: 'Account A Title' }]
      })).mockResolvedValueOnce(seriesInfoResponse({
        '1': [{ id: 100, episode_num: 1, season: 1, title: 'Account B Title' }]
      }));

      await syncSeriesEpisodes(1);
      const sibling = await syncSeriesEpisodes(2);

      expect(sibling.synced).toBe(0);
      expect(fetchSafeMock).toHaveBeenCalledTimes(1);
      expect(memDb.prepare(`
        SELECT title FROM provider_series_episodes
        WHERE source_key = ? AND series_remote_id = 555 AND remote_episode_id = 100
      `).get(SOURCE)).toEqual({ title: 'Account A Title' });
    });

    it('fetches a series only a sibling account carries, using that sibling credentials', async () => {
      // Whichever provider finishes its catalog sync first wins the source lock,
      // and that is the same one every cycle. A queue filtered to the triggering
      // provider therefore leaves a sibling-only series unfetched indefinitely,
      // with no error anywhere because the sibling run reports `skipped`.
      memDb.prepare(`INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type, metadata)
        VALUES (1, 555, 'A Show', 'series', '{"last_modified":"1000"}'),
               (2, 777, 'B Only Show', 'series', '{"last_modified":"1000"}')`).run();
      fetchSafeMock.mockResolvedValue(seriesInfoResponse({ '1': [{ id: 100, episode_num: 1, season: 1 }] }));

      const result = await syncSeriesEpisodes(1);

      expect(result.synced).toBe(2);
      const requested = fetchSafeMock.mock.calls.map(([url]) => url);
      // Each series is fetched with the credentials of a provider that carries
      // it: another account's login is not entitled to its packages.
      expect(requested.some(u => u.includes('series_id=555') && u.includes('username=userA'))).toBe(true);
      expect(requested.some(u => u.includes('series_id=777') && u.includes('username=userB'))).toBe(true);
      expect(memDb.prepare('SELECT COUNT(*) as c FROM provider_series_state').get().c).toBe(2);
    });

    it('still fetches a series a sibling carries via Xtream when this row came from M3U', async () => {
      // The M3U row has no Xtream API behind it, but the sibling's does, and
      // episodes are stored per source. Letting the M3U row claim the id would
      // skip the series for the whole run — and skip it again every cycle the
      // same provider wins the lock, which is the starvation the union queue
      // exists to remove.
      memDb.prepare(`INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type, metadata)
        VALUES (1, 555, 'A M3U Show', 'series', '{"original_url":"http://cdn.example/a.m3u8"}'),
               (2, 555, 'B Xtream Show', 'series', '{"last_modified":"1000"}')`).run();
      fetchSafeMock.mockResolvedValue(seriesInfoResponse({ '1': [{ id: 100, episode_num: 1, season: 1 }] }));

      const result = await syncSeriesEpisodes(1);

      expect(result.synced).toBe(1);
      // Fetched with the credentials of the account that actually carries it.
      expect(fetchSafeMock.mock.calls[0][0]).toContain('username=userB');
      expect(memDb.prepare('SELECT COUNT(*) as c FROM provider_series_episodes').get().c).toBe(1);
    });

    it('never queues a series that only exists as an M3U entry', async () => {
      // get_series_info would fail on every sync for a row with no Xtream API.
      memDb.prepare(`INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type, metadata)
        VALUES (1, 556, 'M3U Only', 'series', '{"original_url":"http://cdn.example/a.m3u8"}')`).run();

      const result = await syncSeriesEpisodes(1);

      expect(result.synced).toBe(0);
      expect(fetchSafeMock).not.toHaveBeenCalled();
    });

    it('keeps reused remote episode IDs separate across series', async () => {
      memDb.prepare(`INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type, metadata)
        VALUES (1, 555, 'Show One', 'series', '{"last_modified":"1000"}'),
               (1, 556, 'Show Two', 'series', '{"last_modified":"1000"}')`).run();
      fetchSafeMock.mockResolvedValue(seriesInfoResponse({
        '1': [{ id: 100, episode_num: 1, season: 1 }]
      }));

      const result = await syncSeriesEpisodes(1);

      expect(result.synced).toBe(2);
      expect(memDb.prepare(`
        SELECT series_remote_id, remote_episode_id
        FROM provider_series_episodes
        ORDER BY series_remote_id
      `).all()).toEqual([
        { series_remote_id: 555, remote_episode_id: 100 },
        { series_remote_id: 556, remote_episode_id: 100 },
      ]);
    });

    it('skips unchanged series and prunes episodes of removed series', async () => {
      memDb.prepare(`INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type, metadata)
        VALUES (1, 555, 'Test Show', 'series', '{"last_modified":"1000"}')`).run();
      memDb.prepare(`INSERT INTO provider_series_state (source_key, series_remote_id, last_modified, synced_at)
        VALUES (?, 555, '1000', strftime('%s','now'))`).run(SOURCE);
      // Episodes of a series that no longer exists at the provider
      memDb.prepare(`INSERT INTO provider_series_episodes (source_key, series_remote_id, remote_episode_id)
        VALUES (?, 999, 42)`).run(SOURCE);

      const result = await syncSeriesEpisodes(1);
      expect(result.synced).toBe(0);
      expect(fetchSafeMock).not.toHaveBeenCalled();
      expect(memDb.prepare('SELECT COUNT(*) as c FROM provider_series_episodes WHERE series_remote_id = 999').get().c).toBe(0);
    });

    it('keeps episodes of series that only exist in a sibling provider account', async () => {
      // Series 777 exists only in account B; account A syncing must not prune it
      memDb.prepare(`INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type, metadata)
        VALUES (1, 555, 'Test Show', 'series', '{"last_modified":"1000"}')`).run();
      memDb.prepare(`INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type, metadata)
        VALUES (2, 777, 'B Only Show', 'series', '{"last_modified":"1000"}')`).run();
      memDb.prepare(`INSERT INTO provider_series_state (source_key, series_remote_id, last_modified, synced_at)
        VALUES (?, 555, '1000', strftime('%s','now')), (?, 777, '1000', strftime('%s','now'))`).run(SOURCE, SOURCE);
      memDb.prepare(`INSERT INTO provider_series_episodes (source_key, series_remote_id, remote_episode_id)
        VALUES (?, 777, 43)`).run(SOURCE);

      await syncSeriesEpisodes(1);
      expect(memDb.prepare('SELECT COUNT(*) as c FROM provider_series_episodes WHERE series_remote_id = 777').get().c).toBe(1);
    });

    it('refetches when last_modified changes and removes stale episodes', async () => {
      memDb.prepare(`INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type, metadata)
        VALUES (1, 555, 'Test Show', 'series', '{"last_modified":"2000"}')`).run();
      memDb.prepare(`INSERT INTO provider_series_state (source_key, series_remote_id, last_modified, synced_at)
        VALUES (?, 555, '1000', strftime('%s','now'))`).run(SOURCE);
      memDb.prepare(`INSERT INTO provider_series_episodes (source_key, series_remote_id, remote_episode_id, season, episode_num)
        VALUES (?, 555, 100, 1, 1), (?, 555, 101, 1, 2)`).run(SOURCE, SOURCE);

      // Episode 101 disappeared, 102 is new
      fetchSafeMock.mockResolvedValue(seriesInfoResponse({
        '1': [
          { id: 100, episode_num: 1, season: 1 },
          { id: 102, episode_num: 3, season: 1 }
        ]
      }));

      const result = await syncSeriesEpisodes(1);
      expect(result.synced).toBe(1);
      const ids = memDb.prepare('SELECT remote_episode_id FROM provider_series_episodes ORDER BY remote_episode_id').all().map(r => r.remote_episode_id);
      expect(ids).toEqual([100, 102]);
      expect(memDb.prepare('SELECT last_modified FROM provider_series_state').get().last_modified).toBe('2000');
    });

    it('never queues series that originate from parsed M3U playlists', async () => {
      memDb.prepare(`INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type, metadata)
        VALUES (1, 888, 'M3U Series Entry', 'series', '{"original_url":"http://other.example/series/u/p/1.mkv"}')`).run();

      const result = await syncSeriesEpisodes(1);
      expect(result.synced).toBe(0);
      expect(fetchSafeMock).not.toHaveBeenCalled();
    });

    it('uses the Xtream source marker for a series that also advertises an original URL', async () => {
      memDb.exec(`INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type, metadata)
        VALUES (1, 555, 'Show', 'series', '{"original_url":"https://panel.example/show","_catalog_source":"xtream"}')`);
      fetchSafeMock.mockResolvedValue(seriesInfoResponse({ 1: [{ id: 101 }] }));
      expect((await syncSeriesEpisodes(1)).synced).toBe(1);
      expect((await syncSeriesEpisode(1, 555)).synced).toBe(1);
    });

    it.each([
      { user_info: { auth: 0 } }, { info: { name: 'Missing episodes' } },
      { episodes: 'bad' }, { episodes: { 1: [{ id: 1 }, null] } },
    ])('does not wipe episodes on error payloads %j', async payload => {
      memDb.prepare(`INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type, metadata)
        VALUES (1, 555, 'Test Show', 'series', '{"last_modified":"3000"}')`).run();
      memDb.prepare(`INSERT INTO provider_series_state (source_key, series_remote_id, last_modified, synced_at)
        VALUES (?, 555, '1000', 0)`).run(SOURCE);
      memDb.prepare(`INSERT INTO provider_series_episodes (source_key, series_remote_id, remote_episode_id)
        VALUES (?, 555, 100)`).run(SOURCE);

      fetchSafeMock.mockResolvedValue({ ok: true, json: async () => payload });

      const result = await syncSeriesEpisodes(1);
      expect(result.failed).toBe(1);
      expect(memDb.prepare('SELECT COUNT(*) as c FROM provider_series_episodes').get().c).toBe(1);
      // State must not advance so the series is retried next sync
      expect(memDb.prepare('SELECT last_modified FROM provider_series_state').get().last_modified).toBe('1000');
    });
  });
});
