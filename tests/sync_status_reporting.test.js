import { Readable } from 'node:stream';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

const { fetchSafe, xtreamState, hooks } = vi.hoisted(() => ({
  fetchSafe: vi.fn(),
  xtreamState: { channels: null, error: null },
  hooks: { beforeSeries: null },
}));
const memDb = new Database(':memory:');
const actor = { id: 9, is_admin: true, token_version: 0 };

vi.mock('../src/database/db.js', () => ({ default: memDb, initDb: vi.fn(), openDbConnection: () => memDb }));
vi.mock('../src/utils/network.js', async importOriginal => ({
  ...(await importOriginal()), fetchSafe }));
vi.mock('../src/utils/crypto.js', () => ({ decrypt: value => value, encrypt: value => value }));
vi.mock('../src/services/logoResolver.js', () => ({ prePopulateProviderIconCache: vi.fn() }));
vi.mock('../src/services/ai/syncHistory.js', () => ({
  captureSyncSnapshot: () => null,
  recordSyncSnapshot: () => [],
  scheduleSyncFollowups: () => {},
}));
vi.mock('../src/services/seriesSyncService.js', () => ({
  parseSeriesInfoEpisodes: vi.fn(),
  syncSeriesEpisode: vi.fn(),
  syncSeriesEpisodes: vi.fn().mockResolvedValue(undefined),
}));

const aborted = () => {
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
};
const jsonResponse = payload => ({
  ok: true,
  status: 200,
  headers: { get: () => 'application/json' },
  json: async () => payload,
});

/** Route the mocked fetchSafe by Xtream action; anything unlisted aborts. */
function routeFetch(routes) {
  fetchSafe.mockImplementation(async url => {
    const action = new URL(url).searchParams.get('action') || 'base';
    if (action === 'get_live_streams' && xtreamState.channels !== null && !xtreamState.error) {
      return jsonResponse(xtreamState.channels.map(channel => ({ ...channel })));
    }
    if (action === 'get_series' && hooks.beforeSeries) hooks.beforeSeries();
    const route = routes[action];
    if (!route) throw aborted();
    if (typeof route === 'function') return route();
    return jsonResponse(route);
  });
}

describe('sync status reporting', () => {
  let performSync, syncSeriesEpisodes;
  let calculateRetrySync;
  let finishSyncRun;
  let acquireProviderLock;
  let clearProviderLocks;

  beforeAll(async () => {
    ({ performSync, syncSeriesEpisodes, calculateRetrySync, finishSyncRun } = await import('../src/services/syncService.js'));
    ({ acquireProviderLock, clearProviderLocks } = await import('../src/services/providerLockService.js'));
    memDb.pragma('foreign_keys = ON');
    memDb.exec(`
      CREATE TABLE admin_users (id INTEGER PRIMARY KEY, is_active INTEGER, token_version INTEGER);
      INSERT INTO admin_users VALUES (9, 1, 0);
      CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT);
      CREATE TABLE providers (
        id INTEGER PRIMARY KEY, name TEXT, url TEXT, username TEXT, password TEXT,
        expiry_date INTEGER, user_id INTEGER, backup_urls TEXT
      );
      CREATE TABLE sync_configs (
        id INTEGER PRIMARY KEY, provider_id INTEGER, user_id INTEGER, enabled INTEGER,
        sync_interval TEXT, auto_add_channels INTEGER, auto_add_categories INTEGER,
        last_sync INTEGER, next_sync INTEGER, sync_series_episodes INTEGER,
        granted_by_admin INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE provider_channels (
        id INTEGER PRIMARY KEY, provider_id INTEGER, remote_stream_id INTEGER, name TEXT,
        original_category_id INTEGER, logo TEXT, stream_type TEXT, epg_channel_id TEXT,
        original_sort_order INTEGER, tv_archive INTEGER, tv_archive_duration INTEGER,
        metadata TEXT, mime_type TEXT, rating TEXT, rating_5based REAL, added TEXT,
        plot TEXT, "cast" TEXT, director TEXT, genre TEXT, releaseDate TEXT,
        youtube_trailer TEXT, episode_run_time TEXT,
        UNIQUE(provider_id, remote_stream_id)
      );
      CREATE TABLE epg_channel_mappings (id INTEGER PRIMARY KEY, provider_channel_id INTEGER);
      CREATE TABLE stream_stats (id INTEGER PRIMARY KEY, channel_id INTEGER);
      CREATE TABLE provider_sync_state (
        provider_id INTEGER, stream_type TEXT,
        empty_snapshot_count INTEGER NOT NULL DEFAULT 0,
        last_nonempty_count INTEGER NOT NULL DEFAULT 0,
        last_snapshot_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(provider_id, stream_type)
      );
      CREATE TABLE sync_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, provider_id INTEGER NOT NULL, user_id INTEGER NOT NULL,
        sync_time INTEGER NOT NULL, status TEXT NOT NULL, channels_added INTEGER DEFAULT 0,
        channels_updated INTEGER DEFAULT 0, categories_added INTEGER DEFAULT 0, error_message TEXT,
        FOREIGN KEY (provider_id) REFERENCES providers(id),
        FOREIGN KEY (user_id) REFERENCES users(id)
      );
      CREATE TABLE security_logs (id INTEGER PRIMARY KEY, ip TEXT, action TEXT, details TEXT, timestamp INTEGER);
      CREATE TABLE category_mappings (
        id INTEGER PRIMARY KEY, provider_id INTEGER, user_id INTEGER,
        provider_category_id INTEGER, provider_category_name TEXT,
        user_category_id INTEGER, auto_created INTEGER, category_type TEXT
      );
      CREATE TABLE user_channels (
        id INTEGER PRIMARY KEY, user_category_id INTEGER, provider_channel_id INTEGER,
        sort_order INTEGER, is_hidden INTEGER DEFAULT 0,
        assignment_origin TEXT NOT NULL DEFAULT 'legacy',
        mapping_id INTEGER, granted_by_admin INTEGER NOT NULL DEFAULT 0,
        authorization_revoked INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE user_categories (
        id INTEGER PRIMARY KEY, user_id INTEGER, name TEXT, is_adult INTEGER, sort_order INTEGER, type TEXT
      );
    `);
  });

  afterAll(() => memDb.close());

  beforeEach(() => {
    for (const table of [
      'sync_logs', 'security_logs', 'epg_channel_mappings', 'stream_stats', 'user_channels',
      'provider_channels', 'provider_sync_state', 'category_mappings', 'user_categories',
      'sync_configs', 'providers', 'users',
    ]) memDb.prepare(`DELETE FROM ${table}`).run();
    vi.clearAllMocks();
    hooks.beforeSeries = null;
    xtreamState.channels = null;
    xtreamState.error = aborted();

    memDb.prepare('INSERT INTO users (id, username) VALUES (1, ?)').run('owner');
    memDb.prepare(`INSERT INTO providers (id, name, url, username, password, user_id)
                   VALUES (7, 'p7', 'http://provider.example', 'u', 'p', 1)`).run();
    memDb.prepare(`INSERT INTO sync_configs
                     (id, provider_id, user_id, enabled, sync_interval, auto_add_channels,
                      auto_add_categories, last_sync, next_sync, sync_series_episodes)
                   VALUES (1, 7, 1, 1, 'daily', 1, 1, 111, 222, 0)`).run();
  });

  // Per-provider spread added to the backoff, so providers behind one shared
  // upstream do not all come due in the same scheduler tick.
  const JITTER_MAX = 300;

  const logs = () => memDb.prepare('SELECT * FROM sync_logs ORDER BY id').all();
  const config = () => memDb.prepare('SELECT * FROM sync_configs WHERE id = 1').get();

  it.each(['error', 'partial', 'playlist', 'disabled', 'success'])(
    'starts background episodes only after a complete enabled Xtream sync (%s)', async mode => {
      if (mode !== 'disabled') memDb.exec('UPDATE sync_configs SET sync_series_episodes = 1');
      if (mode === 'playlist') {
        await syncPlaylist(series);
      } else {
        routeFetch(mode === 'error' ? {} : {
          get_live_streams: [{ stream_id: 101, name: 'News' }], get_live_categories: [],
          get_vod_streams: [], get_vod_categories: mode === 'partial' ? undefined : [],
          get_series: [{ series_id: 5, name: 'Show' }], get_series_categories: [],
        });
        const result = await performSync(7, 1, { mode: 'manual', actor });
        expect(result.status).toBe(['error', 'partial'].includes(mode) ? mode : 'success');
      }
      expect(syncSeriesEpisodes).toHaveBeenCalledTimes(mode === 'success' ? 1 : 0);
    });

  it('passes the working series endpoint to the episode run without promoting it', async () => {
    memDb.exec(`UPDATE sync_configs SET sync_series_episodes = 1;
      UPDATE providers SET backup_urls = '["https://backup.example/alt/"]'`);
    fetchSafe.mockImplementation(async url => {
      if (!url.startsWith('https://backup.example/alt/')) throw aborted();
      const action = new URL(url).searchParams.get('action');
      return jsonResponse({
        get_live_streams: [{ stream_id: 101, name: 'News' }],
        get_series: [{ series_id: 5, name: 'Show' }],
      }[action] || []);
    });
    expect((await performSync(7, 1)).status).toBe('success');
    expect(syncSeriesEpisodes).toHaveBeenCalledWith(7, 'https://backup.example/alt');
    expect(memDb.prepare('SELECT url FROM providers').get().url).toBe('http://provider.example');
  });

  it('reports an unreachable provider as an error instead of a 0/0/0 success', async () => {
    routeFetch({});                                   // every catalog call aborts
    const result = await performSync(7, 1, { mode: 'manual', actor });

    expect(result.status).toBe('error');
    expect(result.channelsAdded).toBe(0);
    expect(result.channelsUpdated).toBe(0);
    expect(result.errorMessage).toMatch(/live|vod|series/);

    const rows = logs();
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('error');
    expect(rows[0].error_message).toBeTruthy();
    // last_sync records the last run that delivered something, so it stays put.
    expect(config().last_sync).toBe(111);
  });

  it('retries a failed provider earlier than the configured interval', async () => {
    routeFetch({});
    const before = Math.floor(Date.now() / 1000);
    await performSync(7, 1, { mode: 'manual', actor });

    const next = config().next_sync;
    expect(next).toBeGreaterThan(before);
    // 15 minutes, plus up to 5 minutes of per-provider jitter so providers that
    // fail together do not all come back in the same tick.
    expect(next).toBeLessThanOrEqual(before + 900 + JITTER_MAX + 5);
    expect(next).toBeLessThan(before + 86400);            // and well inside the daily interval
  });

  it('backs off further with every consecutive failure', () => {
    const cfg = config();
    const now = Math.floor(Date.now() / 1000);
    const insert = memDb.prepare(
      'INSERT INTO sync_logs (provider_id, user_id, sync_time, status) VALUES (7, 1, ?, ?)'
    );
    expect(calculateRetrySync(cfg, 7, 1)).toBeLessThanOrEqual(now + 900 + JITTER_MAX + 5);
    insert.run(now, 'error');
    // Doubled: past the first step even at its maximum jitter.
    expect(calculateRetrySync(cfg, 7, 1)).toBeGreaterThan(now + 900 + JITTER_MAX + 5);
    insert.run(now, 'error');
    insert.run(now, 'error');
    const third = calculateRetrySync(cfg, 7, 1);
    expect(third).toBeGreaterThan(now + 3600);
    expect(third).toBeLessThanOrEqual(now + 86400);       // never beyond the interval
  });

  it('spreads the retries of providers that failed together', () => {
    // Everything behind one shared upstream fails in the same minute, so an
    // unjittered backoff brings them all back in the same tick — and a catalog
    // parse is expensive enough that they should not arrive together.
    const cfg = config();
    const nextFor = providerId => calculateRetrySync(cfg, providerId, 1);
    const times = new Set([nextFor(7), nextFor(8), nextFor(9), nextFor(10)]);

    expect(times.size).toBeGreaterThan(1);
    // Still deterministic: the same provider always gets the same slot.
    expect(nextFor(7)).toBe(nextFor(7));
  });

  it('never delays a retry past the configured interval', () => {
    // The backoff reaches 900 * 2^5 = 8 hours, so on a daily interval the clamp
    // never binds and an assertion against it proves nothing. An hourly config
    // is where it has to hold: three failures already ask for two hours.
    const now = Math.floor(Date.now() / 1000);
    const hourly = { ...config(), sync_interval: 'hourly' };
    const insert = memDb.prepare(
      'INSERT INTO sync_logs (provider_id, user_id, sync_time, status) VALUES (7, 1, ?, ?)'
    );
    for (let i = 0; i < 3; i++) insert.run(now, 'error');

    const next = calculateRetrySync(hourly, 7, 1);

    // The clamp binds against the interval, jitter included.
    expect(next).toBeLessThanOrEqual(now + 3600 + 5);
    expect(next).toBeGreaterThan(now + 3000);
  });

  it('names every failed section once when they share a cause', async () => {
    // An unreachable panel fails all three sections for the same reason.
    // Repeating it per section pushed the message past the 300 character bound
    // sanitizeErrorMessage applies, so the operator saw two and a half of three
    // identical reasons and could not tell that everything had failed.
    const reason = 'request to http://panel.example:8080/player_api.php failed,' +
      ' reason: getaddrinfo ENOTFOUND panel.example';
    xtreamState.error = new Error(reason);
    fetchSafe.mockRejectedValue(new Error(reason));

    await performSync(7, 1, { mode: 'manual', actor });

    const [log] = logs();
    expect(log.status).toBe('error');
    expect(log.error_message).toMatch(/^live, vod, series: /);
    // Short enough to survive the bound, so the whole cause is still readable.
    expect(log.error_message).toContain('ENOTFOUND');
    expect(log.error_message.endsWith('\u2026')).toBe(false);
  });

  it('never persists credentials or markup from an upstream failure', async () => {
    // fetchSafe embeds the request URL in some of its errors, and that URL
    // carries the provider account. sync_logs.error_message is rendered in the
    // admin UI, so upstream-controlled text must not survive either.
    fetchSafe.mockImplementation(async url => {
      throw new Error(`Unsafe URL: ${url}<img src=x onerror=alert(1)>`);
    });
    xtreamState.error = new Error('Unsafe URL: http://panel.example/player_api.php?username=bob&password=s3cr3t');

    const result = await performSync(7, 1, { mode: 'manual', actor });

    const stored = logs()[0].error_message || '';
    expect(stored).not.toMatch(/s3cr3t/);
    expect(stored).not.toMatch(/password=(?!\*)/);
    expect(stored).not.toMatch(/username=(?!\*)/);
    expect(stored).not.toMatch(/[<>]/);
    expect(stored.length).toBeLessThanOrEqual(300);
    expect(result.errorMessage).not.toMatch(/s3cr3t/);
  });

  it('does not mark a stream type complete when only its categories failed', async () => {
    routeFetch({
      get_series: [{ series_id: 5, name: 'S', cover: '' }],
      // get_series_categories deliberately missing -> aborts
    });
    const result = await performSync(7, 1, { mode: 'manual', actor });

    expect(result.status).toBe('partial');
    expect(logs()[0].status).toBe('partial');
    // provider_sync_state is only written for complete types; an incomplete one
    // must never become eligible for stale-row cleanup.
    const states = memDb.prepare('SELECT stream_type FROM provider_sync_state').all();
    expect(states.map(s => s.stream_type)).not.toContain('series');
  });

  const live = 'live/news.ts', movie = 'movie/film.mp4', series = 'series/show.ts';
  it('passes a direct playlist URL through without appending panel credentials', async () => {
    const url = 'https://playlist.example/get.php?token=abc';
    memDb.prepare('UPDATE providers SET url = ?').run(url);
    await syncPlaylist(live);
    expect(fetchSafe.mock.calls.map(([target]) => target)).toEqual([url]);
  });

  async function syncPlaylist(...paths) {
    const body = '#EXTM3U\n' + paths.map(path => `#EXTINF:-1,${path}\nhttp://cdn.example/${path}\n`).join('');
    fetchSafe.mockImplementation(async url => {
      if (url.includes('player_api.php')) throw aborted();
      return { ok: true, status: 200, body: Readable.from([body]) };
    });
    const result = await performSync(7, 1, { mode: 'manual', actor });
    expect(result.status).toBe('success');
    expect(result.errorMessage).toBeNull();
    expect(logs().at(-1).status).toBe('success');
  }

  function assignLiveChannel() {
    memDb.exec(`
      INSERT INTO user_categories (id,user_id,name,type) VALUES (10,1,'Personal','live');
      INSERT INTO user_channels (user_category_id,provider_channel_id,assignment_origin)
        SELECT 10,id,'manual' FROM provider_channels WHERE stream_type='live';
    `);
  }

  const assigned = () => memDb.prepare(`SELECT uc.*,pc.name FROM user_channels uc
    JOIN provider_channels pc ON pc.id=uc.provider_channel_id WHERE uc.user_category_id=10`).get();

  it('keeps existing playlist assignments when a newer parser recognizes a signed movie URL', async () => {
    const signedMovie = 'watch/film.mkv?signature=movie';
    const signedEpisode = 'series/episode.mkv?key=1';
    await syncPlaylist(signedMovie);
    // Previous releases treated signed movies outside /movie/ as live channels.
    memDb.exec(`
      UPDATE provider_channels SET stream_type='live', metadata=json_remove(metadata, '$._catalog_source');
      INSERT INTO epg_channel_mappings (provider_channel_id) SELECT id FROM provider_channels;
      INSERT INTO stream_stats (channel_id) SELECT id FROM provider_channels;
    `);
    assignLiveChannel();
    const original = assigned();
    expect(original.assignment_origin).toBe('manual');
    await syncPlaylist(live, signedMovie, signedEpisode, 'series/user/pass/123.MP4', series);
    expect(assigned()).toEqual(original);
    expect(memDb.prepare('SELECT provider_channel_id FROM epg_channel_mappings').get().provider_channel_id).toBe(original.provider_channel_id);
    expect(memDb.prepare('SELECT channel_id FROM stream_stats').get().channel_id).toBe(original.provider_channel_id);
    const type = memDb.prepare('SELECT stream_type FROM provider_channels WHERE name = ?');
    expect(type.get(signedMovie).stream_type).toBe('live');
    expect(type.get(signedEpisode).stream_type).toBe('movie');
    expect(type.get(series).stream_type).toBe('series');
    expect(type.get('series/user/pass/123.MP4').stream_type).toBe('movie');
    expect(memDb.prepare("SELECT last_nonempty_count FROM provider_sync_state WHERE stream_type='m3u:live'").get().last_nonempty_count).toBe(2);
  });

  it('keeps playlist assignments through a mirror outage, ambiguous rows and primary recovery', async () => {
    const primary = 'https://primary.test/get.php?type=m3u_plus';
    const backup = 'https://mirror.test/get.php?type=m3u_plus';
    memDb.prepare('UPDATE providers SET url = ?, backup_urls = ?').run(primary, JSON.stringify([backup]));
    const sync = async (address, ...urls) => {
      fetchSafe.mockImplementation(async url => {
        if (url !== address) throw aborted();
        return { ok: true, body: Readable.from(['#EXTM3U\n' + urls.map(u => `#EXTINF:-1,News\n${u}\n`).join('')]) };
      });
      expect((await performSync(7, 1)).status).toBe('success');
    };
    const mainStream = 'https://primary.test/live/u/p/100.ts';
    const mirrorStream = 'https://mirror.test/live/u/p/100.ts';
    const stored = () => memDb.prepare(`SELECT id, remote_stream_id, json_extract(metadata, '$.original_url') AS url
      FROM provider_channels ORDER BY id`).all();
    await sync(primary, mainStream);
    assignLiveChannel();
    const [original] = stored();
    const assignment = assigned();
    await sync(backup, mirrorStream);
    expect(assigned()).toEqual(assignment);
    expect(stored()).toEqual([{ ...original, url: mirrorStream }]);
    await sync(backup, mainStream, mirrorStream);
    expect(stored().map(row => row.url)).toEqual([mainStream, mirrorStream]);
    await sync(backup, 'https://cdn.test/different.ts');
    expect(assigned()).toEqual(assignment);
    await sync(primary, mainStream);
    expect(stored()).toEqual([original]);
    expect(assigned()).toEqual(assignment);
  });

  it('preserves a manual live assignment through an empty M3U section and resets on recovery', async () => {
    await syncPlaylist(live, movie, series);
    // Simulate older playlist entries with no source marker.
    memDb.exec("UPDATE provider_channels SET metadata=json_remove(metadata,'$._catalog_source')");
    assignLiveChannel();
    const original = assigned();
    expect(original.assignment_origin).toBe('manual');

    await syncPlaylist(movie);
    expect(assigned()).toEqual(original);
    await syncPlaylist(live, movie, series);
    await syncPlaylist(movie);
    expect(assigned()).toEqual(original);
    await syncPlaylist(movie);
    expect(assigned()).toBeUndefined();
    expect(memDb.prepare('SELECT name FROM provider_channels').all()).toEqual([{ name: movie }]);
  });

  it('requires two complete empty M3U snapshots per type and ignores failed downloads', async () => {
    await syncPlaylist(live, movie, series);
    const names = () => memDb.prepare('SELECT name FROM provider_channels ORDER BY name').all().map(row => row.name);
    await syncPlaylist(live, series);
    routeFetch({});
    expect((await performSync(7, 1, { mode: 'manual', actor })).status).toBe('error');
    expect(names()).toEqual([live, movie, series]);
    await syncPlaylist(live);
    expect(names()).toEqual([live, series]);
    await syncPlaylist(live);
    expect(names()).toEqual([live]);
  });

  async function apiSync(rows, movies = []) {
    routeFetch({ get_live_streams: rows, get_live_categories: [], get_vod_streams: movies,
      get_vod_categories: [], get_series: [], get_series_categories: [] });
    expect((await performSync(7, 1, { mode: 'manual', actor })).status).toBe('success');
  }

  it('keeps API assignments when a stream ID matches the playlist hash of its own URL', async () => {
    const api = { stream_id: 12572943, name: 'API live',
      metadata: { original_url: 'http://cdn.example/live/news.ts', _catalog_source: 'm3u' } };
    await apiSync([api]);
    assignLiveChannel();
    const original = assigned();
    expect(original.name).toBe('API live');
    await apiSync([{ ...api, name: 'Renamed' }]);
    expect(assigned()).toEqual({ ...original, name: 'Renamed' });
    await syncPlaylist('live/other.ts');
    expect(assigned()).toEqual({ ...original, name: 'Renamed' });
  });

  it('isolates fallback and API rows, including colliding IDs and empty counters', async () => {
    const api = { stream_id: 101, name: 'API live', original_url: 'http://cdn.example/alternate.ts' };
    await apiSync([api], [{ stream_id: 102, name: 'API movie' }]);
    await apiSync([api]);
    await syncPlaylist(live, movie);
    const lookup = id => memDb.prepare('SELECT name FROM provider_channels WHERE remote_stream_id=?').get(id)?.name;
    expect(lookup(101)).toBe('API live');
    const id = 12572943; // Legacy URL hash of http://cdn.example/live/news.ts
    expect(lookup(id)).toBe(live);
    await syncPlaylist(live);
    await apiSync([api, { stream_id: id, name: 'API collision' }]);
    expect(lookup(id)).toBe(live);
    expect(lookup(102)).toBeUndefined();
    expect(memDb.prepare('SELECT id FROM provider_channels WHERE name=?').get(movie)).toBeDefined();
    await syncPlaylist(movie);
    await syncPlaylist(movie);
    expect(lookup(id)).toBeUndefined();
    await apiSync([api, { stream_id: id, name: 'API collision' }]);
    await syncPlaylist(live);
    expect(lookup(id)).toBe('API collision');
    expect(lookup(101)).toBe('API live');
  });

  it('reports a fully delivered catalog as success', async () => {
    xtreamState.error = null;
    xtreamState.channels = [{ name: 'Channel', stream_id: 101, category_id: 10, stream_icon: '', epg_channel_id: '', stream_type: 'live' }];
    routeFetch({
      get_live_categories: [{ category_id: 10, category_name: 'News' }],
      get_vod_streams: [],
      get_vod_categories: [],
      get_series: [],
      get_series_categories: [],
    });
    const startedAt = Math.floor(Date.now() / 1000);
    const result = await performSync(7, 1, { mode: 'manual', actor });

    expect(result.status).toBe('success');
    expect(logs()[0].status).toBe('success');
    expect(config().last_sync).toBeGreaterThanOrEqual(startedAt);
  });

  it('counts wrong-owner and wrong-type targets once and excludes unassigned mappings', async () => {
    memDb.exec(`
      INSERT INTO user_categories (id,user_id,name,type) VALUES (10,2,'Foreign','live'),(11,1,'Movies','movie');
      INSERT INTO category_mappings (provider_id,user_id,provider_category_id,user_category_id,category_type)
        VALUES (7,1,1,10,'live'),(7,1,2,11,'live'),(7,1,3,NULL,'live');
    `);
    const warn = vi.spyOn(console, 'warn');
    try {
      await syncPlaylist(live);
      expect(warn).toHaveBeenCalledWith('Ignored 2 invalid category mapping target(s) for provider 7');
    } finally {
      warn.mockRestore();
    }
  });

  it('refuses a cross-owner run whose approval was revoked while fetching', async () => {
    // The transaction creates assignments with granted_by_admin = 1 and clears
    // authorization_revoked, so acting on the pre-fetch decision would silently
    // re-establish a grant an administrator had just withdrawn.
    memDb.prepare('INSERT INTO users (id, username) VALUES (2, ?)').run('borrower');
    memDb.prepare(`INSERT INTO sync_configs
                     (id, provider_id, user_id, enabled, sync_interval, auto_add_channels,
                      auto_add_categories, last_sync, next_sync, sync_series_episodes, granted_by_admin)
                   VALUES (2, 7, 2, 1, 'daily', 1, 1, 111, 222, 0, 1)`).run();

    xtreamState.error = null;
    xtreamState.channels = [];
    hooks.beforeSeries = () => {
      // Administrator revokes the approval while the catalog is in flight.
      memDb.prepare('UPDATE sync_configs SET granted_by_admin = 0, enabled = 0 WHERE id = 2').run();
    };
    routeFetch({
      get_live_categories: [],
      get_vod_streams: [],
      get_vod_categories: [],
      get_series: [],
      get_series_categories: [],
    });

    const result = await performSync(7, 2, { mode: 'scheduled' });

    expect(result.status).toBe('error');
    expect(result.errorMessage).toMatch(/revoked/i);
    expect(memDb.prepare('SELECT COUNT(*) c FROM user_channels').get().c).toBe(0);
  });

  it('survives a provider that is deleted while its catalog is fetched', async () => {
    xtreamState.error = null;
    xtreamState.channels = [];
    hooks.beforeSeries = () => {
      memDb.prepare('DELETE FROM sync_configs WHERE provider_id = 7').run();
      memDb.prepare('DELETE FROM providers WHERE id = 7').run();
    };
    routeFetch({
      get_live_categories: [],
      get_vod_streams: [],
      get_vod_categories: [],
      get_series: [],
      get_series_categories: [],
    });

    const result = await performSync(7, 1, { mode: 'manual', actor });

    expect(result.status).toBe('error');
    expect(result.errorMessage).toMatch(/removed/i);
    // The old code inserted into sync_logs regardless and hit
    // SQLITE_CONSTRAINT_FOREIGNKEY twice, the second time escaping performSync.
    expect(logs()).toHaveLength(0);
  });

  it('moves next_sync when the provider lock refuses a scheduled run', async () => {
    // A refused lock returns before finishSyncRun, so nothing used to move
    // next_sync and the scheduler re-selected the same config on every 60s tick
    // for as long as the conflict lasted — with no sync_logs row recording it.
    clearProviderLocks();
    const now = Math.floor(Date.now() / 1000);
    const held = acquireProviderLock(7, 'delete');
    try {
      const result = await performSync(7, 1, { mode: 'scheduled' });

      expect(result.status).toBe('locked');
      expect(config().next_sync).toBeGreaterThan(now);
      expect(config().next_sync).toBeLessThanOrEqual(now + 300);
      // Nothing was attempted, so the run is neither a failure nor a data point
      // for the backoff, and last_sync still records the last delivering run.
      expect(logs()).toHaveLength(0);
      expect(config().last_sync).toBe(111);
    } finally {
      held.release();
      clearProviderLocks();
    }
  });

  it('leaves the schedule alone when a manual run is refused', async () => {
    // A manual run reports the conflict to its caller and nobody retries it, so
    // clicking "sync now" during a delete must not push the scheduled run out.
    clearProviderLocks();
    const held = acquireProviderLock(7, 'delete');
    try {
      const result = await performSync(7, 1, { mode: 'manual', actor });

      expect(result.status).toBe('locked');
      expect(config().next_sync).toBe(222);
    } finally {
      held.release();
      clearProviderLocks();
    }
  });

  it('finishSyncRun never throws when the log target is gone', () => {
    memDb.prepare('DELETE FROM sync_configs WHERE provider_id = 7').run();
    memDb.prepare('DELETE FROM providers WHERE id = 7').run();
    expect(() => finishSyncRun({
      providerId: 7, userId: 1, startTime: 123, config: null,
      status: 'error', errorMessage: 'boom',
    })).not.toThrow();
    expect(logs()).toHaveLength(0);
  });

  it('finishSyncRun updates the schedule before writing the log', () => {
    // A failing log insert must not leave next_sync behind: the scheduler would
    // otherwise restart the provider every minute.
    memDb.prepare('DELETE FROM users WHERE id = 1').run();
    const cfg = config();
    finishSyncRun({
      providerId: 7, userId: 1, startTime: 123, config: cfg,
      status: 'error', errorMessage: 'boom',
    });
    expect(config().next_sync).not.toBe(222);
    expect(logs()).toHaveLength(0);
  });
});
