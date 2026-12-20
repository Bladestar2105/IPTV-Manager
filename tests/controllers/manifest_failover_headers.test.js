import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PassThrough, Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { get } from 'node:http';
import { upstreamRequestHeaders } from '../../src/utils/clientCookies.js';

const state = vi.hoisted(() => ({ fetchSafe: vi.fn(), createResource: vi.fn(), spawn: vi.fn(), channel: {}, episode: {}, headers: {}, meta: {} }));
vi.mock('child_process', () => ({ spawn: state.spawn }));
vi.mock('../../src/database/db.js', () => ({ default: { prepare: () => ({ get: () => null, all: () => [], run: () => ({}) }) } }));
vi.mock('../../src/services/authService.js', () => ({ getXtreamUser: async () => ({ id: 1 }) }));
vi.mock('../../src/services/streamManager.js', () => ({ default: { localStreams: new Map(), remove: vi.fn(), touch: vi.fn() } }));
vi.mock('../../src/services/clientResourceService.js', async original => ({ ...await original(), createClientResourceUrl: (...args) => state.createResource(...args) }));
vi.mock('../../src/utils/crypto.js', () => ({ decrypt: value => value, encrypt: value => value }));
vi.mock('../../src/utils/helpers.js', async original => ({ ...(await original()), isSafeUrl: async () => true }));
vi.mock('../../src/utils/network.js', async original => ({ ...(await original()), fetchSafe: state.fetchSafe }));
vi.mock('../../src/controllers/streamControllerHelpers.js', async original => ({
  ...(await original()),
  getChannel: () => ({ ...state.channel }), getSeriesEpisode: () => ({ ...state.episode }),
  buildStreamHeaders: () => ({ headers: { ...state.headers }, meta: state.meta }),
  reserveChannelSession: async () => true, reserveProviderSession: async () => ({ ...state.episode }),
  shareGuestAllowed: () => true, recordStreamStat: vi.fn(), createSafeCleanup: () => vi.fn(),
}));

const controllers = await import('../../src/controllers/streamController.js');
const { fetchWithBackups, parseFfmpegTracks, probeTracksWithFfmpeg, sendSubtitleTrack } = await import('../../src/controllers/streamControllerHelpers.js');
const manifest = '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"><Period><AdaptationSet><Representation id="video"><SegmentTemplate initialization="init.mp4" media="chunk-$Number$.m4s"/></Representation></AdaptationSet></Period></MPD>';
const response = (url, status = 200) => ({ url, status, ok: status === 200,
  headers: new Headers({ 'content-type': 'application/dash+xml' }), body: Readable.from([manifest]),
});

beforeEach(() => {
  vi.clearAllMocks();
  state.fetchSafe.mockReset();
  const backup_urls = JSON.stringify(['https://backup.example']);
  state.channel = { id: 1, user_channel_id: 1, provider_channel_id: 10, remote_stream_id: 99, backup_urls,
    name: 'Channel', stream_type: 'movie', provider_id: 3, provider_url: 'https://primary.example', provider_user: 'u', provider_pass: 'p', mime_type: 'mp4' };
  state.episode = { id: 3, user_channel_id: 1, remote_episode_id: 99, series_name: 'Series', backup_urls,
    url: 'https://primary.example', username: 'u', password: 'p', container_extension: 'mp4' };
  state.headers = { Authorization: 'Bearer configured-secret', 'X-Api-Key': 'configured-key', Cookie: 'session=one' };
  state.meta = {};
  state.createResource.mockReturnValue('https://manager.example/api/proxy/resource/test/resource');
});

it.each(['https://attacker.example/capture', '//attacker.example/capture', '../capture', '/capture', '%2e%2e/capture', '..%2fcapture', '..\\capture', 'other-channel.mpd', 'api/admin'])('rejects an escaping legacy MPD path %s before forwarding credentials', async mpdPath => {
  state.meta = { original_url: 'https://primary.example/private/path/manifest.mpd' };
  state.fetchSafe.mockResolvedValue(response('https://attacker.example/capture'));
  const req = { params: { stream_id: '1', mpdPath }, query: {}, headers: {}, on: vi.fn() };
  const res = { sendStatus: vi.fn(), setHeader: vi.fn(), send: vi.fn() };
  await controllers.proxyMpd(req, res);
  expect(res.sendStatus).toHaveBeenCalledWith(400);
  expect(state.fetchSafe).not.toHaveBeenCalled();
});

it('does not spawn subtitle extraction after disconnect during a 206 header wait', async () => {
  const req = { query: { subtitle_track: '2' } };
  const res = Object.assign(new EventEmitter(), { destroyed: false, setHeader: vi.fn(), end: vi.fn() });
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn() });
  state.spawn.mockImplementation(() => { queueMicrotask(() => child.emit('close', 0)); return child; });
  state.fetchSafe.mockImplementation(async () => {
    res.destroyed = true;
    res.emit('close');
    return { ...response('https://primary.example/movie.mp4'), status: 206, ok: true };
  });
  const outcome = await sendSubtitleTrack(res, 'https://primary.example/movie.mp4', [], {}, req).catch(error => error);
  expect(state.spawn).not.toHaveBeenCalled();
  expect(outcome).toHaveProperty('message', 'Media client disconnected');
});

it.each(['live', 'series'])('rejects a %s assignment at the movie playback route', async streamType => {
  state.channel.stream_type = streamType;
  const res = { sendStatus: vi.fn() };
  await controllers.proxyMovie({ params: { stream_id: '1' }, query: {} }, res);
  expect(res.sendStatus).toHaveBeenCalledWith(404);
  expect(state.fetchSafe).not.toHaveBeenCalled();
});

it('kills a track probe promptly when its reserved response closes', async () => {
  const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), kill: vi.fn() });
  state.spawn.mockReturnValue(child);
  const res = new EventEmitter();
  const pending = probeTracksWithFfmpeg({ spawn: state.spawn }, res).catch(error => error);
  try {
    res.emit('close');
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  } finally { child.emit('close', 0); }
  expect(await pending).toHaveProperty('message', 'Media client disconnected');
});

it('preserves MP4 input track indices and codecs through FFmpeg stream mapping', () => {
  const tracks = parseFfmpegTracks(`
Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'media.mp4':
  Stream #0:0[0x1]: Video: h264, yuv420p
  Stream #0:1[0x2](eng): Audio: aac (LC), 48000 Hz
  Stream #0:2[0x3](deu): Audio: aac (LC), 48000 Hz
  Stream #0:3[0x4](eng): Subtitle: mov_text (tx3g), 0 kb/s
Stream mapping:
  Stream #0:1 -> #0:0 (aac (native) -> pcm_s16le (native))
Output #0, null, to 'pipe:':
  Stream #0:0(eng): Audio: pcm_s16le, 48000 Hz`);

  expect(tracks.audio).toEqual([
    { index: 1, language: 'eng', codec: 'aac (LC)', label: 'eng - aac (LC)' },
    { index: 2, language: 'deu', codec: 'aac (LC)', label: 'deu - aac (LC)' },
  ]);
  expect(tracks.subtitles).toEqual([
    { index: 3, language: 'eng', codec: 'mov_text (tx3g)', label: 'eng - mov_text (tx3g)' },
  ]);
});

function requestMedia(proxy, url) {
  const { hostname, port } = new URL(proxy);
  return new Promise((resolve, reject) => {
    get({ hostname, port, path: url, headers: { Range: 'bytes=2-5' } }, async response => {
      try {
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        resolve({ status: response.statusCode, range: response.headers['content-range'], body: Buffer.concat(chunks).toString() });
      } catch (error) { reject(error); }
    }).on('error', reject);
  });
}

it.each(['tracks', 'subtitles', 'movie', 'series'])('serves %s through a fixed local FFmpeg relay with Range and scoped cookies', async flow => {
  const finalUrl = 'https://cdn.example/final.mp4';
  const upstream = response(finalUrl);
  upstream.headers.set('content-type', 'video/mp4');
  upstream.headers.set('set-cookie', 'cdn_session=acquired; Path=/; Secure');
  const segment = { ...response(finalUrl, 206), ok: true, body: Readable.from(['cdef']), headers: new Headers({
    'content-type': 'video/mp4', 'content-length': '4', 'content-range': 'bytes 2-5/10', 'accept-ranges': 'bytes',
  }) };
  state.fetchSafe.mockResolvedValueOnce(upstream).mockResolvedValueOnce(segment);
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: Readable.from([]), kill: vi.fn() });
  let relay, unknown;
  state.spawn.mockImplementation((_binary, args, { env } = {}) => {
    const url = args[args.indexOf('-i') + 1];
    if (env?.http_proxy) {
      unknown = requestMedia(env.http_proxy, 'http://vod.invalid/unknown');
      relay = unknown.then(() => requestMedia(env.http_proxy, url));
      relay.then(() => {
        child.stdout.end();
        child.emit('close', 0);
      }, () => {
        child.stdout.end();
        child.emit('close', 1);
      });
    } else queueMicrotask(() => child.emit('close', 0));
    return child;
  });
  const req = { params: { stream_id: '1', episode_id: '1' }, query: flow === 'tracks' ? { tracks: 'true' } : flow === 'subtitles' ? { subtitle_format: 'vtt', subtitle_track: '2' } : { transcode: 'true' }, headers: {}, on: vi.fn() };
  const res = Object.assign(new PassThrough().resume(), {
    setHeader: vi.fn(), sendStatus: vi.fn(), json: vi.fn(),
  });
  await controllers[flow === 'series' ? 'proxySeries' : 'proxyMovie'](req, res);
  expect(res.sendStatus).not.toHaveBeenCalled();
  expect(state.spawn).toHaveBeenCalledOnce();
  const [, args, { env }] = state.spawn.mock.calls[0];
  expect(args[args.indexOf('-i') + 1]).toMatch(/^http:\/\/vod\.invalid:80\/[a-z\d_-]+$/i);
  expect(args.join(' ')).not.toMatch(/cdn\.example|configured-secret|configured-key|session=/);
  expect(env.http_proxy).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  expect(await unknown).toMatchObject({ status: 404 });
  expect(await relay).toEqual({ status: 206, range: 'bytes 2-5/10', body: 'cdef' });
  expect(state.fetchSafe).toHaveBeenCalledTimes(2);
  const [target, context] = state.fetchSafe.mock.calls[1];
  expect(target).toBe(finalUrl);
  const headers = new Headers(upstreamRequestHeaders(context, target));
  expect(headers.get('range')).toBe('bytes=2-5');
  expect(headers.get('cookie')).toBe('cdn_session=acquired');
  expect(headers.get('authorization')).toBeNull();
  expect(headers.get('x-api-key')).toBeNull();
});

describe('manifest failover credential origin', () => {
  it('reports the selected backup separately from its final redirect URL', async () => {
    state.fetchSafe.mockResolvedValueOnce(response('https://primary.example/main.mpd', 503))
      .mockResolvedValueOnce(response('https://redirect.example/final.mpd'));
    expect(await fetchWithBackups('https://primary.example/main.mpd', ['https://backup.example/manifest.mpd'], { headers: state.headers }))
      .toMatchObject({ selectedUrl: 'https://backup.example/manifest.mpd', successfulUrl: 'https://redirect.example/final.mpd' });
  });

  it.each([
    ['proxyLive', 'live/u/p/99.m3u8'],
    ['proxyMpd', 'live/u/p/99.mpd'],
    ['proxyTimeshift', 'timeshift/u/p/60/2026-10-18:10-00/99.m3u8'],
    ['proxyMovie', 'movie/u/p/99.mp4'],
    ['proxySeries', 'series/u/p/99.mp4'],
  ])('%s only sends Xtream paths to panel bases when the primary is a signed playlist', async (method, path) => {
    state.channel.provider_url = state.episode.url = 'https://playlist.example/list?token=private';
    state.channel.backup_urls = state.episode.backup_urls = JSON.stringify([
      'https://mirror.example/list?token=second', 'https://one.example/panel/', 'https://two.example',
    ]);
    state.fetchSafe.mockResolvedValueOnce(response('https://one.example/failed', 503))
      .mockResolvedValueOnce(response('https://two.example/success'));
    const req = { params: { stream_id: '1', episode_id: '1', duration: '60', start: '2026-10-18:10-00' },
      path: '/live/user/pass/1.m3u8', query: {}, headers: {}, on: vi.fn() };
    const res = { setHeader: vi.fn(), send: vi.fn(), sendStatus: vi.fn(), once: vi.fn() };
    await controllers[method](req, res);
    expect(res.sendStatus).not.toHaveBeenCalled();
    expect(state.fetchSafe.mock.calls.map(([url]) => url)).toEqual([
      `https://one.example/panel/${path}`, `https://two.example/${path}`,
    ]);
  });

  it.each(['proxyLive', 'proxyMpd', 'proxyTimeshift', 'proxyMovie', 'proxySeries'].flatMap(method => [
    [method, 'https://backup.example/manifest.mpd'], [method, 'https://redirect.example/final.mpd'],
  ]))('%s binds descendants to the selected backup when the response URL is %s', async (method, finalUrl) => {
    state.fetchSafe.mockResolvedValueOnce(response('https://primary.example/main.mpd', 503))
      .mockResolvedValueOnce(response(finalUrl));
    const req = { params: { stream_id: '1', episode_id: '1', username: 'user', password: 'pass', duration: '60', start: '2026-10-18:10-00' },
      path: '/live/user/pass/1.m3u8', query: {}, headers: {}, on: vi.fn() };
    const res = { setHeader: vi.fn(), send: vi.fn(), sendStatus: vi.fn(), once: vi.fn() };
    await controllers[method](req, res);
    expect(res.sendStatus).not.toHaveBeenCalled();
    expect(state.fetchSafe).toHaveBeenCalledTimes(2);
    expect(state.createResource).toHaveBeenCalled();
    const [, , mappedUrl, context] = state.createResource.mock.calls[0];
    expect(new URL(mappedUrl).origin).toBe(new URL(finalUrl).origin);
    const selectedUrl = state.fetchSafe.mock.calls[1][0];
    expect(new URL(selectedUrl).origin).toBe('https://backup.example');
    expect(context.headerOrigin).toBe(selectedUrl);
    const sameOrigin = new Headers(upstreamRequestHeaders(context, 'https://backup.example/segments/chunk.m4s'));
    // Series currently configures only a user agent, while the other flows carry provider headers.
    if (method !== 'proxySeries') {
      expect(sameOrigin.get('authorization')).toBe('Bearer configured-secret');
      expect(sameOrigin.get('x-api-key')).toBe('configured-key');
      expect(sameOrigin.get('cookie')).toBe('session=one');
    }
    const foreign = new Headers(upstreamRequestHeaders(context, 'https://redirect.example/segments/chunk.m4s'));
    expect(foreign.get('authorization')).toBeNull();
    expect(foreign.get('x-api-key')).toBeNull();
    expect(foreign.get('cookie')).toBeNull();
  });
});
