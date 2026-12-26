import { describe, it, expect, vi, beforeEach } from 'vitest';
import { isAdultCategory, getSetting, clearSettingsCache, getCookie, redactUrl, getBaseUrl, providerSourceKey, resolveAssignmentGrant, sanitizeErrorMessage } from '../src/utils/helpers.js';

describe('isAdultCategory', () => {
  const adultKeywords = [
    '18+', 'adult', 'xxx', 'porn', 'erotic', 'sex', 'nsfw',
    'for adults', 'erwachsene', '+18', '18 plus', 'mature',
    'sexy', 'hot'
  ];

  it('should return true for each keyword individually (case-insensitive)', () => {
    adultKeywords.forEach(kw => {
      expect(isAdultCategory(kw), `Expected keyword "${kw}" to match`).toBe(true);
      expect(isAdultCategory(kw.toUpperCase()), `Expected keyword "${kw.toUpperCase()}" to match`).toBe(true);
    });
  });

  it('should return true for names containing adult keywords', () => {
    expect(isAdultCategory('Channels 18+')).toBe(true);
    expect(isAdultCategory('My XXX Movies')).toBe(true);
    expect(isAdultCategory('Category for adults only')).toBe(true);
    expect(isAdultCategory('Top sexy picks')).toBe(true);
    expect(isAdultCategory('hot and spicy')).toBe(true);
  });

  it('should return false for non-adult categories', () => {
    const safeCategories = [
      'News',
      'Sports',
      'Kids',
      'Documentaries',
      'General Entertainment',
      '17+',
      'Weather',
      'Music',
      'Cooking',
      'Technology'
    ];
    safeCategories.forEach(name => {
      expect(isAdultCategory(name), `Expected "${name}" NOT to be an adult category`).toBe(false);
    });
  });

  it('should be case-insensitive', () => {
    expect(isAdultCategory('ADULT')).toBe(true);
    expect(isAdultCategory('Xxx')).toBe(true);
    expect(isAdultCategory('PORN')).toBe(true);
  });

  it('should handle names with multiple keywords', () => {
    expect(isAdultCategory('XXX 18+ Adult')).toBe(true);
  });

  it('should return true for "Adulting is hard" because it starts with "adult" prefix', () => {
    // This confirms the new behavior which uses word prefix boundaries
    expect(isAdultCategory('Adulting is hard')).toBe(true);
  });

  it('should return true for word variations like "pornography", "porno", "sexual", "erotica"', () => {
    expect(isAdultCategory('pornography')).toBe(true);
    expect(isAdultCategory('porno')).toBe(true);
    expect(isAdultCategory('sexual content')).toBe(true);
    expect(isAdultCategory('erotica books')).toBe(true);
  });

  it('should return false for words where the keyword is a suffix or inside another word', () => {
    expect(isAdultCategory('Sussex')).toBe(false);
    expect(isAdultCategory('Middlesex')).toBe(false);
    expect(isAdultCategory('Hotel')).toBe(false);
  });
});

describe('getSetting', () => {
  let mockDb;
  let mockGet;

  beforeEach(() => {
    clearSettingsCache();
    mockGet = vi.fn();
    mockDb = {
      prepare: vi.fn().mockReturnValue({
        get: mockGet
      })
    };
  });

  it('should query DB and return value when cache is empty', () => {
    const expectedValue = 'some_setting_value';
    mockGet.mockReturnValue({ value: expectedValue });

    const result = getSetting(mockDb, 'test_key', 'default');

    expect(result).toBe(expectedValue);
    expect(mockDb.prepare).toHaveBeenCalledWith('SELECT value FROM settings WHERE key = ?');
    expect(mockGet).toHaveBeenCalledWith('test_key');
  });

  it('should return cached value and not query DB on second call', () => {
    const expectedValue = 'cached_value';
    mockGet.mockReturnValue({ value: expectedValue });

    // First call - populates cache
    getSetting(mockDb, 'cache_key', 'default');

    // Clear mock history to ensure subsequent check is clean
    mockDb.prepare.mockClear();

    // Second call - should hit cache
    const result = getSetting(mockDb, 'cache_key', 'default');

    expect(result).toBe(expectedValue);
    expect(mockDb.prepare).not.toHaveBeenCalled();
  });

  it('should return default value when DB returns nothing', () => {
    mockGet.mockReturnValue(undefined);

    const defaultValue = 'default_val';
    const result = getSetting(mockDb, 'missing_key', defaultValue);

    expect(result).toBe(defaultValue);
  });

  it('should return default value when DB throws an error', () => {
    mockDb.prepare.mockImplementation(() => {
      throw new Error('DB Error');
    });

    const defaultValue = 'error_default';
    const result = getSetting(mockDb, 'error_key', defaultValue);

    expect(result).toBe(defaultValue);
  });

  it('should query DB again after cache is cleared', () => {
    const value1 = 'val1';
    const value2 = 'val2';

    // First call
    mockGet.mockReturnValue({ value: value1 });
    expect(getSetting(mockDb, 'clear_key', 'def')).toBe(value1);

    // Clear cache
    clearSettingsCache();

    // Update DB mock to return new value (simulating DB change)
    mockGet.mockReturnValue({ value: value2 });

    // Second call
    expect(getSetting(mockDb, 'clear_key', 'def')).toBe(value2);
    // Should be called twice in total (once for first call, once for second call)
    expect(mockDb.prepare).toHaveBeenCalledTimes(2);
  });
});

describe('getCookie', () => {
  it('should return null if req is null or undefined', () => {
    expect(getCookie(null, 'test')).toBe(null);
    expect(getCookie(undefined, 'test')).toBe(null);
  });

  it('should return null if req.headers is missing', () => {
    expect(getCookie({}, 'test')).toBe(null);
  });

  it('should return null if cookie header is missing', () => {
    const req = { headers: {} };
    expect(getCookie(req, 'test')).toBe(null);
  });

  it('should return cookie value when it exists', () => {
    const req = { headers: { cookie: 'test=value' } };
    expect(getCookie(req, 'test')).toBe('value');
  });

  it('should return correct cookie value when multiple cookies exist', () => {
    const req = { headers: { cookie: 'foo=bar; test=value; baz=qux' } };
    expect(getCookie(req, 'test')).toBe('value');
    expect(getCookie(req, 'foo')).toBe('bar');
    expect(getCookie(req, 'baz')).toBe('qux');
  });

  it('should handle cookies without spaces after semicolon', () => {
    const req = { headers: { cookie: 'foo=bar;test=value;baz=qux' } };
    expect(getCookie(req, 'test')).toBe('value');
  });

  it('should return null if cookie does not exist', () => {
    const req = { headers: { cookie: 'foo=bar; baz=qux' } };
    expect(getCookie(req, 'test')).toBe(null);
  });

  it('should not match cookie name as substring of another cookie name', () => {
    const req = { headers: { cookie: 'mytest=value; other=123' } };
    expect(getCookie(req, 'test')).toBe(null);
  });

  it('should handle cookie at the end of the string', () => {
    const req = { headers: { cookie: 'foo=bar; test=value' } };
    expect(getCookie(req, 'test')).toBe('value');
  });

  it('should handle cookie at the beginning of the string', () => {
    const req = { headers: { cookie: 'test=value; foo=bar' } };
    expect(getCookie(req, 'test')).toBe('value');
  });
});

describe('redactUrl', () => {
  it('masks userinfo through the final at-sign without consuming the path or query', () => {
    expect(redactUrl('https://name:p@ssword@example.invalid/epg.xml?email=a@b.test'))
      .toBe('https://********@example.invalid/epg.xml?email=a@b.test');
  });
  it('redacts opaque image and manifest bearer grants', () => {
    expect(redactUrl('https://manager.example/r/short-license-token'))
      .toBe('https://manager.example/r/********');
    expect(redactUrl('request to https://manager.example/r/short-license-token failed'))
      .toBe('request to https://manager.example/r/******** failed');
    expect(redactUrl('https://manager.example/api/proxy/resource/encrypted-grant/image.png?tpl0=42'))
      .toBe('https://manager.example/api/proxy/resource/********/image.png?tpl0=42');
    expect(redactUrl('/player/compatibility/private-session/part1.ts'))
      .toBe('/player/compatibility/********/part1.ts');
    expect(redactUrl('/live/segment/user/pass/seg.ts?data=encrypted-url&base=encrypted-headers'))
      .toBe('/live/segment/user/********/seg.ts?data=********&base=********');
  });
  it('stops at whitespace, so it cannot swallow the rest of a message', () => {
    // These strings are usually `request to <url> failed, reason: …`. With the
    // credential as the last query parameter, a greedy `[^&]*` ran past the URL
    // and took the reason with it, so ECONNREFUSED, ENOTFOUND and "certificate
    // has expired" all collapsed into the same line.
    const message = 'request to http://panel.example/xmltv.php?username=a&password=s3cr3t' +
      ' failed, reason: connect ECONNREFUSED 10.0.0.1:8080';

    const redacted = redactUrl(message);

    expect(redacted).not.toContain('s3cr3t');
    expect(redacted).toContain('password=********');
    expect(redacted).toContain('connect ECONNREFUSED 10.0.0.1:8080');
  });

  it('masks case-insensitive routes and decoded credential keys without hiding nearby diagnostics', () => {
    expect(redactUrl('/LiVe/MpD/user/secret/id/file?x=1&to%6Ben=secret&bad%=ok&%50ASSWORD=secret'))
      .toBe('/LiVe/MpD/user/********/id/file?x=1&token=********&bad%=ok&PASSWORD=********');
    expect(redactUrl('/live/mpd/secret/1.ts/')).toBe('/live/mpd/********/1.ts/');
    expect(redactUrl('/timeshift/segment/secret/10/start/1.ts')).toBe('/timeshift/segment/********/10/start/1.ts');
    expect(redactUrl('/api/proxy/image?url=https%3A%2F%2Fsecret&provider_id=1'))
      .toBe('/api/proxy/image?url=********&provider_id=1');
    expect(redactUrl('https://user:secret@example.test/feed')).toBe('https://********@example.test/feed');
    expect(redactUrl('request to https://example.test/share/private failed')).toBe('request to https://example.test/share/******** failed');
    expect(redactUrl('http://live/live/u/secret/1.ts')).toBe('http://live/live/u/********/1.ts');
    expect(redactUrl('/HDHR/secret?x=1')).toBe('/HDHR/********?x=1');
    expect(redactUrl('/server/load.php?cmd=ffmpeg%20http%3A%2F%2Fsecret&action=create_link'))
      .toBe('/server/load.php?cmd=********&action=create_link');
    expect(redactUrl('/?url=https://example.test/?password=secret')).not.toContain('secret');
  });

  it('should redact Xtream path passwords', () => {
    expect(redactUrl('/live/user/pass/1.ts')).toBe('/live/user/********/1.ts');
    expect(redactUrl('/movie/user/pass/movie.mp4')).toBe('/movie/user/********/movie.mp4');
    expect(redactUrl('/series/user/pass/ep.mkv')).toBe('/series/user/********/ep.mkv');
    expect(redactUrl('/timeshift/user/pass/10/2023-01-01/1.ts')).toBe('/timeshift/user/********/10/2023-01-01/1.ts');
  });

  it('should redact Xtream paths with subfolders (mpd/segment)', () => {
    expect(redactUrl('/live/mpd/user/pass/manifest.mpd')).toBe('/live/mpd/user/********/manifest.mpd');
    expect(redactUrl('/live/segment/user/pass/seg.ts')).toBe('/live/segment/user/********/seg.ts');
  });

  it('should redact HDHomeRun tokens', () => {
    expect(redactUrl('/hdhr/MYTOKEN/device.xml')).toBe('/hdhr/********/device.xml');
    expect(redactUrl('http://myserver/hdhr/SECRET_TOKEN')).toBe('http://myserver/hdhr/********');
  });

  it('should redact share tokens in path segments and preserve the query', () => {
    expect(redactUrl('/api/shares/550e8400-e29b-41d4-a716-446655440000')).toBe('/api/shares/********');
    expect(redactUrl('/api/shares/secret-token?foo=bar')).toBe('/api/shares/********?foo=bar');
  });

  it('should redact public share slugs and preserve the query', () => {
    expect(redactUrl('/share/family-tv-a8f31c92')).toBe('/share/********');
    expect(redactUrl('/share/family-tv-a8f31c92?foo=bar')).toBe('/share/********?foo=bar');
    expect(redactUrl('https://example.test/share/family-tv-a8f31c92?foo=bar')).toBe('https://example.test/share/********?foo=bar');
  });

  it('should not redact unrelated routes containing share', () => {
    expect(redactUrl('/api/share/settings')).toBe('/api/share/settings');
    expect(redactUrl('/shareholder/report')).toBe('/shareholder/report');
  });

  it('should redact credential query parameters', () => {
    expect(redactUrl('/api/test?password=secret')).toBe('/api/test?password=********');
    expect(redactUrl('/api/test?foo=bar&password=secret')).toBe('/api/test?foo=bar&password=********');
    expect(redactUrl('/api/test?password=secret&foo=bar')).toBe('/api/test?password=********&foo=bar');
    expect(redactUrl('/api/test?PASSWORD=secret')).toBe('/api/test?PASSWORD=********');
    expect(redactUrl('/api/test?token=jwt-secret')).toBe('/api/test?token=********');
    expect(redactUrl('/api/test?TOKEN=jwt-secret')).toBe('/api/test?TOKEN=********');
    expect(redactUrl('/api/test?access_token=jwt-secret')).toBe('/api/test?access_token=********');
    expect(redactUrl('/api/test?ACCESS_TOKEN=jwt-secret')).toBe('/api/test?ACCESS_TOKEN=********');
    expect(redactUrl('/api/test?mac=00:11:22:33:44:55')).toBe('/api/test?mac=********');
    expect(redactUrl('/server/load.php?type=stb&mac=00%3A1A%3A79%3A00%3A00%3A01'))
      .toBe('/server/load.php?type=stb&mac=********');
    expect(redactUrl('/server/load.php?type=stb&metrics=%7B%22mac%22%3A%2200%3A1A%3A79%3A00%3A00%3A01%22%7D'))
      .toBe('/server/load.php?type=stb&metrics=********');
  });

  it('should return non-string inputs as-is', () => {
    expect(redactUrl(null)).toBe(null);
    expect(redactUrl(undefined)).toBe(undefined);
    expect(redactUrl(123)).toBe(123);
  });

  it('should return original URL if no sensitive info found', () => {
    const safeUrl = '/api/status?id=123';
    expect(redactUrl(safeUrl)).toBe(safeUrl);
    expect(redactUrl('/api/users/550e8400-e29b-41d4-a716-446655440000')).toBe('/api/users/550e8400-e29b-41d4-a716-446655440000');
    expect(redactUrl('/%E0%A4%A')).toBe('/%E0%A4%A');
  });

  it('should handle multiple redactions in one URL', () => {
    const mixedUrl = '/live/user/pass/1.ts?password=secret&token=123&ACCESS_TOKEN=456&mac=00:11&safe=%ZZ';
    expect(redactUrl(mixedUrl)).toBe('/live/user/********/1.ts?password=********&token=********&ACCESS_TOKEN=********&mac=********&safe=%ZZ');
  });
});

describe('resolveAssignmentGrant', () => {
  it('normalizes same-owner assignments to a normal grant', () => {
    expect(resolveAssignmentGrant({ categoryOwnerId: 7, providerOwnerId: '7', isAdmin: true, allowExplicitAdminGrant: true })).toBe(0);
  });

  it('requires an explicit administrator grant for cross-owner assignments', () => {
    expect(resolveAssignmentGrant({ categoryOwnerId: 7, providerOwnerId: 8 })).toBe(null);
    expect(resolveAssignmentGrant({ categoryOwnerId: 7, providerOwnerId: 8, isAdmin: true })).toBe(null);
    expect(resolveAssignmentGrant({ categoryOwnerId: 7, providerOwnerId: 8, isAdmin: true, allowExplicitAdminGrant: true })).toBe(1);
  });
});

describe('getBaseUrl', () => {
  it('should return base URL for standard HTTP request', () => {
    const req = {
      protocol: 'http',
      get: vi.fn().mockReturnValue('localhost:3000'),
      app: { get: vi.fn().mockReturnValue(false) }
    };
    expect(getBaseUrl(req)).toBe('http://localhost:3000');
    expect(req.get).toHaveBeenCalledWith('host');
  });

  it('should return base URL for standard HTTPS request', () => {
    const req = {
      protocol: 'https',
      get: vi.fn().mockReturnValue('example.com'),
      app: { get: vi.fn().mockReturnValue(false) }
    };
    expect(getBaseUrl(req)).toBe('https://example.com');
  });

  it('should respect X-Forwarded-Host when trust proxy is enabled', () => {
    const req = {
      protocol: 'https',
      get: vi.fn((header) => {
        if (header === 'host') return 'internal-load-balancer';
        if (header === 'x-forwarded-host') return 'proxy.example.com';
      }),
      app: { get: vi.fn().mockReturnValue(true) }
    };
    expect(getBaseUrl(req)).toBe('https://proxy.example.com');
    expect(req.app.get).toHaveBeenCalledWith('trust proxy');
  });

  it('should use the first value if X-Forwarded-Host contains multiple hosts', () => {
    const req = {
      protocol: 'https',
      get: vi.fn((header) => {
        if (header === 'host') return 'internal';
        if (header === 'x-forwarded-host') return 'external.com, proxy1.com, proxy2.com';
      }),
      app: { get: vi.fn().mockReturnValue(true) }
    };
    expect(getBaseUrl(req)).toBe('https://external.com');
  });

  it('should fallback to Host if X-Forwarded-Host is missing but trust proxy is enabled', () => {
    const req = {
      protocol: 'http',
      get: vi.fn((header) => {
        if (header === 'host') return 'fallback.com';
        if (header === 'x-forwarded-host') return undefined;
      }),
      app: { get: vi.fn().mockReturnValue(true) }
    };
    expect(getBaseUrl(req)).toBe('http://fallback.com');
  });

  it('should ignore X-Forwarded-Host if trust proxy is disabled', () => {
    const req = {
      protocol: 'https',
      get: vi.fn((header) => {
        if (header === 'host') return 'direct.com';
        if (header === 'x-forwarded-host') return 'proxy.com';
      }),
      app: { get: vi.fn().mockReturnValue(false) }
    };
    expect(getBaseUrl(req)).toBe('https://direct.com');
  });
});

describe('providerSourceKey', () => {
  it('normalizes equivalent URLs of the same panel to one key', () => {
    expect(providerSourceKey('http://panel.example:8080')).toBe('http://panel.example:8080');
    expect(providerSourceKey('http://PANEL.example:8080/')).toBe('http://panel.example:8080');
    expect(providerSourceKey('panel.example:8080')).toBe('http://panel.example:8080');
  });

  it('applies default ports', () => {
    expect(providerSourceKey('http://panel.example')).toBe('http://panel.example:80');
    expect(providerSourceKey('https://panel.example')).toBe('https://panel.example:443');
  });

  it('keeps different panels apart', () => {
    expect(providerSourceKey('http://panel.example:8080')).not.toBe(providerSourceKey('http://panel.example:8081'));
    expect(providerSourceKey('http://a.example')).not.toBe(providerSourceKey('http://b.example'));
    expect(providerSourceKey('http://panel.example/sub')).not.toBe(providerSourceKey('http://panel.example'));
  });

  it('handles empty input', () => {
    expect(providerSourceKey('')).toBe('');
    expect(providerSourceKey(null)).toBe('');
    expect(providerSourceKey(undefined)).toBe('');
  });

  it('carries no credentials out of a URL that does not parse', () => {
    // The source key is not a private value: it is written into
    // provider_series_episodes and provider_series_state, it is the lock key
    // for the shared upstream panel, and eight log lines interpolate it. The
    // parsed branch drops userinfo and the query string; the fallback used to
    // return the raw string, so one stray space in the host was enough to put
    // the panel password into the database and onto stdout.
    const key = providerSourceKey('http://panel example:8080/c?username=joe&password=s3cret');
    expect(key).not.toMatch(/s3cret/);
    expect(key).not.toMatch(/joe/);
    expect(key).toBe('http://panel example:8080/c');

    expect(providerSourceKey('http://joe:s3cret@panel example:8080/c')).toBe('http://panel example:8080/c');
  });

  it('still tells two unparseable panels apart', () => {
    expect(providerSourceKey('http://panel example:8080/a'))
      .not.toBe(providerSourceKey('http://panel example:8080/b'));
  });
});

describe('sanitizeErrorMessage', () => {
  it('strips the query string of an embedded URL, credentials included', () => {
    const out = sanitizeErrorMessage(
      new Error('Unsafe URL: http://panel.example:8080/player_api.php?username=bob&password=s3cr3t&action=get_series')
    );
    expect(out).not.toMatch(/s3cr3t/);
    expect(out).not.toMatch(/bob/);
    expect(out).toContain('panel.example:8080');
    expect(out).toContain('/player_api.php');
  });

  it('masks credential-shaped pairs outside a URL', () => {
    const out = sanitizeErrorMessage(new Error('auth failed for username=bob password=hunter2 token=abc'));
    expect(out).not.toMatch(/hunter2/);
    expect(out).not.toMatch(/abc\b/);
    expect(out).toMatch(/password=\*+/);
  });

  it('removes characters that could become markup', () => {
    const out = sanitizeErrorMessage(new Error('bad content-type <img src=x onerror="alert(1)">'));
    expect(out).not.toMatch(/[<>"'`]/);
    expect(out).toContain('bad content-type');
  });

  it('collapses control characters and bounds the length', () => {
    expect(sanitizeErrorMessage(new Error('a\nb\tc'))).toBe('a b c');
    const long = sanitizeErrorMessage(new Error('x'.repeat(1000)));
    expect(long.length).toBeLessThanOrEqual(300);
  });

  it('keeps ordinary messages readable', () => {
    expect(sanitizeErrorMessage(new Error('The operation was aborted.'))).toBe('The operation was aborted.');
    expect(sanitizeErrorMessage('HTTP 521')).toBe('HTTP 521');
    expect(sanitizeErrorMessage(null)).toBe('unknown error');
    expect(sanitizeErrorMessage(new Error(''))).toBe('unknown error');
  });
});
