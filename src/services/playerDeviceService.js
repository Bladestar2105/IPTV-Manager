import { createHash, randomBytes, randomUUID } from 'node:crypto';
import db from '../database/db.js';
import { cleanIp, getCookie } from '../utils/helpers.js';
import { resolveBudget } from '../utils/env.js';
import { expiryEpoch } from '../utils/stalker.js';
import { isIpAllowedForUser } from './geoIpService.js';

export const rememberDays = resolveBudget(process.env.PLAYER_DEVICE_DAYS, 30, 1, 30, 'PLAYER_DEVICE_DAYS');
export const nowSeconds = () => Math.floor(Date.now() / 1000);
export const newSecret = () => randomBytes(32).toString('base64url');
export const hash = value => createHash('sha256').update(value).digest('hex');

// Only loopback development may use HTTP. Do not trust a Host header by itself.
function secureTransport(req) {
  return req.secure || (['127.0.0.1', '::1'].includes(cleanIp(req.ip)) &&
    /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(req.headers.host));
}

function firstParty(req) {
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return false;
  if (!req.headers.origin) return true;
  try {
    const scheme = req.secure ? 'https' : 'http';
    return req.headers.origin === new URL(`${scheme}://${req.host || req.headers.host}`).origin;
  } catch { return false; }
}

export function sameOrigin(req, res, next) {
  if (!req.is('application/json') || !req.body || Array.isArray(req.body) ||
      !req.get('Origin') || !firstParty(req)) {
    return res.status(403).json({ error: 'invalid_origin' });
  }
  next();
}

export function deviceRequest(req, res, next) {
  res.set('Cache-Control', 'private, no-store');
  if (!secureTransport(req)) return res.status(403).json({ error: 'https_required' });
  if (req.method === 'POST') return sameOrigin(req, res, next);
  if (!firstParty(req)) return res.status(403).json({ error: 'invalid_origin' });
  next();
}

const cookieName = (req, key) => (req.secure ? '__Host-' : '') + key;
export function cookieHash(req, key) {
  const value = getCookie(req, cookieName(req, key));
  return value && /^[\w-]{43}$/.test(value) ? hash(value) : null;
}

export function setCookie(req, res, key, value, maxAge) {
  const options = { path: '/', httpOnly: true, secure: req.secure, sameSite: 'strict' };
  const name = cookieName(req, key);
  if (!value) return res.clearCookie(name, options);
  if (maxAge) options.maxAge = maxAge * 1000;
  res.cookie(name, value, options);
}

export function auditDevice(req, action, userId) {
  db.prepare('INSERT INTO security_logs(ip, action, details, timestamp) VALUES(?, ?, ?, ?)')
    .run(req.ip, action, userId ? `User ID: ${userId}` : '', nowSeconds());
}

function eligible(user, ip) {
  const expires = expiryEpoch(user?.expiry_date);
  return user?.is_active && user.webui_access === 1 && (!expires || expires > nowSeconds()) && isIpAllowedForUser(ip, user);
}

// Caller holds BEGIN IMMEDIATE. Recheck after bcrypt or approval on another worker.
export function issueDevice(req, userId, version, { label, remember }, login) {
  const user = db.prepare('SELECT * FROM users WHERE id = ? AND token_version = ?').get(userId, version);
  if (!eligible(user, req.ip) || (login && (login.password !== user.password ||
    login.otp_enabled !== user.otp_enabled || login.otp_secret !== user.otp_secret))) return null;

  const secret = newSecret();
  const now = nowSeconds();
  const expires = Math.min(now + (remember ? rememberDays * 86400 : 21600), expiryEpoch(user.expiry_date) || Infinity);
  db.prepare('DELETE FROM player_devices WHERE id IN (SELECT id FROM player_devices WHERE expires_at <= ? LIMIT 100)').run(now);
  db.prepare('DELETE FROM player_devices WHERE secret_hash = ?').run(cookieHash(req, 'player_device'));
  if (login) db.prepare('DELETE FROM player_pairings WHERE secret_hash = ?').run(cookieHash(req, 'player_pair'));
  db.prepare(`INSERT INTO player_devices(id, secret_hash, user_id, token_version, label, remember, last_used, expires_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?)`).run(randomUUID(), hash(secret), userId, version, label, Number(remember), now, expires);
  auditDevice(req, 'player_device_login', userId);
  return { secret, maxAge: remember ? expires - now : undefined };
}

export function getPlayerDevice(req) {
  const secretHash = cookieHash(req, 'player_device');
  if (!secretHash || !secureTransport(req) || !firstParty(req)) return null;
  const now = nowSeconds();
  const user = db.prepare(`
    SELECT u.id, u.username, u.token_version, u.max_connections, u.is_active, u.webui_access, u.allowed_countries, u.expiry_date,
      d.id AS deviceId, d.expires_at AS deviceExpiresAt, d.last_used
    FROM player_devices d JOIN users u ON u.id = d.user_id AND u.token_version = d.token_version
    WHERE d.secret_hash = ? AND d.expires_at > ?
  `).get(secretHash, now);
  if (!eligible(user, req.ip)) return null;
  if (user.last_used <= now - 300) db.prepare('UPDATE player_devices SET last_used = ? WHERE id = ?').run(now, user.deviceId);
  // Existing grant fingerprints and playback contexts use sourceToken as their scope.
  user.resource_token = 'device:' + user.deviceId;
  return user;
}
