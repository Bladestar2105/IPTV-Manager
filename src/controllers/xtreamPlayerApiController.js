import { publicEpgId } from '../utils/clientEpgId.js';
import { guideChannelFields } from '../services/epgSelection.js';
import { sanitizeClientMetadataText } from '../utils/clientResourcePolicy.js';
import { createChannelIconUrl, rewriteClientMetadata } from '../services/clientResourceService.js';
import db from '../database/db.js';
import { immediateTransaction } from '../database/sqliteWrites.js';
import { getXtreamUser } from '../services/authService.js';
import { getEpgPrograms } from '../services/epgService.js';
import { refreshProviderArchive } from '../services/providerArchiveService.js';
import { getArchiveDays } from '../utils/archive.js';
import { streamBatchEpgResponse } from './xtreamBatchEpgResponse.js';
import { decrypt } from '../utils/crypto.js';
import { getBaseUrl, providerSourceKey } from '../utils/helpers.js';
import { providerBaseUrls } from '../utils/providerUrls.js';
import { playlistMediaUrl } from '../utils/playlistChannel.js';
import { normalizeContainerExtension } from '../utils/containerExtension.js';
import { discardBody, fetchSafe, readBodyWithLimit } from '../utils/network.js';
import { expiryEpoch } from '../utils/stalker.js';
import { episodeNameCache } from '../services/episodeCache.js';
import {
  getOrCreateSeriesEpisodeAlias,
  prepareSeriesEpisodeAliases
} from '../utils/seriesEpisodeId.js';
import {
  appendAllowedChannelFilter,
  formatXtreamEpgListing,
  getBatchDateRange,
  getShareScope,
  getShareValidityInfo,
  parseBatchStreamIds,
  streamJsonResponse
} from './xtreamControllerUtils.js';

export const playerApi = async (req, res) => {
  try {
    const username = (req.query.username || '').trim();
    const password = (req.query.password || '').trim();
    const action = (req.query.action || '').trim();

    if (action === 'cpp') {
      return res.json(true);
    }

    const user = await getXtreamUser(req);
    if (!user) {
      return res.json({user_info: {auth: 0, message: 'Invalid credentials'}});
    }

    const now = Math.floor(Date.now() / 1000);
    const shareScope = getShareScope(user);
    if (shareScope.isExpired) {
      return res.json({
        user_info: {
          auth: 0,
          message: 'Share expired',
          ...getShareValidityInfo(user, now)
        }
      });
    }

    if (!action || action === 'get_profile' || action === 'get_server_info') {
      const { default: streamManager } = await import('../services/streamManager.js');
      const activeCons = await streamManager.getUserConnectionCount(user.id);
      const shareValidity = getShareValidityInfo(user, now);
      const origin = new URL(getBaseUrl(req));
      const protocol = origin.protocol.slice(0, -1);
      const port = origin.port || (protocol === 'https' ? '443' : '80');
      const expires = expiryEpoch(user.expiry_date);

      return res.json({
        user_info: {
          username: username,
          password: password,
          message: '',
          auth: 1,
          status: 'Active',
          exp_date: expires ? String(expires) : null,
          is_trial: '0',
          active_cons: activeCons,
          created_at: now.toString(),
          max_connections: user.max_connections === 0 ? 999999 : (user.max_connections || 1),
          allowed_output_formats: ['m3u8', 'ts'],
          ...shareValidity
        },
        server_info: {
          url: origin.hostname,
          port: port,
          https_port: protocol === 'https' ? port : '',
          server_protocol: protocol,
          rtmp_port: '',
          timezone: 'UTC',
          timestamp_now: now,
          time_now: new Date(now * 1000).toISOString().slice(0, 19).replace('T', ' '),
          process: true
        }
      });
    }

    const getUserCategoriesByType = (type) => {
      // Build categories without retaining a second array of database rows.
      let query = `
        SELECT DISTINCT cat.*
        FROM user_categories cat
        JOIN authorized_user_channels uc ON uc.user_category_id = cat.id
        JOIN provider_channels pc ON pc.id = uc.provider_channel_id
        WHERE cat.user_id = ? AND pc.stream_type = ? AND uc.is_hidden = 0
      `;
      let params = [user.id, type];
      ({ query, params } = appendAllowedChannelFilter(query, params, shareScope.allowedChannelIds));
      query += ' ORDER BY cat.sort_order';
      const stmt = db.prepare(query);

      const categories = [];
      for (const c of stmt.iterate(...params)) {
        categories.push({
          category_id: String(c.id),
          category_name: sanitizeClientMetadataText(c.name),
          parent_id: 0,
          is_adult: c.is_adult || 0
        });
      }
      return categories;
    };

    if (action === 'get_live_categories') {
      return res.json(getUserCategoriesByType('live'));
    }

    if (action === 'get_vod_categories') {
      return res.json(getUserCategoriesByType('movie'));
    }

    if (action === 'get_series_categories') {
      return res.json(getUserCategoriesByType('series'));
    }

    if (action === 'get_live_streams') {
      const categoryId = req.query.category_id ? String(req.query.category_id).trim() : null;
      let query = `
        SELECT uc.id as user_channel_id, uc.custom_name, uc.user_category_id, pc.*, cat.is_adult as category_is_adult,
               map.epg_channel_id as manual_epg_id
        FROM user_categories cat
        JOIN authorized_user_channels uc ON cat.id = uc.user_category_id
        JOIN provider_channels pc ON pc.id = uc.provider_channel_id
        LEFT JOIN epg_channel_mappings map ON map.provider_channel_id = pc.id
        WHERE cat.user_id = ? AND pc.stream_type = 'live' AND uc.is_hidden = 0`;
      let params = [user.id];
      ({ query, params } = appendAllowedChannelFilter(query, params, shareScope.allowedChannelIds));

      if (categoryId && categoryId !== '*' && categoryId !== '0') {
          query += ' AND cat.id = ?';
          params.push(Number(categoryId));
      }
      // Preserve category order before channel order within each category.
      query += ' ORDER BY cat.sort_order ASC, uc.sort_order ASC';

      // streamJsonResponse iterates rows without retaining the complete query result.
      const stmt = db.prepare(query);

      const nowStr = now.toString();
      return streamJsonResponse(res, stmt, params, (ch, i) => {
        const iconUrl = createChannelIconUrl(req, user, ch.user_channel_id);
        const displayName = sanitizeClientMetadataText(ch.custom_name || ch.name);
        return {
          num: i + 1,
          name: displayName,
          stream_type: 'live',
          stream_id: Number(ch.user_channel_id),
          stream_icon: iconUrl,
          epg_channel_id: publicEpgId(ch.manual_epg_id || ch.epg_channel_id || ''),
          added: nowStr,
          is_adult: ch.category_is_adult || 0,
          category_id: String(ch.user_category_id),
          category_ids: [Number(ch.user_category_id)],
          custom_sid: null,
          tv_archive: ch.tv_archive || 0,
          direct_source: '',
          tv_archive_duration: ch.tv_archive_duration || 0
        };
      });
    }

    if (action === 'get_vod_streams') {
      const categoryId = req.query.category_id ? String(req.query.category_id).trim() : null;
      let query = `
        SELECT uc.id as user_channel_id, uc.custom_name, uc.user_category_id, pc.*, cat.is_adult as category_is_adult
        FROM user_categories cat
        JOIN authorized_user_channels uc ON cat.id = uc.user_category_id
        JOIN provider_channels pc ON pc.id = uc.provider_channel_id
        WHERE cat.user_id = ? AND pc.stream_type = 'movie' AND uc.is_hidden = 0`;
      let params = [user.id];
      ({ query, params } = appendAllowedChannelFilter(query, params, shareScope.allowedChannelIds));

      if (categoryId && categoryId !== '*' && categoryId !== '0') {
          query += ' AND cat.id = ?';
          params.push(Number(categoryId));
      }
      // Preserve category order before channel order within each category.
      query += ' ORDER BY cat.sort_order ASC, uc.sort_order ASC';

      // streamJsonResponse iterates rows without retaining the complete query result.
      const stmt = db.prepare(query);

      const nowStr = now.toString();
      return streamJsonResponse(res, stmt, params, (ch, i) => {
        const displayName = sanitizeClientMetadataText(ch.custom_name || ch.name);
        return {
          num: i + 1,
          name: displayName,
          stream_type: 'movie',
          stream_id: Number(ch.user_channel_id),
          stream_icon: createChannelIconUrl(req, user, ch.user_channel_id),
          rating: sanitizeClientMetadataText(ch.rating),
          rating_5based: Number(ch.rating_5based) || 0,
          added: sanitizeClientMetadataText(ch.added) || nowStr,
          category_id: String(ch.user_category_id),
          container_extension: normalizeContainerExtension(ch.mime_type),
          custom_sid: null,
          direct_source: ''
        };
      });
    }

    if (action === 'get_series') {
      const categoryId = req.query.category_id ? String(req.query.category_id).trim() : null;
      let query = `
        SELECT uc.id as user_channel_id, uc.custom_name, uc.user_category_id, pc.provider_id, pc.name, pc.logo, pc.plot, pc."cast", pc.director, pc.genre, pc.releaseDate, pc.added, pc.rating, pc.rating_5based, pc.youtube_trailer, pc.episode_run_time,
               json_extract(pc.metadata, '$.backdrop_path') as backdrop_path,
               json_extract(pc.metadata, '$.last_modified') as last_modified,
               cat.is_adult as category_is_adult
        FROM user_categories cat
        JOIN authorized_user_channels uc ON cat.id = uc.user_category_id
        JOIN provider_channels pc ON pc.id = uc.provider_channel_id
        WHERE cat.user_id = ? AND pc.stream_type = 'series' AND uc.is_hidden = 0`;
      let params = [user.id];
      ({ query, params } = appendAllowedChannelFilter(query, params, shareScope.allowedChannelIds));

      if (categoryId && categoryId !== '*' && categoryId !== '0') {
          query += ' AND cat.id = ?';
          params.push(Number(categoryId));
      }
      // Preserve category order before channel order within each category.
      query += ' ORDER BY cat.sort_order ASC, uc.sort_order ASC';

      // streamJsonResponse iterates rows without retaining the complete query result.
      const stmt = db.prepare(query);

      return streamJsonResponse(res, stmt, params, (ch, i) => {
        let backdrop_path = [];
        if (ch.backdrop_path) {
             try {
                 const parsed = JSON.parse(ch.backdrop_path);
                 if (Array.isArray(parsed)) backdrop_path = parsed;
             } catch{}
        }

        const displayName = sanitizeClientMetadataText(ch.custom_name || ch.name);

        return {
          num: i + 1,
          name: displayName,
          series_id: Number(ch.user_channel_id),
          cover: createChannelIconUrl(req, user, ch.user_channel_id),
          plot: sanitizeClientMetadataText(ch.plot),
          cast: sanitizeClientMetadataText(ch.cast),
          director: sanitizeClientMetadataText(ch.director),
          genre: sanitizeClientMetadataText(ch.genre),
          releaseDate: sanitizeClientMetadataText(ch.releaseDate),
          last_modified: sanitizeClientMetadataText(String(ch.last_modified ?? ch.added ?? '')),
          rating: sanitizeClientMetadataText(ch.rating),
          rating_5based: Number(ch.rating_5based) || 0,
          backdrop_path: rewriteClientMetadata(req, user, { backdrop_path }, '', { channelId: ch.user_channel_id, providerId: ch.provider_id }).backdrop_path,
          youtube_trailer: rewriteClientMetadata(req, user, ch.youtube_trailer || '', 'youtube_trailer', { channelId: ch.user_channel_id, providerId: ch.provider_id }),
          episode_run_time: sanitizeClientMetadataText(ch.episode_run_time),
          category_id: String(ch.user_category_id)
        };
      });
    }

    if (action === 'get_series_info') {
      const seriesId = Number(req.query.series_id);
      if (!seriesId) return res.json({});

      const seriesQuery = db.prepare(`
        SELECT uc.id as user_channel_id, uc.custom_name, uc.user_category_id,
               pc.id, pc.provider_id, pc.remote_stream_id, pc.metadata, p.url, p.backup_urls, p.username, p.password
        FROM authorized_user_channels uc
        JOIN provider_channels pc ON pc.id = uc.provider_channel_id
        JOIN providers p ON p.id = pc.provider_id
        JOIN user_categories cat ON cat.id = uc.user_category_id
        WHERE uc.id = ? AND cat.user_id = ? AND uc.is_hidden = 0 AND pc.stream_type = 'series'
      `);
      const channel = seriesQuery.get(seriesId, user.id);

      if (!channel) return res.json({});
      if (shareScope.allowedSet && !shareScope.allowedSet.has(Number(channel.user_channel_id))) return res.json({});

      const [baseUrl] = providerBaseUrls(channel);
      if (!baseUrl || playlistMediaUrl(channel)) return res.json({});
      const provPass = decrypt(channel.password);
      const remoteSeriesId = channel.remote_stream_id;

      try {
        const resp = await fetchSafe(`${baseUrl}/player_api.php?username=${encodeURIComponent(channel.username)}&password=${encodeURIComponent(provPass)}&action=get_series_info&series_id=${remoteSeriesId}`);
        if (!resp.ok) { discardBody(resp); return res.json({}); }

        // Bounded: this is an end-user request, and fetchSafe covers only the
        // wait for the headers.
        const data = await readBodyWithLimit(resp, { as: 'json', timeoutMs: 30000, maxBytes: 64 * 1024 * 1024 });

        if (user.deviceId) {
          const current = await getXtreamUser(req);
          if (current?.deviceId !== user.deviceId || seriesQuery.get(seriesId, user.id)?.id !== channel.id) return res.sendStatus(403);
        }

        if (data.info && channel.custom_name) {
            data.info.name = channel.custom_name;
        }

        if (data.episodes) {
           const sourceKey = providerSourceKey(channel.url);
           const episodeAliases = prepareSeriesEpisodeAliases(db);
           const upsertEpisode = db.prepare(`
             INSERT INTO provider_series_episodes
               (source_key, series_remote_id, remote_episode_id, season, episode_num, title, container_extension, logo, added)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(source_key, series_remote_id, remote_episode_id) DO UPDATE SET
               season = excluded.season,
               episode_num = excluded.episode_num,
               title = excluded.title,
               container_extension = excluded.container_extension,
               logo = excluded.logo,
               added = excluded.added
           `);
           const applied = immediateTransaction(db, () => {
             // A provider move can rebind the cache and aliases while we await
             // the response. Recheck under the write lock before creating either.
             const current = seriesQuery.get(seriesId, user.id);
             if (!current || current.id !== channel.id || current.user_category_id !== channel.user_category_id ||
                 current.provider_id !== channel.provider_id ||
                 current.remote_stream_id !== remoteSeriesId || current.url !== channel.url ||
                 current.backup_urls !== channel.backup_urls || playlistMediaUrl(current) ||
                 current.username !== channel.username || current.password !== channel.password) return false;
             for (const seasonKey in data.episodes) {
                const episodes = data.episodes[seasonKey];
                if (!Array.isArray(episodes)) continue;
                data.episodes[seasonKey] = episodes.filter(ep => {
                    const originalId = Number(ep.id);
                    const newId = getOrCreateSeriesEpisodeAlias(
                      episodeAliases,
                      channel.user_channel_id,
                      sourceKey,
                      remoteSeriesId,
                      originalId
                    );
                    if (!newId) return false;
                    const artwork = ep.info?.movie_image || ep.movie_image || ep.cover || '';
                    let episodeLogo = '';
                    if (artwork) {
                      try {
                        const parsed = new URL(artwork, resp.url || `${baseUrl}/player_api.php`);
                        if (/^https?:$/.test(parsed.protocol)) episodeLogo = parsed.href;
                      } catch { /* Invalid upstream artwork has no usable URL. */ }
                    }
                    upsertEpisode.run(
                      sourceKey,
                      remoteSeriesId,
                      originalId,
                      Number(ep.season ?? seasonKey) || 0,
                      Number(ep.episode_num) || 0,
                      ep.title || '',
                      normalizeContainerExtension(ep.container_extension),
                      episodeLogo,
                      ep.added || ''
                    );
                    ep.id = newId;
                    ep.container_extension = normalizeContainerExtension(ep.container_extension);
                    ep.direct_source = '';

                    // Cache the episode name for the active streams dashboard
                    const seriesName = data.info ? data.info.name : 'Unknown Series';
                    const epTitle = ep.title ? ep.title : `Episode ${originalId}`;
                    episodeNameCache.set(newId, `${seriesName} - ${epTitle}`);
                    return true;
                });
             }
             return true;
           })();
           if (!applied) return res.json({});
        }

        for (const section of [data?.info, data?.movie_data]) {
          if (!section) continue;
          if ('category_id' in section) section.category_id = String(channel.user_category_id);
          if ('category_ids' in section) section.category_ids = [Number(channel.user_category_id)];
        }
        if (data?.info) {
          for (const key of ['cover', 'movie_image', 'stream_icon']) {
            if (key in data.info) data.info[key] = createChannelIconUrl(req, user, channel.user_channel_id);
          }
        }
        return res.json(rewriteClientMetadata(req, user, data, '', { channelId: channel.user_channel_id, providerId: channel.provider_id, baseUrl: resp.url || `${baseUrl}/player_api.php` }));

      } catch(e) {
         console.error('get_series_info error:', e);
         return res.json({});
      }
    }

    if (action === 'get_vod_info') {
      const vodId = Number(req.query.vod_id);
      if (!vodId) return res.json({});

      const channel = db.prepare(`
        SELECT uc.id as user_channel_id, uc.custom_name, uc.user_category_id, pc.*, p.url, p.backup_urls, p.username, p.password
        FROM authorized_user_channels uc
        JOIN provider_channels pc ON pc.id = uc.provider_channel_id
        JOIN providers p ON p.id = pc.provider_id
        JOIN user_categories cat ON cat.id = uc.user_category_id
        WHERE uc.id = ? AND cat.user_id = ? AND uc.is_hidden = 0 AND pc.stream_type = 'movie'
      `).get(vodId, user.id);

      if (!channel) return res.json({});
      if (shareScope.allowedSet && !shareScope.allowedSet.has(Number(channel.user_channel_id))) return res.json({});

      const [baseUrl] = providerBaseUrls(channel);
      if (!baseUrl || playlistMediaUrl(channel)) return res.json({});
      const provPass = decrypt(channel.password);
      const remoteVodId = channel.remote_stream_id;

      try {
        const resp = await fetchSafe(`${baseUrl}/player_api.php?username=${encodeURIComponent(channel.username)}&password=${encodeURIComponent(provPass)}&action=get_vod_info&vod_id=${remoteVodId}`);
        if (!resp.ok) { discardBody(resp); return res.json({}); }

        // Bounded: this is an end-user request, and fetchSafe covers only the
        // wait for the headers.
        const data = await readBodyWithLimit(resp, { as: 'json', timeoutMs: 30000, maxBytes: 64 * 1024 * 1024 });

        // Ensure stream_id matches our user_channel_id
        if (data?.movie_data) {
           data.movie_data.stream_id = Number(channel.user_channel_id);
           data.movie_data.container_extension = normalizeContainerExtension(data.movie_data.container_extension, channel.mime_type);
           if (channel.custom_name) {
               data.movie_data.name = channel.custom_name;
           }
        }

        if (data && data.info && channel.custom_name) {
            data.info.name = channel.custom_name;
        }

        for (const section of [data?.info, data?.movie_data]) {
          if (!section) continue;
          if ('category_id' in section) section.category_id = String(channel.user_category_id);
          if ('category_ids' in section) section.category_ids = [Number(channel.user_category_id)];
        }
        if (data?.info) {
          for (const key of ['cover', 'movie_image', 'stream_icon']) {
            if (key in data.info) data.info[key] = createChannelIconUrl(req, user, channel.user_channel_id);
          }
        }
        return res.json(rewriteClientMetadata(req, user, data, '', { channelId: channel.user_channel_id, providerId: channel.provider_id, baseUrl: resp.url || `${baseUrl}/player_api.php` }));

      } catch(e) {
         console.error('get_vod_info error:', e);
         return res.json({});
      }
    }

    if (action === 'get_short_epg') {
      const streamId = Number(req.query.stream_id);
      const limit = Number(req.query.limit) || 1;

      if (!streamId) return res.json({epg_listings: []});

      const channel = db.prepare(`
        SELECT pc.epg_channel_id, ${guideChannelFields}
        FROM authorized_user_channels uc
        JOIN provider_channels pc ON pc.id = uc.provider_channel_id
        JOIN user_categories cat ON cat.id = uc.user_category_id
        LEFT JOIN epg_channel_mappings map ON map.provider_channel_id = pc.id
        WHERE uc.id = ? AND cat.user_id = ? AND uc.is_hidden = 0
      `).get(streamId, user.id);

      if (!channel) return res.json({epg_listings: []});
      if (shareScope.allowedSet && !shareScope.allowedSet.has(Number(streamId))) {
        return res.json({epg_listings: []});
      }

      const epgId = channel.manual_epg_id || channel.epg_channel_id;
      if (!epgId) return res.json({epg_listings: []});

      // getEpgPrograms returns a synchronous SQLite iterator.
      const programs = getEpgPrograms(epgId, limit, { channel });

      const listings = [];
      // Use the shared EPG formatter for consistent flags and date fields.
      for (const p of programs) {
          listings.push(formatXtreamEpgListing(p, epgId, channel));
      }

      return res.json({epg_listings: listings});
    }

    if (action === 'get_simple_date_table' || action === 'get_simple_data_table') {
      const streamId = Number(req.query.stream_id);
      const limit = Math.min(Math.max(Number(req.query.limit) || 5000, 1), 10000);

      if (!streamId) return res.json({epg_listings: []});

      const channelQuery = db.prepare(`
        SELECT pc.epg_channel_id, ${guideChannelFields}
        FROM authorized_user_channels uc
        JOIN provider_channels pc ON pc.id = uc.provider_channel_id
        JOIN user_categories cat ON cat.id = uc.user_category_id
        LEFT JOIN epg_channel_mappings map ON map.provider_channel_id = pc.id
        WHERE uc.id = ? AND cat.user_id = ? AND uc.is_hidden = 0
      `);
      let channel = channelQuery.get(streamId, user.id);

      if (!channel) return res.json({epg_listings: []});
      if (shareScope.allowedSet && !shareScope.allowedSet.has(Number(streamId))) {
        return res.json({epg_listings: []});
      }

      if (getArchiveDays(channel) > 0) {
        const authorizeRequest = async () => {
          const currentUser = await getXtreamUser(req, { fresh: true });
          if (!currentUser || Number(currentUser.id) !== Number(user.id)
            || Number(currentUser.token_version || 0) !== Number(user.token_version || 0)
            || Boolean(currentUser.is_share_guest) !== Boolean(user.is_share_guest)) return false;
          const currentScope = getShareScope(currentUser);
          return !currentScope.isExpired && (!currentScope.allowedSet || currentScope.allowedSet.has(streamId));
        };
        if (!await refreshProviderArchive(streamId, user.id, authorizeRequest) || !await authorizeRequest()) {
          return res.json({epg_listings: []});
        }
        channel = channelQuery.get(streamId, user.id);
        if (!channel) return res.json({epg_listings: []});
      }

      const epgId = channel.manual_epg_id || channel.epg_channel_id;
      if (!epgId) return res.json({epg_listings: []});

      const programs = getEpgPrograms(epgId, limit, { includePast: true, channel });
      const listings = [];
      for (const p of programs) {
        listings.push(formatXtreamEpgListing(p, epgId, channel));
      }

      return res.json({epg_listings: listings});
    }

    if (action === 'get_epg_batch') {
      let streamIds = parseBatchStreamIds(req.query.stream_ids || req.query.stream_id || req.query.ids);
      if (shareScope.allowedSet) {
        streamIds = streamIds.filter((id) => shareScope.allowedSet.has(id));
      }
      if (streamIds.length === 0) return res.json({});

      const channels = [];
      // Keep SQLite bind counts bounded without truncating the requested sender list.
      for (let offset = 0; offset < streamIds.length; offset += 900) {
        const chunk = streamIds.slice(offset, offset + 900);
        const placeholders = chunk.map(() => '?').join(',');
        channels.push(...db.prepare(`
          SELECT uc.id as user_channel_id, pc.epg_channel_id, ${guideChannelFields}
          FROM authorized_user_channels uc
          JOIN provider_channels pc ON pc.id = uc.provider_channel_id
          JOIN user_categories cat ON cat.id = uc.user_category_id
          LEFT JOIN epg_channel_mappings map ON map.provider_channel_id = pc.id
          WHERE uc.id IN (${placeholders}) AND cat.user_id = ? AND uc.is_hidden = 0
        `).all(...chunk, user.id));
      }

      const channelsByStreamId = new Map();
      for (const channel of channels) {
        const epgId = channel.manual_epg_id || channel.epg_channel_id;
        if (!epgId) continue;
        channelsByStreamId.set(Number(channel.user_channel_id), { ...channel, epgId });
      }

      const { start, end } = getBatchDateRange(req.query.date);
      const requestedLimit = Number(req.query.limit);
      const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
        ? Math.max(1, Math.floor(requestedLimit))
        : Number.POSITIVE_INFINITY;
      return await streamBatchEpgResponse(res, channelsByStreamId, start, end, limit);
    }

    res.status(400).json([]);
  } catch (e) {
    if (res.destroyed) return;
    console.error('player_api error:', e);
    if (res.headersSent) return res.destroy(e);
    res.status(500).json([]);
  }
};
