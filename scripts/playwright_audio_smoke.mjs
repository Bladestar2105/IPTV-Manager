import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { Agent, createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import bcrypt from 'bcrypt';

const secret = () => randomBytes(16).toString('hex');
const demo = process.argv.includes('--demo');
const liveSmoke = process.argv.includes('--live-smoke');
const username = demo ? 'demo' : secret();
const password = demo ? secret().slice(0, 12) : secret();
const codecs = ['aac', 'ac3', 'eac3'];
const live = ['H.264 + AAC', 'H.264 + AC-3', 'H.264 + E-AC-3', liveSmoke ? 'MPEG-2 + E-AC-3' : 'MPEG-2 + AAC'];
const cwd = process.cwd();
for (const key of ['FFMPEG_BIN', 'FFPROBE_BIN']) {
  if (process.env[key]?.includes('/')) process.env[key] = resolve(process.env[key]);
}
const dir = mkdtempSync(join(tmpdir(), 'iptv-audio-'));
Object.assign(process.env, {
  DATA_DIR: dir, JWT_SECRET: secret(), ENCRYPTION_KEY: secret(), REDIS_URL: ''
});

function makeStream(codec) {
  return execFileSync(process.env.FFMPEG_BIN || 'ffmpeg', [
    '-nostdin', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=25',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-t', '35', '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
    '-g', '25', '-b:v', '300k', '-c:a', codec, '-ac', codec === 'aac' ? '2' : '6',
    '-b:a', '192k', '-muxrate', '900k', '-f', 'mpegts', 'pipe:1'
  ], { maxBuffer: 8 * 1024 * 1024, timeout: 30000 });
}

let fixtureStarted;
function liveStream(index, res) {
  const mpeg2 = index === 3;
  fixtureStarted = Date.now();
  const child = spawn(process.env.FFMPEG_BIN || 'ffmpeg', [
    '-hide_banner', '-nostdin', '-loglevel', 'error',
    '-re', '-f', 'lavfi', '-i', 'testsrc2=size=1536x864:rate=25',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
    '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000',
    '-map', '0:v', '-map', '1:a', '-map', '2:a',
    '-metadata:s:a:0', 'language=eng', '-metadata:s:a:1', 'language=deu',
    ...(mpeg2 ? ['-c:v', 'mpeg2video', '-bf', '0'] : ['-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency']),
    '-threads:v', '2', '-g', '25', '-b:v', '4M', '-c:a', codecs[index] || (liveSmoke ? 'eac3' : 'aac'), '-ac', '2',
    '-b:a', '160k', '-f', 'mpegts', 'pipe:1'
  ], {stdio: ['ignore', 'pipe', 'inherit']});
  child.on('error', () => res.destroy());
  res.on('close', () => child.kill('SIGKILL'));
  child.stdout.pipe(res);
}

function provider(streams) {
  const logo = demo ? execFileSync(process.env.FFMPEG_BIN || 'ffmpeg', [
    '-loglevel', 'error', '-i', join(cwd, 'public/logo.png'), '-vf', 'scale=64:64',
    '-vframes', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1'
  ]) : readFileSync(new URL('../public/apple-touch-icon.png', import.meta.url));
  return createServer((req, res) => {
    if (req.url === '/logo.png') return res.writeHead(200, {'Content-Type': 'image/png'}).end(logo);
    const bytes = streams.get(req.url);
    if (!bytes) return res.writeHead(404).end();
    res.writeHead(200, {'Content-Type': 'video/mp2t'});
    if (typeof bytes === 'function') return bytes(res);
    // Prime the demuxer, then pace whole TS packets at the fixture mux rate.
    const chunk = 188 * 60;
    let offset = 40 * chunk;
    res.write(bytes.subarray(0, offset));
    const timer = setInterval(() => {
      if (res.writableNeedDrain) return;
      res.write(bytes.subarray(offset, offset + chunk));
      offset += chunk;
      if (offset >= bytes.length) res.end();
    }, 100);
    res.on('close', () => clearInterval(timer));
  });
}

async function checkPlayback(browser, baseUrl, jwt, userId, codec) {
  const page = await browser.newPage();
  const requests = [];
  const errors = [];
  // Verify the output selected by Chromium, including the actual downmix.
  const media = await page.context().newCDPSession(page);
  let audio;
  media.on('Media.playerPropertiesChanged', ({ properties }) => {
    for (const { name, value } of properties) {
      if (name === 'kAudioTracks') [audio] = JSON.parse(value);
    }
  });
  await media.send('Media.enable');
  page.on('pageerror', error => errors.push(error.name));
  page.on('request', request => {
    const { pathname, searchParams } = new URL(request.url());
    if (!pathname.startsWith('/live/')) return;
    requests.push({
      id: pathname.match(/\/(\d+)\./)?.[1],
      format: pathname.split('.').at(-1),
      transcode: searchParams.get('transcode'),
      stereo: searchParams.get('audio_stereo')
    });
  });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    return url.origin === baseUrl && !url.pathname.startsWith('/vendor/cast/') ? route.continue() : route.abort();
  });
  try {
    const response = await page.request.post(`${baseUrl}/api/player/token`, {
      headers: { Authorization: `Bearer ${jwt}` }, data: { user_id: userId }
    });
    assert.equal(response.status(), 200, 'Could not issue a temporary player token');
    const { token } = await response.json();
    const auth = new URLSearchParams(codec === 'ac3' ? { username, password } : { token });
    await page.goto(`${baseUrl}/player.html?${auth}`);
    const row = page.locator('.channel-row').getByText(codec, { exact: true });
    await row.waitFor({ timeout: 5000 });
    await page.evaluate(() => {
      const video = document.querySelector('#video');
      const context = new AudioContext();
      const analyser = context.createAnalyser();
      context.createMediaElementSource(video).connect(analyser).connect(context.destination);
      const bins = new Float32Array(analyser.frequencyBinCount);
      window.hasTestTone = () => {
        analyser.getFloatFrequencyData(bins);
        const peak = Math.max(...bins);
        const hz = bins.indexOf(peak) * context.sampleRate / analyser.fftSize;
        return peak > -65 && Math.abs(hz - 440) < 30;
      };
      window.silentVideoSeconds = 0;
      video.addEventListener('timeupdate', () => {
        if (video.currentSrc.startsWith('blob:') && video.webkitDecodedFrameCount && !video.webkitAudioDecodedByteCount) {
          window.silentVideoSeconds = Math.max(window.silentVideoSeconds, video.currentTime);
        }
      });
    });
    const start = Date.now();
    await row.click();
    await page.waitForFunction(direct => {
      const video = document.querySelector('#video');
      const expected = direct ? video.currentSrc.startsWith('blob:') : video.currentSrc.includes('.mp4?');
      return expected && !video.paused && video.currentTime > (direct ? 7 : 1) &&
        video.webkitDecodedFrameCount > 0 && video.webkitAudioDecodedByteCount > 0 && window.hasTestTone();
    }, codec === 'aac', { timeout: 20000 });
    assert.equal(audio?.codec, 'aac', 'Unexpected decoded codec');
    assert.equal(audio.channels, 2, 'Expected stereo output');
    const raw = await page.evaluate(() => localStorage.getItem('player_auto_transcode_streams') || '{}');
    assert.ok(![token, username, password].some(value => raw.includes(value)), 'Auto cache contains credentials');
    const cache = JSON.parse(raw);
    assert.equal(requests[0]?.format, 'ts');
    assert.equal(requests[0].transcode, null);
    if (codec === 'aac') {
      assert.ok(requests.every(request => request.transcode === null && request.format === 'ts'));
      assert.equal(Object.keys(cache).length, 0);
    } else {
      assert.ok(requests.some(request => request.format === 'mp4' && request.transcode === 'true' && request.stereo === 'true'));
      const key = `live:${requests[0].id}`;
      assert.ok(Object.keys(cache).length === 1 && Number.isFinite(cache[key]) && cache[key] >= start,
        'Expected only the channel ID and a fresh timestamp in the recovery cache');
    }
    console.log(`${codec}: verified 440 Hz tone, AAC stereo and video after ${Date.now() - start} ms`);
    if (codec === 'eac3') {
      // A broken cached conversion must leave the original video reachable
      // without trying the same failed conversion again after five seconds.
      const offset = requests.length;
      await page.route('**/live/**/*.mp4*', route => route.fulfill({ status: 502, body: 'Fixture failure' }));
      await row.click();
      await page.waitForFunction(() => {
        const video = document.querySelector('#video');
        return video.currentSrc.startsWith('blob:') && video.currentTime > 6 && !video.paused &&
          !document.querySelector('#transcode-switch').checked;
      }, null, { timeout: 20000 });
      const replay = requests.slice(offset);
      assert.equal(replay[0]?.transcode, 'true', 'Expected the cached conversion on replay');
      const original = replay.findIndex(request => request.format === 'ts');
      assert.ok(original > 0 && replay.slice(original).every(request => request.transcode === null));
      assert.equal(await page.evaluate(() => localStorage.getItem('player_auto_transcode_streams')), '{}');
    }
    assert.deepEqual(errors, []);
  } finally {
    const state = await page.evaluate(() => {
      const video = document.querySelector('#video');
      return { silentSeconds: window.silentVideoSeconds, time: video?.currentTime,
        audioBytes: video?.webkitAudioDecodedByteCount, frames: video?.webkitDecodedFrameCount, error: video?.error?.code };
    });
    console.log(codec, { requests, state });
    await page.close();
  }
}

let db, epgDb, upstream, manager, browser;
const connect = Agent.prototype.createConnection;
try {
  const channels = demo || liveSmoke ? live : [...live, ...codecs];
  const streams = new Map(channels.map((codec, index) => [`/live/source/fixture/${index + 1}.ts`,
    index < live.length ? res => liveStream(index, res) : makeStream(codec)]));
  // Keep dotenv and runtime files away from the invoking checkout.
  process.chdir(dir);
  upstream = provider(streams).listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const { port } = upstream.address();
  // Only the isolated fixture socket uses loopback. Keep the Manager's SSRF policy unchanged.
  Agent.prototype.createConnection = function(options, callback) {
    if (options.host === 'audio.invalid' && Number(options.port) === port) options = { ...options, host: '127.0.0.1' };
    return connect.call(this, options, callback);
  };
  const database = await import('../src/database/db.js');
  const epg = await import('../src/database/epgDb.js');
  db = database.default;
  epgDb = epg.default;
  database.initDb(true);
  epg.initEpgDb();
  const { encrypt } = await import('../src/utils/crypto.js');
  const { generateToken } = await import('../src/services/authService.js');
  const { default: streamManager } = await import('../src/services/streamManager.js');
  streamManager.init(db, null);
  const { default: app } = await import('../src/app.js');
  const user = db.prepare('INSERT INTO users (username, password, webui_access) VALUES (?, ?, 1) RETURNING *')
    .get(username, await bcrypt.hash(password, 4));
  const providerId = db.prepare('INSERT INTO providers (name, url, username, password, user_id) VALUES (?, ?, ?, ?, ?)')
    .run('Fixture', `http://audio.invalid:${port}`, 'source', encrypt('fixture'), user.id).lastInsertRowid;
  const categories = ['H.264', 'MPEG-2'].map(name =>
    db.prepare("INSERT INTO user_categories (user_id, name, type) VALUES (?, ?, 'live')").run(user.id, name).lastInsertRowid);
  for (const [index, codec] of channels.entries()) {
    const channel = db.prepare("INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type, logo, epg_channel_id) VALUES (?, ?, ?, 'live', ?, ?)")
      .run(providerId, index + 1, codec, `http://audio.invalid:${port}/logo.png`, codec).lastInsertRowid;
    db.prepare("INSERT INTO user_channels (user_category_id, provider_channel_id, assignment_origin) VALUES (?, ?, 'manual')")
      .run(categories[index === 3 ? 1 : 0], channel);
    epgDb.prepare("INSERT INTO epg_channels (id, name, source_type, source_id) VALUES (?, ?, 'provider', ?)").run(codec, codec, providerId);
    const hour = Math.floor(Date.now() / 3600000) * 3600;
    for (let start = hour - 43200; start < hour + 86400; start += 3600) {
      epgDb.prepare("INSERT INTO epg_programs (channel_id, source_type, source_id, start, stop, title) VALUES (?, 'provider', ?, ?, ?, ?)")
        .run(codec, providerId, start, start + 3600, codec + ' · 864p · 25 fps');
    }
  }
  manager = app.listen(0, '127.0.0.1');
  await once(manager, 'listening');
  const baseUrl = `http://127.0.0.1:${manager.address().port}`;
  if (demo) {
    console.log(`Local demo ${baseUrl}/player-login.html · ${username} · ${password} · Ctrl+C to stop`);
    await new Promise(resolve => {
      process.once('SIGINT', resolve);
      process.once('SIGTERM', resolve);
    });
  } else if (liveSmoke) {
    const { checkLiveHls } = await import('./live_hls_smoke.mjs');
    await checkLiveHls({ baseUrl, username, password, db, streamManager });
  } else {
    const { chromium } = await import('playwright');
    browser = await chromium.launch();
    const { checkDevicePlayback } = await import('./playwright_device_smoke.mjs');
    await checkDevicePlayback({ browser, baseUrl, username, password, db, encrypt, live, sourceStart: () => fixtureStarted });
  }
  for (const codec of browser ? codecs : []) {
    try {
      await checkPlayback(browser, baseUrl, generateToken(user), user.id, codec);
    } catch (error) {
      console.error(`${codec} failed (${error.name}): ${error.message.split('\n')[0]}`);
      process.exitCode = 1;
    }
  }
} finally {
  await browser?.close();
  for (const server of [manager, upstream]) {
    server?.close();
    server?.closeAllConnections();
  }
  Agent.prototype.createConnection = connect;
  epgDb?.close();
  db?.close();
  process.chdir(cwd);
  rmSync(dir, { recursive: true, force: true });
}
