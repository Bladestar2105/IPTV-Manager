import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import bcrypt from 'bcrypt';
import express from 'express';
import fetch, { Response } from 'node-fetch';
import { suiteClient } from '../fixtures/suiteClient.js';

// Keep fetchSafe's URL checks, redirect handling and header filtering in the path.
vi.mock('node-fetch', async original => ({ ...await original(), default: vi.fn() }));
const directory = mkdtempSync(join(tmpdir(), 'iptv-playlist-playback-'));
process.env.DATA_DIR = directory;
const { default: db, initDb } = await import('../../src/database/db.js');
const { default: epgDb } = await import('../../src/database/epgDb.js');
const { encrypt } = await import('../../src/utils/crypto.js');
const { performSync } = await import('../../src/services/syncService.js');
const { default: streamManager } = await import('../../src/services/streamManager.js');
const { default: streams } = await import('../../src/routes/streams.js');
const { default: xtream } = await import('../../src/routes/xtream.js');
const { default: proxy } = await import('../../src/routes/proxy.js');
const client = suiteClient(express().use(xtream).use(streams).use('/api/proxy', proxy));
const primary = 'https://primary.test/list.m3u?token=first';
const backup = 'https://backup.test/list.m3u?token=second';
const live = 'https://primary.test/media/news.ts?signature=live';
const movie = 'https://cdn.test/watch/film.mkv?signature=movie';
const episode = 'https://cdn.test/series/user/pass/123.mkv?signature=episode';
const playlist = `#EXTM3U
#EXTINF:-1,News
#EXTVLCOPT:http-user-agent=NewsPlayer
${live}
#EXTINF:-1,Film
#EXTVLCOPT:http-referrer=https://guide.test/
${movie}
#EXTINF:-1,Episode
${episode}
`;
const ids = {};
const livePath = () => `/live/viewer/pass/${ids.News}.ts`;
const moviePath = () => `/movie/viewer/pass/${ids.Film}.mkv`;
const media = () => new Response(Buffer.from([0x47, 0x40, 0, 0x10, 0, 0, 0, 1]), { headers: { 'Content-Type': 'video/mp2t' } });

async function sync(url) {
  fetch.mockImplementation(async requested => requested === url
    ? new Response(playlist.replace('primary.test', new URL(url).hostname))
    : new Response('', { status: 503 }));
  expect((await performSync(1, 1)).status).toBe('success');
  fetch.mockReset();
}

beforeAll(async () => {
  initDb(true);
  streamManager.init(db, null);
  db.prepare("INSERT INTO users (id, username, password) VALUES (1, 'viewer', ?)").run(bcrypt.hashSync('pass', 4));
  db.prepare(`INSERT INTO providers (id, user_id, name, url, username, password, backup_urls, max_connections)
    VALUES (1, 1, 'Playlist', ?, 'provider', ?, ?, 1)`).run(primary, encrypt('private'), JSON.stringify([backup]));
  db.exec(`INSERT INTO sync_configs (provider_id, user_id, auto_add_channels, auto_add_categories) VALUES (1, 1, 0, 0);
    INSERT INTO user_categories (id, user_id, name, type) VALUES (1, 1, 'Live', 'live'), (2, 1, 'Films', 'movie'), (3, 1, 'Shows', 'series');`);
  await sync(primary);
  db.exec(`INSERT INTO user_channels (provider_channel_id, user_category_id, assignment_origin)
    SELECT pc.id, cat.id, 'manual' FROM provider_channels pc JOIN user_categories cat ON cat.type = pc.stream_type`);
  for (const row of db.prepare('SELECT uc.id, pc.name FROM user_channels uc JOIN provider_channels pc ON pc.id=uc.provider_channel_id').all()) {
    ids[row.name] = row.id;
  }
});
beforeEach(() => { fetch.mockReset(); });
afterAll(() => {
  db.close();
  epgDb.close();
  rmSync(directory, { recursive: true, force: true });
});

it('plays the imported URL with its headers and never sends panel credentials to the playlist', async () => {
  fetch.mockImplementation(async url => url === live ? media() : new Response('', { status: 503 }));
  await client.get(livePath()).expect(200).expect('Content-Type', /video\/mp2t/);
  expect(fetch).toHaveBeenCalledOnce();
  expect(new Headers(fetch.mock.calls[0][1].headers).get('user-agent')).toBe('NewsPlayer');
  expect(await streamManager.getProviderConnectionCount(1)).toBe(0);
});

it('exports and plays a standalone M3U episode without cached series data', async () => {
  expect(db.prepare('SELECT 1 FROM provider_series_episodes').get()).toBeUndefined();
  const response = await client.get('/get.php?username=viewer&password=pass').buffer(true).expect(200);
  const list = response.text || response.body.toString();
  expect(list).toContain('#EXTINF:-1,Episode\n');
  const url = new URL(list.split('#EXTINF:-1,Episode\n')[1].split('\n')[0]);
  expect(url.pathname).toBe(`/movie/viewer/pass/${ids.Episode}.mkv`);
  expect(list).not.toMatch(/cdn\.test|signature=episode/);
  fetch.mockResolvedValueOnce(new Response(Buffer.from('1a45dfa3800000000000', 'hex'), {
    headers: { 'Content-Type': 'video/x-matroska' },
  }));
  await client.get(url.pathname).expect(200).expect('Content-Type', /video\/x-matroska/);
  expect(fetch.mock.calls.map(([target]) => target)).toEqual([episode]);
});

it('keeps the signed movie URL and Range requests behind a Manager grant', async () => {
  expect(db.prepare("SELECT stream_type, mime_type FROM provider_channels WHERE name='Film'").get())
    .toEqual({ stream_type: 'movie', mime_type: 'mkv' });
  fetch.mockImplementation(async () => new Response('movie-bytes', { status: 206, headers: {
    'Content-Type': 'video/x-matroska', 'Content-Range': 'bytes 2-12/123', 'Content-Length': '11',
  } }));
  const first = await client.get(moviePath()).set('Range', 'bytes=2-12').expect(307);
  expect(first.headers.location).not.toMatch(/cdn\.test|signature/);
  await client.get(new URL(first.headers.location).pathname).set('Range', 'bytes=2-12')
    .expect(206).expect('Content-Range', 'bytes 2-12/123');
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([movie, movie]);
  for (const [, options] of fetch.mock.calls) {
    const headers = new Headers(options.headers);
    expect(headers.get('range')).toBe('bytes=2-12');
    expect(headers.get('referer')).toBe('https://guide.test/');
  }
});

it('keeps redirected HLS dependencies private and rejects unsafe redirects without trying a synthetic backup', async () => {
  fetch.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://cdn.test/watch/index.m3u8' } }))
    .mockResolvedValueOnce(new Response('#EXTM3U\n#EXTINF:4,\npart.ts?signature=segment\n', { url: 'https://cdn.test/watch/index.m3u8' }));
  const response = await client.get(livePath()).buffer(true).expect(200);
  const manifest = response.text || response.body.toString();
  expect(manifest).toContain('/api/proxy/resource/');
  expect(manifest).not.toMatch(/cdn\.test|signature/);
  fetch.mockReset().mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/private' } }));
  await client.get(livePath()).expect(502);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([live]);
});

it.each([
  ['.ts', 'text/plain'],
  ['.m3u8', 'application/octet-stream'],
  ['.mkv', 'application/octet-stream'],
])('recognizes an extensionless HLS response on %s served as %s', async (extension, type) => {
  const isMovie = extension === '.mkv';
  const name = isMovie ? 'Film' : 'News';
  const setUrl = db.prepare("UPDATE provider_channels SET metadata=json_set(metadata, '$.original_url', ?) WHERE name=?");
  setUrl.run('https://cdn.test/watch/123?token=auth', name);
  try {
    fetch.mockResolvedValueOnce(new Response('\uFEFF#EXTM3U\n#EXTINF:4,\nhttps://cdn.test/part.ts?signature=segment\n', {
      headers: { 'Content-Type': type },
    }));
    const path = isMovie ? moviePath() : livePath().replace('.ts', extension);
    const response = await client.get(path).buffer(true).expect(200).expect('Content-Type', /mpegurl/);
    const manifest = response.text || response.body.toString();
    expect(manifest).toContain('/api/proxy/resource/');
    expect(manifest).not.toMatch(/cdn\.test|signature/);
  } finally { setUrl.run(isMovie ? movie : live, name); }
});

it('does not charge a fixed playlist URL to a different account when the assigned provider is full', async () => {
  db.exec(`INSERT INTO providers (id, user_id, name, url, username, password)
    SELECT 2, user_id, 'Other', url, 'other', password FROM providers WHERE id=1`);
  await streamManager.reserve('busy', { id: 1 }, 'Busy', '192.0.2.1', null, [{ id: 1 }]);
  try {
    await client.get(moviePath()).expect(403);
    await client.get(livePath().replace('.ts', '.m3u8')).expect(403);
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    await streamManager.remove('busy');
    db.exec('DELETE FROM providers WHERE id=2');
  }
});

it('preserves the assigned ID but plays the current mirror media address after backup imports', async () => {
  try {
    await sync(backup);
    await sync(backup);
    fetch.mockImplementation(media);
    await client.get(livePath()).expect(200);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([live.replace('primary.test', 'backup.test')]);
  } finally { await sync(primary); }
});

it('uses the URL hash for legacy playlists and respects an explicit Xtream marker even for a matching hash', async () => {
  db.exec(`UPDATE provider_channels SET metadata=json_remove(metadata, '$._catalog_source')`);
  try {
    fetch.mockImplementation(media);
    await client.get(livePath()).expect(200);
    expect(fetch.mock.calls[0][0]).toBe(live);
    db.exec(`UPDATE provider_channels SET metadata=json_set(metadata, '$._catalog_source', 'xtream');
      UPDATE providers SET url='https://panel.test' WHERE id=1`);
    const id = db.prepare("SELECT remote_stream_id FROM provider_channels WHERE name='News'").get().remote_stream_id;
    await client.get(livePath()).expect(200);
    expect(fetch.mock.calls[1][0]).toBe(`https://panel.test/live/provider/private/${id}.ts`);
    // A playlist URL configured as a catalog fallback is not a panel base.
    fetch.mockReset().mockResolvedValueOnce(new Response('', { status: 503 }));
    await client.get(livePath()).expect(502);
    expect(fetch).toHaveBeenCalledOnce();
    db.prepare('UPDATE providers SET url=?, backup_urls=? WHERE id=1').run(primary, JSON.stringify(['https://panel.test']));
    fetch.mockReset().mockImplementation(media);
    await client.get(livePath()).expect(200);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([`https://panel.test/live/provider/private/${id}.ts`]);
  } finally {
    db.prepare('UPDATE providers SET url=?, backup_urls=? WHERE id=1').run(primary, JSON.stringify([backup]));
    db.exec(`UPDATE provider_channels SET metadata=json_set(metadata, '$._catalog_source', 'm3u')`);
  }
});
