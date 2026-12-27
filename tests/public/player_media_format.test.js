import { expect, onTestFinished, test, vi } from 'vitest';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../../public/player.js', import.meta.url), 'utf8');
function load(context, names) {
  vm.runInContext(names.map(name => source.match(new RegExp(`(?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n  \\}`))[0]).join('\n'), context);
}
function player() {
  const strategies = [];
  const context = vm.createContext({
    URL, window: { location: { href: 'http://manager.test/player.html' } }, token: null, castSession: null,
    autoRetryBlocked: false, manualTranscodeEnabled: false, activeStream: null, retryCount: 0, isRetrying: false, video: { dataset: {} },
    nowPlayingChannel: {}, nowPlayingProgram: {}, transcodeSwitch: {},
    compatibilityMode: {value: 'off'}, conversion: null, pendingStop: null, stopButton: {}, retryButton: {}, playButton: {hidden: true},
    document: { getElementById: () => ({ classList: { add() {}, remove() {} } }) },
    updateNowPlayingInfo() {}, hideMpdInfo() {}, setTimeout() {}, destroyAllPlayers() {}, setPlayerStatus() {}, t: key => key,
    watchAudioPlayback() {}, shouldTranscodeStream: () => false, isIOS: false, hasNativeHLS: true, mpegts: { isSupported: () => true }, Hls: { isSupported: () => true },
    initDashPlayer: url => strategies.push(['dash', url]), initMpegtsPlayer: url => strategies.push(['mpegts', url]),
    initHlsPlayer: url => strategies.push(['hls', url]), initNativePlayer: url => strategies.push(['native', url]),
    initTranscodedPlayer: url => strategies.push(['transcode', url]), loadServerTrackControls: vi.fn(), console: { log() {}, error() {} },
    chrome: { cast: { media: {
      MediaInfo: class { constructor(url, contentType) { this.url = url; this.contentType = contentType; } },
      GenericMediaMetadata: class {}, LoadRequest: class { constructor(mediaInfo) { this.mediaInfo = mediaInfo; } }
    } } }
  });
  const names = ['getMediaPath', 'getMediaExtension', 'isMpdStream', 'getPlaybackUrl', 'playStream', 'loadRemoteMedia', 'withQueryParam', 'buildTranscodeUrl', 'buildMpegtsTranscodeUrl'];
  load(context, [...names, 'compatibleLiveId', 'autoVideo']);
  return { context, strategies };
}

test('video conversion is opt-in and limited to clear live TV', () => {
  const {context: c, strategies} = player();
  const channel = {type: 'live', url: '/live/token/auth/42.ts?token=device'};
  c.startConversion = vi.fn();
  c.playStream(channel);
  expect(strategies[0]).toEqual(['mpegts', channel.url]);
  c.compatibilityMode.value = 'auto';
  c.MediaSource = {isTypeSupported: () => false};
  c.playStream(channel);
  expect(strategies[1]).toEqual(['mpegts', channel.url + '&browser_video=avc']);
  c.compatibilityMode.value = 'force';
  for (const change of [{type: 'movie'}, {type: 'series'}, {archiveProgram: {}}, {drm: {}},
    {container_extension: 'mpd'}, {container_extension: 'aac'}, {url: '/timeshift/token/auth/30/date/42.ts'}]) {
    expect(c.compatibleLiveId({...channel, ...change})).toBe(0);
  }
  c.playStream(channel);
  expect(c.startConversion).toHaveBeenCalledExactlyOnceWith(channel);
  expect(strategies).toHaveLength(2);
});

function playback() {
  const { context, strategies } = player();
  const timers = [];
  Object.assign(context, {
    playbackGeneration: 0, flvPlayer: null, hls: null, dashPlayer: null,
    video: { dataset: {}, removeAttribute() {}, load() {}, audioTracks: {}, textTracks: {} },
    resetTrackControls() {}, rememberAutoTranscode() {}, showToast() {},
    setTimeout: fn => timers.push(fn), activeStream: { type: 'movie', url: '/movie/1.mp4' }
  });
  load(context, ['destroyAllPlayers', 'enableTranscodeAndRetry', 'bindNativeTrackEvents']);
  return { context, strategies, retry: () => timers[0]() };
}

function conversionPlayback() {
  vi.useFakeTimers();
  onTestFinished(() => vi.useRealTimers());
  const {context: c} = playback();
  let id = 0;
  Object.assign(c, {
    AbortController, AbortSignal, setTimeout, clearTimeout, isSafari: true, token: 'device',
    compatibilityProfile: {value: '720p'}, compatibilityInfo: {}, audioTrackSelect: {},
    activeStream: {type: 'live', url: '/live/token/auth/42.ts'}, setPlayerStatus: vi.fn(),
    setTrackOptions() {}, updateNativeTrackControls() {}, serverTrackControlsActive: false,
    fetch: vi.fn(async () => ({
      ok: true, json: async () => ({id: ++id, manifest: '/index.m3u8', audioTracks: [{}, {}]})
    }))
  });
  Object.assign(c.video, {
    paused: true, videoWidth: 1280, videoHeight: 720, currentTime: 0, seekable: {length: 0},
    played: {length: 1, start: () => 0, end: () => c.video.currentTime},
    play: vi.fn().mockResolvedValue(), requestVideoFrameCallback: vi.fn(() => 1), cancelVideoFrameCallback: vi.fn()
  });
  load(c, ['playMedia', 'initNativePlayer', 'stopConversion', 'conversionError', 'startConversion']);
  return c;
}

test.each(['direct', 'converted'])('blocked %s autoplay offers Play without starting another stream', async mode => {
  const c = conversionPlayback();
  c.video.play.mockRejectedValueOnce(new DOMException('Blocked', 'NotAllowedError'));
  if (mode === 'converted') await c.startConversion(c.activeStream);
  else c.initNativePlayer('/live.m3u8', 'live');
  await vi.advanceTimersByTimeAsync(1);
  expect(c.playButton.hidden).toBe(false);
  expect(c.fetch).toHaveBeenCalledTimes(mode === 'converted' ? 1 : 0);
  expect(c.video.play).toHaveBeenCalledOnce();
});

test.each(['paused', 'no frame', 'no progress'])('a %s startup releases the conversion even with a loaded manifest', async state => {
  const c = conversionPlayback();
  await c.startConversion(c.activeStream);
  c.video.paused = state === 'paused';
  c.video.currentTime = state === 'no progress' ? 0 : 1;
  c.video.ontimeupdate();
  if (state !== 'no frame') c.video.requestVideoFrameCallback.mock.calls[0]?.[0]();
  await vi.advanceTimersByTimeAsync(20000);
  expect(c.fetch.mock.calls.map(([url]) => url)).toEqual(['/api/player/compatibility', '/player/compatibility/1/stop']);
  expect(c.retryButton.hidden).toBe(false);
  expect(c.conversion).toBeNull();
  await c.startConversion(c.activeStream);
  expect(c.video.play).toHaveBeenCalledTimes(2);
});

test('a late first frame and advancing playback allow intentional pause and resume', async () => {
  const c = conversionPlayback();
  await c.startConversion(c.activeStream);
  await vi.advanceTimersByTimeAsync(19000);
  c.video.paused = false;
  c.video.currentTime = 0.3;
  c.video.ontimeupdate();
  expect(c.compatibilityInfo.textContent).toBeFalsy();
  c.video.requestVideoFrameCallback.mock.calls[0][0]();
  c.video.ontimeupdate();
  expect(c.compatibilityInfo.textContent).toContain('1280 × 720');
  c.video.paused = true;
  await vi.advanceTimersByTimeAsync(25000);
  c.video.paused = false;
  c.video.currentTime = 2;
  c.video.ontimeupdate();
  expect(c.conversion).not.toBeNull();
  expect(c.fetch).toHaveBeenCalledOnce();
});

test('a browser without frame callbacks must report video frames that were not dropped', async () => {
  const c = conversionPlayback();
  delete c.video.requestVideoFrameCallback;
  const quality = {totalVideoFrames: 3, droppedVideoFrames: 3};
  c.video.getVideoPlaybackQuality = () => quality;
  await c.startConversion(c.activeStream);
  c.video.paused = false;
  c.video.currentTime = 1;
  c.video.ontimeupdate();
  expect(c.compatibilityInfo.textContent).toBeFalsy();
  quality.totalVideoFrames++;
  c.video.currentTime = 2;
  c.video.ontimeupdate();
  expect(c.compatibilityInfo.textContent).toContain('1280 × 720');
});

test('a replaced conversion ignores a late autoplay rejection, stale track selection and frame', async () => {
  const c = conversionPlayback();
  const first = Promise.withResolvers();
  c.video.play.mockReturnValueOnce(first.promise);
  await c.startConversion(c.activeStream);
  c.video.paused = false;
  c.video.currentTime = 1;
  c.video.ontimeupdate();
  const staleTrack = c.audioTrackSelect.onchange;
  const staleFrame = c.video.requestVideoFrameCallback.mock.calls[0]?.[0];
  const replaced = c.startConversion(c.activeStream);
  c.compatibilityProfile.value = 'original';
  await c.startConversion(c.activeStream);
  await replaced;
  c.video.paused = true;
  first.reject(new DOMException('Blocked', 'NotAllowedError'));
  staleTrack();
  staleFrame?.();
  await vi.advanceTimersByTimeAsync(1);
  expect(c.playButton.hidden).toBe(true);
  expect(c.video.play).toHaveBeenCalledTimes(2);
  expect(c.fetch).toHaveBeenCalledTimes(3);
  expect(c.compatibilityInfo.textContent).toBeFalsy();
});

test('rapid profile changes release an in-flight start before requesting only the latest replacement', async () => {
  const c = conversionPlayback();
  const start = Promise.withResolvers();
  const stop = Promise.withResolvers();
  c.fetch.mockReturnValueOnce(start.promise).mockReturnValueOnce(stop.promise);
  const first = c.startConversion(c.activeStream);
  const intermediate = c.startConversion(c.activeStream);
  c.compatibilityProfile.value = 'original';
  const latest = c.startConversion(c.activeStream);
  expect(c.fetch).toHaveBeenCalledOnce();
  start.resolve({ok: true, json: async () => ({id: 'stale'})});
  await vi.advanceTimersByTimeAsync(1);
  expect(c.fetch.mock.calls.map(([url]) => url)).toEqual(['/api/player/compatibility', '/player/compatibility/stale/stop']);
  stop.resolve({ok: true});
  await Promise.all([first, intermediate, latest]);
  expect(c.fetch).toHaveBeenCalledTimes(3);
  expect(JSON.parse(c.fetch.mock.calls[2][1].body).profile).toBe('original');
  expect(c.video.play).toHaveBeenCalledOnce();
});

test.each(['stop', 'timeout'])('%s cancels an unresponsive conversion start', async reason => {
  const c = conversionPlayback();
  c.fetch.mockImplementationOnce((_, {signal}) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason));
  }));
  const first = c.startConversion(c.activeStream);
  if (reason === 'stop') {
    const queued = c.startConversion(c.activeStream);
    c.destroyAllPlayers();
    await queued;
  } else {
    await vi.advanceTimersByTimeAsync(30000);
    expect(c.retryButton.hidden).toBe(false);
  }
  await first;
  expect(c.conversion).toBeNull();
  expect(c.fetch).toHaveBeenCalledOnce();
  expect(c.video.play).not.toHaveBeenCalled();
});

test.each(['off', 'force'])('keeps the latest channel when switching during startup in %s mode', async mode => {
  const c = conversionPlayback();
  const play = vi.fn();
  c.initMpegtsPlayer = play;
  c.compatibilityMode.value = mode;
  const first = c.startConversion(c.activeStream);
  c.playStream({type: 'live', url: '/live/token/auth/43.ts'});
  c.playStream({type: 'live', url: '/live/token/auth/44.ts'});
  if (mode === 'force') {
    vm.runInContext(source.match(/compatibilityMode\.onchange = function\(\) \{[\s\S]*?\n  \};/)[0], c);
    c.compatibilityMode.value = 'off';
    c.compatibilityMode.onchange();
  }
  await first;
  await vi.advanceTimersByTimeAsync(1);
  expect(c.fetch.mock.calls.map(([url]) => url)).toEqual(['/api/player/compatibility', '/player/compatibility/1/stop']);
  expect(play).toHaveBeenCalledExactlyOnceWith('/live/token/auth/44.ts?token=device', 'live');
});

test('switching playback cancels an earlier codec retry even when replaying the same item', () => {
  const { context, strategies, retry } = playback();
  context.enableTranscodeAndRetry('movie');
  context.destroyAllPlayers();
  retry();
  expect(strategies).toEqual([]);
});

test('switching away from native playback releases its track listeners', () => {
  const { context } = playback();
  const handler = vi.fn();
  context.bindNativeTrackEvents(handler);
  expect(context.video.textTracks.onaddtrack).toBe(handler);
  context.destroyAllPlayers();
  for (const list of [context.video.audioTracks, context.video.textTracks]) {
    expect(list.onaddtrack).toBeNull();
    expect(list.onremovetrack).toBeNull();
    expect(list.onchange).toBeNull();
  }
});

test('switching away from managed HLS restores remote playback for the native player', () => {
  const { context } = playback();
  context.hls = { destroy: vi.fn() };
  context.video.disableRemotePlayback = true;
  context.destroyAllPlayers();
  expect(context.video.disableRemotePlayback).toBe(false);
});

test('an explicit audio track already uses stereo conversion and never triggers a duplicate retry', () => {
  const { context: c } = playback();
  c.activeStream.selected_audio_track = 3;
  c.handlePlaybackFailure = vi.fn();
  expect(c.getPlaybackUrl(c.activeStream)).toBe('/movie/1.mp4?audio_track=3&audio_stereo=true');
  c.enableTranscodeAndRetry('movie');
  expect(c.handlePlaybackFailure).toHaveBeenCalledOnce();
});

test('a codec retry retains authentication and restores server track controls', () => {
  const { context, strategies, retry } = playback();
  context.token = 'session';
  context.enableTranscodeAndRetry('movie');
  retry();
  const url = '/movie/1.mp4?token=session';
  expect(strategies).toEqual([['transcode', url]]);
  expect(context.loadServerTrackControls).toHaveBeenCalledWith(context.activeStream, url);
});

test('a late track response cannot change controls after playback was replaced', async () => {
  const { context } = playback();
  load(context, ['loadServerTrackControls', 'selectedServerTrackIndex']);
  const body = Promise.withResolvers();
  Object.assign(context, {
    fetch: async () => ({ ok: true, json: () => body.promise }),
    audioTrackSelect: {}, subtitleTrackSelect: {}, serverTrackControlsActive: false, setTrackOptions: vi.fn()
  });
  const pending = context.loadServerTrackControls(context.activeStream, context.activeStream.url);
  await new Promise(setImmediate);
  context.destroyAllPlayers();
  body.resolve({ audio: [{ index: 1 }, { index: 2 }] });
  await pending;
  expect(context.setTrackOptions).not.toHaveBeenCalled();
  expect(context.serverTrackControlsActive).toBe(false);
});

test('DASH distinguishes multiple audio tracks in the same language', () => {
  const { context } = player();
  load(context, ['findDashTrackIndex']);
  const tracks = [{ id: 'main', lang: 'de' }, { id: 'description', lang: 'de' }];
  expect(context.findDashTrackIndex(tracks, { ...tracks[1] })).toBe(1);
  expect(context.findDashTrackIndex(tracks, { lang: 'de' })).toBe(0);
});

const formats = [
  ['/movie/viewer/Secure.ts.password/42.mp4', 'native', 'video/mp4'],
  ['/movie/viewer/Secure.m3u8.password/42.mp4', 'native', 'video/mp4'],
  ['/movie/viewer/password/42.mp4?hint=.ts', 'native', 'video/mp4'],
  ['/movie/viewer/password/42.mp4?hint=.m3u8', 'native', 'video/mp4'],
  ['/live/viewer/Secure.mp4.password/42.m3u8', 'hls', 'application/x-mpegurl'],
  ['/live/viewer/password/42.m3u8?hint=.mpd', 'hls', 'application/x-mpegurl'],
  ['/live/viewer/password/42.ts?hint=.mpd', 'mpegts', 'application/x-mpegurl'],
  ['/live/mpd/StrongPassword123/42.ts', 'mpegts', 'application/x-mpegurl'],
  ['/movie/viewer/password/42.mp4?hint=/live/mpd/fake', 'native', 'video/mp4'],
  ['/live/viewer/password/42.M3U8#hint=.ts', 'hls', 'application/x-mpegurl'],
  ['/movie/viewer/password/42.MPD?hint=.ts', 'dash', 'application/dash+xml'],
  ['/live/mpd/viewer/Secure.ts.password/42/manifest.mpd?hint=.mp4', 'dash', 'application/dash+xml']
];

test.each(['ts', 'm3u8'])('iOS live %s uses HLS.js for rotating segment URLs when supported', extension => {
  const {context: c, strategies} = player();
  c.isIOS = true;
  const stream = {type: 'live', url: '/live/token/auth/42.' + extension + '?token=device'};
  c.playStream(stream);
  c.Hls.isSupported = () => false;
  c.playStream(stream);
  expect(strategies).toEqual([
    ['hls', '/live/token/auth/42.m3u8?token=device'],
    ['native', '/live/token/auth/42.m3u8?token=device']
  ]);
});

test('iOS keeps native playback for on-demand HLS, catch-up and protected streams', () => {
  const {context: c, strategies} = player();
  c.isIOS = true;
  c.playStream({type: 'movie', url: '/movie/token/auth/42.m3u8'});
  c.playStream({type: 'live', url: '/timeshift/token/auth/42.ts', archiveProgram: {}});
  c.playStream({type: 'live', url: '/live/token/auth/42.ts', drm: {type: 'protected'}});
  expect(strategies).toEqual([
    ['native', '/movie/token/auth/42.m3u8'],
    ['native', '/timeshift/token/auth/42.m3u8'],
    ['native', '/live/token/auth/42.m3u8']
  ]);
});

test.each(formats)('playback chooses the media pathname format for %s', (url, strategy) => {
  const p = player();
  p.context.playStream({ url, type: url.startsWith('/movie/') ? 'movie' : 'live', name: 'Channel' });
  expect(p.strategies).toEqual([[strategy, url]]);
  if (url.startsWith('/movie/') && strategy === 'native') expect(p.context.loadServerTrackControls).toHaveBeenCalledOnce();
});

test.each(formats)('Cast chooses the media pathname MIME type for %s', (url, _strategy, mime) => {
  const p = player();
  p.context.castSession = { loadMedia: vi.fn(() => Promise.resolve()) };
  p.context.loadRemoteMedia({ url, name: 'Channel' });
  expect(p.context.castSession.loadMedia.mock.calls[0][0].mediaInfo.contentType).toBe(mime);
});

test.each([
  ['/movie/viewer/Secure.ts.password/42.mp4?hint=.ts', '/movie/viewer/Secure.ts.password/42.mp4?hint=.ts&transcode=true&audio_stereo=true'],
  ['/live/viewer/Secure.ts.password/42.m3u8?hint=.ts', '/live/viewer/Secure.ts.password/42.mp4?hint=.ts&transcode=true&audio_stereo=true']
])('transcoding rewrites only the actual media extension for %s', (url, expected) => {
  expect(player().context.buildTranscodeUrl(url)).toBe(expected);
});

test.each([
  ['/movie/viewer/password/42.mp4?hint=/live/fake.m3u8', '/movie/viewer/password/42.mp4?hint=/live/fake.m3u8&transcode=true&audio_stereo=true'],
  ['/live/viewer/Secure.mp4.password/42.m3u8?hint=.mpd', '/live/viewer/Secure.mp4.password/42.ts?hint=.mpd&transcode=true&audio_stereo=true']
])('MPEG-TS transcoding uses the actual live media path for %s', (url, expected) => {
  expect(player().context.buildMpegtsTranscodeUrl(url)).toBe(expected);
});

function audioPlayback() {
  const { context: c } = playback();
  Object.assign(c, {
    activeStream: { type: 'live', url: '/live/user/password/42.ts?token=private' },
    enableTranscodeAndRetry: vi.fn(), rememberAutoTranscode: vi.fn(), forgetAutoTranscode: vi.fn(),
    playStream: vi.fn(), console: { error() {} },
    video: { webkitAudioDecodedByteCount: 0, videoWidth: 320, played: {length: 1, start: () => 600, end: () => 606} }
  });
  load(c, ['watchAudioPlayback', 'handlePlaybackFailure']);
  return c;
}

test('live video advancing without decoded audio triggers one recovery even with no codec event', () => {
  const c = audioPlayback();
  c.watchAudioPlayback('live');
  const tick = c.video.ontimeupdate;
  c.video.played.end = () => 602;
  tick();
  expect(c.enableTranscodeAndRetry).not.toHaveBeenCalled();
  c.video.played.end = () => 606;
  tick();
  expect(c.enableTranscodeAndRetry).toHaveBeenCalledOnce();
  expect(c.video.ontimeupdate).toBeNull();
});

test.each([{webkitAudioDecodedByteCount: 500}, {webkitAudioDecodedByteCount: undefined}, {muted: true}, {videoWidth: 0}])('does not guess at missing audio with %o', state => {
  const c = audioPlayback();
  Object.assign(c.video, state);
  c.watchAudioPlayback('live');
  c.video.ontimeupdate?.();
  expect(c.enableTranscodeAndRetry).not.toHaveBeenCalled();
});

test('only a working automatic conversion is remembered and a failed one returns to the original once', () => {
  const c = audioPlayback();
  c.transcodeSwitch.checked = true;
  c.watchAudioPlayback('live');
  expect(c.rememberAutoTranscode).not.toHaveBeenCalled();
  c.video.webkitAudioDecodedByteCount = 100;
  c.video.ontimeupdate();
  expect(c.rememberAutoTranscode).toHaveBeenCalledWith(c.activeStream);
  c.handlePlaybackFailure('live');
  expect(c.forgetAutoTranscode).toHaveBeenCalledWith(c.activeStream);
  expect(c.playStream).toHaveBeenCalledWith(c.activeStream, true);
});

test('automatic preferences discard credentials, stale entries and unbounded history', () => {
  const {context: c} = player();
  const raw = { 'live:/live/user/password/42.ts': Date.now(), 'live:1': 1 };
  for (let id = 100; id < 220; id++) raw['live:' + id] = Date.now() - id;
  c.localStorage = {getItem: () => JSON.stringify(raw)};
  c.AUTO_TRANSCODE_KEY = 'test';
  load(c, ['getStreamTranscodeKey', 'loadAutoTranscodeStreams', 'recentAudioFixes']);
  expect(c.getStreamTranscodeKey({url: '/live/user/password/42.ts?token=secret'})).toBe('live:42');
  expect(c.getStreamTranscodeKey({url: '/timeshift/user/password/60/date/42.m3u8'})).toBe('timeshift:42');
  const cache = c.loadAutoTranscodeStreams();
  expect(Object.keys(cache)).toHaveLength(100);
  expect(JSON.stringify(cache)).not.toContain('password');
  expect(cache['live:1']).toBeUndefined();
});

test('timeshift recovery requests a real media container and keeps the original query', () => {
  const {context: c} = player();
  const url = '/timeshift/token/auth/30/date/42.m3u8?token=session';
  expect(c.buildTranscodeUrl(url)).toBe('/timeshift/token/auth/30/date/42.mp4?token=session&transcode=true&audio_stereo=true');
  expect(c.buildMpegtsTranscodeUrl(url)).toBe('/timeshift/token/auth/30/date/42.ts?token=session&transcode=true&audio_stereo=true');
});

test('on-demand detection only restarts near the beginning after a track probe', () => {
  const c = audioPlayback();
  c.watchAudioPlayback('movie');
  expect(c.video.ontimeupdate).toBeUndefined();
  c.video.currentTime = 300;
  c.watchAudioPlayback('movie', true);
  c.video.ontimeupdate();
  expect(c.enableTranscodeAndRetry).not.toHaveBeenCalled();
  c.video.currentTime = 6;
  c.watchAudioPlayback('movie', true);
  c.video.ontimeupdate();
  expect(c.enableTranscodeAndRetry).toHaveBeenCalledWith('movie');
});

test('manual off suppresses further automatic retries in the same playback', () => {
  const {context: c, strategies} = player();
  c.shouldTranscodeStream = () => true;
  c.playStream({url: '/live/token/auth/42.ts'}, true);
  expect(c.transcodeSwitch.checked).toBe(false);
  expect(strategies[0][0]).toBe('mpegts');
  c.handlePlaybackFailure = vi.fn();
  load(c, ['enableTranscodeAndRetry']);
  c.enableTranscodeAndRetry('live');
  expect(c.handlePlaybackFailure).toHaveBeenCalledOnce();
});

test('a server audio selection uses native MP4 output even for TS movie paths', () => {
  const {context: c, strategies} = player();
  c.playStream({type: 'movie', url: '/movie/token/auth/42.ts', selected_audio_track: 2});
  expect(strategies).toEqual([['native', '/movie/token/auth/42.ts?audio_track=2&audio_stereo=true']]);
  expect(c.transcodeSwitch.checked).toBe(true);
});

test('changing audio restores selected subtitles separately and honors turning them off', async () => {
  const {context: c} = playback();
  load(c, ['loadServerTrackControls', 'selectedServerTrackIndex']);
  const track = {index: 4};
  Object.assign(c, {
    fetch: async () => ({ok: true, json: async () => ({subtitles: [track]})}),
    audioTrackSelect: {}, subtitleTrackSelect: {}, serverTrackControlsActive: false,
    setTrackOptions() {}, clearServerSubtitleTrack() {}, loadServerSubtitleTrack: vi.fn()
  });
  const reload = () => c.loadServerTrackControls(c.activeStream, c.getPlaybackUrl(c.activeStream));
  await reload();
  c.subtitleTrackSelect.value = '0';
  c.subtitleTrackSelect.onchange();
  c.activeStream.selected_audio_track = 1;
  await reload();
  expect(c.loadServerSubtitleTrack).toHaveBeenLastCalledWith('/movie/1.mp4?audio_track=1&audio_stereo=true', track);
  c.subtitleTrackSelect.value = '-1';
  c.subtitleTrackSelect.onchange();
  await reload();
  expect(c.loadServerSubtitleTrack).toHaveBeenCalledTimes(2);
});

test('keeps the original AC-3 stream when the browser supports its Media Source codec', () => {
  const {context: c} = player();
  load(c, ['isUnsupportedAudioCodec']);
  expect(c.isUnsupportedAudioCodec('ac-3')).toBe(true);
  c.MediaSource = {isTypeSupported: mime => mime === 'audio/mp4; codecs="ac-3"'};
  expect(c.isUnsupportedAudioCodec('ac-3')).toBe(false);
  expect(c.isUnsupportedAudioCodec('ec-3')).toBe(true);
});
