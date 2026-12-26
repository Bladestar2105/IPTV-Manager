import { randomUUID } from 'node:crypto';
import { access, mkdir, readdir, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import db from '../database/db.js';
import { CACHE_DIR } from '../config/constants.js';
import { getXtreamUser } from '../services/authService.js';
import { getPlayerDevice, hash, newSecret, nowSeconds } from '../services/playerDeviceService.js';
import { isIpAllowedForUser } from '../services/geoIpService.js';
import { maintainSpool, startEncoder } from '../services/liveEncoder.js';
import streamManager from '../services/streamManager.js';
import { getCookie } from '../utils/helpers.js';
import { isTransportStreamPrefix, TRANSPORT_PREFIX_BYTES } from '../utils/clientMp4.js';
import { expiryEpoch } from '../utils/stalker.js';
import { resolveBudget } from '../utils/env.js';
import { discardBody } from '../utils/network.js';
import {
  applyProviderToChannel, buildPlaybackUrls, buildStreamHeaders, fetchWithBackups, getChannel,
  getProviderCandidates, parseFfmpegTracks, playbackMediaPrefix, recordStreamStat
} from './streamControllerHelpers.js';

const MAX_WORKERS = resolveBudget(process.env.LIVE_COMPATIBILITY_MAX, 2, 1, 16, 'LIVE_COMPATIBILITY_MAX');
const ROOT = resolve(CACHE_DIR, 'live-hls');
const ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const IDLE = 30000;
const LEASE = 10000;
const LIFETIME = 6 * 3600;
const errors = {
  400: 'invalid_request', 401: 'invalid_session', 403: 'forbidden', 404: 'not_found',
  409: 'ineligible', 410: 'stopped', 415: 'unsupported_source', 429: 'capacity',
  502: 'upstream_failed', 503: 'unavailable', 504: 'startup_timeout'
};
const fail = (res, status) => res.status(status).json({ error: errors[status] });
const removeFiles = id => rm(resolve(ROOT, id), { recursive: true, force: true })
  .catch(() => console.warn('Live compatibility spool cleanup failed'));

// The spool and lease table live in the same private DATA_DIR on all workers.
// Only the owner holds the input socket, child process and stream reservation.
export async function sweepConversions(workerPid) {
  const rows = db.prepare('SELECT id, worker_pid, heartbeat FROM live_conversions').all();
  for (const row of rows) {
    if (workerPid && row.worker_pid !== workerPid) continue;
    const exited = row.worker_pid === workerPid || !streamManager.isWorkerAlive(row.worker_pid);
    if (!exited && row.heartbeat > Date.now() - LEASE) continue;
    // Another lease may have renewed while we waited for a previous owner.
    if (!db.prepare('SELECT 1 FROM live_conversions WHERE id=? AND heartbeat=?').get(row.id, row.heartbeat)) continue;
    // A missed heartbeat alone cannot prove the upstream and FFmpeg stopped.
    const removed = exited ? await streamManager.remove(row.id, { ownerStopped: true }) : await streamManager.remove(row.id);
    if (!removed) continue;
    if (!db.prepare('DELETE FROM live_conversions WHERE id=? AND heartbeat=?').run(row.id, row.heartbeat).changes) continue;
    if (ID.test(row.id)) await removeFiles(row.id);
  }
  if (workerPid) return;
  const folders = await readdir(ROOT).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  for (const id of folders) {
    if (ID.test(id) && !db.prepare('SELECT 1 FROM live_conversions WHERE id=?').get(id)) await removeFiles(id);
  }
}

function eligible(channel) {
  if (channel.stream_type !== 'live' || /^(audio|mp3|aac|mpd|application\/dash)/i.test(channel.mime_type)) return false;
  if (/\.(m3u8?|mpd)(?:[?#]|$)/i.test(channel.playlist_url)) return false;
  try { return !JSON.parse(channel.metadata || '{}')?.drm; }
  catch { return false; }
}

// Re-check both ends of a pooled provider choice, including reassignment or
// replacement of a fixed playlist URL under the same channel ID.
function sourceKey(channel, provider) {
  return hash(JSON.stringify([channel.provider_channel_id, channel.provider_id, channel.remote_stream_id,
    channel.playlist_url, provider.id, provider.url, provider.username, provider.password, provider.backup_urls]));
}

async function authenticate(req) {
  const { token, username, password } = req.body;
  if (token != null) {
    if (typeof token !== 'string' || username != null || password != null) return null;
    if (token === 'device') return getPlayerDevice(req);
    const cookie = getCookie(req, 'player_session');
    if (!cookie || !db.prepare('SELECT 1 FROM temporary_tokens WHERE token=? AND session_id=? AND expires_at>?')
      .get(token, cookie, nowSeconds())) return null;
  } else if (typeof username !== 'string' || typeof password !== 'string') return null;
  return getXtreamUser({ params: {}, query: { token, username, password }, ip: req.ip, headers: req.headers }, { fresh: true });
}

function authorized(req, grant) {
  if (grant.expires <= nowSeconds()) return false;
  if (grant.deviceId) {
    const user = getPlayerDevice(req);
    if (user?.deviceId !== grant.deviceId || user.id !== grant.uid || user.token_version !== grant.version) return false;
  } else {
    const cookie = getCookie(req, grant.temporary ? 'player_session' : 'live_compatibility');
    if (!cookie || hash(cookie) !== grant.cookieHash) return false;
    if (grant.temporary && !db.prepare('SELECT 1 FROM temporary_tokens WHERE user_id=? AND session_id=? AND expires_at>?')
      .get(grant.uid, cookie, nowSeconds())) return false;
    const user = db.prepare('SELECT * FROM users WHERE id=? AND is_active=1 AND token_version=?').get(grant.uid, grant.version);
    if (!user || (expiryEpoch(user.expiry_date) || Infinity) <= nowSeconds() || !isIpAllowedForUser(req.ip, user)) return false;
  }
  const channel = getChannel(grant.channelId, grant.uid);
  if (!channel || !eligible(channel)) return false;
  const provider = getProviderCandidates(grant.uid, channel).find(p => p.id === grant.providerId);
  return provider && sourceKey(channel, provider) === grant.source;
}

function audioTracks(input) {
  return parseFfmpegTracks(input).audio.slice(0, 32).map((track, index) => {
    const language = /^[a-z]{2,3}$/i.test(track.language) ? track.language : '';
    const codec = track.codec.match(/^[a-z0-9_]{1,16}\b/i)?.[0] || '';
    return { index, language, codec, label: [language, codec].filter(Boolean).join(' - ') || String(index + 1) };
  });
}

class LiveConversion {
  id = randomUUID();
  directory = resolve(ROOT, this.id);
  abort = new AbortController();
  retired = new Map();
  started = Date.now();

  get destroyed() { return this.abort.signal.aborted; }

  // This is the resource destroyed by StreamManager, including admin stops.
  destroy() {
    if (this.destroyed) return;
    clearTimeout(this.timeout);
    clearInterval(this.interval);
    this.abort.abort();
    discardBody(this.upstream);
    this.encoder?.child.kill('SIGKILL');
    try { db.prepare('DELETE FROM live_conversions WHERE id=?').run(this.id); }
    catch { console.warn('Live compatibility lease cleanup failed'); }
    void removeFiles(this.id);
    console.info(`Live compatibility stopped profile=${this.grant.profile} status=${this.status || 410}`);
  }

  stop(status) {
    if (this.destroyed) return;
    this.status = status;
    this.destroy();
    streamManager.remove(this.id).catch(() => console.warn('Live compatibility reservation cleanup failed'));
  }

  async tick() {
    if (this.destroyed) return;
    // A hung Redis or filesystem operation must not leave the encoder running.
    const now = Date.now();
    if (this.checking) {
      if (now - this.checking >= LEASE) this.stop(503);
      return;
    }
    this.checking = now;
    try {
      const alive = db.prepare(`UPDATE live_conversions SET heartbeat=? WHERE id=? AND heartbeat>? AND last_request>?`)
        .run(now, this.id, now - LEASE, now - IDLE).changes;
      if (!alive || !await streamManager.hasReservation(this.id)) return this.stop(410);
      if (!authorized(this.viewer, this.grant)) return this.stop(403);
      if (!await maintainSpool(this.directory, this.retired)) return this.stop(502);
      if (!this.destroyed) await streamManager.touch(this.id);
    } catch { this.stop(503); }
    finally { this.checking = 0; }
  }

  async start(req, res, user, channel) {
    const { channelId, profile, audioTrack = 0, token } = req.body;
    const temporary = Boolean(token && !user.deviceId);
    const secret = temporary ? getCookie(req, 'player_session') : newSecret();
    this.grant = {
      uid: user.id, version: user.token_version, channelId, profile, audioTrack, expires: nowSeconds() + LIFETIME,
      ...(user.deviceId ? { deviceId: user.deviceId } : { cookieHash: hash(secret), temporary })
    };
    this.viewer = { secure: req.secure, ip: req.ip, headers: {
      host: req.headers.host, cookie: token ? req.headers.cookie : 'live_compatibility=' + secret
    } };
    const disconnect = () => this.stop(410);
    res.once('close', disconnect);
    this.timeout = setTimeout(() => {
      this.stop(504);
      if (!res.headersSent && !res.destroyed) fail(res, 504);
    }, 25000);
    try {
      if (user.deviceId && await streamManager.cleanupUser(user.id, req.ip, user.deviceId) === false) return this.stop(503);
      if (this.destroyed) return;
      const { provider, error } = await streamManager.reserve(this.id, user, channel.name, req.ip, this, getProviderCandidates(user.id, channel));
      if (!provider) return this.stop(error === 'cancelled' ? 403 : 429);
      this.grant.providerId = provider.id;
      this.grant.source = sourceKey(channel, provider);
      if (!authorized(this.viewer, this.grant)) return this.stop(403);
      applyProviderToChannel(channel, provider);
      const { remoteUrl, backupStreamUrls } = buildPlaybackUrls(channel, 'live', 'ts');
      const { headers } = buildStreamHeaders(channel.user_agent, channel.metadata, 'Live');
      const { signal } = this.abort;
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      if (this.destroyed) return removeFiles(this.id);
      this.interval = setInterval(() => this.tick(), 1000);

      try {
        this.upstream = (await fetchWithBackups(remoteUrl, backupStreamUrls, { headers, signal }, { req, res, quiet: true })).response;
        if (this.destroyed) return discardBody(this.upstream);
        const prefix = await playbackMediaPrefix(req, res, this.upstream, TRANSPORT_PREFIX_BYTES);
        if (!isTransportStreamPrefix(prefix)) return this.stop(415);
      } catch { return this.stop(502); }

      if (this.destroyed || !authorized(this.viewer, this.grant)) return this.stop(403);
      this.encoder = startEncoder(this.upstream.body, this.directory, profile, audioTrack, status => this.stop(status));
      while (!this.destroyed) {
        await sleep(100, null, { signal });
        try { await access(resolve(this.directory, 'index.m3u8')); }
        catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        if (!authorized(this.viewer, this.grant)) return this.stop(403);
        const now = Date.now();
        const ready = db.prepare('UPDATE live_conversions SET grant_json=?, last_request=? WHERE id=? AND heartbeat>?')
          .run(JSON.stringify(this.grant), now, this.id, now - LEASE).changes;
        if (!ready) return this.stop(410);
        recordStreamStat(channel.provider_channel_id, 'Live');
        const path = '/player/compatibility/' + this.id;
        if (!token) res.cookie('live_compatibility', secret, { path, httpOnly: true, sameSite: 'strict', secure: req.secure, maxAge: LIFETIME * 1000 });
        const count = db.prepare('SELECT COUNT(*) AS n FROM live_conversions').get().n;
        console.info(`Live compatibility ready profile=${profile} active=${count} firstFrameMs=${this.encoder.firstFrame ? this.encoder.firstFrame - this.started : 'unknown'} startupMs=${now - this.started}`);
        res.json({ id: this.id, profile, manifest: path + '/index.m3u8', audioTracks: audioTracks(this.encoder.inputInfo) });
        return;
      }
    } catch { this.stop(503); }
    finally {
      clearTimeout(this.timeout);
      res.off('close', disconnect);
    }
  }
}

export async function startCompatibility(req, res) {
  res.set('Cache-Control', 'private, no-store');
  const { channelId, profile, audioTrack = 0 } = req.body;
  if (!Number.isSafeInteger(channelId) || channelId < 1 || !['original', '720p'].includes(profile) ||
      !Number.isInteger(audioTrack) || audioTrack < 0 || audioTrack > 31) return fail(res, 400);
  const job = new LiveConversion();
  try {
    const user = await authenticate(req);
    if (!user) return fail(res, 401);
    const channel = getChannel(channelId, user.id);
    if (!channel) return fail(res, 404);
    if (!eligible(channel)) return fail(res, 409);
    if (res.destroyed) return;
    if (streamManager.redis && !streamManager.redis.isReady) return fail(res, 503);
    const claim = db.prepare(`INSERT OR IGNORE INTO live_conversions (id, user_id, worker_pid, heartbeat, last_request)
      SELECT ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM live_conversions) < ?`)
      .run(job.id, user.id, process.pid, job.started, job.started, MAX_WORKERS);
    if (!claim.changes) return fail(res, 429);
    await job.start(req, res, user, channel);
  } catch {
    if (!job.grant) return fail(res, 503);
    job.stop(503);
  }
  if (!res.headersSent && !res.destroyed) fail(res, job.status || 410);
}

export async function compatibilityResource(req, res) {
  res.set({ 'Cache-Control': 'private, no-store', 'Cross-Origin-Resource-Policy': 'same-origin' });
  res.removeHeader('Access-Control-Allow-Origin');
  const { id, file } = req.params;
  if (!ID.test(id) || (req.method !== 'POST' && !/^(?:index\.m3u8|part\d{1,9}\.ts)$/.test(file))) return fail(res, 404);
  try {
    const now = Date.now();
    const row = db.prepare('SELECT grant_json, last_request FROM live_conversions WHERE id=? AND heartbeat>? AND last_request>?')
      .get(id, now - LEASE, now - IDLE);
    if (!row?.grant_json || !await streamManager.hasReservation(id)) return fail(res, 410);
    if (!authorized(req, JSON.parse(row.grant_json))) return fail(res, 403);
    if (req.method === 'POST') {
      if (!await streamManager.remove(id)) return fail(res, 503);
      res.clearCookie('live_compatibility', { path: '/player/compatibility/' + id });
      return res.sendStatus(204);
    }
    res.type(file === 'index.m3u8' ? 'application/vnd.apple.mpegurl' : 'video/mp2t');
    res.sendFile(file, { root: resolve(ROOT, id), cacheControl: false, lastModified: false, etag: false }, error => {
      if (error) {
        if (!res.headersSent && !res.destroyed) res.sendStatus(404);
        else res.destroy();
      } else if (now - row.last_request > 2000) {
        try { db.prepare('UPDATE live_conversions SET last_request=MAX(last_request, ?) WHERE id=?').run(now, id); }
        catch { /* Without a heartbeat the worker expires. */ }
      }
    });
  } catch { return fail(res, 503); }
}
