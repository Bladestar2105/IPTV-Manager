import { afterAll, beforeAll, beforeEach, afterEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { get as httpGet } from 'node:http';
import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import fetch, { Response } from 'node-fetch';
import { suiteClient } from '../fixtures/suiteClient.js';

vi.mock('node-fetch', async original => ({ ...await original(), default: vi.fn() }));
vi.mock('node:child_process', async original => ({ ...await original(), spawn: vi.fn() }));
vi.mock('geoip-lite', () => ({ default: { lookup: () => ({ country: 'US' }) } }));
vi.mock('systeminformation', () => ({ default: {
  networkStats: async () => [], fsSize: async () => [], cpu: async () => ({cores: 2}),
  mem: async () => ({active: 1, total: 2}), currentLoad: async () => ({currentLoad: 0})
} }));
const directory = mkdtempSync(join(tmpdir(), 'iptv-conversion-'));
process.env.DATA_DIR = directory;
process.env.LIVE_COMPATIBILITY_MAX = '1';
const { default: db, initDb } = await import('../../src/database/db.js');
const { default: app } = await import('../../src/app.js');
const { encrypt } = await import('../../src/utils/crypto.js');
const { default: streamManager } = await import('../../src/services/streamManager.js');
const { sweepConversions } = await import('../../src/controllers/liveCompatibilityController.js');
const { getStatistics, terminateActiveStream } = await import('../../src/controllers/systemStatisticsController.js');
const { maintainSpool } = await import('../../src/services/liveEncoder.js');
const client = suiteClient(app.set('trust proxy', 'loopback'));
const credentials = { username: 'test', password: 'pass' };
const headers = { host: 'player.test', origin: 'https://player.test', 'x-forwarded-proto': 'https' };
const post = (url, body, cookie = '') => client.post(url).set({ ...headers, cookie }).send(body);
const get = (url, cookie = '') => client.get(url).set({ ...headers, cookie });
const start = (body = {}, cookie) => post('/api/player/compatibility', { channelId: 1, profile: '720p', ...body }, cookie);
const cookieOf = result => result.headers['set-cookie'][0].split(';')[0];
const login = async () => cookieOf(await post('/api/player/login', credentials).expect(200));
function direct(cookie, id = 1, format = 'ts') {
  const url = get(`/live/token/auth/${id}.${format}?token=device`).url;
  return new Promise((resolve, reject) => {
    httpGet(url, { headers: { ...headers, cookie } }, res => {
      res.resume();
      resolve(res);
    }).on('error', reject);
  });
}
const transport = Buffer.alloc(3 * 188);
for (let i = 0; i < transport.length; i += 188) {
  transport[i] = 0x47;
  transport[i + 3] = 0x10;
}
const index = '#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:2,\npart0.ts\n';
let encoder;

beforeAll(() => {
  initDb(true);
  streamManager.init(db, null);
  db.prepare("INSERT INTO users(id,username,password) VALUES(1,'test',?), (2,'other',?)").run(encrypt('pass'), encrypt('pass'));
  db.prepare(`INSERT INTO providers(id,name,user_id,url,username,password,max_connections) VALUES
    (1,'Primary',1,'https://provider.test','private-account',?,1)`).run(encrypt('private-key'));
  db.exec(`INSERT INTO provider_channels(id,provider_id,remote_stream_id,name) VALUES(1,1,77,'News');
    INSERT INTO user_categories(id,user_id,name) VALUES(1,1,'TV'), (2,2,'TV');
    INSERT INTO provider_channels(id,provider_id,remote_stream_id,name) VALUES(3,1,78,'Sports');
    INSERT INTO user_channels(id,user_category_id,provider_channel_id,granted_by_admin) VALUES(1,1,1,0),(2,2,1,1),(3,1,3,0);`);
});

beforeEach(() => {
  db.exec(`DELETE FROM player_devices; DELETE FROM temporary_tokens;
    UPDATE users SET is_active=1,token_version=0,expiry_date=NULL,allowed_countries=NULL,max_connections=2;
    UPDATE providers SET max_connections=1;
    UPDATE user_channels SET authorization_revoked=0;
    UPDATE provider_channels SET stream_type='live',metadata='{}',remote_stream_id=77 WHERE id=1;`);
  fetch.mockReset().mockImplementation(async () => {
    const input = new PassThrough();
    input.write(transport);
    return new Response(input);
  });
  // Keep the real HTTP, auth, worker and spool lifecycle. Actual FFmpeg
  // encoding, frame advancement and test tones run in playwright_audio_smoke.
  spawn.mockReset().mockImplementation((_exe, _args, { cwd }) => {
    encoder = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() });
    writeFileSync(join(cwd, 'part0.ts'), transport);
    writeFileSync(join(cwd, 'index.m3u8'), index);
    queueMicrotask(() => encoder.stderr.write('Stream #0:1[0x101](eng): Audio: aac (LC), 48000 Hz\nStream mapping:\n'));
    return encoder;
  });
});

afterEach(async () => {
  for (const { id } of await streamManager.getAll()) await streamManager.remove(id);
  expect(db.prepare('SELECT * FROM live_conversions').all()).toEqual([]);
});
afterAll(() => {
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

it('limits inputs to authorized clear live channels and fixed profiles', async () => {
  await start({ ...credentials, profile: '../../bad' }).expect(400);
  await start({ ...credentials, audioTrack: '0 -i url' }).expect(400);
  await start({ ...credentials, audioTrack: 32 }).expect(400);
  await start({ ...credentials, channelId: 2 }).expect(404);
  await start({ token: 'device' }).expect(401);
  await start({ token: 'unknown', ...credentials }).expect(401);
  await start(credentials).set('Origin', 'https://unrelated.test').expect(403);
  db.exec("UPDATE provider_channels SET stream_type='movie'");
  await start(credentials).expect(409);
  db.exec(`UPDATE provider_channels SET stream_type='live',metadata='{"drm":{"license_type":"widevine"}}'`);
  await start(credentials).expect(409);
  expect(fetch).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
});

it('keeps two devices behind one IP independent across direct play, zapping, HLS, stop and revocation', async () => {
  db.exec('UPDATE providers SET max_connections=2');
  const a = await login();
  const b = await login();
  const first = await direct(a, 3);
  const other = await direct(b);
  expect([first.statusCode, other.statusCode]).toEqual([200, 200]);
  expect(await streamManager.getUserConnectionCount(1)).toBe(2);
  const replacement = await direct(a);
  expect(replacement.statusCode).toBe(200);
  await vi.waitFor(() => expect(first.destroyed).toBe(true));
  expect(await streamManager.getProviderConnectionCount(1)).toBe(2);
  expect(other.destroyed).toBe(false);
  const stats = {json: vi.fn()};
  await getStatistics({ user: {is_admin: true} }, stats);
  const active = stats.json.mock.calls[0][0].active_streams;
  expect(active).toHaveLength(2);
  expect(JSON.stringify(active)).not.toMatch(/playback_context|deviceId/);

  const { body: { id, manifest } } = await start({ token: 'device' }, a).expect(200);
  await vi.waitFor(() => expect(replacement.destroyed).toBe(true));
  const segment = manifest.replace('index.m3u8', 'part0.ts');
  await Promise.all([get(segment, a).expect(200), get(segment, a).expect(200), get(segment, b).expect(403)]);
  await start({token: 'device'}, b).expect(429);
  expect(await streamManager.getAll()).toHaveLength(2);
  expect(await streamManager.getUserConnectionCount(1)).toBe(2);
  await post('/player/compatibility/' + id + '/stop', {}, a).expect(204);
  expect(encoder.kill).toHaveBeenCalledOnce();
  expect(await streamManager.getAll()).toHaveLength(1);

  const again = await direct(a);
  expect(again.statusCode).toBe(200);
  await post('/api/player/logout', {}, a).expect(200);
  await vi.waitFor(() => expect(again.destroyed).toBe(true), {timeout: 4000});
  expect(other.destroyed).toBe(false);
  const [last] = await streamManager.getAll();
  expect(last.channel_name).toBe('News');
  const res = { json: vi.fn() };
  await terminateActiveStream({ user: {is_admin: true}, params: {streamId: last.id} }, res);
  expect(res.json).toHaveBeenCalledWith({success: true});
  await vi.waitFor(() => expect(other.destroyed).toBe(true));
  expect(await streamManager.getAll()).toHaveLength(0);
}, 10000);

it('replaces the same device input when live MP4 is requested without a transcode flag', async () => {
  const cookie = await login();
  const playing = await direct(cookie);
  expect(playing.statusCode).toBe(200);
  spawn.mockImplementationOnce(() => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null, kill() { this.signalCode = 'SIGKILL'; this.emit('close', null); }
    });
    child.stdout.write('ftyp');
    return child;
  });
  const replacement = await direct(cookie, 1, 'mp4');
  try {
    expect(replacement.statusCode).toBe(200);
    await vi.waitFor(() => expect(playing.destroyed).toBe(true));
    expect(await streamManager.getAll()).toHaveLength(1);
  } finally {
    replacement.destroy();
    playing.destroy();
    await vi.waitFor(async () => expect(await streamManager.getAll()).toHaveLength(0));
  }
});

it.each(['users', 'providers'])('does not share a one-connection limit in %s between devices', async table => {
  db.exec('UPDATE providers SET max_connections=2');
  db.exec(`UPDATE ${table} SET max_connections=1`);
  const a = await login();
  const b = await login();
  const playing = await direct(a);
  expect(playing.statusCode).toBe(200);
  expect((await direct(b)).statusCode).toBe(403);
  expect((await direct(b, 3)).statusCode).toBe(403);
  await start({token: 'device'}, b).expect(429);
  expect(fetch).toHaveBeenCalledOnce();
  expect(playing.destroyed).toBe(false);
  playing.destroy();
  await vi.waitFor(async () => expect(await streamManager.getAll()).toHaveLength(0));
});

it('abandons a replacement when the device’s previous stream cannot confirm shutdown', async () => {
  const cookie = await login();
  const playing = await direct(cookie);
  expect(playing.statusCode).toBe(200);
  const [original] = await streamManager.getAll();
  try {
    vi.spyOn(streamManager, 'cleanupUser').mockResolvedValue(false);
    expect((await direct(cookie, 3)).statusCode).toBe(503);
    await start({token: 'device'}, cookie).expect(503);
    expect(spawn).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledOnce();
    vi.spyOn(streamManager, 'cleanupSession').mockResolvedValueOnce(false);
    expect((await direct(cookie)).statusCode).toBe(503);
    expect((await streamManager.getAll()).map(s => s.id)).toEqual([original.id]);
    expect(playing.destroyed).toBe(false);
  } finally {
    vi.restoreAllMocks();
    playing.destroy();
    await vi.waitFor(async () => expect(await streamManager.getAll()).toHaveLength(0));
  }
});

it('uses one slot across concurrent starts and segments, with a browser-bound temporary session', async () => {
  db.exec("INSERT INTO temporary_tokens(token,user_id,session_id,expires_at) VALUES('legacy',1,'browser',unixepoch()+600)");
  const cookie = 'player_session=browser';
  const launch = () => start({ token: 'legacy', audioTrack: 1 }, cookie);
  await start({ token: 'legacy' }, 'player_session=wrong').expect(401);
  const responses = await Promise.all([launch(), launch()]);
  expect(responses.map(r => r.status).sort()).toEqual([200, 429]);
  const { id, manifest, audioTracks } = responses.find(r => r.status === 200).body;
  expect(audioTracks).toEqual([{ index: 0, language: 'eng', codec: 'aac', label: 'eng - aac' }]);
  await start({ username: 'other', password: 'pass', channelId: 2 }).expect(429);
  expect(spawn).toHaveBeenCalledOnce();
  const [, args] = spawn.mock.calls[0];
  expect(args).toEqual(expect.arrayContaining(['pipe:0', 'libx264', '0:a:1', '2500k', 'aac_low', 'yuv420p']));
  expect(JSON.stringify(args)).not.toMatch(/provider\.test|private-|legacy|browser/);
  const segment = manifest.replace('index.m3u8', 'part0.ts');
  await get(manifest).expect(403);
  await get(segment, 'player_session=other').expect(403);
  await get(manifest.replace('index.m3u8', '..%2Fsecret.key'), cookie).expect(404);
  const playlist = await get(manifest, cookie).buffer(true).expect(200).expect('Cache-Control', 'private, no-store');
  expect(playlist.text || playlist.body.toString()).toBe(index);
  await Promise.all([get(segment, cookie).expect(200), get(segment, cookie).expect(200)]);
  expect(fetch).toHaveBeenCalledOnce();
  expect(await streamManager.getAll()).toHaveLength(1);
  expect(encoder.kill).not.toHaveBeenCalled();
  db.exec('DELETE FROM temporary_tokens');
  await get(segment, cookie).expect(403);
  await streamManager.remove(id);
  expect(encoder.kill).toHaveBeenCalledWith('SIGKILL');
  await get(segment, cookie).expect(410);
});

it('binds segments and stop to the initiating device, and rechecks every grant', async () => {
  const tv = await login();
  const other = await login();
  const { body: { id, manifest } } = await start({ token: 'device' }, tv).expect(200);
  const segment = manifest.replace('index.m3u8', 'part0.ts');
  await get(segment, other).expect(403);
  await post('/player/compatibility/' + id + '/stop', {}, other).expect(403);
  await get(segment, tv).expect(200);
  db.exec("UPDATE users SET allowed_countries='DE'");
  await get(segment, tv).set('x-forwarded-for', '8.8.8.8').expect(403);
  db.exec('UPDATE users SET allowed_countries=NULL; UPDATE provider_channels SET remote_stream_id=99 WHERE id=1');
  await get(manifest, tv).expect(403);
  db.exec('UPDATE provider_channels SET remote_stream_id=77 WHERE id=1; UPDATE user_channels SET authorization_revoked=1');
  await get(segment, tv).expect(403);
  db.exec('UPDATE user_channels SET authorization_revoked=0; DELETE FROM player_devices');
  await get(segment, tv).expect(403);
  await vi.waitFor(() => expect(encoder.kill).toHaveBeenCalledOnce(), { timeout: 2500 });
  expect(await streamManager.getAll()).toHaveLength(0);
});

it('stops without leaving stale grants after zapping, password change or a worker crash', async () => {
  const first = await start(credentials).expect(200);
  const stop = first.body.manifest.replace('index.m3u8', 'stop');
  await post(stop, {}, cookieOf(first)).expect(204);
  expect(encoder.kill).toHaveBeenCalledOnce();
  const next = await start(credentials).expect(200);
  await get(first.body.manifest, cookieOf(first)).expect(410);
  await get(next.body.manifest, cookieOf(first)).expect(403);
  await get(next.body.manifest, cookieOf(next)).expect(200);
  db.exec('UPDATE users SET token_version=1');
  await get(next.body.manifest, cookieOf(next)).expect(403);
  db.exec('UPDATE live_conversions SET heartbeat=0');
  await sweepConversions();
  await get(next.body.manifest, cookieOf(next)).expect(410);
  expect(await streamManager.getAll()).toHaveLength(0);
});

it('keeps a paused foreign worker’s lease, spool and slot until its owner confirms termination', async () => {
  const owner = new streamManager.constructor();
  owner.init(db, null);
  owner.pid = process.pid + 100;
  const id = randomUUID();
  const spool = join(directory, 'cache', 'live-hls', id);
  mkdirSync(spool, { recursive: true });
  db.prepare('INSERT INTO live_conversions(id,user_id,worker_pid,heartbeat,last_request) VALUES(?,1,?,0,0)').run(id, owner.pid);
  await owner.add(id, { id: 1 }, 'News', '127.0.0.1', null, 1);
  vi.spyOn(streamManager, 'isWorkerAlive').mockReturnValue(true);
  const terminate = vi.spyOn(streamManager, 'requestOwnerTermination')
    .mockResolvedValueOnce(false).mockImplementationOnce(stream => owner.remove(stream.id));
  try {
    await sweepConversions();
    expect(terminate).toHaveBeenCalledOnce();
    expect(await streamManager.hasReservation(id)).toBe(true);
    expect(existsSync(spool)).toBe(true);
    await start(credentials).expect(429);
    await sweepConversions();
    expect(terminate).toHaveBeenCalledTimes(2);
    expect(await streamManager.hasReservation(id)).toBe(false);
    expect(existsSync(spool)).toBe(false);
  } finally { vi.restoreAllMocks(); }
});

it('releases accounting on provider failure, non-TS content and an encoder exit', async () => {
  fetch.mockResolvedValueOnce(new Response('', { status: 503 }));
  await start(credentials).expect(502);
  fetch.mockResolvedValueOnce(new Response('#EXTM3U\npart.ts\n'));
  await start(credentials).expect(415);
  expect(spawn).not.toHaveBeenCalled();
  const response = await start(credentials).expect(200);
  encoder.emit('close', 1);
  await get(response.body.manifest, cookieOf(response)).expect(410);
  expect(await streamManager.getAll()).toHaveLength(0);
});

it('stops on transport scrambling and HDR metadata, even after playback starts', async () => {
  const protectedInput = Buffer.from(transport);
  protectedInput[191] |= 0x80;
  fetch.mockResolvedValueOnce(new Response(protectedInput));
  await start(credentials).expect(415);
  const response = await start(credentials).expect(200);
  encoder.stderr.write('color_trc:smpte');
  encoder.stderr.write('2084\n');
  await get(response.body.manifest, cookieOf(response)).expect(410);
  expect(encoder.kill).toHaveBeenCalledOnce();
  expect(await streamManager.getAll()).toHaveLength(0);
});

it('stops a worker even if its shared accounting check stalls', async () => {
  const { body: { id } } = await start(credentials).expect(200);
  const job = streamManager.localStreams.get(id);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  let release;
  vi.spyOn(streamManager, 'hasReservation').mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  try {
    const pending = job.tick();
    clock.mockReturnValue(Date.now() + 10000);
    await job.tick();
    expect(encoder.kill).toHaveBeenCalledOnce();
    release(false);
    await pending;
    expect(await streamManager.getAll()).toHaveLength(0);
  } finally { vi.restoreAllMocks(); }
});

it('retains a full grace window, removing only retired segments and rejecting stalled playlists', async () => {
  const spool = mkdtempSync(join(directory, 'spool-'));
  const retired = new Map();
  writeFileSync(join(spool, 'index.m3u8'), index.replace('SEQUENCE:0', 'SEQUENCE:1').replace('part0', 'part1'));
  for (const part of ['part0.ts', 'part1.ts']) writeFileSync(join(spool, part), transport);
  expect(await maintainSpool(spool, retired)).toBe(true);
  expect(existsSync(join(spool, 'part0.ts'))).toBe(true);
  retired.set('part0.ts', Date.now() - 21000);
  expect(await maintainSpool(spool, retired)).toBe(true);
  expect(existsSync(join(spool, 'part0.ts'))).toBe(false);
  expect(existsSync(join(spool, 'part1.ts'))).toBe(true);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16000);
  try { expect(await maintainSpool(spool, retired)).toBe(false); }
  finally { clock.mockRestore(); }
});
