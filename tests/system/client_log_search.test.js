import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';

const directory = mkdtempSync(join(tmpdir(), 'iptv-client-log-search-'));
const previousDataDir = process.env.DATA_DIR;
process.env.DATA_DIR = directory;
const { default: db, initDb } = await import('../../src/database/db.js');
const { default: epgDb } = await import('../../src/database/epgDb.js');
const { generateToken } = await import('../../src/services/authService.js');
const { default: app } = await import('../../src/app.js');
const endpoint = '/api/client-logs/search';
let adminToken;
let userToken;
let insertLog;

beforeAll(() => {
  initDb(true);
  const admin = db.prepare('INSERT INTO admin_users (username, password) VALUES (?, ?)').run('admin', 'unused');
  const user = db.prepare('INSERT INTO users (username, password) VALUES (?, ?)').run('user', 'unused');
  adminToken = generateToken({ id: admin.lastInsertRowid, username: 'admin', is_admin: true, is_active: 1 });
  userToken = generateToken({ id: user.lastInsertRowid, username: 'user', is_admin: false, is_active: 1 });
  insertLog = db.prepare('INSERT INTO client_logs (level, message, stack, user_agent, timestamp) VALUES (?, ?, ?, ?, ?)');
});

beforeEach(() => db.prepare('DELETE FROM client_logs').run());

afterAll(() => {
  db.close();
  epgDb.close();
  rmSync(directory, { recursive: true, force: true });
  if (previousDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = previousDataDir;
});

const latestId = () => db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM client_logs').get().id;
const search = (filters = {}) => request(app).post(endpoint).auth(adminToken, { type: 'bearer' }).send(filters);

it('masks known URL credentials in incoming client fields before truncation', async () => {
  await request(app).post('/api/client-logs').send({
    message: 'Failed https://name:private@' + 'x'.repeat(510) + '@provider.test/feed',
    stack: 'at /live/name/private/1.ts?token=private',
    user_agent: 'test?password=private'
  }).expect(200);
  expect(db.prepare('SELECT message, stack, user_agent FROM client_logs').get()).toEqual({
    message: 'Failed https://********@provider.test/feed',
    stack: 'at /live/name/********/1.ts?token=********',
    user_agent: 'test?password=********'
  });
});

it('allows only administrators to search client logs', async () => {
  await request(app).post(endpoint).send({}).expect(401);
  await request(app).post(endpoint).auth(userToken, { type: 'bearer' }).send({}).expect(403);
  await search().expect(200, { logs: [], snapshot: latestId(), hasMore: false });
});

it('groups exact messages and stacks across browsers and breaks timestamp ties by row ID', async () => {
  insertLog.run('error', 'Offline', null, 'First browser', 100);
  insertLog.run('error', 'Offline', '', 'Second browser', 110);
  insertLog.run('error', 'Offline', '', 'Most recent browser', 110);
  insertLog.run('error', 'Offline', 'Other stack', 'Stack browser', 110);
  insertLog.run('warn', 'Offline', '', 'Warning browser', 100);
  insertLog.run('error', 'offline', '', 'Lowercase browser', 100);
  insertLog.run('error', 'Offline', '', 'Older timestamp', 105);

  await search().expect(200, { logs: [
    { level: 'error', message: 'Offline', stack: 'Other stack', user_agent: 'Stack browser', count: 1, first_seen: 110, last_seen: 110 },
    { level: 'error', message: 'Offline', stack: '', user_agent: 'Most recent browser', count: 4, first_seen: 100, last_seen: 110 },
    { level: 'error', message: 'offline', stack: '', user_agent: 'Lowercase browser', count: 1, first_seen: 100, last_seen: 100 },
    { level: 'warn', message: 'Offline', stack: '', user_agent: 'Warning browser', count: 1, first_seen: 100, last_seen: 100 },
  ], snapshot: latestId(), hasMore: false });
});

it('applies date, level and browser search filters before counting or picking a browser', async () => {
  insertLog.run('error', 'Offline', '', 'Résumé 1', 99);
  insertLog.run('error', 'Offline', '', 'Résumé 2', 100);
  insertLog.run('error', 'Offline', '', 'RÉSUMÉ 3', 105);
  insertLog.run('error', 'Offline', '', 'Résumé 4', 110);
  insertLog.run('error', 'Offline', '', 'Other browser', 110);
  insertLog.run('error', 'Offline', '', 'Résumé 5', 111);
  insertLog.run('warn', 'Offline', '', 'Résumé 6', 106);

  await search({ level: 'error', from: 100, to: 110, search: 'résumé' }).expect(200, {
    logs: [{ level: 'error', message: 'Offline', stack: '', user_agent: 'Résumé 4', count: 3, first_seen: 100, last_seen: 110 }],
    snapshot: latestId(), hasMore: false,
  });
});

it('searches message, stack and browser text with Unicode case-folding and literal punctuation', async () => {
  insertLog.run('error', 'FÜẞ%_.[Σ]', '', '', 100);
  insertLog.run('error', 'Stack match', 'FÜẞ%_.[ς]', '', 101);
  insertLog.run('error', 'Browser match', '', 'FÜẞ%_.[σ]', 102);
  insertLog.run('error', 'FÜẞzz.Σ', '', '', 103);

  const { body } = await search({ search: 'füß%_.[σ]' }).expect(200);
  expect(body.logs.map(group => group.message)).toEqual(['Browser match', 'Stack match', 'FÜẞ%_.[Σ]']);
});

it('paginates completed groups with the default and maximum page sizes', async () => {
  db.transaction(() => {
    for (let i = 0; i < 101; i++) insertLog.run('info', `Message ${i}`, '', '', i);
    for (let i = 0; i < 110; i++) insertLog.run('error', 'Repeated', '', '', 101 + i);
  })();

  const first = (await search().expect(200)).body;
  expect(first.logs).toHaveLength(50);
  expect(first.hasMore).toBe(true);
  expect(first.logs[0]).toMatchObject({ message: 'Repeated', count: 110 });
  expect(first.snapshot).toBe(latestId());
  insertLog.run('info', 'Message 0', '', '', 500);
  insertLog.run('info', 'New group', '', '', 501);
  const second = (await search({ offset: 50, limit: 100, snapshot: first.snapshot }).expect(200)).body;
  expect(second.logs).toHaveLength(52);
  expect(second.logs[0].message).toBe('Message 51');
  expect(second.logs.at(-1).message).toBe('Message 0');
  expect(second.hasMore).toBe(false);
  expect(second.logs.at(-1).count).toBe(1);
  expect((await search({ snapshot: first.snapshot })).body).toEqual(first);
  expect((await search()).body.logs[0].message).toBe('New group');
});

it.each([
  ['object body', []],
  ['level', { level: 'fatal' }],
  ['from', { from: '100' }],
  ['to', { to: -1 }],
  ['date order', { from: 101, to: 100 }],
  ['search type', { search: ['private'] }],
  ['search length', { search: 's'.repeat(1001) }],
  ['snapshot', { snapshot: -1 }],
  ['offset', { offset: 0.1 }],
  ['high limit', { limit: 101 }],
  ['zero limit', { limit: 0 }],
])('rejects an invalid %s without echoing the filters', async (_label, filters) => {
  await search(filters).expect(400, { error: 'Invalid client log filters' });
});

it.each([endpoint, '/api/login'])('rejects malformed JSON at %s without logging or echoing private input', async path => {
  const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    await request(app).post(path).auth(adminToken, { type: 'bearer' }).type('json')
      .send('{"password":PrivateFixture}').expect(400, { error: 'Invalid JSON' });
    expect(logError).not.toHaveBeenCalled();
  } finally {
    logError.mockRestore();
  }
});

it('preserves public ingestion and the legacy admin raw log list and deletion', async () => {
  const rawEndpoint = '/api/client-logs';
  await request(app).post(rawEndpoint).send({ level: 'warn', message: 'Saved', stack: '', user_agent: 'Browser' })
    .expect(200, { success: true });
  await request(app).get(rawEndpoint).auth(userToken, { type: 'bearer' }).expect(403);
  const { body } = await request(app).get(rawEndpoint).auth(adminToken, { type: 'bearer' }).expect(200);
  expect(body).toEqual([{ level: 'warn', message: 'Saved', stack: '', user_agent: 'Browser', id: expect.any(Number), timestamp: expect.any(Number) }]);
  const grouped = (await search().expect(200)).body;
  expect(grouped.logs[0]).toMatchObject({ message: 'Saved', count: 1 });
  await request(app).delete(rawEndpoint).auth(userToken, { type: 'bearer' }).expect(403);
  await request(app).delete(rawEndpoint).auth(adminToken, { type: 'bearer' }).expect(200, { success: true });
  await request(app).get(rawEndpoint).auth(adminToken, { type: 'bearer' }).expect(200, []);
  await search().expect(200, { logs: [], snapshot: latestId(), hasMore: false });
});
