import jwt from 'jsonwebtoken';
import { JWT_SECRET, otpSessionTag } from '../utils/crypto.js';
import db from '../database/db.js';
import { expiryEpoch } from '../utils/stalker.js';
import { isIpAllowedForUser } from '../services/geoIpService.js';

export function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  let token = authHeader && authHeader.split(' ')[1];

  // Compatibility: Web Player / companion clients may still send token via query
  if (!token && req.query.token) {
    token = req.query.token;
  }

  if (!token) {
    return res.status(401).json({ error: 'No token provided' });
  }

  jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }, (err, user) => {
    if (err) {
      return res.status(403).json({ error: 'Invalid or expired token' });
    }

    try {
      // Check DB for user status
      const table = user.is_admin ? 'admin_users' : 'users';
      const dbUser = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(user.id);

      if (!dbUser || !dbUser.is_active) {
        return res.status(401).json({ error: 'User is inactive or deleted' });
      }

      const expires = expiryEpoch(dbUser.expiry_date);
      if (!user.is_admin && expires && expires <= Date.now() / 1000) {
        return res.status(403).json({ error: 'Account expired' });
      }

      // Token version check
      if (user.token_version !== dbUser.token_version) {
        return res.status(401).json({ error: 'Token revoked (password changed)' });
      }

      // Check WebUI Access for normal users
      if (!user.is_admin && dbUser.webui_access === 0) {
        return res.status(403).json({ error: 'WebUI access revoked' });
      }

      // Region IP Lock
      if (!isIpAllowedForUser(req.ip, dbUser)) {
          const now = Math.floor(Date.now() / 1000);
          db.prepare('INSERT INTO security_logs (ip, action, details, timestamp) VALUES (?, ?, ?, ?)').run(
              req.ip, 'Blocked WebUI Login (Region Lock)', `User: ${dbUser.username}`, now
          );
          return res.status(403).json({ error: 'Access denied from your region' });
      }

      const forcePasswordChange = !!(user.is_admin && dbUser.force_password_change);
      if (forcePasswordChange && !['/verify-token', '/change-password'].includes(req.route?.path)) {
        return res.status(403).json({ error: 'force_password_change' });
      }

      // Update req.user with fresh data
      req.user = {
        id: dbUser.id,
        username: dbUser.username,
        is_active: dbUser.is_active,
        is_admin: !!user.is_admin,
        ...(forcePasswordChange ? { force_password_change: true } : {}),
        provider_access: dbUser.provider_access ? 1 : 0,
        otp_enabled: !!dbUser.otp_enabled,
        ...(dbUser.otp_enabled && dbUser.otp_secret && user.otp_tag === otpSessionTag(dbUser.otp_secret)
          ? { otp_authenticated: true } : {}),
        // The version this request was authenticated with. Carried on so a
        // long-running operation can compare it again later: the check above is
        // only true at this instant, and a password reset during the request
        // revokes the session it was admitted with.
        token_version: user.token_version
      };

      next();
    } catch (e) {
      console.error('Auth Middleware Error:', e);
      return res.status(500).json({ error: 'Internal Server Error' });
    }
  });
}
