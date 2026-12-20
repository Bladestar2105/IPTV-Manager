import { Readable } from 'node:stream';
import { beforeEach, expect, it, vi } from 'vitest';

const { fetchSafe } = vi.hoisted(() => ({ fetchSafe: vi.fn() }));
vi.mock('../src/utils/network.js', async original => ({ ...(await original()), fetchSafe }));
const { fetchProviderCatalog } = await import('../src/services/providerCatalogSyncService.js');

const primary = 'https://primary.test/panel';
const backup = 'https://backup.test/alt';
const provider = {
  id: 4, url: primary + '/', username: 'name & user', password: 'a/b#secret',
  backup_urls: JSON.stringify([primary, '', null, 'file:///path', backup + '/', backup]),
};
const json = rows => ({ ok: true, body: Readable.from([JSON.stringify(rows)]) });
const unavailable = () => ({ ok: false, status: 503, body: Readable.from([]) });
const api = action => json({
  get_live_streams: [{ stream_id: 1 }],
  get_vod_streams: [{ stream_id: 2 }],
  get_series: [{ series_id: 3, cover: 'art' }],
  get_series_categories: [{ category_id: 8 }],
}[action] || []);
const requests = () => fetchSafe.mock.calls.map(([url]) => new URL(url));
beforeEach(() => { fetchSafe.mockReset(); });

it('tries unique alternatives in order and reuses a working base only within one sync', async () => {
  const panel = { ...provider, backup_urls: JSON.stringify([...JSON.parse(provider.backup_urls), 'https://last.test/']) };
  const failed = [];
  fetchSafe.mockImplementation(async url => {
    if (url.startsWith(primary)) throw new Error('timeout');
    if (url.startsWith(backup)) {
      const response = unavailable();
      failed.push(response.body);
      return response;
    }
    return api(new URL(url).searchParams.get('action'));
  });
  const result = await fetchProviderCatalog(panel);
  expect(result.failures).toEqual([]);
  expect(result.seriesBaseUrl).toBe('https://last.test');
  expect(result.allChannels.map(row => row.stream_id)).toEqual([1, 2, 3]);
  expect(result.allChannels[2].stream_icon).toBe('art');
  expect(result.allCategories).toEqual([{ category_id: 8, category_type: 'series' }]);
  expect(failed.every(body => body.destroyed)).toBe(true);
  const calls = requests().filter(url => url.searchParams.has('action'));
  expect(calls.map(url => url.host)).toEqual(['primary.test', 'backup.test', ...Array(6).fill('last.test')]);
  for (const url of calls) {
    expect(url.searchParams.get('username')).toBe(provider.username);
    expect(url.searchParams.get('password')).toBe(provider.password);
  }
  expect(panel.url).toBe(provider.url);
  fetchSafe.mockReset().mockImplementation(async url => api(new URL(url).searchParams.get('action')));
  expect((await fetchProviderCatalog(panel)).seriesBaseUrl).toBeUndefined();
  expect(requests().every(url => url.href.startsWith(primary))).toBe(true);
});

it('retries an incomplete section as one snapshot without retaining rows from the rejected address', async () => {
  fetchSafe.mockImplementation(async url => {
    const action = new URL(url).searchParams.get('action');
    if (url.startsWith(primary) && action === 'get_vod_streams') return json([{ stream_id: 91 }]);
    if (url.startsWith(primary) && action === 'get_vod_categories') return json([{ category_id: 91 }, null]);
    return api(action);
  });
  const result = await fetchProviderCatalog(provider);
  expect(result.failures).toEqual([]);
  expect(result.completeStreamTypes).toEqual(new Set(['live', 'movie', 'series']));
  expect(result.allChannels.map(row => row.stream_id)).toEqual([1, 2, 3]);
  expect(result.allCategories).toEqual([{ category_id: 8, category_type: 'series' }]);
  expect(result.seriesBaseUrl).toBe(backup);
  expect(requests().filter(url => url.host === 'backup.test').map(url => url.pathname)).toEqual(
    Array(4).fill('/alt/player_api.php'));
});

it('keeps the first partial list and no cleanup permission if no address supplies its categories', async () => {
  fetchSafe.mockImplementation(async url => {
    const action = new URL(url).searchParams.get('action');
    if (action === 'get_series_categories') throw new Error(`unreachable ${url}`);
    if (action === 'get_series' && url.startsWith(backup)) return json([{ series_id: 93 }]);
    return api(action);
  });
  const result = await fetchProviderCatalog(provider);
  expect(result.allChannels.map(row => row.stream_id)).toEqual([1, 2, 3]);
  expect(result.snapshotStates.has('series')).toBe(false);
  expect(result.completeStreamTypes.has('series')).toBe(false);
  expect(result.failures).toEqual([expect.objectContaining({ section: 'series_categories' })]);
  expect(result.failures[0].message).not.toMatch(/username|password|secret/);
  expect(requests().some(url => url.host === 'backup.test')).toBe(true);
});

it('accepts valid empty lists from the primary and never retries them as errors', async () => {
  fetchSafe.mockImplementation(async url => url === provider.url ? unavailable() : json([]));
  const result = await fetchProviderCatalog(provider);
  expect(result.failures).toEqual([]);
  expect([...result.snapshotStates.values()]).toEqual(Array(3).fill({ count: 0 }));
  expect(requests().every(url => url.href.startsWith(primary))).toBe(true);
});

it('does not count error objects as a nonempty snapshot or allow cleanup when all addresses fail', async () => {
  fetchSafe.mockImplementation(async url => {
    const action = new URL(url).searchParams.get('action');
    if (action === 'get_series') return url.startsWith(primary) ? json([{ error: 'refused' }]) : unavailable();
    return api(action);
  });
  const result = await fetchProviderCatalog(provider);
  expect(result.completeStreamTypes.has('series')).toBe(false);
  expect(result.snapshotStates.has('series')).toBe(false);
  expect(result.failures).toEqual([{ section: 'series', message: 'HTTP 503' }]);
  expect(result.allChannels.map(row => row.stream_id)).toEqual([1, 2]);
});

it('omits upstream response text from parse errors after exhausted backups', async () => {
  fetchSafe.mockImplementation(async url => {
    const action = new URL(url).searchParams.get('action');
    if (action === 'get_series') return { ok: true, body: Readable.from(['private-account-detail']) };
    return api(action);
  });
  const result = await fetchProviderCatalog(provider);
  expect(result.failures).toEqual([{ section: 'series', message: 'Invalid catalog JSON' }]);
});

it('reads an explicit fallback playlist after invalid API results and keeps the original playback URL', async () => {
  const playlist = 'https://playlist.test/get.php?token=abc';
  fetchSafe.mockImplementation(async url => {
    if (url === playlist) return { ok: true, body: Readable.from(['#EXTM3U\n#EXTINF:-1,Movie\nhttps://cdn.test/movie/test.mp4\n']) };
    if (url.startsWith(primary) && url.includes('action=get_live_streams')) return json([]);
    return json({ error: 'unsupported' });
  });
  const result = await fetchProviderCatalog({ ...provider, backup_urls: [playlist] });
  expect(result.m3uMode).toBe(true);
  expect(result.failures).toEqual([]);
  expect(result.seriesBaseUrl).toBeUndefined();
  expect(result.allChannels).toMatchObject([{ original_url: 'https://cdn.test/movie/test.mp4', stream_type: 'movie' }]);
  expect(result.snapshotStates).toEqual(new Map([['live', { count: 0 }], ['movie', { count: 1 }], ['series', { count: 0 }]]));
  expect(requests().filter(url => url.host === 'playlist.test').map(url => url.href)).toEqual([playlist]);
});
