import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import jwt from 'jsonwebtoken';
import { suiteClient } from '../fixtures/suiteClient.js';

vi.mock('systeminformation', () => ({ default: {
  currentLoad: vi.fn(async () => ({ currentLoad: 14.5, cpus: [{}, {}] })),
  cpu: vi.fn(async () => ({ cores: 4 })),
  mem: vi.fn(async () => ({ total: 1024, active: 256, available: 768 })),
  fsSize: vi.fn(async () => [{ mount: '/other', size: 40, used: 20 }, { mount: '/', size: 100, used: 70 }]),
  networkStats: vi.fn(async () => [{ iface: 'eth0', operstate: 'up', rx_bytes: 200, tx_bytes: 100 }])
} }));
const directory = mkdtempSync(join(tmpdir(), 'iptv-statistics-'));
process.env.DATA_DIR = directory;
const { default: si } = await import('systeminformation');
const { default: db, initDb } = await import('../../src/database/db.js');
const { default: epgDb, initEpgDb } = await import('../../src/database/epgDb.js');
const { default: app } = await import('../../src/app.js');
const { JWT_SECRET } = await import('../../src/utils/crypto.js');
const { default: streamManager } = await import('../../src/services/streamManager.js');
const { getStat, insertStat, updateStat, recordStreamStat } = await import('../../src/controllers/streamControllerHelpers.js');
const { resolveClientResource } = await import('../../src/services/clientResourceService.js');
const client = suiteClient(app);
const auth = is_admin => 'Bearer ' + jwt.sign({ id: 8, is_admin, token_version: 0 }, JWT_SECRET);
const stats = async () => (await client.get('/api/statistics').set('Authorization', auth(true)).expect(200)).body;
const resolveLogo = url => resolveClientResource({ params: { data: new URL(url).pathname.split('/')[4] }, query: {}, ip: '127.0.0.1' });

beforeAll(() => {
  initDb(true);
  initEpgDb();
  streamManager.init(db, null);
  db.exec(`
    INSERT INTO admin_users(id, username, password) VALUES (8, 'admin8', 'unused');
    INSERT INTO users(id, username, password, webui_access) VALUES (8, 'viewer', 'unused', 1);
    INSERT INTO providers(id, name, url, username, password, use_mapped_epg_icon)
      VALUES (1, 'Provider', 'https://provider.test/list.m3u', 'unused', 'unused', 1);
    INSERT INTO provider_channels(id, provider_id, remote_stream_id, name, logo) VALUES
      (11, 1, 41, 'News', '/news.png?token=private'),
      (12, 1, 42, 'Sports', 'https://cdn.test/sports.png');
    INSERT INTO epg_channel_mappings(provider_channel_id, epg_channel_id) VALUES (12, 'https://guide.test/secret');
    INSERT INTO epg_sources(id, name, url) VALUES (2, 'Guide', 'https://guide.test/list.xml');
  `);
});

beforeEach(() => {
  db.exec(`
    DELETE FROM stream_stats;
    DELETE FROM current_streams;
    INSERT INTO stream_stats(channel_id, views, last_viewed) VALUES (11, 4, 90), (11, 3, 80), (12, 5, 95);
  `);
  const insert = db.prepare(`INSERT INTO current_streams(id, user_id, username, provider_id, channel_name, start_time, worker_pid, playback_context)
    VALUES (?, 8, 'viewer', 1, ?, ?, ?, 'private-context')`);
  insert.run('first', 'News', Date.now() - 60000, process.pid);
  insert.run('second', 'News', Date.now() + 60000, process.pid);
  insert.run('third', 'Sports', null, process.pid);
  epgDb.exec(`INSERT OR REPLACE INTO epg_channels(id, source_type, source_id, logo)
    VALUES ('https://guide.test/secret', 'custom', 2, '/sports.png')`);
});

afterAll(() => {
  epgDb.close();
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

it('uses the latest duplicate row and counts a new view only after more than 60 seconds of inactivity', () => {
  db.exec('UPDATE stream_stats SET last_viewed = 940 WHERE channel_id = 11 AND views = 3');
  const rows = db.prepare('SELECT views, last_viewed FROM stream_stats WHERE channel_id = 11 ORDER BY id');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000_000);
  try {
    recordStreamStat(11, 'Live');
    expect(rows.all()).toEqual([{ views: 4, last_viewed: 90 }, { views: 3, last_viewed: 1000 }]);
    clock.mockReturnValue(1061_000);
    recordStreamStat(11, 'Live');
    expect(rows.all()).toEqual([{ views: 4, last_viewed: 90 }, { views: 4, last_viewed: 1061 }]);
  } finally {
    clock.mockRestore();
  }
});

it('rechecks the view window in SQLite when two workers decide to insert or increment on stale reads', () => {
  db.exec('DELETE FROM stream_stats');
  const rows = db.prepare('SELECT views, last_viewed FROM stream_stats WHERE channel_id = 11');
  // Both workers have read the empty table before either can write.
  expect(getStat(11)).toBeUndefined();
  insertStat(11, 1000);
  insertStat(11, 1000);
  expect(rows.all()).toEqual([{ views: 1, last_viewed: 1000 }]);
  const { id } = getStat(11);
  updateStat(1062, id);
  updateStat(1061, id);
  expect(rows.all()).toEqual([{ views: 2, last_viewed: 1062 }]);
});

it('retains the stream ledger and other measurements when independent OS probes fail', async () => {
  si.cpu.mockRejectedValueOnce(new Error('cpu unavailable'));
  si.mem.mockImplementationOnce(() => { throw new Error('memory unavailable'); });
  const { active_streams, system_info } = await stats();
  expect(active_streams).toHaveLength(3);
  expect(active_streams.find(s => s.id === 'first').duration).toBeGreaterThanOrEqual(60);
  expect(active_streams.find(s => s.id === 'second').duration).toBe(0);
  expect(active_streams.find(s => s.id === 'third').duration).toBeNull();
  expect(JSON.stringify(active_streams)).not.toMatch(/playback_context|private-context/);
  expect(system_info.cpu).toEqual({ utilization: '14.50', cores: 2 });
  expect(system_info.memory).toEqual({ total: null, used: null, free: null, utilization: null });
  expect(system_info.hdd).toEqual({ total: 100, used: 70, free: 30, utilization: '70.00' });
});

it('does not present missing values or impossible percentages as valid usage', async () => {
  si.currentLoad.mockResolvedValueOnce({ currentLoad: NaN });
  si.mem.mockResolvedValueOnce({ total: 0, active: 50 });
  si.fsSize.mockResolvedValueOnce([{ mount: '/', size: 100, used: 105, use: 105 }]);
  si.networkStats.mockRejectedValueOnce(new Error('no network'));
  const { system_info } = await stats();
  expect(system_info.cpu).toEqual({ utilization: null, cores: 4 });
  expect(system_info.memory.utilization).toBeNull();
  expect(system_info.hdd).toEqual({ total: 100, used: null, free: null, utilization: null });
  expect(system_info.bandwidth).toEqual({ rx_sec: null, tx_sec: null, rx_total: null, tx_total: null });
});

it('retains real zero usage and derives memory from available bytes when active is missing', async () => {
  si.cpu.mockResolvedValueOnce({ cores: -1 });
  si.currentLoad.mockResolvedValueOnce({ currentLoad: 0, cpus: [] });
  si.mem.mockResolvedValueOnce({ total: 1024, available: 768 });
  si.fsSize.mockResolvedValueOnce([{ mount: '/data', size: 100, used: 0 }]);
  si.networkStats.mockResolvedValueOnce([{ iface: 'eth9', operstate: 'up', rx_bytes: -1, tx_bytes: NaN }])
    .mockResolvedValueOnce([{ iface: 'eth0', operstate: 'up', rx_bytes: 200, tx_bytes: 100, rx_sec: 0, tx_sec: 0 }]);
  expect((await stats()).system_info).toEqual({
    cpu: { utilization: '0.00', cores: null },
    memory: { total: 1024, used: 256, free: 768, utilization: '25.00' },
    hdd: { total: 100, used: 0, free: 100, utilization: '0.00' },
    bandwidth: { rx_sec: 0, tx_sec: 0, rx_total: 0, tx_total: 0 }
  });
});

it('excludes loopback and down links, tracks one interface at a time and rebases reset counters', async () => {
  const sample = (iface, rx_bytes, tx_bytes) => ({ iface, operstate: 'up', rx_bytes, tx_bytes, rx_sec: -1, tx_sec: 1.25 });
  si.networkStats.mockResolvedValueOnce([sample('eth2', 200, 100)]);
  expect((await stats()).system_info.bandwidth).toMatchObject({ rx_total: 0, tx_total: 0 });
  si.networkStats.mockResolvedValueOnce([sample('lo0', 800, 900)]).mockResolvedValueOnce([
    sample('lo', 800, 900), { ...sample('eth1', 400, 400), operstate: 'down' }, sample('eth2', 250, 300)
  ]);
  expect((await stats()).system_info.bandwidth).toEqual({ rx_sec: null, tx_sec: 1.25, rx_total: 50, tx_total: 200 });
  expect(si.networkStats).toHaveBeenLastCalledWith('*');
  si.networkStats.mockResolvedValueOnce([sample('eth2', 25, 350)]);
  expect((await stats()).system_info.bandwidth).toMatchObject({ rx_total: 0, tx_total: 250 });
  si.networkStats.mockResolvedValueOnce([sample('eth2', 50, 370)]);
  expect((await stats()).system_info.bandwidth).toMatchObject({ rx_total: 25, tx_total: 270 });
  si.networkStats.mockResolvedValueOnce([sample('en0', 900, 800)]);
  expect((await stats()).system_info.bandwidth).toMatchObject({ rx_total: 0, tx_total: 0 });
});

it('merges duplicate view counts and grants provider and current guide artwork without leaking upstream URLs', async () => {
  const { top_channels, active_streams } = await stats();
  expect(top_channels).toMatchObject([{ channel_id: 11, name: 'News', views: 7, last_viewed: 90 }, { channel_id: 12, name: 'Sports', views: 5, last_viewed: 95 }]);
  expect(JSON.stringify([top_channels, active_streams])).not.toMatch(/provider\.test|guide\.test|cdn\.test|private|provider_url/);
  for (const logo of [top_channels[0].logo, active_streams.find(s => s.id === 'first').logo]) {
    expect(await resolveLogo(logo)).toMatchObject({ kind: 'image', providerId: 1, url: 'https://provider.test/news.png?token=private' });
  }
  epgDb.exec("UPDATE epg_channels SET logo = '/new.png'");
  for (const logo of [top_channels[1].logo, active_streams.find(s => s.id === 'third').logo]) {
    expect(await resolveLogo(logo)).toMatchObject({ kind: 'image', url: 'https://guide.test/new.png' });
  }
  epgDb.exec('DELETE FROM epg_channels');
  expect(await resolveLogo(top_channels[1].logo)).toBeNull();
  expect(await resolveLogo((await stats()).top_channels[1].logo)).toMatchObject({ providerId: 1, url: 'https://cdn.test/sports.png' });
  db.exec('BEGIN');
  try {
    db.exec('DELETE FROM providers WHERE id = 1');
    expect(await resolveLogo(top_channels[0].logo)).toBeNull();
  } finally {
    db.exec('ROLLBACK');
  }
});

it('requires an authenticated administrator, resets only channel views and terminates only the selected stream', async () => {
  for (const [method, suffix] of [['get', ''], ['post', '/reset'], ['post', '/streams/first/terminate']]) {
    await client[method]('/api/statistics' + suffix).expect(401);
    await client[method]('/api/statistics' + suffix).set('Authorization', auth(false)).expect(403, { error: 'Access denied' });
  }
  expect((await stats()).top_channels).toHaveLength(2);
  await client.post('/api/statistics/reset').set('Authorization', auth(true)).expect(200, { success: true });
  expect(await stats()).toMatchObject({ top_channels: [], active_streams: expect.any(Array) });
  expect(await streamManager.getAll()).toHaveLength(3);
  await client.post('/api/statistics/streams/first/terminate').set('Authorization', auth(true)).expect(200, { success: true });
  expect((await streamManager.getAll()).map(s => s.id).sort()).toEqual(['second', 'third']);
  await client.post('/api/statistics/streams/first/terminate').set('Authorization', auth(true)).expect(404);
});
