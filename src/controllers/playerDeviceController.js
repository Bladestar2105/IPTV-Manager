import { randomInt } from 'node:crypto';
import QRCode from 'qrcode';
import db from '../database/db.js';
import { immediateTransaction } from '../database/sqliteWrites.js';
import {
  auditDevice, cookieHash, getPlayerDevice, hash, issueDevice, newSecret, nowSeconds, rememberDays, setCookie
} from '../services/playerDeviceService.js';

const PAIR_SECONDS = 300;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function deviceOptions(req, res, next) {
  const { label = '', remember = false } = req.body;
  if (typeof label !== 'string' || label.length > 64 || /[\p{Cc}\p{Cf}]/u.test(label) || typeof remember !== 'boolean') {
    return res.status(400).json({ error: 'invalid_input' });
  }
  req.deviceOptions = { label: label.trim() || 'Web Player', remember };
  next();
}

export function loginDevice(req, res, user) {
  if (user.is_admin) return res.status(403).json({ error: 'player_user_required' });
  const session = immediateTransaction(db, () =>
    issueDevice(req, user.id, user.token_version, req.deviceOptions, user))();
  if (!session) return res.status(403).json({ error: 'access_denied' });
  setCookie(req, res, 'player_device', session.secret, session.maxAge);
  res.json({ success: true });
}

export function playerSession(req, res) {
  const user = getPlayerDevice(req);
  if (!user) return res.sendStatus(401);
  res.json({ id: user.id, username: user.username, expires_at: user.deviceExpiresAt });
}

export function logoutDevice(req, res) {
  db.prepare('DELETE FROM player_pairings WHERE secret_hash = ?').run(cookieHash(req, 'player_pair'));
  const row = db.prepare('DELETE FROM player_devices WHERE secret_hash = ? RETURNING user_id').get(cookieHash(req, 'player_device'));
  if (row) auditDevice(req, 'player_device_logout', row.user_id);
  setCookie(req, res, 'player_device', null);
  res.json({ success: true });
}

export async function pairDevice(req, res) {
  const { label, remember } = req.deviceOptions;
  const code = Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  const origin = req.get('Origin');
  const qr = await QRCode.toDataURL(`${origin}/player-login.html#approve=${code}`, { width: 320 });
  const secret = newSecret();
  const expires = immediateTransaction(db, () => {
    const now = nowSeconds();
    db.prepare('DELETE FROM player_pairings WHERE code IN (SELECT code FROM player_pairings WHERE expires_at <= ? LIMIT 100)').run(now);
    db.prepare('DELETE FROM player_pairings WHERE secret_hash = ?').run(cookieHash(req, 'player_pair'));
    db.prepare('INSERT INTO player_pairings(code, secret_hash, label, remember, expires_at) VALUES(?, ?, ?, ?, ?)')
      .run(code, hash(secret), label, Number(remember), now + PAIR_SECONDS);
    auditDevice(req, 'player_pair_started');
    return now + PAIR_SECONDS;
  })();
  setCookie(req, res, 'player_pair', secret, PAIR_SECONDS);
  res.json({ code, qr, origin, expires_at: expires, expires_in: PAIR_SECONDS });
}

function codeOf(req) {
  const value = req.body.code;
  return typeof value === 'string' && value.length <= 16 ? value.toUpperCase().replace(/[- ]/g, '') : '';
}

export function cancelPairing(req, res) {
  const removed = db.prepare('DELETE FROM player_pairings WHERE code = ? AND secret_hash = ?')
    .run(codeOf(req), cookieHash(req, 'player_pair'));
  if (removed.changes) {
    setCookie(req, res, 'player_pair', null);
    auditDevice(req, 'player_pair_cancelled');
  }
  res.json({ success: true });
}

export function pollPairing(req, res) {
  const result = immediateTransaction(db, () => {
    const pair = db.prepare('SELECT * FROM player_pairings WHERE code = ? AND secret_hash = ?')
      .get(codeOf(req), cookieHash(req, 'player_pair'));
    if (!pair) return { status: 'expired' };
    const now = nowSeconds();
    if (pair.expires_at > now) {
      if (pair.next_poll > now) return { status: 'slow_down' };
      if (pair.state === 'pending') {
        db.prepare('UPDATE player_pairings SET next_poll = ? WHERE code = ?').run(now + 3, pair.code);
        return { status: 'pending' };
      }
    }
    // Consume before issuing, atomically, even when the target's region is denied.
    db.prepare('DELETE FROM player_pairings WHERE code = ?').run(pair.code);
    if (pair.expires_at <= now) return { status: 'expired' };
    if (pair.state !== 'approved') return { status: 'denied' };
    const session = issueDevice(req, pair.user_id, pair.token_version, pair);
    return session ? { status: 'approved', session } : { status: 'denied' };
  })();
  if (result.status === 'slow_down') return res.set('Retry-After', '3').status(429).json({ error: 'slow_down' });
  if (result.session) {
    setCookie(req, res, 'player_pair', null);
    setCookie(req, res, 'player_device', result.session.secret, result.session.maxAge);
  }
  res.json({ status: result.status });
}

export function verifyPairing(req, res) {
  const { id, token_version } = req.user;
  // Only the account shown on the verification screen can confirm this request.
  const row = db.prepare(`UPDATE player_pairings SET user_id = ?, token_version = ?
    WHERE code = ? AND state = 'pending' AND expires_at > ?
    AND (user_id IS NULL OR (user_id = ? AND token_version = ?))
    RETURNING code, label, remember, expires_at`).get(id, token_version, codeOf(req), nowSeconds(), id, token_version);
  if (!row) return res.status(404).json({ error: 'invalid_code' });
  res.json({ ...row, remember: !!row.remember, remember_days: rememberDays });
}

export function approvePairing(req, res) {
  if (typeof req.body.approve !== 'boolean') return res.status(400).json({ error: 'invalid_input' });
  const state = req.body.approve ? 'approved' : 'denied';
  const updated = immediateTransaction(db, () => {
    const result = db.prepare(`UPDATE player_pairings SET state = ?
      WHERE code = ? AND state = 'pending' AND expires_at > ? AND user_id = ? AND token_version = ?`)
      .run(state, codeOf(req), nowSeconds(), req.user.id, req.user.token_version);
    if (result.changes) auditDevice(req, 'player_pair_' + state, req.user.id);
    return result.changes;
  })();
  if (!updated) return res.status(404).json({ error: 'invalid_code' });
  res.json({ success: true });
}

export function listDevices(req, res) {
  const devices = db.prepare(`SELECT id, label, last_used, expires_at, remember FROM player_devices
    WHERE user_id = ? AND token_version = ? AND expires_at > ? ORDER BY last_used DESC`)
    .all(req.user.id, req.user.token_version, nowSeconds());
  res.json(devices.map(device => ({ ...device, remember: !!device.remember })));
}

export function revokeDevice(req, res) {
  if (typeof req.body.id !== 'string') return res.status(400).json({ error: 'invalid_input' });
  const result = db.prepare('DELETE FROM player_devices WHERE id = ? AND user_id = ?').run(req.body.id, req.user.id);
  if (!result.changes) return res.sendStatus(404);
  auditDevice(req, 'player_device_revoked', req.user.id);
  res.json({ success: true });
}
