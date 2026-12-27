import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import upstream, { Response } from 'node-fetch';
import { suiteClient } from './fixtures/suiteClient.js';

vi.mock('node-fetch', async original => ({ ...await original(), default: vi.fn() }));

const directory = mkdtempSync(join(tmpdir(), 'iptv-hdhr-'));
vi.stubEnv('DATA_DIR', directory);
const { default: db, initDb } = await import('../src/database/db.js');
const { default: hdhrRouter } = await import('../src/routes/hdhr.js');
const { default: streamManager } = await import('../src/services/streamManager.js');
const { encrypt } = await import('../src/utils/crypto.js');
const client = suiteClient(express().use('/hdhr', hdhrRouter));
const first = 'a'.repeat(32);
const second = 'b'.repeat(32);
const get = (path, token = first) => client.get(`/hdhr/${token}${path}`).set('Host', 'manager.test');

beforeAll(() => {
  initDb(true);
  streamManager.init(db, null);
  db.prepare(`INSERT INTO users (id, username, password, hdhr_enabled, hdhr_token)
    VALUES (1, 'A & B', ?, 1, ?), (2, 'Other', ?, 1, ?)`).run(encrypt('secret'), first, encrypt('other'), second);
  db.prepare(`INSERT INTO providers (id,name,user_id,url,username,password)
    VALUES (1,'Primary',1,'http://source.invalid','provider',?)`).run(encrypt('upstream'));
  db.exec(`
    INSERT INTO user_categories (id,user_id,name,sort_order) VALUES (1,1,'News',1),(2,1,'Favorites',0),(3,2,'TV',0);
    INSERT INTO provider_channels (id,provider_id,remote_stream_id,name) VALUES (1,1,71,'Local'),(2,1,72,'National'),(3,1,73,'Sports');
    INSERT INTO user_channels (id,user_category_id,provider_channel_id,sort_order,custom_name,granted_by_admin)
      VALUES (11,1,1,0,'',0),(12,2,2,1,'My TV https://private.invalid/',0),(21,3,3,0,'',1),(22,3,1,1,'',0);
  `);
});

afterAll(() => {
  db.close();
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

it.each(['', '/', '/device.xml', '//device.xml'])('keeps discovery and XML consistent at the device root %s', async path => {
  const { body } = await get('/discover.json').expect(200);
  expect(body.BaseURL).toBe(`http://manager.test/hdhr/${first}`);
  expect(body.LineupURL).toBe(body.BaseURL + '/lineup.json');
  const xml = await get(path).expect(200).expect('Content-Type', /application\/xml/);
  expect(xml.text).toContain(`<URLBase>${body.BaseURL}</URLBase>`);
  expect(xml.text).toContain(`<UDN>uuid:${body.DeviceID}</UDN>`);
  expect(xml.text).toContain('<friendlyName>IPTV Manager (A &amp; B)</friendlyName>');
});

it.each(['discover.json', 'lineup_status.json', 'lineup.json'])('accepts a double slash before %s', async endpoint => {
  await get('//' + endpoint).expect(200);
});

it('lists authorized live assignments in category order with user names and scoped playback links', async () => {
  const base = `http://manager.test/hdhr/${first}`;
  expect((await get('/lineup.json')).body).toEqual([
    { GuideNumber: '1', GuideName: 'My TV [redacted]', URL: base + '/stream/12.ts' },
    { GuideNumber: '2', GuideName: 'Local', URL: base + '/stream/11.ts' }
  ]);
  expect((await get('/lineup.json', second)).body).toEqual([
    { GuideNumber: '1', GuideName: 'Sports', URL: `http://manager.test/hdhr/${second}/stream/21.ts` }
  ]);
  await get('/auto/v12').expect(302).expect('Location', base + '/stream/12.ts');
});

it('keeps stream access tied to the device token even after caching and revocation', async () => {
  const media = Buffer.alloc(3 * 188);
  for (let i = 0; i < media.length; i += 188) media[i] = 0x47;
  upstream.mockImplementation(() => new Response(media, { headers: { 'Content-Type': 'video/mp2t' } }));
  await get('/stream/12.ts?tuner=0').expect(200).expect('Content-Type', 'video/mp2t');
  await get('/stream/21.ts', second).expect(200);
  await get('/stream/21.ts').expect(404);
  await get('/stream/22.ts', second).expect(404);
  db.prepare('UPDATE users SET hdhr_enabled=0 WHERE id=2').run();
  try {
    await get('/lineup.json', second).expect(401);
    await get('/stream/21.ts', second).expect(401);
  } finally {
    db.prepare('UPDATE users SET hdhr_enabled=1 WHERE id=2').run();
  }
  expect(upstream).toHaveBeenCalledTimes(2);
});

it('does not substitute query credentials or a player session for a device token', async () => {
  db.prepare('INSERT INTO temporary_tokens (token,user_id,expires_at) VALUES (?,1,?)').run('session', Date.now() / 1000 + 300);
  await get('/discover.json', 'session').expect(401);
  await get(`/lineup.json?token=${second}`).expect(401);
  await get(`/stream/21.ts?token=${second}`).expect(401);
  await get('/lineup.json?username=Other&password=other', 'invalid').expect(401);
});

it('preserves active URLs on edits and revokes them permanently on disable', async () => {
  const { updateUser } = await import('../src/controllers/userController.js');
  const enable = async hdhr_enabled => {
    const res = { json: vi.fn(), status: vi.fn().mockReturnThis() };
    await updateUser({ user: { is_admin: true }, params: { id: 2 }, body: { hdhr_enabled } }, res);
    expect(res.json).toHaveBeenCalledWith({ success: true });
    return db.prepare('SELECT hdhr_token FROM users WHERE id=2').get().hdhr_token;
  };
  expect(await enable(true)).toBe(second);
  await get('/discover.json', second).expect(200);
  expect(await enable(false)).toBeNull();
  const renewed = await enable(true);
  expect(renewed).toMatch(/^[a-f0-9]{32}$/);
  await get('/discover.json', second).expect(401);
  await get('/discover.json', renewed).expect(200);
});
