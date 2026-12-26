import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

function probe(input) {
  return JSON.parse(execFileSync(process.env.FFPROBE_BIN || 'ffprobe', [
    '-v', 'error', '-of', 'json', '-show_streams', '-show_packets', '-f', 'mpegts', 'pipe:0'
  ], { input, timeout: 5000 }));
}

export function checkSegment(input, width) {
  const { streams: [video, audio], packets } = probe(input);
  assert.deepEqual([video.codec_name, video.profile, video.pix_fmt, video.width, video.height, video.r_frame_rate],
    ['h264', 'Main', 'yuv420p', width, width * 9 / 16, '25/1']);
  assert.deepEqual([audio.codec_name, audio.profile, audio.channels], ['aac', 'LC', 2]);
  assert.ok(Math.abs(video.start_time - audio.start_time) < 0.1);
  assert.match(packets.find(p => p.codec_type === 'video').flags, /K/);
  console.log(`ffprobe confirmed H.264 Main and stereo AAC-LC. A/V offset ${Math.round((video.start_time - audio.start_time) * 1000)} ms`);
  return Number(video.start_time);
}

export async function checkLiveHls({ baseUrl, username, password, db, streamManager }) {
  for (const binary of [process.env.FFMPEG_BIN || 'ffmpeg', process.env.FFPROBE_BIN || 'ffprobe']) {
    console.log(execFileSync(binary, ['-version'], {encoding: 'utf8', timeout: 5000}).split('\n')[0]);
  }
  const signal = AbortSignal.timeout(45000);
  const headers = { origin: baseUrl, 'content-type': 'application/json' };
  const post = (path, body = {}) => fetch(baseUrl + path, { method: 'POST', headers, body: JSON.stringify(body), signal });
  const get = path => fetch(baseUrl + path, { headers, signal });
  const login = await post('/api/player/login', { username, password });
  assert.equal(login.status, 200);
  headers.cookie = login.headers.get('set-cookie').split(';')[0];

  async function checkReleased(job) {
    const deadline = Date.now() + 5000;
    while (streamManager.localStreams.size || (job && (existsSync(job.directory) ||
      (job.encoder.child.exitCode === null && job.encoder.child.signalCode === null)))) {
      assert.ok(Date.now() < deadline, 'Stream, encoder or spool still active');
      await sleep(50);
    }
    assert.equal((await streamManager.getAll({strict: true})).length, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM live_conversions').get().n, 0);
  }

  async function direct() {
    const response = await get('/live/token/auth/1.ts?token=device');
    assert.equal(response.status, 200);
    let bytes = 0;
    const chunks = [];
    for await (const chunk of response.body) {
      chunks.push(chunk);
      bytes += chunk.length;
      if (bytes >= 512 * 1024) break;
    }
    const {streams: [video, audio]} = probe(Buffer.concat(chunks));
    assert.deepEqual([video.codec_name, video.width, audio.codec_name], ['h264', 1536, 'aac']);
    await checkReleased();
  }

  async function convert() {
    const start = Date.now();
    const response = await post('/api/player/compatibility', { token: 'device', channelId: 4, profile: '720p' });
    assert.equal(response.status, 200);
    const { id, manifest } = await response.json();
    const job = streamManager.localStreams.get(id);
    assert.ok(job?.encoder.child.pid);
    console.log(`MPEG-2 + E-AC-3 to 720p HLS startup ${Date.now() - start} ms`);
    return { job, manifest };
  }

  try {
    await direct();
    const { job, manifest } = await convert();
    assert.equal((await fetch(baseUrl + manifest, { signal })).status, 403);
    let previous = -Infinity;
    let count = 0;
    while (count < 3) {
      const playlist = await get(manifest);
      assert.equal(playlist.status, 200);
      const body = await playlist.text();
      assert.match(body, /^#EXTM3U/);
      const files = body.split('\n').filter(line => line && !line.startsWith('#'));
      assert.ok(files.length && files.length <= 6);
      for (const file of files.slice(count)) {
        assert.equal(file, `part${count}.ts`);
        const segment = await get(manifest.replace('index.m3u8', file));
        assert.equal(segment.status, 200);
        const time = checkSegment(Buffer.from(await segment.arrayBuffer()), 1280);
        assert.ok(time > previous, 'HLS timestamps must advance');
        previous = time;
        count++;
      }
      if (count < 3) await sleep(500);
    }
    assert.equal((await streamManager.getAll({strict: true})).length, 1);
    assert.equal((await post(manifest.replace('index.m3u8', 'stop'))).status, 204);
    await checkReleased(job);
    assert.equal((await get(manifest)).status, 410);
    await direct();
    const second = await convert();
    assert.equal((await post('/api/player/logout')).status, 200);
    assert.ok([403, 410].includes((await get(second.manifest)).status));
    await checkReleased(second.job);
    console.log('Verified direct playback before and after HLS, advancing segments, stop and revocation');
  } finally {
    for (const id of streamManager.localStreams.keys()) await streamManager.remove(id);
  }
}
