import { finished, pipeline } from 'node:stream/promises';
import { spawn } from 'child_process';
import db from '../database/db.js';
import streamManager from '../services/streamManager.js';
import { providerSourceKey, sanitizeErrorMessage } from '../utils/helpers.js';
import { playlistMediaUrl } from '../utils/playlistChannel.js';
import { providerBaseUrls } from '../utils/providerUrls.js';
import { decrypt } from '../utils/crypto.js';
import { fetchSafe, discardBody, readBodyWithLimit } from '../utils/network.js';
import { isMp4Prefix, isTransportStreamPrefix, TRANSPORT_PREFIX_BYTES } from '../utils/clientMp4.js';
import { isClientManifest, sniffClientManifest } from '../utils/clientManifests.js';
import { validateClientTtml } from '../utils/clientTtml.js';
import { createClientResourceUrl } from '../services/clientResourceService.js';
import { getPlayerDevice } from '../services/playerDeviceService.js';
import { withUpstreamCookies } from '../utils/clientCookies.js';
import { createVodMediaInput } from '../services/vodMediaInput.js';
import { DEFAULT_USER_AGENT, FFMPEG_PATH } from '../config/constants.js';
import {
  decodeSeriesEpisodeId,
  SERIES_EPISODE_ALIAS_MIN,
  SERIES_EPISODE_OFFSET
} from '../utils/seriesEpisodeId.js';

// --- Prepared Statements (Lazy Initialization) ---

const stmts = {
    getChannel: null,
    getStat: null,
    updateStat: null,
    insertStat: null,
    getSeriesAlias: null,
    getLegacySeriesAssignments: null,
    getSeriesEpisode: null,
    getProviderPool: null
};

export function getChannel(streamId, userId) {
    if (!stmts.getChannel) {
        stmts.getChannel = db.prepare(`
      SELECT
        uc.id as user_channel_id,
        uc.granted_by_admin,
        pc.id as provider_channel_id,
        pc.remote_stream_id,
        pc.name,
        pc.stream_type,
        pc.metadata,
        pc.mime_type,
        p.id as provider_id,
        p.url as provider_url,
        p.username as provider_user,
        p.password as provider_pass,
        p.backup_urls,
        p.user_agent,
        p.max_connections as provider_max_connections,
        p.timeshift_timezone,
        pc.tv_archive,
        pc.tv_archive_duration,
        map.epg_channel_id AS manual_epg_id,
        COALESCE(map.epg_channel_id, pc.epg_channel_id) AS epg_channel_id,
        cat.user_id as category_owner_id,
        p.user_id as provider_owner_id
      FROM authorized_user_channels uc
      JOIN provider_channels pc ON pc.id = uc.provider_channel_id
      JOIN providers p ON p.id = pc.provider_id
      JOIN user_categories cat ON cat.id = uc.user_category_id
      LEFT JOIN epg_channel_mappings map ON map.provider_channel_id = pc.id
      WHERE uc.id = ? AND cat.user_id = ?
    `);
    }
    const channel = stmts.getChannel.get(streamId, userId);
    if (channel) channel.playlist_url = playlistMediaUrl(channel);
    return channel;
}

export function getStat(channelId) {
    if (!stmts.getStat) stmts.getStat = db.prepare(`
      SELECT id, last_viewed FROM stream_stats WHERE channel_id = ?
      ORDER BY last_viewed DESC, id DESC LIMIT 1
    `);
    return stmts.getStat.get(channelId);
}

export function updateStat(lastViewed, id) {
    // Two workers can observe the same stale timestamp. Decide under SQLite's write lock.
    if (!stmts.updateStat) stmts.updateStat = db.prepare(`
      UPDATE stream_stats
      SET views = COALESCE(views, 0) + CASE WHEN @lastViewed - COALESCE(last_viewed, 0) > 60 THEN 1 ELSE 0 END,
          last_viewed = @lastViewed
      WHERE id = @id AND COALESCE(last_viewed, 0) < @lastViewed
    `);
    return stmts.updateStat.run({ lastViewed, id });
}

export function insertStat(channelId, lastViewed) {
    if (!stmts.insertStat) stmts.insertStat = db.prepare(`
      INSERT INTO stream_stats (channel_id, views, last_viewed)
      SELECT ?, 1, ? WHERE NOT EXISTS (SELECT 1 FROM stream_stats WHERE channel_id = ?)
    `);
    return stmts.insertStat.run(channelId, lastViewed, channelId);
}

export function getSeriesEpisode(encodedId, userId) {
    const publicId = Number(encodedId);
    if (!Number.isSafeInteger(publicId) || publicId <= 0) return null;

    if (!stmts.getSeriesEpisode) {
        stmts.getSeriesEpisode = db.prepare(`
          SELECT season, episode_num, title, container_extension, logo
          FROM provider_series_episodes
          WHERE source_key = ? AND series_remote_id = ? AND remote_episode_id = ?
        `);
    }

    if (publicId >= SERIES_EPISODE_ALIAS_MIN && publicId < SERIES_EPISODE_OFFSET) {
        if (!stmts.getSeriesAlias) {
            stmts.getSeriesAlias = db.prepare(`
              SELECT a.source_key AS episode_source_key, a.remote_episode_id,
                     p.*, uc.id AS user_channel_id, uc.granted_by_admin,
                     cat.user_id AS category_owner_id,
                     p.user_id AS provider_owner_id,
                     pc.remote_stream_id AS series_remote_id,
                     COALESCE(NULLIF(uc.custom_name, ''), pc.name) AS series_name
              FROM series_episode_aliases a
              JOIN authorized_user_channels uc ON uc.id = a.user_channel_id
              JOIN provider_channels pc ON pc.id = uc.provider_channel_id
              JOIN providers p ON p.id = pc.provider_id
              JOIN user_categories cat ON cat.id = uc.user_category_id
              WHERE a.id = ? AND cat.user_id = ? AND pc.stream_type = 'series'
                AND pc.remote_stream_id = a.series_remote_id
            `);
        }

        const assignment = stmts.getSeriesAlias.get(publicId, userId);
        if (!assignment || providerSourceKey(assignment.url) !== assignment.episode_source_key) return null;
        const episode = stmts.getSeriesEpisode.get(
          assignment.episode_source_key,
          assignment.series_remote_id,
          assignment.remote_episode_id
        );
        return episode ? { ...assignment, ...episode } : null;
    }
    if (publicId < SERIES_EPISODE_OFFSET) return null;

    const decoded = decodeSeriesEpisodeId(publicId);
    if (!decoded) return null;
    if (!stmts.getLegacySeriesAssignments) {
        stmts.getLegacySeriesAssignments = db.prepare(`
          SELECT p.*, uc.id AS user_channel_id, uc.granted_by_admin,
                 cat.user_id AS category_owner_id,
                 p.user_id AS provider_owner_id,
                 pc.remote_stream_id AS series_remote_id,
                 COALESCE(NULLIF(uc.custom_name, ''), pc.name) AS series_name
          FROM authorized_user_channels uc
          JOIN provider_channels pc ON pc.id = uc.provider_channel_id
          JOIN providers p ON p.id = pc.provider_id
          JOIN user_categories cat ON cat.id = uc.user_category_id
          WHERE (uc.id = ? OR p.id = ?) AND cat.user_id = ? AND pc.stream_type = 'series'
        `);
    }

    const matches = [];
    for (const assignment of stmts.getLegacySeriesAssignments.all(
      decoded.assignmentId,
      decoded.assignmentId,
      userId
    )) {
        const episode = stmts.getSeriesEpisode.get(
          providerSourceKey(assignment.url),
          assignment.series_remote_id,
          decoded.remoteEpisodeId
        );
        if (episode) matches.push({ ...assignment, ...episode, remote_episode_id: decoded.remoteEpisodeId });
    }
    return matches.length === 1 ? matches[0] : null;
}

export function getProviderPool(userId, providerUrl) {
    const base = providerUrl.replace(/\/+$/, '');
    // Reuse the statement across provider-pool lookups.
    if (!stmts.getProviderPool) {
        stmts.getProviderPool = db.prepare('SELECT * FROM providers WHERE user_id = ? AND url LIKE ?');
    }
    // Narrow the candidate set before comparing normalized panel identities.
    const providers = stmts.getProviderPool.all(userId, `${base}%`);
    // Filter strictly by normalized base URL in case of LIKE edge cases
    const sourceKey = providerSourceKey(providerUrl);
    return providers.filter(p => providerSourceKey(p.url) === sourceKey);
}

export function parseProviderBackupUrls(value) {
    if (!value) return [];
    try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed.filter(url => typeof url === 'string' && url.trim()) : [];
    } catch {
        return [];
    }
}

function channelProvider(channel) {
    return {
        id: channel.provider_id,
        url: channel.provider_url,
        username: channel.provider_user,
        password: channel.provider_pass,
        backup_urls: channel.backup_urls,
        user_agent: channel.user_agent,
        max_connections: channel.provider_max_connections,
        timeshift_timezone: channel.timeshift_timezone
    };
}

export function getProviderCandidates(userId, originalProvider) {
    const normalizedOriginal = originalProvider.id ? originalProvider : channelProvider(originalProvider);
    // The playlist fixes both the media address and its account. Charging a
    // pool slot to another account would bypass this provider's stream limit.
    if (originalProvider.playlist_url) return [normalizedOriginal];
    const categoryOwnerId = Number(originalProvider.category_owner_id);
    const providerOwnerId = Number(originalProvider.provider_owner_id);
    const explicitCrossOwner = Number(originalProvider.granted_by_admin) === 1 &&
        Number.isSafeInteger(categoryOwnerId) && Number.isSafeInteger(providerOwnerId) &&
        providerOwnerId !== categoryOwnerId;

    if (explicitCrossOwner) {
        const candidates = [normalizedOriginal];
        for (const backupUrl of parseProviderBackupUrls(normalizedOriginal.backup_urls)) {
            for (const provider of getProviderPool(userId, backupUrl)) {
                if (!candidates.some(candidate => candidate.id === provider.id)) candidates.push(provider);
            }
        }
        return candidates;
    }

    const pool = getProviderPool(userId, normalizedOriginal.url);

    if (!pool.some(provider => provider.id === normalizedOriginal.id)) {
        pool.push(normalizedOriginal);
    }
    return pool;
}

export async function findAvailableProvider(userId, originalProvider, reqIp, sessionName, deviceId) {
    const pool = getProviderCandidates(userId, originalProvider);

    for (const p of pool) {
        let isSessionActive = false;

        // Candidates already use the normalized provider shape.
        const pId = p.id;
        const pMaxConnections = p.max_connections;

        isSessionActive = await streamManager.isSessionActive(userId, reqIp, sessionName, pId, deviceId);
        if (isSessionActive) {
            return p;
        }

        // Check if provider has reached max connections
        if (pMaxConnections > 0) {
            const active = await streamManager.getProviderConnectionCount(pId);
            if (active >= pMaxConnections) {
                continue; // This provider is full, try next
            }
        }

        // Found an available provider
        return p;
    }

    // No available provider found in pool, return null to indicate failure
    return null;
}

export function shareGuestAllowed(user, channel) {
  if (!user.is_share_guest) return true;
  if (!user.allowed_channels.includes(channel.user_channel_id)) return false;

  const nowSec = Date.now() / 1000;
  return !((user.share_start && nowSec < user.share_start) || (user.share_end && nowSec > user.share_end));
}

export async function ensureUserConnectionAvailable(user, reqIp, sessionName, providerId) {
  if (!(user.max_connections > 0)) return true;

  const isSessionActiveForUser = await streamManager.isSessionActive(user.id, reqIp, sessionName, providerId, user.deviceId);
  if (isSessionActiveForUser) return true;

  const active = await streamManager.getUserConnectionCount(user.id);
  return active < user.max_connections;
}

// A direct TS or VOD response may outlive its device authorization by hours.
function watchDevice(connectionId, req, res, user, channelId, providerId) {
  if (!user.deviceId) return true;
  function check() {
    try {
      const current = getPlayerDevice(req);
      const channel = current?.deviceId === user.deviceId && getChannel(channelId, user.id);
      if (channel && getProviderCandidates(user.id, channel).some(p => p.id === providerId)) return true;
    } catch { /* Fail closed if access can no longer be verified. */ }
    streamManager.destroyLocalStream(connectionId);
    res.destroy();
    streamManager.remove(connectionId).catch(() => console.error('Device stream cleanup failed'));
    return false;
  }
  if (!check()) return false;
  const timer = setInterval(check, 3000);
  timer.unref();
  res.once('close', () => clearInterval(timer));
  return true;
}

export async function reserveGrantedResourceSession(connectionId, user, channelId, providerId, req, res, sessionName) {
  const channel = getChannel(channelId, user.id);
  const provider = channel && getProviderCandidates(user.id, channel).find(candidate => Number(candidate.id) === Number(providerId));
  if (!provider || !shareGuestAllowed(user, channel)) {
    res.status(403).send('Resource provider is no longer authorized');
    return false;
  }
  if (!await ensureUserConnectionAvailable(user, req.ip, sessionName, provider.id)) {
    res.status(403).send('Max connections reached');
    return false;
  }
  // A grant already contains this account's upstream URL and headers. Switching
  // accounts here would charge a different provider than the one being used.
  if (!await streamManager.isSessionActive(user.id, req.ip, sessionName, provider.id, user.deviceId) && provider.max_connections > 0 &&
      await streamManager.getProviderConnectionCount(provider.id) >= provider.max_connections) {
    res.status(403).send('Provider max connections reached');
    return false;
  }
  if (res.destroyed) return false;
  const reservation = await streamManager.reserve(connectionId, user, sessionName, req.ip, res, [provider], { dedupe: false,
    ...(user.is_share_guest ? { sourceToken: user.resource_token || req.query?.token || req.params?.token, channelId } : {}) });
  if (reservation.provider) return watchDevice(connectionId, req, res, user, channelId, reservation.provider.id);
  if (reservation.error !== 'cancelled') res.status(403).send(reservation.error === 'user' ? 'Max connections reached' : 'Provider max connections reached');
  return false;
}

export function applyProviderToChannel(channel, provider) {
  channel.provider_id = provider.id;
  channel.provider_url = provider.url;
  channel.provider_user = provider.username;
  channel.provider_pass = provider.password;
  channel.backup_urls = provider.backup_urls;
  channel.user_agent = provider.user_agent;
  channel.provider_max_connections = provider.max_connections;
  channel.timeshift_timezone = provider.timeshift_timezone || null;
}

async function findActiveProvider(user, provider, req, sessionName) {
  for (const candidate of getProviderCandidates(user.id, provider)) {
    if (await streamManager.isSessionActive(user.id, req.ip, sessionName, candidate.id, user.deviceId)) return candidate;
  }
  return null;
}

export async function sendPlaybackDocument(res, upstream) {
  const type = upstream.headers.get('content-type') || '';
  const ttml = /^application\/ttml\+xml(?:\s*;|$)/i.test(type);
  if (!ttml && !/(?:html|xml|text\/css|(?:java|ecma)script|json)/i.test(type)) return false;
  try {
    if (!ttml) {
      discardBody(upstream);
      res.sendStatus(502);
      return true;
    }
    const text = await readBodyWithLimit(upstream, { maxBytes: 4 * 1024 * 1024, timeoutMs: 30000 });
    const safe = validateClientTtml(text);
    res.setHeader('Content-Type', 'application/ttml+xml; charset=utf-8');
    res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src data:; style-src 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(safe);
  } catch {
    discardBody(upstream);
    res.sendStatus(502);
  }
  return true;
}

// Inspect the first box header, extending only ambiguous TS prefixes to three
// packet headers. Restore all bytes so continuous TS keeps its original socket.
export async function playbackMediaPrefix(req, res, upstream, initialBytes = 8) {
  const body = upstream.body;
  if (!body?.read || !body.once) return Buffer.alloc(0);
  return new Promise((resolve, reject) => {
    let timer;
    let needed = initialBytes;
    const finish = (error, prefix = Buffer.alloc(0)) => {
      clearTimeout(timer);
      for (const [target, event, listener] of listeners) target?.off?.(event, listener);
      if (error) { discardBody(upstream); reject(error); }
      else resolve(prefix);
    };
    const read = () => {
      try {
        const prefix = body.read(needed);
        if (prefix !== null) {
          body.unshift(prefix);
          if (needed < TRANSPORT_PREFIX_BYTES && prefix.length >= 8 && prefix[0] === 0x47 && isMp4Prefix(prefix)) {
            needed = TRANSPORT_PREFIX_BYTES;
            read();
          } else finish(null, prefix);
        }
        else if (body.readableEnded) finish();
      } catch (error) { finish(error); }
    };
    const aborted = () => finish(new Error('Media client disconnected'));
    const closed = () => finish(new Error('Upstream media closed before classification'));
    const ended = () => finish();
    const listeners = [[body, 'readable', read], [body, 'end', ended], [body, 'error', finish], [body, 'close', closed], [req, 'aborted', aborted], [res, 'close', aborted]];
    for (const [target, event, listener] of listeners) target?.on?.(event, listener);
    timer = setTimeout(() => finish(new Error('Media classification timed out')), 30000);
    timer.unref?.();
    read();
  });
}

export async function inspectPlaybackResponse(req, res, upstream, sourceUrl, playlistUrl) {
  const kind = isClientManifest(upstream.headers.get('content-type'), upstream.url || sourceUrl);
  // A range may begin mid-file. The resource relay checks the actual start.
  if (kind || !playlistUrl || upstream.status === 206) return { kind };
  // A signed playlist URL may have no extension and serve HLS as generic
  // bytes. Read enough for a UTF-8 BOM and #EXTM3U, reusing the media check.
  const mediaPrefix = await playbackMediaPrefix(req, res, upstream, 10);
  return { kind: sniffClientManifest(mediaPrefix), mediaPrefix };
}

export async function preparePlaybackMedia(req, res, user, upstream, { headers, sourceUrl, channelId, providerId, channelName, connectionId, releaseSession, mediaPrefix, parallel = false }) {
  if (req.aborted || res.destroyed) {
    discardBody(upstream);
    throw new Error('Media client disconnected');
  }
  const type = upstream.headers.get('content-type') || '';
  const mp4 = /^(?:video|audio|application)\/mp4(?:;|$)/i.test(type) ||
    ((!type || /^application\/octet-stream(?:;|$)/i.test(type)) && /\.(?:mp4|m4s|m4a|m4v|cmfv|cmfa)(?:[?#]|$)/i.test(sourceUrl || ''));
  if (!mp4 && upstream.status !== 206) {
    const prefix = mediaPrefix ?? await playbackMediaPrefix(req, res, upstream);
    if (isTransportStreamPrefix(prefix) || !isMp4Prefix(prefix)) {
      // Only replace an older response after classifying the new one. DASH chunks can overlap.
      if (connectionId && !parallel &&
          await streamManager.cleanupSession(user.id, req.ip, channelName, providerId, connectionId, user.deviceId) === false) {
        discardBody(upstream);
        streamManager.localStreams.delete(connectionId);
        await releaseSession();
        if (!res.destroyed) res.sendStatus(503);
        return null;
      }
      return upstream;
    }
  }
  const context = withUpstreamCookies(headers, upstream, sourceUrl);
  // Each entry starts its own opaque playback. Subsequent ranges reuse that
  // immutable grant, so rotating response cookies cannot change embedded IDs.
  context.headers = Object.fromEntries(Object.entries(context.headers).filter(([name]) => !/^(?:range|if-range)$/i.test(name)));
  try {
    const location = createClientResourceUrl(req, user, sourceUrl, {
      ...context, kind: 'resource', channelId, providerId, channelName,
    });
    if (!location) throw new Error('Invalid playback resource');
    discardBody(upstream);
    // The provisional registration owns this response. Detach it before
    // removing accounting, which would otherwise destroy the redirect socket.
    streamManager.localStreams.delete(connectionId);
    await releaseSession?.();
    if (req.aborted || res.destroyed) throw new Error('Media client disconnected');
    res.setHeader('Cache-Control', 'private, no-store');
    res.redirect(307, location);
    return null;
  } finally {
    discardBody(upstream);
  }
}

export async function reserveChannelSession(connectionId, user, channel, req, res, sessionName, options = {}) {
  const activeProvider = options.dedupe === false ? await findActiveProvider(user, channel, req, sessionName) : null;
  if (options.cleanupUser && !activeProvider) {
    if (await streamManager.cleanupUser(user.id, req.ip, user.deviceId) === false) {
      res.sendStatus(503);
      return false;
    }
  }

  if (!await ensureUserConnectionAvailable(user, req.ip, sessionName, activeProvider?.id || channel.provider_id)) {
    res.status(403).send('Max connections reached');
    return false;
  }

  const availableProvider = activeProvider || await findAvailableProvider(user.id, channel, req.ip, sessionName, user.deviceId);
  if (!availableProvider) {
    res.status(403).send('Provider max connections reached across all accounts');
    return false;
  }

  if (options.delayMs) {
    await new Promise(resolve => setTimeout(resolve, options.delayMs));
  }

  if (req.aborted || res.destroyed) return false;
  const candidates = [availableProvider, ...getProviderCandidates(user.id, channel).filter(provider => provider.id !== availableProvider.id)];
  const reservation = await streamManager.reserve(connectionId, user, sessionName, req.ip, res, candidates, { ...options,
    ...(user.is_share_guest ? { sourceToken: user.resource_token || req.query?.token || req.params?.token, channelId: channel.user_channel_id } : {}) });
  if (!reservation.provider) {
    if (reservation.error !== 'cancelled') res.status(403).send(reservation.error === 'user' ? 'Max connections reached' : 'Provider max connections reached across all accounts');
    return false;
  }
  applyProviderToChannel(channel, reservation.provider);
  return watchDevice(connectionId, req, res, user, channel.user_channel_id, reservation.provider.id);
}

export async function reserveProviderSession(connectionId, user, provider, req, res, sessionName, options = {}) {
  const activeProvider = options.dedupe === false ? await findActiveProvider(user, provider, req, sessionName) : null;
  if (!await ensureUserConnectionAvailable(user, req.ip, sessionName, activeProvider?.id || provider.id)) {
    res.status(403).send('Max connections reached');
    return null;
  }

  const availableProvider = activeProvider || await findAvailableProvider(user.id, provider, req.ip, sessionName, user.deviceId);
  if (!availableProvider) {
    res.status(403).send('Provider max connections reached across all accounts');
    return null;
  }

  if (req.aborted || res.destroyed) return null;
  const candidates = [availableProvider, ...getProviderCandidates(user.id, provider).filter(candidate => candidate.id !== availableProvider.id)];
  const reservation = await streamManager.reserve(connectionId, user, sessionName, req.ip, res, candidates, { ...options,
    ...(user.is_share_guest ? { sourceToken: user.resource_token || req.query?.token || req.params?.token, channelId: provider.user_channel_id } : {}) });
  if (reservation.provider) {
    return watchDevice(connectionId, req, res, user, provider.user_channel_id, reservation.provider.id) ? reservation.provider : null;
  }
  if (reservation.error !== 'cancelled') res.status(403).send(reservation.error === 'user' ? 'Max connections reached' : 'Provider max connections reached across all accounts');
  return null;
}

export function recordStreamStat(channelId, label) {
  try {
    const now = Math.floor(Date.now() / 1000);
    let existingStat = getStat(channelId);
    if (!existingStat) {
      if (insertStat(channelId, now).changes) return;
      existingStat = getStat(channelId); // A concurrent first view created the row.
    }
    if (existingStat) updateStat(now, existingStat.id);
  } catch (e) {
    console.error(`Error updating stream stats (${label}):`, e.message);
  }
}

export function parseMetadata(metadata, label) {
  try {
    return typeof metadata === 'string' ? JSON.parse(metadata) : metadata;
  } catch(e) {
    console.warn(`Failed to parse metadata (${label}):`, e.message);
    return {};
  }
}

export function buildStreamHeaders(userAgent, metadata, label) {
  const headers = {
    'User-Agent': userAgent || DEFAULT_USER_AGENT,
    'Connection': 'keep-alive'
  };

  const meta = parseMetadata(metadata, label);
  if (meta && meta.http_headers) {
    Object.assign(headers, meta.http_headers);
  }

  return { headers, meta };
}

export function buildXtreamPlaybackUrls(provider, type, path) {
  // Never append account credentials to a direct catalog URL's query string.
  const credentials = `${encodeURIComponent(provider.username)}/${encodeURIComponent(decrypt(provider.password))}`;
  const [remoteUrl, ...backupStreamUrls] = providerBaseUrls(provider).map(base => `${base}/${type}/${credentials}/${path}`);
  return { remoteUrl, backupStreamUrls };
}

export function buildPlaybackUrls(channel, type, extension, prefix = '') {
  if (channel.playlist_url && type !== 'timeshift') return { remoteUrl: channel.playlist_url, backupStreamUrls: [] };
  return buildXtreamPlaybackUrls(channelProvider(channel), type, `${prefix}${channel.remote_stream_id}.${extension}`);
}

export function formatTrackLabel(language, codec, fallback) {
  const parts = [language, codec].filter(Boolean);
  return parts.length ? parts.join(' - ') : fallback;
}

export function parseFfmpegTracks(output) {
  const tracks = { audio: [], subtitles: [] };
  const [input] = output.split(/^[ \t]*(?:Stream mapping:|Output #)/m, 1);
  const re = /^[ \t]*Stream #0:(\d+)(?:\[[^\]\r\n]+\])?(?:\(([^)\r\n]+)\))?:[ \t]*(Audio|Subtitle):[ \t]*([^,\r\n]+)/gim;
  let match;

  while ((match = re.exec(input)) !== null) {
    const index = Number(match[1]);
    const language = match[2] || '';
    const kind = match[3].toLowerCase();
    const codec = (match[4] || '').trim();
    const list = kind === 'audio' ? tracks.audio : tracks.subtitles;
    list.push({
      index,
      language,
      codec,
      label: formatTrackLabel(language, codec, `${kind} ${index}`)
    });
  }

  return tracks;
}

export function probeTracksWithFfmpeg(input, res = null) {
  return new Promise((resolve, reject) => {
    const child = input.spawn(['-t', '0.1', '-f', 'null', '-'], ['ignore', 'ignore', 'pipe']);
    let stderr = '';
    const disconnected = () => {
      clearTimeout(timeout);
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error('Media client disconnected'));
    };
    const timeout = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error('ffmpeg probe timeout'));
    }, 15000);

    child.stderr.on('data', (chunk) => {
      if (stderr.length < 128000) stderr += chunk.toString().slice(0, 128000 - stderr.length);
    });
    child.on('error', (err) => {
      clearTimeout(timeout);
      res?.off?.('close', disconnected);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timeout);
      res?.off?.('close', disconnected);
      const tracks = parseFfmpegTracks(stderr);
      if (code !== 0 && tracks.audio.length === 0 && tracks.subtitles.length === 0) {
        reject(new Error('ffmpeg probe failed'));
        return;
      }
      resolve(tracks);
    });
    res?.once?.('close', disconnected);
    if (res?.destroyed) disconnected();
  });
}

async function openVodMediaInput(remoteUrl, backupStreamUrls, headers, req, res) {
  const mediaHeaders = Object.fromEntries(Object.entries(headers)
    .filter(([name]) => !/^(?:range|if-range|accept-encoding)$/i.test(name)));
  mediaHeaders['Accept-Encoding'] = 'identity';
  const controller = new AbortController();
  const abort = () => controller.abort();
  req?.once?.('aborted', abort);
  res.once?.('close', abort);
  let upstream;
  try {
    const result = await fetchWithBackups(remoteUrl, backupStreamUrls,
      { headers: mediaHeaders, compress: false, signal: controller.signal }, { req, res });
    upstream = result.response;
    if (req?.aborted || res.destroyed || res.writableFinished) throw new Error('Media client disconnected');
    const targetUrl = upstream.url || result.successfulUrl || remoteUrl;
    const context = withUpstreamCookies(mediaHeaders, upstream, result.selectedUrl || remoteUrl);
    discardBody(upstream);
    const input = await createVodMediaInput(targetUrl, context);
    if (!controller.signal.aborted) return input;
    input.close();
    throw new Error('Media client disconnected');
  } finally {
    discardBody(upstream);
    req?.off?.('aborted', abort);
    res.off?.('close', abort);
  }
}

export async function sendTrackInfo(res, remoteUrl, backupStreamUrls, headers, req) {
  const input = await openVodMediaInput(remoteUrl, backupStreamUrls, headers, req, res);
  try { res.json(await probeTracksWithFfmpeg(input, res)); }
  finally { input.close(); }
}

async function sendFfmpegOutput(res, child, connectionId, source) {
  const stop = () => {
    source?.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  };
  child.stderr.resume();
  if (connectionId) attachStreamHeartbeat(child.stdout, connectionId);
  const completed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error('FFmpeg media processing failed')));
  });
  res.once('close', stop);
  if (res.destroyed) stop();
  try {
    // Wait for FFmpeg's exit status and the final bytes before completing HTTP.
    // stdout can close first on a decoder error, or drain last on a slow client.
    await Promise.all([
      completed,
      pipeline(child.stdout, res, { end: false }),
      source && pipeline(source, child.stdin),
    ]);
    res.end();
    await finished(res, { readable: false, cleanup: true });
  } finally {
    res.off('close', stop);
    child.stdout.unpipe(res);
    child.stdout.destroy();
    stop();
    await completed.catch(() => {});
  }
}

export async function sendSubtitleTrack(res, remoteUrl, backupStreamUrls, headers, req) {
  const subtitleTrack = selectedTrackIndex(req.query.subtitle_track);
  if (subtitleTrack === null) {
    res.sendStatus(400);
    return;
  }

  const input = await openVodMediaInput(remoteUrl, backupStreamUrls, headers, req, res);
  try {
    res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    const child = input.spawn(['-map', `0:${subtitleTrack}`, '-f', 'webvtt', '-'], ['ignore', 'pipe', 'pipe']);
    await sendFfmpegOutput(res, child);
  } finally { input.close(); }
}

export async function sendVodTranscode(req, res, remoteUrl, backupStreamUrls, headers, connectionId) {
  const input = await openVodMediaInput(remoteUrl, backupStreamUrls, headers, req, res);
  try {
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Connection', 'keep-alive');
    const child = input.spawn([...buildVodOutputOptions(req), '-'], ['ignore', 'pipe', 'pipe']);
    await sendFfmpegOutput(res, child, connectionId);
  } finally { input.close(); }
}

export function selectedTrackIndex(value) {
  const index = Number(value);
  return Number.isInteger(index) && index >= 0 ? index : null;
}

export function hasSelectedVodTracks(req) {
  return selectedTrackIndex(req.query.audio_track) !== null || selectedTrackIndex(req.query.subtitle_track) !== null;
}

function aacOptions(req, transport = false) {
  const options = ['-c:v', 'copy', '-c:a', 'aac'];
  const stereo = req.query.audio_stereo === 'true';
  // Match the player's first track instead of switching languages when
  // a later track has more channels. Explicit VOD mappings stay unchanged.
  if (stereo && transport) options.push('-map', '0:v:0?', '-map', '0:a:0?');
  if (stereo) options.push('-profile:a', 'aac_low', '-ac', '2', '-ar', '48000');
  if (stereo || transport) options.push('-b:a', '128k');
  return options;
}

// Bound startup even for long GOPs and audio-only streams without keyframes.
const fragmentedMp4 = ['-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov', '-frag_duration', '1000000'];

export async function sendTransportTranscode(req, res, remoteUrl, backupUrls, headers, format, connectionId) {
  // The reserved response is also what streamManager destroys on an admin stop.
  const controller = new AbortController();
  const abort = () => controller.abort();
  res.once('close', abort);
  let upstream;
  try {
    const result = await fetchWithBackups(remoteUrl, backupUrls, { headers, signal: controller.signal }, { req, res });
    upstream = result.response;
    if (res.destroyed || req.aborted) return;
    const type = {mp3: 'audio/mpeg', mp4: 'video/mp4', mpegts: 'video/mp2t'}[format];
    res.setHeader('Content-Type', type);
    res.setHeader('Cache-Control', 'no-store');
    const options = format === 'mp3'
      ? ['-vn', '-c:a', 'libmp3lame', '-b:a', '128k', '-f', 'mp3']
      : [...aacOptions(req, true), ...(format === 'mp4' ? fragmentedMp4 : ['-f', 'mpegts'])];
    // Only Manager opens provider connections. FFmpeg receives TS on stdin.
    const child = spawn(FFMPEG_PATH, [
      '-hide_banner', '-nostdin', '-abort_on', 'empty_output', '-protocol_whitelist', 'pipe', '-f', 'mpegts', '-i', 'pipe:0',
      ...options, 'pipe:1'
    ], {stdio: ['pipe', 'pipe', 'pipe']});
    await sendFfmpegOutput(res, child, connectionId, upstream.body);
  } catch {
    if (res.destroyed || req.aborted) return;
    console.warn('Transport stream conversion failed');
    if (res.headersSent) res.destroy();
    else {
      res.removeHeader('Content-Type');
      res.sendStatus(502);
      await finished(res, { readable: false, cleanup: true }).catch(() => {});
    }
  } finally {
    res.off('close', abort);
    discardBody(upstream);
    await streamManager.remove(connectionId);
  }
}

export function buildVodOutputOptions(req) {
  const audioTrack = selectedTrackIndex(req.query.audio_track);
  const subtitleTrack = selectedTrackIndex(req.query.subtitle_track);
  const options = ['-map', '0:v:0?'];

  if (audioTrack !== null) options.push('-map', '0:' + audioTrack);
  else options.push('-map', '0:a:0?');
  if (subtitleTrack !== null) options.push('-map', '0:' + subtitleTrack);

  options.push(...aacOptions(req));
  if (subtitleTrack !== null) options.push('-c:s', 'mov_text');
  options.push(...fragmentedMp4);
  return options;
}

export function createSafeCleanup(connectionId) {
  let cleanedUp = false;
  return () => {
    if (cleanedUp) return;
    cleanedUp = true;
    return streamManager.remove(connectionId);
  };
}

export function attachResponseCleanup(req, res, cleanup) {
  if (req && typeof req.on === 'function') {
    req.on('close', cleanup);
    req.on('aborted', cleanup);
  }
  if (res && typeof res.on === 'function') {
    res.on('close', cleanup);
    res.on('finish', cleanup);
    res.on('error', cleanup);
  }
  if (req?.aborted || res?.destroyed || res?.writableFinished) cleanup();
}

export function attachStreamHeartbeat(upstreamBody, connectionId) {
  if (!upstreamBody || typeof upstreamBody.on !== 'function') return;

  // streamManager.touch() throttles itself, so every activity signal can be
  // forwarded without a second, differently tuned rate limit here.
  upstreamBody.on('data', () => {
    streamManager.touch(connectionId);
  });
}

async function waitForPlaybackData(upstream, { timeout, signal }, { req, res }) {
    const body = upstream.body;
    if (!body || upstream.headers.get('content-length') === '0') {
        discardBody(upstream);
        throw new Error('Empty playback response');
    }
    if (typeof body.read !== 'function') return;

    await new Promise((resolve, reject) => {
        let settled = false;
        const finish = error => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            for (const [target, event, listener] of listeners) target?.off?.(event, listener);
            signal?.removeEventListener('abort', aborted);
            if (error) { discardBody(upstream); reject(error); }
            else resolve();
        };
        const empty = () => finish(new Error('Empty playback response'));
        const failed = () => finish(new Error('Playback response body failed before data'));
        const aborted = () => finish(Object.assign(new Error('Playback request aborted'), { name: 'AbortError' }));
        const inspect = () => {
            if (body.readableLength > 0) finish();
            else if (body.readableEnded || body.destroyed) empty();
            else body.read(0); // Start reading without consuming or replacing any media bytes.
        };
        const listeners = [[body, 'readable', inspect], [body, 'end', empty], [body, 'close', empty],
            [body, 'error', failed], [req, 'aborted', aborted], [res, 'close', aborted]];
        const timer = setTimeout(() => finish(new Error('Playback response body timed out')), timeout || 15000);
        timer.unref?.();
        for (const [target, event, listener] of listeners) target?.on?.(event, listener);
        signal?.addEventListener('abort', aborted, { once: true });
        if (signal?.aborted || req?.aborted || res?.destroyed) aborted();
        else inspect();
    });
}

// Helper for failover fetching
export async function fetchWithBackups(primaryUrl, backupUrls, options, { req, res, quiet = false } = {}) {
    const urls = [primaryUrl, ...(backupUrls || [])];
    let lastError = null;

    const fetchOptions = { ...options };
    delete fetchOptions.agent;
    delete fetchOptions.redirect;
    // fetchSafe bounds only the wait for the headers. A body this returns is
    // either piped to a player (must not be bounded) or read as a manifest by
    // the caller, which bounds that read with readBodyWithLimit().

    for (const u of urls) {
        if (!u) continue;
        if (req?.aborted || res?.destroyed) throw new Error('Media client disconnected');
        try {
            const upstream = await fetchSafe(u, fetchOptions);
            if (upstream.ok) {
                if (upstream.status === 200 && fetchOptions.method?.toUpperCase() !== 'HEAD') {
                    await waitForPlaybackData(upstream, fetchOptions, { req, res });
                }
                return { response: upstream, successfulUrl: upstream.url || u, selectedUrl: u };
            }
            upstream.body?.destroy?.();
            // Non-success responses advance to the next backup.
            if (!quiet) console.warn(`Connection failed to ${sanitizeErrorMessage(u)}: ${upstream.status}`);
            lastError = new Error(`HTTP ${upstream.status}`);
        } catch (e) {
            // Header timeouts advance failover; only caller cancellation stops it.
            if (req?.aborted || res?.destroyed || (e.name === 'AbortError' && fetchOptions.signal?.aborted)) throw e;
            if (!quiet) console.warn(`Connection error to ${sanitizeErrorMessage(u)}: ${sanitizeErrorMessage(e)}`);
            lastError = e;
        }
    }
    throw lastError || new Error('All connection attempts failed');
}
