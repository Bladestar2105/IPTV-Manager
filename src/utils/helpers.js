import dns from 'dns';
import { isIP } from 'net';

export function getBaseUrl(req) {
  const protocol = req.protocol;
  let host = req.get('host');

  // Respect X-Forwarded-Host if trust proxy is enabled
  const trustProxy = req.app.get('trust proxy');
  const xfh = req.get('x-forwarded-host');

  if (trustProxy && xfh) {
      host = xfh.split(',')[0].trim();
  }

  // Normalize and sanitize host to prevent header injection / malformed redirects.
  const normalizedHost = normalizeHost(host) || normalizeHost(req.get('host')) || 'localhost';

  return `${protocol}://${normalizedHost}`;
}

function normalizeHost(value) {
  if (!value || typeof value !== 'string') return null;
  const host = value.split(',')[0].trim();
  if (!host || /[\/\\\s]/.test(host)) return null;
  try {
    return new URL(`http://${host}`).host;
  } catch {
    return null;
  }
}

export function cleanIp(ip) {
  if (!ip || typeof ip !== 'string') return '';
  // Handle comma-separated IPs (like X-Forwarded-For)
  let cleaned = ip.split(',')[0].trim();
  // Remove IPv6 mapped IPv4 prefix
  if (cleaned.startsWith('::ffff:')) {
    cleaned = cleaned.replace(/^::ffff:/, '');
  }
  return cleaned;
}

export function isUnsafeIP(ip) {
    const ipVer = isIP(ip);
    if (ipVer === 0) return false;

    if (ipVer === 4) {
        if (ip === '0.0.0.0' ||
            ip.startsWith('127.') ||
            ip.startsWith('10.') || // Private
            ip.startsWith('169.254.') ||
            ip.startsWith('192.168.') || // Private
            ip.startsWith('192.0.0.') || // IETF Protocol Assignments
            ip.startsWith('192.0.2.') || // TEST-NET-1
            ip.startsWith('198.51.100.') || // TEST-NET-2
            ip.startsWith('203.0.113.') || // TEST-NET-3
            ip.startsWith('240.')) return true; // Class E (Reserved)

        // 172.16.0.0 - 172.31.255.255 (Private)
        if (ip.startsWith('172.')) {
            const parts = ip.split('.');
            const second = parseInt(parts[1], 10);
            if (second >= 16 && second <= 31) return true;
        }

        // 100.64.0.0 - 100.127.255.255 (CGNAT)
        if (ip.startsWith('100.')) {
            const parts = ip.split('.');
            const second = parseInt(parts[1], 10);
            if (second >= 64 && second <= 127) return true;
        }

        // 198.18.0.0 - 198.19.255.255 (Benchmarking)
        if (ip.startsWith('198.')) {
            const parts = ip.split('.');
            const second = parseInt(parts[1], 10);
            if (second >= 18 && second <= 19) return true;
        }

    } else if (ipVer === 6) {
         if (ip === '::' || ip === '::1' ||
             ip.startsWith('fe80:') || // Link-local
             ip.startsWith('fc') || ip.startsWith('fd') // Unique Local
         ) return true;

         // Check for IPv4 mapped address ::ffff:127.0.0.1
         if (ip.includes('::ffff:')) {
            const parts = ip.split(':');
            const ipv4 = parts[parts.length - 1];
            if (isIP(ipv4) === 4) {
                 return isUnsafeIP(ipv4);
            }
            return true;
         }
    }
    return false;
}

export function isSafeUrl(urlStr) {
  try {
    const parsed = new URL(urlStr);
    if (!parsed.protocol.startsWith('http')) return false;

    const hostname = parsed.hostname.replace(/^\[|\]$/g, '');

    // Quick block
    if (hostname === 'localhost' || hostname === '0.0.0.0' || hostname === '::1') return false;
    if (hostname === 'metadata.google.internal') return false;

    // Check if hostname is an IP address
    if (isIP(hostname)) {
      return !isUnsafeIP(hostname);
    }

    // Allow domain names (DNS resolution happens later in fetchSafe via httpAgent)
    return true;
  } catch {
    return false;
  }
}

export function safeLookup(hostname, options, callback) {
  dns.lookup(hostname, options, (err, address, family) => {
    if (err) return callback(err);
    // Node's automatic family selection can try any returned DNS record.
    const all = options?.all;
    const records = all ? address : [{ address, family }];
    if (!Array.isArray(records) || records.length === 0 || !records.every(record =>
      (record?.family === 4 || record?.family === 6) &&
      isIP(record.address) === record.family && !isUnsafeIP(record.address)
    )) {
      return callback(new Error('DNS Lookup resolved to unsafe IP'));
    }
    if (all) return callback(null, address);
    return callback(null, address, family);
  });
}

// Reuse the category keyword patterns across catalog rows.
const wordKeywords = [
  'adult', 'adults', 'adulting', 'xxx', 'porn', 'porno', 'pornography',
  'erotic', 'erotica', 'sex', 'sexual', 'nsfw', 'for adults',
  'erwachsene', 'mature', 'sexy', 'hot'
];

const specialKeywords = ['18\\+', '\\+18', '18 plus'];

// Exact word boundary matching for all words
const wordPattern = new RegExp(`(?:\\b|_|\\W|^)(${wordKeywords.join('|')})(?:\\b|_|\\W|$)`, 'i');
// Match special keywords as exact matches with boundary
const specialPattern = new RegExp(`(?:^|\\s|\\W)(${specialKeywords.join('|')})(?:\\s|$|\\W)`, 'i');

export function isAdultCategory(name) {
  return wordPattern.test(name) || specialPattern.test(name);
}

// Canonical identity of an upstream panel. Providers added by different users
// with their own credentials but the same URL share one source key so
// panel-wide data (series episodes) is stored and fetched only once.
export function providerSourceKey(url) {
  let raw = String(url || '').trim();
  if (!raw) return '';
  if (!/^https?:\/\//i.test(raw)) raw = 'http://' + raw;
  try {
    const parsed = new URL(raw);
    const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    const path = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.protocol}//${parsed.hostname.toLowerCase()}:${port}${path}`;
  } catch {
    // The URL did not parse — a space or a stray character in the host or path
    // is enough. Returning it raw put the panel password into the source key,
    // and the source key is not a private value: it is written into
    // provider_series_episodes and provider_series_state, it is the lock key
    // for the shared upstream, and eight log lines interpolate it. So strip
    // what the parsed branch strips anyway, by hand.
    return raw
      .replace(/^(https?:\/\/)[^/@]*@/i, '$1')
      .split(/[?#]/)[0]
      .replace(/\/+$/, '')
      .toLowerCase();
  }
}

let settingsCache = new Map();

export function clearSettingsCache() {
  settingsCache.clear();
}

export function getSetting(db, key, defaultValue) {
  if (settingsCache.has(key)) {
    return settingsCache.get(key);
  }

  try {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    const value = row ? row.value : defaultValue;
    settingsCache.set(key, value);
    return value;
  } catch {
    return defaultValue;
  }
}

export function getCookie(req, name) {
  if (!req || !req.headers || !req.headers.cookie) return null;
  const cookies = req.headers.cookie.split(';');
  for (let i = 0; i < cookies.length; i++) {
    const cookie = cookies[i].trim();
    if (cookie.startsWith(name + '=')) {
      return cookie.substring(name.length + 1);
    }
  }
  return null;
}

/**
 * Redacts sensitive information from URLs for logging purposes.
 * This includes Xtream passwords in path segments, HDHomeRun tokens,
 * and sensitive query parameters.
 * @param {string} url The URL to redact
 * @returns {string} The redacted URL
 */
export function redactUrl(url) {
  if (!url || typeof url !== 'string') return url;
  try {
    let redacted = url.replace(/(https?:\/\/)[^/?#\s]+@/gi, '$1********@');

    // A user can also be named mpd or segment on the shorter live routes.
    redacted = redacted.replace(/(?<!\/)\/(live|movie|series|timeshift)\/[^?#\s]+/gi, (path, type) => {
      const parts = path.split('/');
      const nested = type.toLowerCase() === 'live' && /^(mpd|segment)$/i.test(parts[2]) && parts[5];
      const password = nested ? 4 : 3;
      if (parts[password]) parts[password] = '********';
      return parts.join('/');
    });

    // Redact share-management tokens while preserving any query string.
    redacted = redacted.replace(/(\/api\/shares\/)[^/?#]+/gi, '$1********');
    redacted = redacted.replace(/(\/api\/proxy\/resource\/)[^/?#]+/gi, '$1********');
    redacted = redacted.replace(/(\/player\/compatibility\/)[^/?#\s]+/gi, '$1********');
    redacted = redacted.replace(/(\/r\/)[^/?#\s]+/gi, '$1********');

    // Public share slugs are bearer credentials too.
    redacted = redacted.replace(/((?:^|\s|https?:\/\/[^/?#\s]+)\/share\/)[^/?#\s]+/gi, '$1********');

    // Redact HDHomeRun token: /hdhr/TOKEN/...
    redacted = redacted.replace(/(\/hdhr\/)[^/?#\s]+/gi, '$1********');

    // Express decodes query keys. Decode only unreserved key characters so an
    // encoded delimiter cannot change parameter boundaries in the log.
    if (redacted.includes('%')) {
      redacted = redacted.replace(/[?&][^?&=\s#]+=/g, key =>
        key.replace(/%([\da-f]{2})/gi, (encoded, hex) => {
          const char = String.fromCharCode(parseInt(hex, 16));
          return /[a-z0-9_-]/i.test(char) ? char : encoded;
        })
      );
    }
    // Stop at whitespace to preserve diagnostics after a URL in an error message.
    redacted = redacted.replace(/([?&])(password|token|access_token|mac|metrics|cmd|url|data|base)=[^&\s]*/gi, '$1$2=********');

    return redacted;
  } catch {
    return '[redacted]';
  }
}

const MAX_PERSISTED_ERROR_LENGTH = 300;

/**
 * Make an error message safe to persist and to display.
 *
 * Upstream servers control parts of the text that reaches sync_logs, and
 * fetchSafe embeds the request URL in some of its messages — for provider
 * catalog calls that URL carries the account credentials. Query strings are
 * dropped, remaining credential-shaped pairs are masked, markup characters are
 * removed so a stored message can never become markup, and the result is
 * bounded.
 *
 * @param {unknown} value an Error or any value describing a failure
 * @returns {string} sanitized single-line message
 */
export function sanitizeErrorMessage(value) {
  const raw = value instanceof Error ? value.message : String(value ?? '');
  if (!raw) return 'unknown error';

  let text = redactUrl(raw) || raw;

  // Keep scheme, host and path for diagnosis; the query string never survives.
  text = text.replace(/https?:\/\/[^\s"'`<>]+/gi, match => {
    try {
      const parsed = new URL(match);
      return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    } catch {
      return '[url]';
    }
  });

  // Anything credential-shaped that survived, in a query string or not.
  text = text.replace(/\b(user(name)?|pass(word)?|token|auth|secret|key|mac)\s*[=:]\s*[^\s&,;]*/gi,
    (match, name) => `${name}=********`);

  // No markup, no control characters, single line.
  text = text.replace(/[\u0000-\u001f\u007f<>"'`\\]/g, ' ').replace(/\s+/g, ' ').trim();

  if (!text) return 'unknown error';
  return text.length > MAX_PERSISTED_ERROR_LENGTH
    ? `${text.slice(0, MAX_PERSISTED_ERROR_LENGTH - 1)}\u2026`
    : text;
}

export function resolveAssignmentGrant({
  categoryOwnerId,
  providerOwnerId,
  isAdmin = false,
  allowExplicitAdminGrant = false
}) {
  if (categoryOwnerId !== null && categoryOwnerId !== undefined &&
      providerOwnerId !== null && providerOwnerId !== undefined &&
      Number(categoryOwnerId) === Number(providerOwnerId)) return 0;

  return isAdmin && allowExplicitAdminGrant ? 1 : null;
}
