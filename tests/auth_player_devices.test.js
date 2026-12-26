import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { generateSecret, generateSync } from 'otplib';

const dataDir = mkdtempSync(join(tmpdir(), 'iptv-player-auth-'));
process.env.DATA_DIR = dataDir;
process.env.PLAYER_DEVICE_DAYS = '7';
vi.mock('geoip-lite', () => ({ default: { lookup: () => ({ country: 'US' }) } }));
vi.mock('../src/utils/network.js', async original => ({ ...await original(), fetchSafe: vi.fn() }));
const { fetchSafe } = await import('../src/utils/network.js');
const { default: db, initDb, openDbConnection } = await import('../src/database/db.js');
const { default: app } = await import('../src/app.js');
const { default: streamManager } = await import('../src/services/streamManager.js');
const { reserveChannelSession, getChannel } = await import('../src/controllers/streamControllerHelpers.js');
const { encrypt } = await import('../src/utils/crypto.js');
const { getPlayerDevice } = await import('../src/services/playerDeviceService.js');
const { createClientResourceUrl, resolveClientResource, resolveCompactLicenseResource } = await import('../src/services/clientResourceService.js');
const account = { username: 'test-viewer', password: 'viewer-password' };
const headers = { host: 'tv.example', origin: 'https://tv.example', 'x-forwarded-proto': 'https' };
const post = (name, body, extra = {}) => request(app).post('/api/player/' + name).set({ ...headers, ...extra }).send(body);
const get = (path, extra) => request(app).get(path).set({ ...headers, ...extra });
const cookie = (response, key = 'player_device') => ({
  cookie: response.headers['set-cookie'].find(value => value.startsWith('__Host-' + key + '=')).split(';')[0]
});
const pair = async (options = {}, previous) => {
  const response = await post('pair', options, previous).expect(200);
  return { ...response.body, device: cookie(response, 'player_pair') };
};
const login = async (username = account.username) => {
  const response = await request(app).post('/api/login').send({ ...account, username }).expect(200);
  return { authorization: 'Bearer ' + response.body.token };
};
const catalog = '/api/player/channels.json?token=device&type=live';
const session = '/api/player/session';
let phone, other;

beforeAll(async () => {
  app.set('trust proxy', 'loopback');
  initDb(true);
  streamManager.init(db, null);
  db.prepare('INSERT INTO users(id,username,password) VALUES(1,?,?), (2,?,?)')
    .run(account.username, encrypt(account.password), 'other-user', encrypt(account.password));
  db.prepare("INSERT INTO admin_users(id,username,password) VALUES(1,'admin',?)").run(encrypt(account.password));
  db.exec(`INSERT INTO providers(id,name,url,username,password,user_id) VALUES(1,'Provider','https://provider.invalid','provider-user','provider-pass',1);
    INSERT INTO provider_channels(id,provider_id,remote_stream_id,name,logo) VALUES(1,1,1,'News','https://provider.invalid/image.png');
    INSERT INTO user_categories(id,user_id,name) VALUES(1,1,'Group');
    INSERT INTO user_channels(id,user_category_id,provider_channel_id) VALUES(1,1,1)`);
  phone = await login();
  other = await login('other-user');
});
beforeEach(() => {
  db.exec(`DELETE FROM player_pairings; DELETE FROM player_devices;
    UPDATE users SET is_active=1,webui_access=1,token_version=0,expiry_date=NULL,otp_secret=NULL,otp_enabled=0,allowed_countries=NULL;
    UPDATE user_channels SET is_hidden=0; UPDATE provider_channels SET stream_type='live'`);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
afterAll(() => {
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

it('requires secure same-origin JSON, eligible normal credentials and configured TOTP, without issuing a JWT', async () => {
  await post('pair', {}, { origin: 'https://phishing.example' }).expect(403);
  await post('pair', {}, { origin: 'http://tv.example', 'x-forwarded-proto': 'http' }).expect(403);
  await post('pair', {}, { origin: 'http://localhost', host: 'localhost', 'x-forwarded-for': '8.8.8.8', 'x-forwarded-proto': 'http' }).expect(403);
  await post('login', { ...account, username: 'admin' }).expect(403);
  await post('pair', { remember: 'false' }).expect(400);
  const admin = await login('admin');
  await post('verify', { code: 'AAAAAAAA' }, admin).expect(403);
  const secret = generateSecret();
  db.prepare('UPDATE users SET otp_enabled=1,otp_secret=? WHERE id=1').run(encrypt(secret));
  await post('login', account).expect(401, { error: 'otp_required', require_otp: true });
  await post('login', { ...account, otp_code: 'wrong' }).expect(401, { error: 'invalid_otp' });
  const result = await post('login', { ...account, otp_code: generateSync({ secret }), user_id: 2 }).expect(200, { success: true });
  expect(result.headers['set-cookie'][0]).toMatch(/HttpOnly; Secure; SameSite=Strict/);
  expect(result.headers['set-cookie'][0]).not.toMatch(/Expires|Max-Age/);
  const browser = cookie(result);
  expect((await get(session, browser).expect(200)).body.id).toBe(1);
  await get(catalog, { ...browser, origin: 'https://other.example' }).expect(401);
  await get('/api/users?token=device', browser).expect(403);
  await get('/api/player/devices', browser).expect(401);
  await post('token', { user_id: 1 }, browser).expect(401);
  expect((await get('/player_api.php?token=device', browser)).body.user_info.auth).toBe(0);
  await get('/get.php?token=device', browser).expect(401);
  await get('/api/epg/schedule?token=device', browser).expect(200);
  await post('logout', {}, browser).expect(200);
  await get(session, browser).expect(401);
});

it('requires a phone login with the current OTP setup and invalidates a pending approval when it changes', async () => {
  const secret = generateSecret();
  db.prepare('UPDATE users SET otp_enabled=1,otp_secret=? WHERE id=1').run(encrypt(secret));
  const { code, device } = await pair();
  await post('verify', { code }, phone).expect(401);
  const result = await request(app).post('/api/login').send({ ...account, otp_code: generateSync({ secret }) }).expect(200);
  const authenticated = { authorization: 'Bearer ' + result.body.token };
  expect((await get('/api/verify-token', authenticated)).body.user.otp_authenticated).toBe(true);
  await post('verify', { code }, authenticated).expect(200);
  await post('approve', { code, approve: true }, authenticated).expect(200);
  db.prepare('UPDATE users SET otp_secret=? WHERE id=1').run(encrypt(generateSecret()));
  await post('poll', { code }, device).expect(200, { status: 'expired' });
  await post('verify', { code: (await pair()).code }, authenticated).expect(401);
});

it('rotates on re-login and enforces the absolute expiry across primary restarts', async () => {
  const first = cookie(await post('login', account).expect(200));
  const browser = cookie(await post('login', { ...account, remember: true }, first).expect(200));
  await get(session, first).expect(401);
  initDb(true);
  const expires = (await get(session, browser).expect(200)).body.expires_at;
  vi.spyOn(Date, 'now').mockReturnValue((expires - 1) * 1000);
  await get(session, browser).expect(200);
  Date.now.mockReturnValue(expires * 1000);
  await get(session, browser).expect(401);
  await post('login', account).expect(200);
  expect(db.prepare('SELECT * FROM player_devices').all()).toHaveLength(1);
});

it('binds explicit consent and one-time redemption to separate accounts and devices even under a race', async () => {
  const { code, qr, origin, device } = await pair({ label: 'Kitchen TV', remember: true });
  expect(code).toMatch(/^[A-Z2-9]{8}$/);
  expect(origin).toBe('https://tv.example');
  expect(qr).toMatch(/^data:image\/png;base64,/);
  expect(db.prepare('SELECT secret_hash FROM player_pairings').get().secret_hash).not.toBe(device.cookie.split('=')[1]);
  await post('verify', { code }, device).expect(401);
  await post('verify', { code: 'BAD' }, phone).expect(404);
  await post('approve', { code, approve: true }, phone).expect(404);
  const consent = await post('verify', { code: code.toLowerCase() }, phone).expect(200);
  expect(consent.body).toMatchObject({ label: 'Kitchen TV', remember: true, remember_days: 7 });
  await post('approve', { code, approve: true }, other).expect(404);
  await post('poll', { code }, device).expect(200, { status: 'pending' });
  await post('poll', { code }, device).expect(429);
  await post('approve', { code, approve: true, user_id: 2 }, phone).expect(200);
  await post('approve', { code, approve: true }, phone).expect(404);
  await post('poll', { code }, phone).expect(200, { status: 'expired' });
  const time = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(time + 3000);
  const responses = await Promise.all([post('poll', { code }, device), post('poll', { code }, device)]);
  expect(responses.map(r => r.body.status).sort()).toEqual(['approved', 'expired']);
  const result = responses.find(r => r.body.status === 'approved');
  expect(result.body).toEqual({ status: 'approved' });
  expect(result.headers['set-cookie'].join(';')).toContain('Max-Age=604800');
  const browser = cookie(result);
  expect((await get(session, browser)).body.id).toBe(1);
  await post('poll', { code }, device).expect(200, { status: 'expired' });
  expect((await get('/api/player/devices', phone)).body).toHaveLength(1);
  const audit = JSON.stringify(db.prepare('SELECT details FROM security_logs').all());
  for (const secret of [code, browser.cookie.split('=')[1], device.cookie.split('=')[1], account.password]) expect(audit).not.toContain(secret);
});

it('rejects regeneration, cancellation, decline, expiry and region changes before issuance', async () => {
  const old = await pair();
  const next = await pair({}, old.device);
  await post('verify', { code: old.code }, phone).expect(404);
  await post('cancel', { code: next.code }, next.device).expect(200);
  await post('verify', { code: next.code }, phone).expect(404);
  for (const reason of ['decline', 'region', 'expired']) {
    const { code, device } = await pair();
    await post('verify', { code }, phone).expect(200);
    if (reason === 'expired') {
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 300000);
      await post('approve', { code, approve: true }, phone).expect(404);
      await post('poll', { code }, device).expect(200, { status: 'expired' });
    } else {
      await post('approve', { code, approve: reason !== 'decline' }, phone).expect(200);
      if (reason === 'region') db.exec("UPDATE users SET allowed_countries='DE' WHERE id=1");
      await post('poll', { code }, { ...device, 'x-forwarded-for': '8.8.8.8' }).expect(200, { status: 'denied' });
    }
  }
  expect(db.prepare('SELECT * FROM player_devices').all()).toHaveLength(0);
  expect(db.prepare('SELECT * FROM player_pairings').all()).toHaveLength(0);
});

it('rolls back approvals when audit storage fails', async () => {
  const { code, device } = await pair();
  await post('verify', { code }, phone).expect(200);
  db.exec(`CREATE TEMP TRIGGER fail_audit BEFORE INSERT ON security_logs
    WHEN NEW.action='player_pair_approved' BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END;`);
  try {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await post('approve', { code, approve: true }, phone).expect(500);
    await post('poll', { code }, device).expect(200, { status: 'pending' });
  } finally { db.exec('DROP TRIGGER fail_audit'); }
});

it('isolates catalogs and nested media and license grants by device and rechecks assignments and revocation', async () => {
  const first = cookie(await post('login', { ...account, label: 'TV' }).expect(200));
  const second = cookie(await post('login', account).expect(200));
  const stranger = cookie(await post('login', { ...account, username: 'other-user' }).expect(200));
  const response = await get(catalog, first).expect(200);
  expect(response.text).not.toMatch(/provider-|provider\.invalid|viewer-password/);
  expect(response.body[0].url).toBe('https://tv.example/live/token/auth/1.ts?token=device');
  await get(catalog, stranger).expect(200, []);
  await get('/live/token/auth/1.ts?token=device', stranger).expect(404);
  const req = { app, protocol: 'https', secure: true, get: key => headers[key], headers: first, ip: '127.0.0.1', query: {} };
  const resolve = (url, browser) => resolveClientResource({ ...req, headers: browser, params: { data: new URL(url).pathname.split('/')[4] } });
  const logo = response.body[0].logo;
  const grant = await resolve(logo, first);
  expect(grant.url).toBe('https://provider.invalid/image.png');
  expect(await resolve(logo, second)).toBeNull();
  const options = { channelId: 1, providerId: 1 };
  const segment = createClientResourceUrl(req, grant.user, 'https://provider.invalid/seg.ts', { ...options, kind: 'resource' });
  const license = createClientResourceUrl(req, grant.user, 'https://provider.invalid/license', { ...options, kind: 'license', compact: true });
  const licenseFor = browser => resolveCompactLicenseResource({ ...req, headers: browser, params: { id: license.split('/').pop() } });
  expect(await resolve(segment, first)).not.toBeNull();
  expect(await licenseFor(first)).not.toBeNull();
  expect(await licenseFor(second)).toBeNull();
  db.exec('UPDATE user_channels SET is_hidden=1');
  expect(await resolve(segment, first)).toBeNull();
  await get(catalog, first).expect(200, []);
  db.exec('UPDATE user_channels SET is_hidden=0');
  const id = (await get('/api/player/devices', phone)).body.find(device => device.label === 'TV').id;
  await post('revoke', { id }, other).expect(404);
  await post('revoke', { id }, phone).expect(200);
  await get(catalog, first).expect(401);
  expect(await resolve(segment, first)).toBeNull();
  expect(await licenseFor(first)).toBeNull();
  await get(session, second).expect(200);
  await get('/api/verify-token', phone).expect(200);
});

it('stops active direct media after a second connection revokes its session', async () => {
  const browser = cookie(await post('login', account).expect(200));
  const req = { headers: browser, ip: '127.0.0.1', secure: true };
  const res = Object.assign(new EventEmitter(), { destroy() { this.destroyed = true; this.emit('close'); } });
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const user = getPlayerDevice(req);
  expect(await reserveChannelSession('live', user, getChannel(1, user.id), req, res, 'News')).toBe(true);
  const otherWorker = openDbConnection();
  try { otherWorker.prepare('DELETE FROM player_devices WHERE id = ?').run(user.deviceId); }
  finally { otherWorker.close(); }
  await vi.advanceTimersByTimeAsync(3000);
  expect(res.destroyed).toBe(true);
  expect(await streamManager.getAll()).toHaveLength(0);
});

it('keeps device access scoped to the assigned media kind and rechecks after fetching series data', async () => {
  const browser = cookie(await post('login', account).expect(200));
  await get('/timeshift/token/auth/30/2026-01-01:14-00/1.ts?token=device', browser).expect(404);
  db.exec("UPDATE provider_channels SET stream_type='movie'");
  await get('/live/token/auth/1.ts?token=device', browser).expect(404);
  await get('/live/mpd/token/auth/1/manifest.mpd?token=device', browser).expect(404);
  expect(fetchSafe).not.toHaveBeenCalled();
  db.exec("UPDATE provider_channels SET stream_type='series'");
  fetchSafe.mockResolvedValueOnce({ ok: true, json: async () => {
    db.exec('DELETE FROM player_devices');
    return { info: { name: 'Private series' } };
  } });
  await get('/player_api.php?token=device&action=get_series_info&series_id=1', browser).expect(403);
});

it.each(['is_active=0', 'webui_access=0', 'token_version=token_version+1', 'expiry_date=1'])('revalidates %s on every player request', async update => {
  const browser = cookie(await post('login', account).expect(200));
  db.exec(`UPDATE users SET ${update} WHERE id=1`);
  await get(session, browser).expect(401);
  await get(catalog, browser).expect(401);
  await get('/live/token/auth/1.ts?token=device', browser).expect(401);
});
