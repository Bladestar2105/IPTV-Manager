import { migrateSeriesEpisodes } from '../src/database/migrationCatalog.js';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';

const { fetchSafe } = vi.hoisted(() => ({ fetchSafe: vi.fn() }));
const memDb = new Database(':memory:');

vi.mock('../src/database/db.js', () => ({ default: memDb, initDb: vi.fn(), openDbConnection: () => memDb }));
vi.mock('../src/utils/network.js', async importOriginal => ({ ...(await importOriginal()), fetchSafe }));
vi.mock('../src/utils/crypto.js', () => ({ decrypt: v => v, encrypt: v => v }));
vi.mock('../src/services/cacheService.js', () => ({ clearChannelsCache: vi.fn() }));

const { syncSeriesEpisode, syncSeriesEpisodes } = await import('../src/services/seriesSyncService.js');
const { acquireSourceLock, clearProviderLocks, resetProviderLockState } =
  await import('../src/services/providerLockService.js');

const SOURCE = 'http://panel.example:80';

memDb.exec(`
  CREATE TABLE providers (id INTEGER PRIMARY KEY, name TEXT, url TEXT, username TEXT, password TEXT, user_id INTEGER, backup_urls TEXT);
  CREATE TABLE provider_channels (
    id INTEGER PRIMARY KEY AUTOINCREMENT, provider_id INTEGER, remote_stream_id INTEGER,
    name TEXT, stream_type TEXT, metadata TEXT
  );
  CREATE TABLE user_channels (id INTEGER PRIMARY KEY);
  CREATE TABLE sync_configs (provider_id INTEGER UNIQUE);
  CREATE TABLE sync_logs (id INTEGER PRIMARY KEY, provider_id INTEGER, status TEXT);
`);
migrateSeriesEpisodes(memDb);

function seedSeries(count) {
  const insert = memDb.prepare(
    "INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type) VALUES (1, ?, ?, 'series')"
  );
  memDb.transaction(() => {
    for (let i = 1; i <= count; i++) insert.run(i, `Series ${i}`);
  })();
}

function seedSharedSeries(count) {
  seedSeries(count);
  memDb.prepare('INSERT INTO providers (id, name, url, username, password, user_id) VALUES (2, ?, ?, ?, ?, 1)')
    .run('sibling', `${SOURCE}/`, 'healthy', 'p2');
  memDb.exec(`
    INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type)
    SELECT 2, remote_stream_id, name, stream_type FROM provider_channels WHERE provider_id = 1;
  `);
}

const aborted = () => {
  const error = new Error('The operation was aborted.');
  error.name = 'AbortError';
  return error;
};

describe('episode sync back-off', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('EPISODE_SYNC_MIN_INTERVAL_MS', '1');
    vi.stubEnv('EPISODE_SYNC_MAX_REQUESTS_PER_RUN', '1000');
    resetProviderLockState();
    clearProviderLocks();
    for (const table of ['sync_logs', 'sync_configs', 'provider_episode_sync', 'provider_series_state', 'provider_series_episodes', 'provider_channels', 'providers']) {
      memDb.prepare(`DELETE FROM ${table}`).run();
    }
    memDb.prepare('INSERT INTO providers (id, name, url, username, password, user_id) VALUES (1, ?, ?, ?, ?, 1)')
      .run('panel', SOURCE, 'u', 'p');
  });

  afterAll(() => {
    vi.unstubAllEnvs();
    memDb.close();
  });

  const success = () => ({ ok: true, json: async () => ({ episodes: { 1: [{ id: 101 }] } }) });
  const urls = () => fetchSafe.mock.calls.map(([url]) => new URL(url));

  it('paces starts, counts sibling retries against the same budget and resumes past failures', async () => {
    seedSharedSeries(6);
    vi.stubEnv('EPISODE_SYNC_MAX_REQUESTS_PER_RUN', '4');
    vi.stubEnv('EPISODE_SYNC_MIN_INTERVAL_MS', '250');
    vi.useFakeTimers();
    try {
      const starts = [];
      fetchSafe.mockImplementation(async () => {
        starts.push(Date.now());
        return { ok: false, status: 503 };
      });
      const run = syncSeriesEpisodes(1);
      await vi.advanceTimersByTimeAsync(2000);
      expect(await run).toMatchObject({ total: 6, synced: 0, requests: 4, gaveUp: false });
      expect(starts.map(t => t - starts[0])).toEqual([0, 250, 500, 750]);
      expect(urls().some(url => url.searchParams.get('username') === 'healthy')).toBe(true);

      const firstIds = new Set(urls().map(url => url.searchParams.get('series_id')));
      fetchSafe.mockClear().mockImplementation(success);
      const second = syncSeriesEpisodes(1);
      await vi.advanceTimersByTimeAsync(2000);
      expect(await second).toMatchObject({ synced: 4, requests: 4 });
      expect(firstIds.has(urls()[0].searchParams.get('series_id'))).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('counts failures across short runs, pauses the failing account and lets a healthy sibling continue', async () => {
    seedSeries(2);
    fetchSafe.mockResolvedValue({ ok: false, status: 503 });
    for (let i = 0; i < 2; i++) expect((await syncSeriesEpisodes(1)).gaveUp).toBe(false);
    memDb.exec(`INSERT INTO providers (id, name, url, username, password) VALUES (2,'sibling','http://panel.example','healthy','p');
      INSERT INTO provider_channels (provider_id, remote_stream_id, stream_type) VALUES (2, 42, 'series');`);
    fetchSafe.mockImplementation(async url => url.includes('healthy') ? success() : { ok: false, status: 503 });
    expect(await syncSeriesEpisodes(1)).toMatchObject({ synced: 1, gaveUpProviders: 1, gaveUp: false });
    fetchSafe.mockClear();
    memDb.exec("INSERT INTO provider_channels (provider_id, remote_stream_id, stream_type) VALUES (2, 43, 'series')");
    expect((await syncSeriesEpisodes(2)).synced).toBe(1);
    expect(urls().map(u => u.searchParams.get('username'))).toEqual(['healthy']);
    memDb.exec('UPDATE provider_episode_sync SET retry_at = 0');
    fetchSafe.mockImplementation(success);
    expect((await syncSeriesEpisodes(1)).synced).toBe(2);
  });

  it('does not use a failed or disabled sibling, even if its previous catalog is cached', async () => {
    seedSharedSeries(3);
    memDb.exec("INSERT INTO sync_logs (provider_id,status) VALUES (1,'error')");
    fetchSafe.mockImplementation(success);
    expect((await syncSeriesEpisodes(2)).synced).toBe(3);
    memDb.exec(`DELETE FROM provider_series_state;
      INSERT INTO sync_configs (provider_id, sync_series_episodes) VALUES (2,0)`);
    fetchSafe.mockClear();
    await syncSeriesEpisodes(1);
    expect(fetchSafe).not.toHaveBeenCalled();
  });

  it.each(['catalog error', 'address change'])('stops issuing requests after a concurrent %s', async reason => {
    seedSeries(8);
    fetchSafe.mockImplementation(async () => {
      if (reason === 'catalog error') memDb.exec("INSERT INTO sync_logs (provider_id,status) VALUES (1,'error')");
      else memDb.exec("UPDATE providers SET url = 'https://new.example'");
      return success();
    });
    await syncSeriesEpisodes(1);
    expect(fetchSafe).toHaveBeenCalledTimes(1);
    if (reason === 'address change') {
      expect(memDb.prepare('SELECT * FROM provider_series_state').all()).toEqual([]);
      expect(memDb.prepare('SELECT * FROM provider_series_episodes').all()).toEqual([]);
    }
  });

  it('uses the catalog backup only for accounts that configured it and keeps the primary cache key', async () => {
    seedSharedSeries(1);
    memDb.exec(`UPDATE providers SET backup_urls = '["https://backup.test/alt/"]' WHERE id = 1`);
    fetchSafe.mockImplementation(async url => url.includes('healthy') ? success() : { ok: false, status: 401 });
    expect((await syncSeriesEpisodes(1, 'https://backup.test/alt')).synced).toBe(1);
    expect(urls().map(u => [u.host, u.pathname, u.searchParams.get('username')])).toEqual([
      ['backup.test', '/alt/player_api.php', 'u'], ['panel.example', '/player_api.php', 'healthy'],
    ]);
    expect(memDb.prepare('SELECT source_key FROM provider_series_state').get().source_key).toBe(SOURCE);
    memDb.exec('DELETE FROM provider_series_state');
    fetchSafe.mockClear().mockImplementation(success);
    await syncSeriesEpisodes(1, 'https://unconfigured.test');
    expect(urls()[0].host).toBe('panel.example');
  });

  it('uses a shared working backup for sibling-only series with the sibling login', async () => {
    seedSeries(1);
    memDb.exec(`INSERT INTO providers (id, name, url, username, password) VALUES (2,'sibling','http://panel.example','other','pw');
      UPDATE providers SET backup_urls = '["https://backup.test/alt/"]';
      INSERT INTO provider_channels (provider_id, remote_stream_id, stream_type) VALUES (2, 42, 'series');`);
    fetchSafe.mockImplementation(async url => url.startsWith('https://backup.test/alt/') ? success() : { ok: false, status: 503 });
    expect(await syncSeriesEpisodes(1, 'https://backup.test/alt')).toMatchObject({ synced: 2, requests: 2 });
    expect(urls().map(u => [u.host, u.searchParams.get('series_id'), u.searchParams.get('username')])).toEqual([
      ['backup.test', '1', 'u'], ['backup.test', '42', 'other'],
    ]);
  });

  it('discards a late on-demand reply after a provider move', async () => {
    seedSeries(1);
    fetchSafe.mockImplementation(async () => {
      memDb.exec("UPDATE providers SET url = 'https://new.example'");
      return success();
    });
    expect(await syncSeriesEpisode(1, 1)).toMatchObject({ synced: 0 });
    expect(memDb.prepare('SELECT * FROM provider_series_episodes').all()).toEqual([]);
  });

  it('reads the series of a panel without making SQLite sort them', async () => {
    // The queue used to come from one query ordered by
    // `CASE WHEN provider_id = ? THEN 0 ELSE 1`, which makes SQLite build a temp
    // B-tree over the whole union before it yields a row — on the deployment
    // this was written for, 403,763 rows carrying 87.6 MiB of metadata, which
    // also defeats the point of iterating instead of materializing.
    memDb.exec('CREATE INDEX IF NOT EXISTS idx_pc_prov_type ON provider_channels(provider_id, stream_type)');
    memDb.prepare('INSERT INTO providers (id, name, url, username, password, user_id) VALUES (2, ?, ?, ?, ?, 1)')
      .run('sibling', `${SOURCE}/`, 'u2', 'p2');
    seedSeries(5);
    fetchSafe.mockImplementation(async () => ({
      ok: true,
      json: async () => ({ info: { name: 'x' }, episodes: { 1: [{ id: 1, episode_num: 1, title: 't' }] } }),
    }));

    const prepared = [];
    const original = memDb.prepare.bind(memDb);
    const spy = vi.spyOn(memDb, 'prepare').mockImplementation(sql => { prepared.push(sql); return original(sql); });
    try {
      await syncSeriesEpisodes(1);
    } finally {
      spy.mockRestore();
    }

    const seriesReads = prepared.filter(sql =>
      /SELECT[\s\S]*remote_stream_id[\s\S]*FROM provider_channels/i.test(sql) && /stream_type = 'series'/i.test(sql));
    expect(seriesReads.length).toBeGreaterThan(0);
    for (const sql of seriesReads) {
      const plan = memDb.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...new Array((sql.match(/\?/g) || []).length).fill(1));
      const detail = plan.map(row => row.detail).join(' | ');
      expect(detail).not.toMatch(/TEMP B-TREE/i);
      expect(detail).toMatch(/idx_pc_prov_type/);
    }
  }, 20000);

  it('stops a run against an upstream that answers nothing', async () => {
    // Production ground 36,086 series at one 30s timeout each, ~20 hours of
    // failing requests and 30 log lines per minute.
    seedSeries(400);
    fetchSafe.mockImplementation(async () => { throw aborted(); });

    const result = await syncSeriesEpisodes(1);

    expect(result.gaveUp).toBe(true);
    expect(result.synced).toBe(0);
    // Bounded by the consecutive-failure limit plus the in-flight requests of
    // the other workers, nowhere near the 400 queued series.
    expect(fetchSafe.mock.calls.length).toBeLessThan(60);
  }, 20000);

  it('keeps going when failures are interspersed with successes', async () => {
    seedSeries(60);
    let call = 0;
    fetchSafe.mockImplementation(async () => {
      call++;
      if (call % 3 === 0) throw aborted();
      return {
        ok: true,
        json: async () => ({ info: { name: 'x' }, episodes: { 1: [{ id: call, episode_num: 1, title: 't' }] } }),
      };
    });

    const result = await syncSeriesEpisodes(1);

    expect(result.gaveUp).toBeFalsy();
    expect(result.synced).toBeGreaterThan(30);
    expect(fetchSafe.mock.calls.length).toBe(60);
  }, 20000);

  it('gives up on a panel that refuses every request with an HTTP error', async () => {
    // A fast 429/5xx was a silent per-series skip, so a refusing panel still
    // received one request for every queued series.
    seedSeries(400);
    fetchSafe.mockImplementation(async () => ({ ok: false, status: 429, headers: { get: () => null } }));

    const result = await syncSeriesEpisodes(1);

    expect(result.gaveUp).toBe(true);
    expect(fetchSafe.mock.calls.length).toBeLessThan(60);
  }, 20000);

  it('does not give up because the local database is contended', async () => {
    // SQLITE_BUSY says the database is busy, not that the panel is down.
    // Counting it would drop the queue and blame the wrong side.
    seedSeries(400);
    fetchSafe.mockImplementation(async () => ({
      ok: true,
      json: async () => ({ info: { name: 'x' }, episodes: { 1: [{ id: 1, episode_num: 1, title: 't' }] } }),
    }));
    const original = memDb.prepare.bind(memDb);
    const spy = vi.spyOn(memDb, 'prepare').mockImplementation(sql => {
      if (/INSERT INTO provider_series_episodes/i.test(sql)) {
        return { run: () => { const e = new Error('database is locked'); e.code = 'SQLITE_BUSY'; throw e; } };
      }
      return original(sql);
    });
    try {
      const result = await syncSeriesEpisodes(1);
      expect(result.gaveUp).toBeFalsy();
      expect(result.dbFailures).toBeGreaterThan(0);
      // The whole queue was attempted rather than abandoned after 25 rows.
      expect(fetchSafe.mock.calls.length).toBe(400);
    } finally {
      spy.mockRestore();
    }
  }, 30000);

  it('does not cool the panel down because one account stopped working', async () => {
    // A lapsed subscription answers every request with an error while the panel
    // is healthy. Counting those against the panel ended the run for every
    // other account on it — and since a failed series never gets a state row,
    // that account's series are re-queued every cycle, so the panel would be
    // held back again and again on account of one dead login.
    memDb.prepare('INSERT INTO providers (id, name, url, username, password, user_id) VALUES (2, ?, ?, ?, ?, 1)')
      .run('lapsed account', `${SOURCE}/`, 'expired', 'p2');
    const insert = memDb.prepare(
      "INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type) VALUES (?, ?, ?, 'series')"
    );
    memDb.transaction(() => {
      for (let i = 1; i <= 40; i++) insert.run(2, 1000 + i, `Lapsed ${i}`);
      for (let i = 1; i <= 5; i++) insert.run(1, i, `Good ${i}`);
    })();
    fetchSafe.mockImplementation(async url => {
      if (url.includes('username=expired')) return { ok: false, status: 401, headers: { get: () => null } };
      return { ok: true, json: async () => ({ info: { name: 'x' }, episodes: { 1: [{ id: 1, episode_num: 1, title: 't' }] } }) };
    });

    const result = await syncSeriesEpisodes(1);

    expect(result.gaveUp).toBe(false);
    expect(result.gaveUpProviders).toBe(1);
    // The healthy account's series were still synced.
    expect(result.synced).toBe(5);
    // And the source is free for the next run rather than cooling down.
    expect(memDb.prepare('SELECT COUNT(*) c FROM provider_locks').get().c).toBe(0);
  }, 30000);

  it.each([401, 403, 200])('retries shared series through an entitled sibling after an account returns HTTP %s', async status => {
    seedSharedSeries(40);
    fetchSafe.mockImplementation(async url => {
      const params = new URL(url).searchParams;
      if (params.get('username') === 'u') {
        return { ok: status === 200, status, json: async () => ({ user_info: { auth: 0 } }) };
      }
      return {
        ok: true,
        json: async () => ({ episodes: { 1: [{ id: Number(params.get('series_id')) + 1000, season: 1, episode_num: 1 }] } }),
      };
    });

    const result = await syncSeriesEpisodes(1);

    expect(result).toMatchObject({ synced: 40, failed: 0, abandoned: 0, total: 40, gaveUp: false, gaveUpProviders: 1, dbFailures: 0 });
    const requests = fetchSafe.mock.calls.map(([url]) => new URL(url).searchParams);
    expect(requests.filter(params => params.get('username') === 'healthy')).toHaveLength(40);
    // Once the bad account exhausts its budget, remaining series still use B.
    expect(requests.filter(params => params.get('username') === 'u').length).toBeLessThan(40);
    expect(memDb.prepare('SELECT COUNT(*) c FROM provider_series_state').get().c).toBe(40);
    expect(memDb.prepare('SELECT COUNT(*) c FROM provider_series_episodes WHERE source_key = ?').get(SOURCE).c).toBe(40);
    expect(memDb.prepare('SELECT series_remote_id, remote_episode_id FROM provider_series_episodes ORDER BY series_remote_id DESC LIMIT 1').get())
      .toEqual({ series_remote_id: 40, remote_episode_id: 1040 });
    const next = acquireSourceLock(SOURCE, 'episodes');
    expect(next).not.toBeNull();
    next.release();
  });

  it('counts each shared series once when every eligible account fails', async () => {
    seedSharedSeries(40);
    fetchSafe.mockResolvedValue({ ok: false, status: 401 });

    const result = await syncSeriesEpisodes(1);

    expect(result).toMatchObject({ synced: 0, total: 40, gaveUp: true, gaveUpProviders: 2, dbFailures: 0 });
    expect(result.failed).toBeGreaterThan(0);
    expect(result.abandoned).toBeGreaterThan(0);
    expect(result.failed + result.abandoned).toBe(40);
    expect(fetchSafe.mock.calls.length).toBeLessThan(80);
    expect(memDb.prepare('SELECT COUNT(*) c FROM provider_series_episodes').get().c).toBe(0);
    expect(acquireSourceLock(SOURCE, 'episodes')).toBeNull();
  });

  it('does not try another account after a real local SQLite write failure', async () => {
    seedSharedSeries(1);
    memDb.prepare('INSERT INTO provider_series_episodes (source_key, series_remote_id, remote_episode_id) VALUES (?, 1, 900)')
      .run(SOURCE);
    memDb.exec(`CREATE TEMP TRIGGER reject_episode_write BEFORE INSERT ON provider_series_episodes
      BEGIN SELECT RAISE(ABORT, 'episode write rejected'); END;`);
    fetchSafe.mockResolvedValue({ ok: true, json: async () => ({ episodes: { 1: [{ id: 1001 }] } }) });
    try {
      const result = await syncSeriesEpisodes(1);

      expect(result).toMatchObject({ synced: 0, failed: 1, abandoned: 0, total: 1, dbFailures: 1, gaveUp: false, gaveUpProviders: 0 });
      expect(fetchSafe).toHaveBeenCalledTimes(1);
      expect(memDb.prepare('SELECT remote_episode_id FROM provider_series_episodes').all()).toEqual([{ remote_episode_id: 900 }]);
      expect(memDb.prepare('SELECT COUNT(*) c FROM provider_series_state').get().c).toBe(0);
      const next = acquireSourceLock(SOURCE, 'episodes');
      expect(next).not.toBeNull();
      next.release();
    } finally {
      memDb.exec('DROP TRIGGER reject_episode_write');
    }
  });

  it('does not blame the panel for a local write failure with any SQLite code', async () => {
    // Classifying by "is this one of the three retryable codes" made a full
    // disk, an I/O error and a driver TypeError all look like an unanswering
    // panel, so SQLITE_FULL could cool a healthy upstream down for half an hour.
    seedSeries(400);
    fetchSafe.mockImplementation(async () => ({
      ok: true,
      json: async () => ({ info: { name: 'x' }, episodes: { 1: [{ id: 1, episode_num: 1, title: 't' }] } }),
    }));
    const original = memDb.prepare.bind(memDb);
    const spy = vi.spyOn(memDb, 'prepare').mockImplementation(sql => {
      if (/INSERT INTO provider_series_episodes/i.test(sql)) {
        return { run: () => { const e = new Error('database or disk is full'); e.code = 'SQLITE_FULL'; throw e; } };
      }
      return original(sql);
    });
    try {
      const result = await syncSeriesEpisodes(1);

      expect(result.gaveUp).toBe(false);
      expect(result.dbFailures).toBeGreaterThan(0);
      expect(memDb.prepare('SELECT COUNT(*) c FROM provider_locks').get().c).toBe(0);
    } finally {
      spy.mockRestore();
    }
  }, 30000);

  it('holds the source back after giving up so its siblings do not repeat the run', async () => {
    // The breaker was scoped to one run. Nine provider rows share one panel on
    // the affected deployment, so a dead host used to cost the full failure
    // budget once per sibling, per cycle: the lock frees, the next sibling takes
    // it and grinds through its own 25 timeouts against the same dead host.
    memDb.prepare('INSERT INTO providers (id, name, url, username, password, user_id) VALUES (2, ?, ?, ?, ?, 1)')
      .run('same panel, other account', `${SOURCE}/`, 'u2', 'p2');
    seedSeries(400);
    fetchSafe.mockImplementation(async () => { throw aborted(); });

    const first = await syncSeriesEpisodes(1);
    expect(first.gaveUp).toBe(true);
    const spent = fetchSafe.mock.calls.length;

    const sibling = await syncSeriesEpisodes(2);

    expect(sibling).toEqual({ skipped: true });
    expect(fetchSafe.mock.calls.length).toBe(spent);
  }, 30000);

  it('frees the source again as soon as the cooldown has run out', async () => {
    seedSeries(400);
    fetchSafe.mockImplementation(async () => { throw aborted(); });
    await syncSeriesEpisodes(1);

    // The cooldown is a lease, not a permanent block: expire it the way time
    // would and the next run proceeds.
    memDb.prepare('UPDATE provider_locks SET expires_at = 0').run();
    fetchSafe.mockClear();

    const second = await syncSeriesEpisodes(1);

    expect(second.gaveUp).toBe(true);
    expect(fetchSafe.mock.calls.length).toBeGreaterThan(0);
  }, 30000);

  it('does not start a second run for a panel another worker is syncing', async () => {
    seedSeries(10);
    fetchSafe.mockImplementation(async () => { throw aborted(); });

    // Nine of eleven providers share one panel on the affected deployment, and
    // the in-process guard cannot see a run in another cluster worker.
    const held = acquireSourceLock(SOURCE, 'episodes');
    expect(held).not.toBeNull();
    try {
      await expect(syncSeriesEpisodes(1)).resolves.toMatchObject({ skipped: true });
      expect(fetchSafe).not.toHaveBeenCalled();
    } finally {
      held.release();
    }

    // Released again: the next run proceeds.
    const after = await syncSeriesEpisodes(1);
    expect(after.skipped).toBeFalsy();
  }, 20000);

  it('releases the panel lock one failure below the pause threshold', async () => {
    seedSeries(4);
    fetchSafe.mockImplementation(async () => { throw aborted(); });
    await syncSeriesEpisodes(1);

    const again = acquireSourceLock(SOURCE, 'episodes');
    expect(again).not.toBeNull();
    again.release();
  }, 20000);

  it('pauses at exactly five consecutive failures and resets the count on success', async () => {
    seedSeries(4);
    fetchSafe.mockResolvedValue({ ok: false, status: 503 });
    expect((await syncSeriesEpisodes(1)).gaveUp).toBe(false);
    fetchSafe.mockImplementationOnce(success);
    expect((await syncSeriesEpisodes(1)).gaveUp).toBe(false);
    expect(memDb.prepare('SELECT failures FROM provider_episode_sync').get().failures).toBe(3);
    expect((await syncSeriesEpisodes(1)).gaveUp).toBe(true);
    expect(await syncSeriesEpisodes(1)).toEqual({ skipped: true });
  });
});
