import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import fs from 'node:fs';

const state = vi.hoisted(() => ({
  directory: require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'iptv-epg-race-')),
  worker: null,
}));
vi.mock('../../src/config/constants.js', () => ({
  DATA_DIR: state.directory, EPG_DB_PATH: `${state.directory}/epg.db`, BCRYPT_ROUNDS: 1,
}));
vi.mock('worker_threads', async () => {
  const { EventEmitter } = await import('node:events');
  return { Worker: class extends EventEmitter { constructor() { super(); state.worker = this; } } };
});
vi.mock('../../src/services/cacheService.js', () => ({ clearChannelsCache: vi.fn() }));
vi.mock('../../src/services/clientResourceService.js', () => ({ createEpgIconUrl: vi.fn() }));
vi.mock('../../src/services/epgService.js', () => ({ loadAllEpgChannels: vi.fn() }));

const { default: db, initDb } = await import('../../src/database/db.js');
const { autoMapping, manualMapping, deleteMapping, resetMapping } = await import('../../src/controllers/epgMappingController.js');
const response = () => ({ json: vi.fn(), status: vi.fn().mockReturnThis() });
beforeAll(() => {
  initDb(true);
  db.exec(`INSERT INTO users(id, username, password) VALUES(1, 'user', 'password');
    INSERT INTO providers(id, name, url, username, password, user_id) VALUES(1, 'Provider', 'https://provider.example', 'u', 'p', 1);
    INSERT INTO provider_channels(id, provider_id, remote_stream_id, name, stream_type) VALUES(1, 1, 10, 'Channel', 'live');`);
});
afterAll(() => { db.close(); fs.rmSync(state.directory, { recursive: true, force: true }); });

it('keeps a manual correction made while automatic matching was running and counts only inserted mappings', async () => {
  const user = { id: 1, is_admin: true, username: 'user' };
  const res = response();
  const pending = autoMapping({ body: { provider_id: 1 }, user, ip: '127.0.0.1' }, res);
  expect(state.worker).toBeTruthy();
  const manualRes = response();
  await manualMapping({ body: { provider_channel_id: 1, epg_channel_id: 'MANUAL' }, user, ip: '127.0.0.1' }, manualRes);
  state.worker.emit('message', { success: true, matched: 1, updates: [{ pid: 1, eid: 'AUTOMATIC' }] });
  await pending;
  expect(db.prepare('SELECT epg_channel_id FROM epg_channel_mappings WHERE provider_channel_id = 1').get())
    .toEqual({ epg_channel_id: 'MANUAL' });
  expect(res.json).toHaveBeenCalledWith({ success: true, matched: 0 });
});

it('allows a scoped stale mapping repair without overwriting a later manual correction', async () => {
  db.exec("UPDATE provider_channels SET epg_channel_id='old-id' WHERE id=1; UPDATE epg_channel_mappings SET epg_channel_id='old-id' WHERE provider_channel_id=1");
  const user = { id: 1, is_admin: true, username: 'user' };
  const res = response();
  state.worker = null;
  const pending = autoMapping({ body: { provider_id: 1 }, user, ip: '127.0.0.1' }, res);
  expect(state.worker).toBeTruthy();
  await manualMapping({ body: { provider_channel_id: 1, epg_channel_id: 'NEW-MANUAL' }, user, ip: '127.0.0.1' }, response());
  state.worker.emit('message', { success: true, updates: [{ pid: 1, eid: 'new-id' }] });
  await pending;
  expect(db.prepare('SELECT epg_channel_id FROM epg_channel_mappings WHERE provider_channel_id=1').get().epg_channel_id).toBe('NEW-MANUAL');
  expect(res.json).toHaveBeenCalledWith({ success: true, matched: 0 });
});

it('applies an unchanged stale mapping repair and invalidates every user cache', async () => {
  db.exec("UPDATE epg_channel_mappings SET epg_channel_id='old-id' WHERE provider_channel_id=1");
  const res = response();
  state.worker = null;
  const pending = autoMapping({ body: { provider_id: 1 }, user: { id: 1, is_admin: true, username: 'user' }, ip: '127.0.0.1' }, res);
  expect(state.worker).toBeTruthy();
  state.worker.emit('message', { success: true, updates: [{ pid: 1, eid: 'new-id' }] });
  await pending;
  expect(db.prepare('SELECT epg_channel_id FROM epg_channel_mappings WHERE provider_channel_id=1').get().epg_channel_id).toBe('new-id');
  expect(res.json).toHaveBeenCalledWith({ success: true, matched: 1 });
  const { clearChannelsCache } = await import('../../src/services/cacheService.js');
  expect(clearChannelsCache).toHaveBeenLastCalledWith();
});

it('drops a mapping proposal when the user loses its category assignment during matching', async () => {
  db.exec(`INSERT INTO user_categories(id,user_id,name) VALUES(1,1,'Live');
    INSERT INTO user_channels(user_category_id,provider_channel_id) VALUES(1,1);
    UPDATE epg_channel_mappings SET epg_channel_id='old-id' WHERE provider_channel_id=1;`);
  const res = response();
  const pending = autoMapping({ body: { category_id: 1 }, user: { id: 1, is_admin: false, username: 'user' }, ip: '127.0.0.1' }, res);
  db.exec('DELETE FROM user_channels WHERE user_category_id=1');
  state.worker.emit('message', { success: true, updates: [{ pid: 1, eid: 'new-id' }] });
  await pending;
  expect(db.prepare('SELECT epg_channel_id FROM epg_channel_mappings WHERE provider_channel_id=1').get().epg_channel_id).toBe('old-id');
  expect(res.json).toHaveBeenCalledWith({ success: true, matched: 0 });
});

it.each(['delete', 'provider reset'])('invalidates every user cache after a shared mapping %s', async operation => {
  db.prepare("INSERT INTO epg_channel_mappings(provider_channel_id,epg_channel_id) VALUES(1,'selected') ON CONFLICT(provider_channel_id) DO UPDATE SET epg_channel_id=excluded.epg_channel_id").run();
  const { clearChannelsCache } = await import('../../src/services/cacheService.js');
  clearChannelsCache.mockClear();
  const user = { id: 1, is_admin: true, username: 'user' };
  if (operation === 'delete') await deleteMapping({ params: { id: '1' }, user }, response());
  else await resetMapping({ body: { provider_id: 1 }, user, ip: '127.0.0.1' }, response());
  expect(db.prepare('SELECT COUNT(*) n FROM epg_channel_mappings').get().n).toBe(0);
  expect(clearChannelsCache).toHaveBeenLastCalledWith();
});
