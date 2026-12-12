import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import request from 'supertest';

const dataDir = mkdtempSync(join(tmpdir(), 'iptv-current-access-'));
process.env.DATA_DIR = dataDir;
const { default: db, initDb } = await import('../src/database/db.js');
const { getXtreamUser, authCache, tokenCache, generateToken } = await import('../src/services/authService.js');
const { encrypt } = await import('../src/utils/crypto.js');

const { login } = await import('../src/controllers/authController.js');
const { authenticateToken } = await import('../src/middleware/auth.js');
const { targetUser } = await import('../src/services/ai/context.js');
const { getPreferences } = await import('../src/services/ai/connections.js');
const { accountRow } = await import('../src/services/ai/codex/identity.js');
const app = express();
app.use(express.json());
const { default: epgRoutes } = await import('../src/routes/epg.js');
const { default: authRoutes } = await import('../src/routes/auth.js');
app.use('/api', epgRoutes);
app.post('/login', login);
app.get('/protected', authenticateToken, (req, res) => res.json({ ok: true }));

describe('current IPTV account and share access', () => {
  let userId;
  const xtreamRequest = query => ({ query, params: {}, ip: '127.0.0.1' });
  const credentials = { username: 'access-user', password: 'access-password' };

  beforeAll(() => initDb(true));
  beforeEach(() => {
    vi.restoreAllMocks();
    authCache.clear();
    tokenCache.clear();
    db.exec('DELETE FROM temporary_tokens; DELETE FROM shared_links; DELETE FROM users; DELETE FROM security_logs; DELETE FROM blocked_ips; DELETE FROM whitelisted_ips');
    userId = Number(db.prepare('INSERT INTO users (username,password) VALUES (?,?)')
      .run(credentials.username, encrypt(credentials.password)).lastInsertRowid);
  });
  afterAll(() => {
    vi.restoreAllMocks();
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it.each(['2020-01-01', 1577836800, 1577836800000])('rejects an expired account stored as %s', async expiry => {
    db.prepare('UPDATE users SET expiry_date=? WHERE id=?').run(expiry, userId);
    expect(await getXtreamUser(xtreamRequest(credentials))).toBeNull();
  });

  it.each(['password', 'token'])('rechecks account expiry after a cached %s login', async mode => {
    const now = Math.floor(Date.now() / 1000);
    db.prepare('UPDATE users SET expiry_date=? WHERE id=?').run(now + 3600, userId);
    db.prepare('INSERT INTO temporary_tokens(token,user_id,expires_at) VALUES(?,?,?)').run('access-token', userId, now + 3600);
    const req = xtreamRequest(mode === 'password' ? credentials : { token: 'access-token' });
    expect((await getXtreamUser(req)).id).toBe(userId);
    db.prepare('UPDATE users SET expiry_date=? WHERE id=?').run(now - 1, userId);
    expect(await getXtreamUser(req)).toBeNull();
  });

  it('rejects an account disabled by another worker after caching', async () => {
    const req = xtreamRequest(credentials);
    expect((await getXtreamUser(req)).id).toBe(userId);
    db.prepare('UPDATE users SET is_active=0 WHERE id=?').run(userId);
    expect(await getXtreamUser(req)).toBeNull();
  });

  it('rejects cached credentials after another worker resets the password', async () => {
    const req = xtreamRequest(credentials);
    expect((await getXtreamUser(req)).id).toBe(userId);
    db.prepare('UPDATE users SET password=?,token_version=token_version+1 WHERE id=?').run(encrypt('new-password'), userId);
    expect(await getXtreamUser(req)).toBeNull();
  });

  it('authenticates passwords against the current username after a rename', async () => {
    const req = xtreamRequest(credentials);
    expect((await getXtreamUser(req)).id).toBe(userId);
    const username = 'renamed:access-user';
    db.prepare('UPDATE users SET username=? WHERE id=?').run(username, userId);

    expect(await getXtreamUser(req)).toBeNull();
    expect(await getXtreamUser(xtreamRequest({ ...credentials, token: 'unknown-token' }))).toBeNull();
    expect((await getXtreamUser(xtreamRequest({ ...credentials, username }))).id).toBe(userId);
  });

  it.each([false, true])('counts failed password fallback towards the IP threshold (whitelisted: %s)', async whitelisted => {
    const req = xtreamRequest({ token: 'invalid' });
    req.params = { ...credentials, password: 'wrong' };
    if (whitelisted) db.prepare('INSERT INTO whitelisted_ips(ip) VALUES (?)').run(req.ip);
    for (let i = 0; i < 9; i++) {
      db.prepare("INSERT INTO security_logs(ip,action,timestamp) VALUES (?, 'login_failed', unixepoch())").run(req.ip);
    }

    expect(await getXtreamUser(req)).toBeNull();
    expect(db.prepare("SELECT ip FROM security_logs WHERE action='xtream_login_failed'").all()).toEqual([{ ip: req.ip }]);
    expect(db.prepare('SELECT ip FROM blocked_ips').all()).toEqual(whitelisted ? [] : [{ ip: req.ip }]);
  });

  it('keeps token precedence and valid password fallback without recording failures', async () => {
    db.prepare("INSERT INTO temporary_tokens(token,user_id,expires_at) VALUES('valid',?,unixepoch()+3600)").run(userId);
    expect(await getXtreamUser(xtreamRequest({ ...credentials, password: 'wrong', token: 'valid' }))).toMatchObject({ id: userId });
    expect(await getXtreamUser(xtreamRequest({ ...credentials, token: 'invalid' }))).toMatchObject({ id: userId });
    expect(db.prepare('SELECT action FROM security_logs').all()).toEqual([]);
  });

  it('never tries player path placeholders as passwords when a token expires', async () => {
    const params = { username: 'token', password: 'auth' };
    db.prepare('UPDATE users SET username=?,password=? WHERE id=?').run(params.username, encrypt(params.password), userId);
    for (const token of ['expired', '']) {
      expect(await getXtreamUser({ ...xtreamRequest({ token }), params })).toBeNull();
    }
    expect(db.prepare('SELECT action FROM security_logs').all()).toEqual([]);
    expect(await getXtreamUser({ ...xtreamRequest({}), params })).toMatchObject({ id: userId });
  });

  it('still counts actual credentials for a user named token', async () => {
    db.prepare("UPDATE users SET username='token' WHERE id=?").run(userId);
    expect(await getXtreamUser(xtreamRequest({ token: 'invalid', username: 'token', password: 'auth' }))).toBeNull();
    expect(await getXtreamUser({ ...xtreamRequest({ token: 'invalid' }), params: { username: 'token', password: 'wrong' } })).toBeNull();
    expect(db.prepare("SELECT COUNT(*) AS n FROM security_logs WHERE action='xtream_login_failed'").get().n).toBe(2);
  });

  it('keeps cached player tokens bound to the same account after a rename', async () => {
    const now = Math.floor(Date.now() / 1000);
    db.prepare('INSERT INTO temporary_tokens(token,user_id,expires_at) VALUES(?,?,?)').run('access-token', userId, now + 3600);
    const req = xtreamRequest({ ...credentials, token: 'access-token' });
    expect((await getXtreamUser(req)).id).toBe(userId);
    db.prepare('UPDATE users SET username=? WHERE id=?').run('renamed-user', userId);

    expect(await getXtreamUser(req)).toMatchObject({ id: userId, username: 'renamed-user' });
  });

  it('uses current share channels and rejects a deleted share after caching', async () => {
    db.prepare('INSERT INTO shared_links(token,user_id,channels) VALUES(?,?,?)').run('access-share', userId, '[101]');
    const req = xtreamRequest({ token: 'access-share' });
    expect((await getXtreamUser(req)).allowed_channels).toEqual([101]);
    db.prepare('UPDATE shared_links SET channels=? WHERE token=?').run('[202]', 'access-share');
    expect((await getXtreamUser(req)).allowed_channels).toEqual([202]);
    db.prepare('DELETE FROM shared_links WHERE token=?').run('access-share');
    expect(await getXtreamUser(req)).toBeNull();
  });

  it('never extends a temporary token past its own expiry through caching', async () => {
    const now = Math.floor(Date.now() / 1000);
    vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
    db.prepare('INSERT INTO temporary_tokens(token,user_id,expires_at) VALUES(?,?,?)').run('short-token', userId, now + 1);
    const req = xtreamRequest({ token: 'short-token' });
    expect((await getXtreamUser(req)).id).toBe(userId);
    Date.now.mockReturnValue((now + 2) * 1000);
    expect(await getXtreamUser(req)).toBeNull();
  });
  it.each(['2020-01-01', 1577836800, 1577836800000])('rejects expired Web UI and AI access stored as %s', async expiry => {
    const user = db.prepare('SELECT * FROM users WHERE id=?').get(userId);
    const token = generateToken({ ...user, is_admin: false });
    db.prepare('UPDATE users SET expiry_date=? WHERE id=?').run(expiry, userId);
    expect((await request(app).post('/login').send(credentials)).status).toBe(403);
    expect((await request(app).get('/protected').auth(token, { type: 'bearer' })).status).toBe(403);
    const actor = { id: userId, is_admin: false };
    expect(() => targetUser(actor)).toThrow('AI_FORBIDDEN');
    expect(() => getPreferences(actor)).toThrow(expect.objectContaining({ code: 'AI_FORBIDDEN', status: 403 }));
    expect(accountRow(`user:${userId}`)).toBeNull();
  });

  it.each([
    ["UPDATE users SET expiry_date='2020-01-01' WHERE id=?", 403],
    ['UPDATE users SET is_active=0 WHERE id=?', 401],
    ['UPDATE users SET token_version=token_version+1 WHERE id=?', 401],
  ])('rechecks current JWT access for the player schedule: %s', async (sql, status) => {
    const user = db.prepare('SELECT * FROM users WHERE id=?').get(userId);
    const token = generateToken({ ...user, is_admin: false });
    expect((await request(app).get('/api/epg/schedule').auth(token, { type: 'bearer' })).status).toBe(200);
    db.prepare(sql).run(userId);
    expect((await request(app).get('/api/epg/schedule').auth(token, { type: 'bearer' })).status).toBe(status);
  });

  it.each([
    { connection: 'HTTP', tls: false, trust: false, forwarded: false, secure: false },
    { connection: 'HTTPS', tls: true, trust: false, forwarded: false, secure: true },
    { connection: 'untrusted proxy', tls: false, trust: false, forwarded: true, secure: false },
    { connection: 'trusted HTTPS proxy', tls: false, trust: 'loopback', forwarded: true, secure: true },
  ])('sets the player cookie for $connection in production', async ({tls, trust, forwarded, secure}) => {
    vi.stubEnv('NODE_ENV', 'production');
    try {
      const player = express();
      player.set('trust proxy', trust);
      player.use(express.json());
      // Simulate the transport flag Express reads from a TLS socket.
      if (tls) player.use((req, _res, next) => { req.socket.encrypted = true; next(); });
      player.use('/api', authRoutes);
      const token = generateToken(db.prepare('SELECT * FROM users WHERE id=?').get(userId));
      const post = request(player).post('/api/player/token').auth(token, {type:'bearer'});
      if (forwarded) post.set('X-Forwarded-Proto', 'https');
      const response = await post.send({user_id:userId}).expect(200);
      const [cookie] = response.headers['set-cookie'];
      expect(cookie).toMatch(/^player_session=/);
      expect(cookie).toContain('HttpOnly');
      expect(cookie).toContain('SameSite=Strict');
      expect(cookie.split('; ').includes('Secure')).toBe(secure);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('keeps current Xtream authentication available for player schedules', async () => {
    expect((await request(app).get('/api/epg/schedule').query(credentials)).status).toBe(200);
    expect((await request(app).get('/api/epg/schedule').query(credentials).set('Authorization', 'Basic legacy-client')).status).toBe(200);
  });

});
