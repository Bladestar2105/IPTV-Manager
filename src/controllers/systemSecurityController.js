import db from '../database/db.js';
import { isIP } from 'net';
import geoip from 'geoip-lite';
import { cleanIp, redactUrl } from '../utils/helpers.js';

const CLIENT_LOG_LEVELS = ['info', 'warn', 'error', 'debug'];
const MAX_CLIENT_LOG_STACK_LENGTH = 1000;

export const createClientLog = (req, res) => {
  try {
    const { level, message, stack, user_agent } = req.body;

    // Input Validation & Sanitization
    let safeLevel = (level || 'error').toString().toLowerCase();
    if (!CLIENT_LOG_LEVELS.includes(safeLevel)) safeLevel = 'error';

    // Mask before truncation so a long credential cannot lose its delimiter.
    const clean = (value, limit) => redactUrl(String(value || '').replace(/<[^>]*>?/g, '')).slice(0, limit);
    const safeMessage = clean(message || 'Unknown', 500);
    const safeStack = clean(stack, MAX_CLIENT_LOG_STACK_LENGTH);
    const safeUserAgent = clean(user_agent, 200);

    const now = Math.floor(Date.now() / 1000);
    db.prepare('INSERT INTO client_logs (level, message, stack, user_agent, timestamp) VALUES (?, ?, ?, ?, ?)')
      .run(safeLevel, safeMessage, safeStack, safeUserAgent, now);
    res.json({success: true});
  } catch (e) { res.status(500).json({error: e.message}); }
};

export const getClientLogs = (req, res) => {
  try {
    if (!req.user.is_admin) return res.status(403).json({error: 'Access denied'});
    const limit = req.query.limit ? Number(req.query.limit) : 100;
    const logs = db.prepare('SELECT * FROM client_logs ORDER BY timestamp DESC LIMIT ?').all(limit);
    res.json(logs);
  } catch (e) { res.status(500).json({error: e.message}); }
};

let clientLogSearchStatement;

function prepareClientLogSearch() {
  if (clientLogSearchStatement) return clientLogSearchStatement;

  // SQLite's built-in case-insensitive search only folds ASCII by default.
  let previousSearch;
  let matcher;
  db.function('client_log_matches', { deterministic: true }, (search, message, stack, userAgent) => {
    if (search !== previousSearch) {
      matcher = new RegExp(RegExp.escape(search), 'iu');
      previousSearch = search;
    }
    return Number(matcher.test(message ?? '') || matcher.test(stack ?? '') || matcher.test(userAgent ?? ''));
  });

  clientLogSearchStatement = db.prepare(`
    WITH matching_groups AS (
      SELECT id, level, message, COALESCE(stack, '') AS stack, user_agent,
        COUNT(*) OVER grouped AS count, MIN(timestamp) OVER grouped AS first_seen,
        timestamp AS last_seen, ROW_NUMBER() OVER grouped AS position
      FROM client_logs
      WHERE id <= @snapshot
        AND (@level IS NULL OR level = @level)
        AND (@from IS NULL OR timestamp >= @from)
        AND (@to IS NULL OR timestamp <= @to)
        AND (@search = '' OR client_log_matches(@search, message, stack, user_agent))
      WINDOW grouped AS (
        PARTITION BY level, message, COALESCE(stack, '')
        ORDER BY timestamp DESC, id DESC
        ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING
      )
    )
    SELECT level, message, stack, user_agent, count, first_seen, last_seen
    FROM matching_groups
    WHERE position = 1
    ORDER BY last_seen DESC, id DESC
    LIMIT @limit OFFSET @offset
  `);
  return clientLogSearchStatement;
}

const isNonNegativeInteger = value => Number.isSafeInteger(value) && value >= 0;

export const searchClientLogs = (req, res) => {
  if (!req.user.is_admin) return res.status(403).json({error: 'Access denied'});
  const filters = req.body;
  if (!filters || typeof filters !== 'object' || Array.isArray(filters)) {
    return res.status(400).json({error: 'Invalid client log filters'});
  }
  const { level, from, to, search = '', offset = 0, limit = 50 } = filters;
  if ((level !== undefined && !CLIENT_LOG_LEVELS.includes(level)) ||
      (filters.snapshot !== undefined && !isNonNegativeInteger(filters.snapshot)) ||
      (from !== undefined && !isNonNegativeInteger(from)) ||
      (to !== undefined && !isNonNegativeInteger(to)) ||
      (from !== undefined && to !== undefined && from > to) ||
      typeof search !== 'string' || search.length > MAX_CLIENT_LOG_STACK_LENGTH ||
      !isNonNegativeInteger(offset) || !isNonNegativeInteger(limit) || limit < 1 || limit > 100) {
    return res.status(400).json({error: 'Invalid client log filters'});
  }

  try {
    // Keep new arrivals from reordering groups while an admin pages through results.
    const snapshot = filters.snapshot ?? db.prepare('SELECT COALESCE(MAX(id), 0) FROM client_logs').pluck().get();
    const logs = prepareClientLogSearch().all({
      snapshot,
      level: level ?? null, from: from ?? null, to: to ?? null, search, offset, limit: limit + 1,
    });
    res.json({ snapshot, logs: logs.slice(0, limit), hasMore: logs.length > limit });
  } catch (error) {
    console.error('Client log search failed:', error.code ?? error.name);
    res.status(500).json({error: 'Could not search client logs'});
  }
};

export const deleteClientLogs = (req, res) => {
  try {
    if (!req.user.is_admin) return res.status(403).json({error: 'Access denied'});
    db.prepare('DELETE FROM client_logs').run();
    res.json({success: true});
  } catch (e) { res.status(500).json({error: e.message}); }
};

export const getSecurityLogs = (req, res) => {
  try {
    if (!req.user.is_admin) return res.status(403).json({error: 'Access denied'});
    const limit = req.query.limit ? Number(req.query.limit) : 100;
    const logs = db.prepare('SELECT * FROM security_logs ORDER BY timestamp DESC LIMIT ?').all(limit);

    // Augment with country code
    const logsWithGeo = logs.map(log => {
      const geo = geoip.lookup(cleanIp(log.ip));
      return { ...log, country: geo && geo.country ? geo.country : null };
    });

    res.json(logsWithGeo);
  } catch (e) { res.status(500).json({error: e.message}); }
};

export const deleteSecurityLogs = (req, res) => {
  try {
    if (!req.user.is_admin) return res.status(403).json({error: 'Access denied'});
    db.prepare('DELETE FROM security_logs').run();
    res.json({success: true});
  } catch (e) { res.status(500).json({error: e.message}); }
};

export const getBlockedIps = (req, res) => {
  try {
    if (!req.user.is_admin) return res.status(403).json({error: 'Access denied'});
    const ips = db.prepare('SELECT * FROM blocked_ips ORDER BY created_at DESC').all();

    // Augment with country code for better admin check
    const ipsWithGeo = ips.map(b => {
      const geo = geoip.lookup(cleanIp(b.ip));
      return { ...b, country: geo && geo.country ? geo.country : null };
    });

    res.json(ipsWithGeo);
  } catch (e) { res.status(500).json({error: e.message}); }
};

export const blockIp = (req, res) => {
  try {
    if (!req.user.is_admin) return res.status(403).json({error: 'Access denied'});
    const { ip, reason, duration } = req.body;
    if (!ip || isIP(ip) === 0) return res.status(400).json({error: 'Valid IP required'});

    const whitelisted = db.prepare('SELECT id FROM whitelisted_ips WHERE ip = ?').get(ip);
    if (whitelisted) {
      return res.status(400).json({error: 'IP is whitelisted. Remove from whitelist first.'});
    }

    const now = Math.floor(Date.now() / 1000);
    const expiresAt = now + (Number(duration) || 3600);

    db.prepare(`
      INSERT INTO blocked_ips (ip, reason, expires_at) VALUES (?, ?, ?)
      ON CONFLICT(ip) DO UPDATE SET expires_at = excluded.expires_at, reason = excluded.reason
    `).run(ip, reason || 'Manual Block', expiresAt);

    db.prepare('INSERT INTO security_logs (ip, action, details, timestamp) VALUES (?, ?, ?, ?)').run(ip, 'ip_blocked', `Manual Block: ${reason || 'No reason'}`, now);

    res.json({success: true});
  } catch (e) { res.status(500).json({error: e.message}); }
};

export const unblockIp = (req, res) => {
  try {
    if (!req.user.is_admin) return res.status(403).json({error: 'Access denied'});
    const id = req.params.id;
    const now = Math.floor(Date.now() / 1000);
    let ipToLog = id;

    if (id.includes('.') || id.includes(':')) {
       const info = db.prepare('DELETE FROM blocked_ips WHERE ip = ?').run(id);
       if (info.changes > 0) {
          db.prepare('INSERT INTO security_logs (ip, action, details, timestamp) VALUES (?, ?, ?, ?)').run(id, 'ip_unblocked', 'Manual Unblock', now);
       }
    } else {
       const entry = db.prepare('SELECT ip FROM blocked_ips WHERE id = ?').get(id);
       if (entry) {
          ipToLog = entry.ip;
          db.prepare('DELETE FROM blocked_ips WHERE id = ?').run(id);
          db.prepare('INSERT INTO security_logs (ip, action, details, timestamp) VALUES (?, ?, ?, ?)').run(ipToLog, 'ip_unblocked', 'Manual Unblock', now);
       }
    }
    res.json({success: true});
  } catch (e) { res.status(500).json({error: e.message}); }
};

export const getWhitelist = (req, res) => {
  try {
    if (!req.user.is_admin) return res.status(403).json({error: 'Access denied'});
    const ips = db.prepare('SELECT * FROM whitelisted_ips ORDER BY created_at DESC').all();
    res.json(ips);
  } catch (e) { res.status(500).json({error: e.message}); }
};

export const whitelistIp = (req, res) => {
  try {
    if (!req.user.is_admin) return res.status(403).json({error: 'Access denied'});
    const { ip, description } = req.body;
    if (!ip || isIP(ip) === 0) return res.status(400).json({error: 'Valid IP required'});

    db.prepare('INSERT OR REPLACE INTO whitelisted_ips (ip, description) VALUES (?, ?)').run(ip, description || '');
    const info = db.prepare('DELETE FROM blocked_ips WHERE ip = ?').run(ip);

    if (info.changes > 0) {
        const now = Math.floor(Date.now() / 1000);
        db.prepare('INSERT INTO security_logs (ip, action, details, timestamp) VALUES (?, ?, ?, ?)').run(ip, 'ip_unblocked', 'Automatically unblocked due to whitelisting', now);
    }

    res.json({success: true});
  } catch (e) { res.status(500).json({error: e.message}); }
};

export const removeWhitelist = (req, res) => {
  try {
     if (!req.user.is_admin) return res.status(403).json({error: 'Access denied'});
     const id = req.params.id;
     if (id.includes('.') || id.includes(':')) {
        db.prepare('DELETE FROM whitelisted_ips WHERE ip = ?').run(id);
     } else {
        db.prepare('DELETE FROM whitelisted_ips WHERE id = ?').run(id);
     }
    res.json({success: true});
  } catch (e) { res.status(500).json({error: e.message}); }
};

