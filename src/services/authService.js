import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import db from '../database/db.js';
import { decrypt, JWT_SECRET, otpSessionTag } from '../utils/crypto.js';
import { getSetting, getCookie } from '../utils/helpers.js';
import { expiryEpoch } from '../utils/stalker.js';
import { isIpAllowedForUser } from './geoIpService.js';
import { getPlayerDevice } from './playerDeviceService.js';
import { directMetadataUrl } from '../utils/clientResourcePolicy.js';
import { JWT_EXPIRES_IN, BCRYPT_ROUNDS, AUTH_CACHE_TTL, AUTH_CACHE_MAX_SIZE, AUTH_CACHE_CLEANUP_INTERVAL } from '../config/constants.js';

// Authentication Cache
export const authCache = new Map();
export const tokenCache = new Map();

// Pre-generate a dummy hash for timing attack mitigation
let DUMMY_HASH = null;
(async () => {
    // Generate a hash of a fixed string once
    DUMMY_HASH = await bcrypt.hash('dummy_timing_mitigation_password', BCRYPT_ROUNDS);
})();

// Helper to perform a dummy comparison to mitigate timing attacks
export async function preventTimingAttack(password) {
    try {
        if (DUMMY_HASH) {
            await bcrypt.compare(password || 'dummy', DUMMY_HASH);
        } else {
             // Fallback if hash not ready (rare race condition on startup)
             await bcrypt.hash(password || 'dummy', BCRYPT_ROUNDS);
        }
    } catch {
        // Ignore errors during dummy check
    }
}

// Cleanup interval (every 5 minutes)
setInterval(() => {
  const now = Date.now();

  if (authCache.size > AUTH_CACHE_MAX_SIZE) {
    authCache.clear();
    console.debug('Auth Cache cleared (limit reached)');
  } else {
    for (const [key, value] of authCache.entries()) {
      if (now > value.expiry) authCache.delete(key);
    }
  }

  if (tokenCache.size > AUTH_CACHE_MAX_SIZE) {
    tokenCache.clear();
    console.debug('Token Cache cleared (limit reached)');
  } else {
    for (const [key, value] of tokenCache.entries()) {
      if (now > value.expiry) tokenCache.delete(key);
    }
  }
}, AUTH_CACHE_CLEANUP_INTERVAL).unref();

export async function authUser(username, password) {
  try {
    const u = (username || '').trim();
    const p = (password || '').trim();
    if (!u || !p) return null;

    // Resolve the current account by name before using a cached comparison.
    const selectActiveUser = db.prepare('SELECT * FROM users WHERE username = ? AND is_active = 1');
    const user = selectActiveUser.get(u);
    const expires = expiryEpoch(user?.expiry_date);
    if (!user || (expires && expires <= Date.now() / 1000)) {
        await preventTimingAttack(p);
        return null;
    }

    const cacheKey = crypto.createHash('sha256').update(JSON.stringify([u, p])).digest('hex');
    const cached = authCache.get(cacheKey);
    if (cached && Date.now() < cached.expiry && cached.user.id === user.id &&
        cached.user.token_version === user.token_version) {
      return user;
    }
    authCache.delete(cacheKey);

    let isValid = false;
    if (user.password && user.password.startsWith('$2b$')) {
        isValid = await bcrypt.compare(p, user.password);
    } else {
        const decrypted = decrypt(user.password);

        // Prevent timing attacks by comparing hashes of equal length
        const safeDecrypted = typeof decrypted === 'string' ? decrypted : crypto.randomBytes(32).toString('hex');
        const safePassword = typeof p === 'string' ? p : '';
        const a = crypto.createHash('sha256').update(safeDecrypted).digest();
        const b = crypto.createHash('sha256').update(safePassword).digest();
        isValid = crypto.timingSafeEqual(a, b) && typeof decrypted === 'string';
    }

    if (isValid) {
      // Another worker can update the account while bcrypt is running.
      const current = selectActiveUser.get(u);
      const currentExpiry = expiryEpoch(current?.expiry_date);
      if (!current || current.id !== user.id || current.token_version !== user.token_version ||
          (currentExpiry && currentExpiry <= Date.now() / 1000)) return null;

      authCache.set(cacheKey, {
        user: { id: current.id, token_version: current.token_version },
        expiry: Date.now() + AUTH_CACHE_TTL
      });
      return current;
    }

    return null;
  } catch (e) {
    console.error('authUser error:', e);
    return null;
  }
}

export function generateToken(user) {
  return jwt.sign(
    {
      id: user.id,
      username: user.username,
      is_active: user.is_active,
      is_admin: user.is_admin,
      role: user.is_admin ? 'admin' : 'user',
      ...(user.otp_enabled && user.otp_secret ? { otp_tag: otpSessionTag(user.otp_secret) } : {}),
      token_version: user.token_version || 0
    },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES_IN, algorithm: 'HS256', jwtid: crypto.randomUUID() }
  );
}

export async function createDefaultAdmin() {
  try {
    const adminCount = db.prepare('SELECT COUNT(*) as count FROM admin_users').get();

    if (adminCount.count === 0) {
      const initialPassword = process.env.INITIAL_ADMIN_PASSWORD;
      let passwordToUse;

      if (initialPassword) {
        passwordToUse = initialPassword;
      } else {
        passwordToUse = crypto.randomBytes(8).toString('hex');
      }

      const username = 'admin';
      const hashedPassword = await bcrypt.hash(passwordToUse, BCRYPT_ROUNDS);

      db.prepare('INSERT INTO admin_users (username, password, is_active, force_password_change) VALUES (?, ?, 1, 1)')
        .run(username, hashedPassword);

      console.log('\\n' + '='.repeat(60));
      console.log('DEFAULT ADMIN USER CREATED (WebGUI Only)');
      console.log('='.repeat(60));
      console.log(`Username: ${username}`);
      // A generated password exists nowhere else, so it has to be printed once.
      // A password the operator supplied does not: printing it copies a secret
      // they chose deliberately into the container log, where it stays for as
      // long as the log is kept and travels wherever the log is shipped.
      console.log(initialPassword
        ? 'Password: the value of INITIAL_ADMIN_PASSWORD'
        : `Password: ${passwordToUse}`);
      console.log('='.repeat(60));
      console.log('IMPORTANT: Please change this password after first login!');
      console.log('NOTE: Admin user is for WebGUI only, not for IPTV streams!');
      console.log('='.repeat(60) + '\\n');
    }
  } catch (error) {
    console.error('Error creating default admin:', error);
  }
}

export async function getXtreamUser(req, { fresh = false } = {}) {
  const username = (req.params.username || req.query.username || '').trim();
  const password = (req.params.password || req.query.password || '').trim();
  const token = (req.query.token || req.params.token || '').trim();

  if (token === 'device') {
    // This marker selects cookie auth only on endpoints used by the Web Player.
    const path = req.baseUrl + req.path;
    if (req.query.username != null || req.query.password != null || req.query.token !== token) return null;
    if (path !== '/api/player/channels.json' && path !== '/api/epg/schedule' &&
        !(path === '/player_api.php' && req.query.action === 'get_series_info') &&
        !(path === '/api/proxy/image' && !req.query.provider_id && directMetadataUrl(req.query.url)) &&
        !/^\/(?:live(?:\/mpd)?|movie|series|timeshift)\/token\/auth\//.test(path)) return null;
    req.res.set('Cache-Control', 'private, no-store');
    return getPlayerDevice(req);
  }

  let user = null;

  // Check token auth first (avoids logging failed attempts for placeholder credentials)
  if (token) {
    const isStalkerToken = /^[0-9a-f]{64}$/i.test(token) && Boolean(
      db.prepare('SELECT 1 FROM stalker_sessions WHERE token = ?').get(token)
    );
    if (isStalkerToken) tokenCache.delete(token);
    // 0. Check Token Cache
    if (!fresh && !isStalkerToken && tokenCache.has(token)) {
      const cached = tokenCache.get(token);
      if (Date.now() < cached.expiry && !cached.user?.is_share_guest) {
        if (cached.requiredSessionId) {
          const cookieSession = getCookie(req, 'player_session');
          if (cookieSession === cached.requiredSessionId) {
            user = cached.user;
          }
          // If session required but mismatch, user remains null (auth failed)
        } else {
          user = cached.user;
        }
      } else {
        tokenCache.delete(token);
      }
    }

    if (!user) {
      const now = Math.floor(Date.now() / 1000);
      let requiredSessionId = null;

      // 1. Check temporary tokens
      const row = db.prepare('SELECT user_id, session_id, expires_at FROM temporary_tokens WHERE token = ? AND expires_at > ?').get(token, now);

      let userToCache = null;
      let stalkerRow = null;

      if (row) {
        const dbUser = db.prepare('SELECT * FROM users WHERE id = ? AND is_active = 1').get(row.user_id);

        if (row.session_id) {
            requiredSessionId = row.session_id;
            const cookieSession = getCookie(req, 'player_session');
            if (cookieSession === row.session_id) {
                 user = dbUser;
            }
        } else {
            // Legacy/Fallback for tokens without session_id (optional backward compat)
            user = dbUser;
        }
        userToCache = dbUser;
      }

      // 2. Check Stalker/MAG sessions
      if (!user && !row && isStalkerToken) {
          stalkerRow = db.prepare(`
            SELECT ss.user_id
            FROM stalker_sessions ss
            JOIN stalker_devices sd ON sd.id = ss.device_id AND sd.user_id = ss.user_id
            JOIN users u ON u.id = ss.user_id
            WHERE ss.token = ? AND ss.expires_at > ? AND sd.enabled = 1 AND u.is_active = 1
          `).get(token, now);

          if (stalkerRow) {
              user = db.prepare('SELECT * FROM users WHERE id = ? AND is_active = 1').get(stalkerRow.user_id);
              const userExpiry = expiryEpoch(user?.expiry_date);
              if (userExpiry && userExpiry <= now) user = null;
              userToCache = user;
          }
      }

      // 3. Check HDHR tokens (if not found yet and token length matches hex string)
      if (!user && !isStalkerToken && /^[0-9a-f]{32}$/i.test(token)) {
          // Verify we didn't fail a required session check above
          if (!row && !stalkerRow) {
            user = db.prepare('SELECT * FROM users WHERE hdhr_token = ? AND hdhr_enabled = 1 AND is_active = 1').get(token);
            userToCache = user;
          }
      }

      // 4. Check Shared Links
      if (!user && !row && !stalkerRow && !isStalkerToken) {
          const share = db.prepare('SELECT * FROM shared_links WHERE token = ?').get(token);
          if (share) {
              user = db.prepare('SELECT * FROM users WHERE id = ? AND is_active = 1').get(share.user_id);
              if (user) {
                  user.is_share_guest = true;
                  user.share_start = share.start_time;
                  user.share_end = share.end_time;
                  try {
                      user.allowed_channels = JSON.parse(share.channels);
                  } catch {
                      user.allowed_channels = [];
                  }
                  userToCache = user;
              }
          }
      }

      // Cache the result
      if (!fresh && !isStalkerToken && !stalkerRow && !userToCache?.is_share_guest && (userToCache || row)) {
          tokenCache.set(token, {
              user: userToCache, // This is the user object (or null if not found/deleted), independent of session check
              requiredSessionId: requiredSessionId,
              expiry: Math.min(Date.now() + AUTH_CACHE_TTL, row?.expires_at ? Number(row.expires_at) * 1000 : Infinity)
          });
      }
    }
  }

  let passwordFailed = false;
  // Cached tokens never cache current access: other workers can revoke it.
  if (user) {
    const current = db.prepare('SELECT * FROM users WHERE id = ? AND is_active = 1').get(user.id);
    const expires = expiryEpoch(current?.expiry_date);
    if (!current || (expires && expires <= Date.now() / 1000) ||
        Number(current.token_version || 0) !== Number(user.token_version || 0) ||
        (token && user.hdhr_token === token && (!current.hdhr_enabled || current.hdhr_token !== token))) {
      user = null;
    } else {
      user = { ...user, ...current };
    }
  } else if (username && password) {
    // Player URLs carry literal path placeholders. An expired token must never
    // log into a coincidentally named account or count each segment as a guess.
    if ((req.query.token != null || req.params.token != null) &&
        req.params.username === 'token' && req.params.password === 'auth') return null;
    user = await authUser(username, password);
    passwordFailed = !user;
  }

  // Apply IP Region Lock
  if (user && !isIpAllowedForUser(req.ip, user)) {
    const now = Math.floor(Date.now() / 1000);
    db.prepare('INSERT INTO security_logs (ip, action, details, timestamp) VALUES (?, ?, ?, ?)').run(
        req.ip, 'Blocked Xtream/Stream Access (Region Lock)', `User: ${user.username || username}`, now
    );
    // Setting user to null causes the proxy/streaming to fail auth
    user = null;
  }

  if (!user && username && (!token || passwordFailed)) {
    const ip = req.ip;
    const now = Math.floor(Date.now() / 1000);

    db.prepare('INSERT INTO security_logs (ip, action, details, timestamp) VALUES (?, ?, ?, ?)').run(ip, 'xtream_login_failed', `User: ${username}`, now);

    const failWindow = now - 900;
    const failCount = db.prepare(`
      SELECT COUNT(*) as count FROM security_logs
      WHERE ip = ? AND action IN ('login_failed', 'xtream_login_failed') AND timestamp > ?
    `).get(ip, failWindow).count;

    const threshold = parseInt(getSetting(db, 'iptv_block_threshold', '10')) || 10;
    if (failCount >= threshold) {
      const whitelisted = db.prepare('SELECT id FROM whitelisted_ips WHERE ip = ?').get(ip);

      if (!whitelisted) {
        const durationSetting = getSetting(db, 'iptv_block_duration', '3600');
        const blockDuration = parseInt(durationSetting) || 3600;
        const expiresAt = now + blockDuration;
        db.prepare(`
          INSERT INTO blocked_ips (ip, reason, expires_at) VALUES (?, ?, ?)
          ON CONFLICT(ip) DO UPDATE SET expires_at = excluded.expires_at
        `).run(ip, 'Too many failed Xtream login attempts', expiresAt);

        db.prepare('INSERT INTO security_logs (ip, action, details, timestamp) VALUES (?, ?, ?, ?)').run(ip, 'ip_blocked', `Too many failed Xtream logins (Threshold: ${threshold})`, now);
        console.warn(`Blocking IP ${ip} due to ${failCount} failed Xtream logins`);
      }
    }
  }

  return user;
}

export function invalidateUserTokens(userId) {
  for (const [token, data] of tokenCache.entries()) {
    if (data.user && Number(data.user.id) === Number(userId)) {
      tokenCache.delete(token);
    }
  }
}

export function invalidateUserCache(userId) {
  for (const [key, data] of authCache.entries()) {
    if (data.user && Number(data.user.id) === Number(userId)) {
      authCache.delete(key);
    }
  }
}
