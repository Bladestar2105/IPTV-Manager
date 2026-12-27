import cluster from 'node:cluster';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import { ClusterMemoryStorePrimary, ClusterMemoryStoreWorker } from '@express-rate-limit/cluster-memory-store';
import helmet from 'helmet';
import db from '../database/db.js';
import { cleanIp } from '../utils/helpers.js';
import { resolveBudget } from '../utils/env.js';

const DEFAULT_RATE_LIMITS = {
  auth: {
    windowMs: 15 * 60 * 1000,
    max: 100
  },
  api: {
    windowMs: 1 * 60 * 1000,
    max: 1000
  },
  clientLogs: {
    windowMs: 60 * 60 * 1000,
    max: 120
  }
};

// Rate-limit settings use the shared plain-integer configuration contract.
const positiveIntegerEnv = (name, defaultValue) =>
  resolveBudget(process.env[name], defaultValue, 1, Number.MAX_SAFE_INTEGER, name);

const rateLimitConfig = {
  auth: {
    windowMs: positiveIntegerEnv('AUTH_RATE_LIMIT_WINDOW_MS', DEFAULT_RATE_LIMITS.auth.windowMs),
    max: positiveIntegerEnv('AUTH_RATE_LIMIT_MAX', DEFAULT_RATE_LIMITS.auth.max)
  },
  api: {
    windowMs: positiveIntegerEnv('API_RATE_LIMIT_WINDOW_MS', DEFAULT_RATE_LIMITS.api.windowMs),
    max: positiveIntegerEnv('API_RATE_LIMIT_MAX', DEFAULT_RATE_LIMITS.api.max)
  },
  clientLogs: {
    windowMs: positiveIntegerEnv('CLIENT_LOG_RATE_LIMIT_WINDOW_MS', DEFAULT_RATE_LIMITS.clientLogs.windowMs),
    max: positiveIntegerEnv('CLIENT_LOG_RATE_LIMIT_MAX', DEFAULT_RATE_LIMITS.clientLogs.max)
  }
};

export function startClusterRateLimits() {
  new ClusterMemoryStorePrimary().init();
}

class ClusterRateLimitStore extends ClusterMemoryStoreWorker {
  async increment(key) {
    try {
      return await super.increment(key);
    } catch (error) {
      // The primary may have counted the request even if its reply timed out.
      error.type = 'rate-limit.store-unavailable';
      throw error;
    }
  }
}

function buildSafeRateLimiter(prefix, config) {
  return rateLimit({
    ...config,
    store: cluster.isWorker ? new ClusterRateLimitStore({ prefix }) : undefined,
    // Normalize IPs so IPv4-mapped IPv6 (e.g. ::ffff:1.2.3.4) cannot bypass limits.
    keyGenerator: (req) => ipKeyGenerator(cleanIp(req.ip) || req.ip || 'unknown'),
    validate: { trustProxy: false }
  });
}

// Rate limiting for authentication endpoints
export const authLimiter = buildSafeRateLimiter('auth', {
  windowMs: rateLimitConfig.auth.windowMs,
  max: rateLimitConfig.auth.max,
  message: { error: 'Too many authentication attempts, please try again later' },
  standardHeaders: true,
  legacyHeaders: false
});

// General API rate limiting
export const apiLimiter = buildSafeRateLimiter('api', {
  windowMs: rateLimitConfig.api.windowMs,
  max: rateLimitConfig.api.max,
  message: { error: 'Too many requests, please try again later' },
  standardHeaders: true,
  legacyHeaders: false
});

// Stricter rate limiting for client logs (DoS protection)
export const clientLogLimiter = buildSafeRateLimiter('client-logs', {
  windowMs: rateLimitConfig.clientLogs.windowMs,
  max: rateLimitConfig.clientLogs.max,
  message: { error: 'Too many log requests, please try again later' },
  standardHeaders: true,
  legacyHeaders: false
});

export const securityHeaders = helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      scriptSrcAttr: ["'none'"],
      // The Web UI uses inline style attributes and runtime element.style updates.
      // Keep script CSP strict while allowing existing style behavior to render.
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", "data:"],
      connectSrc: ["'self'"],
      mediaSrc: ["'self'", "blob:"],
      fontSrc: ["'self'", "data:"],
      workerSrc: ["'self'", "blob:"],
      frameSrc: ["'self'"],
      objectSrc: ["'none'"],
      upgradeInsecureRequests: null,
    },
  },
  crossOriginEmbedderPolicy: false,
  crossOriginOpenerPolicy: false,
  originAgentCluster: false
});

export const ipBlocker = async (req, res, next) => {
  const ip = req.ip;
  const now = Math.floor(Date.now() / 1000);

  try {
    // 1. Check Whitelist
    const whitelisted = db.prepare('SELECT id FROM whitelisted_ips WHERE ip = ?').get(ip);
    if (whitelisted) return next();

    // 2. Check Blocklist
    const blocked = db.prepare('SELECT * FROM blocked_ips WHERE ip = ?').get(ip);
    if (blocked) {
      if (blocked.expires_at > now) {
        console.warn(`IP Blocked: ${ip} (Reason: ${blocked.reason})`);
        return res.status(403).json({ error: 'Access Denied', message: 'Your IP is blocked' });
      } else {
        // Expired, remove it
        db.prepare('DELETE FROM blocked_ips WHERE id = ?').run(blocked.id);
        db.prepare('INSERT INTO security_logs (ip, action, details, timestamp) VALUES (?, ?, ?, ?)').run(ip, 'ip_unblocked', 'Block expired', now);
      }
    }
  } catch (e) {
    console.error('IP Check Error:', e);
  }
  next();
};
