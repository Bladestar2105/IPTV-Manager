import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { armStreamDeadline, discardBody, fetchSafe, readBodyWithLimit } from '../utils/network.js';
import { providerAddresses } from '../utils/providerUrls.js';
import { resolveBudget } from '../utils/env.js';
import { parseM3uStream } from '../utils/playlistParser.js';
import { playlistMediaUrl, playlistStreamId } from '../utils/playlistChannel.js';
import { sanitizeErrorMessage } from '../utils/helpers.js';

const CATALOG_TIMEOUT_MS = 60000;
// fetchSafe bounds only the headers, so a catalog that starts and then stalls
// needs its own read budget. Generous: a large VOD list is hundreds of MB.
const CATALOG_BODY_TIMEOUT_MS = resolveBudget(process.env.CATALOG_BODY_TIMEOUT_MS, 300000, 1000, Number.MAX_SAFE_INTEGER, 'CATALOG_BODY_TIMEOUT_MS');
// Buffering, decoding and parsing a catalog costs several times its wire size
// in heap at once, and several providers can be syncing concurrently, so a
// response that never ends has to be refused on size as well as on time. The
// limit is far above a real catalog: it exists to stop a runaway body, not to
// second-guess a large VOD list.
const CATALOG_BODY_MAX_BYTES = resolveBudget(process.env.CATALOG_BODY_MAX_BYTES, 512 * 1024 * 1024, 1024 * 1024, Number.MAX_SAFE_INTEGER, 'CATALOG_BODY_MAX_BYTES');
const readCatalogJson = response => readBodyWithLimit(response, {
  as: 'json', timeoutMs: CATALOG_BODY_TIMEOUT_MS, maxBytes: CATALOG_BODY_MAX_BYTES,
});

export function isPlaylistChannel(row) {
  return playlistMediaUrl(row) !== null;
}

/**
 * Human readable summary of the sections a catalog fetch could not deliver.
 * Used for sync_logs.error_message, so it must stay short and free of URLs.
 */
export function describeCatalogFailures(failures) {
  if (!Array.isArray(failures) || failures.length === 0) return null;

  // An unreachable panel fails every section for the same reason, and repeating
  // it once per section pushed the useful part past the 300 character bound
  // sanitizeErrorMessage applies — so the operator saw two and a half of the
  // three identical reasons and could not tell that all of them had failed.
  const bySection = new Map();
  for (const failure of failures) {
    const message = String(failure?.message ?? '');
    if (!bySection.has(message)) bySection.set(message, []);
    bySection.get(message).push(String(failure?.section ?? '?'));
  }
  return [...bySection].map(([message, sections]) => `${sections.join(', ')}: ${message}`).join('; ');
}

async function fetchRows(apiUrl, action) {
  const resp = await fetchSafe(`${apiUrl}&action=${action}`, { timeout: CATALOG_TIMEOUT_MS });
  if (!resp.ok) { discardBody(resp); throw new Error(`HTTP ${resp.status}`); }
  if (action === 'get_live_streams' && resp.headers?.get?.('content-type')?.includes('text/html')) {
    discardBody(resp);
    throw new Error('unexpected content-type text/html');
  }
  const rows = await readCatalogJson(resp);
  const categories = action.endsWith('_categories');
  // An array containing an error object has length, but no usable IDs. Treating
  // it as a complete snapshot would delete every existing entry of that type.
  if (!Array.isArray(rows) || rows.some(row => {
    const streamId = action === 'get_series' ? row?.series_id || row?.stream_id : row?.stream_id || row?.series_id;
    const id = categories ? row?.category_id : streamId || row?.id;
    if (typeof id !== 'number' && typeof id !== 'string') return true;
    return !Number.isSafeInteger(Number(id)) || (!categories && Number(id) <= 0);
  })) {
    throw new Error(`unexpected ${action} payload`);
  }
  return rows;
}

async function fetchPlaylist(url) {
  const resp = await fetchSafe(url, { timeout: CATALOG_TIMEOUT_MS });
  if (!resp.ok) { discardBody(resp); return null; }

  // Streaming the playlist still needs byte and time limits. Otherwise a stalled
  // response could keep the sync lease alive indefinitely.
  const disarm = armStreamDeadline(resp.body, CATALOG_BODY_TIMEOUT_MS, `M3U download exceeded ${CATALOG_BODY_TIMEOUT_MS}ms`);
  let bytes = 0;
  const bounded = new Transform({
    transform(chunk, encoding, callback) {
      bytes += chunk.length;
      callback(bytes > CATALOG_BODY_MAX_BYTES ? new Error('M3U body exceeds catalog size limit') : null, chunk);
    }
  });
  try {
    const [parsed] = await Promise.all([parseM3uStream(bounded), pipeline(resp.body, bounded)]);
    return parsed.isM3u ? parsed : null;
  } finally {
    disarm();
  }
}

// A list and its categories must agree before the sync can delete stale rows.
// Keep the first usable list for a partial sync if every address falls short.
async function fetchSection(addresses, authParams, section, action) {
  let partial;
  let error;
  for (const address of addresses) {
    const apiUrl = address.baseUrl && `${address.baseUrl}/player_api.php?${authParams}`;
    let rows;
    if (apiUrl) {
      try {
        rows = await fetchRows(apiUrl, action);
      } catch (e) { error = e; }
    }

    if (section === 'live' && !rows?.length && !partial?.rows.length) {
      try {
        const playlist = await fetchPlaylist(address.url);
        if (playlist) return { playlist, address };
      } catch (e) { error = e; }
    }
    if (!rows) continue;

    try {
      const categories = await fetchRows(apiUrl, `get_${section}_categories`);
      return { rows, categories, address };
    } catch (e) {
      if (!partial?.rows.length) partial = { rows, error: e };
    }
  }
  return partial || { error: error || new Error('No valid provider URL') };
}

/**
 * Fetch a provider catalog.
 *
 * A stream type is reported in `completeStreamTypes` only when both its list and
 * its categories were retrieved. Everything that failed is reported in
 * `failures`; callers must not treat an empty catalog as a successful sync.
 */
export async function fetchProviderCatalog(provider) {
  let addresses = providerAddresses(provider);
  let seriesBaseUrl;
  const authParams = `username=${encodeURIComponent(provider.username)}&password=${encodeURIComponent(provider.password)}`;
  const allChannels = [];
  const allCategories = [];
  const completeStreamTypes = new Set();
  const snapshotStates = new Map();
  const failures = [];

  const fail = (section, error) => {
    // The message is persisted in sync_logs and rendered in the admin UI. It can
    // contain upstream-controlled text, and fetchSafe embeds the request URL —
    // which carries the provider credentials — in some of its errors.
    const message = error instanceof SyntaxError ? 'Invalid catalog JSON' : sanitizeErrorMessage(error);
    failures.push({ section, message });
    console.error(`${section} fetch failed for provider ${provider.id}:`, message);
  };

  const markComplete = (streamType, count) => {
    completeStreamTypes.add(streamType);
    snapshotStates.set(streamType, { count });
  };

  const sections = [
    ['live', 'live', 'get_live_streams'],
    ['vod', 'movie', 'get_vod_streams'],
    ['series', 'series', 'get_series'],
  ];
  for (const [section, type, action] of sections) {
    const { rows, categories, address, error, playlist } = await fetchSection(addresses, authParams, section, action);
    if (playlist) {
      // A playlist has inline categories and is the entire catalog.
      const counts = { live: 0, movie: 0, series: 0 };
      const backupPlaylist = address.url !== provider.url?.trim();
      const mirror = backupPlaylist ? new URL(address.url).origin : null;
      const primary = backupPlaylist && URL.canParse(provider.url) ? new URL(provider.url).origin : null;
      for (const ch of playlist.channels) {
        const streamType = ch.stream_type || 'live';
        counts[streamType]++;
        // A mirror can advertise the same path under its own host. Keep
        // the real playback URL separate from the candidate primary ID.
        const primaryId = primary && primary !== mirror && ch.url.startsWith(mirror + '/')
          ? playlistStreamId(primary + ch.url.slice(mirror.length)) : null;
        allChannels.push({
          num: allChannels.length + 1,
          name: ch.name,
          stream_type: streamType,
          stream_id: playlistStreamId(ch.url),
          primaryId,
          stream_icon: ch.logo,
          epg_channel_id: ch.epg_id,
          category_id: ch.category_id,
          category_type: streamType,
          metadata: ch.metadata || {},
          container_extension: ch.container_extension || 'ts',
          original_url: ch.url
        });
      }
      for (const [key, count] of Object.entries(counts)) markComplete(key, count);
      return { allChannels, allCategories: playlist.categories, completeStreamTypes, snapshotStates, failures, m3uMode: true, backupPlaylist };
    }

    for (const row of rows || []) {
      row.stream_type = type;
      row.category_type = type;
      if (type === 'series') {
        row.stream_id = row.series_id || row.stream_id;
        row.stream_icon = row.cover;
      }
      allChannels.push(row);
    }
    if (error) {
      fail(rows ? `${section}_categories` : section, error);
      continue;
    }
    for (const category of categories) {
      category.category_type = type;
      allCategories.push(category);
    }
    markComplete(type, rows.length);

    // Reuse a working address only within this run. The configured primary
    // remains the identity of the catalog, episode cache and source lock.
    if (address !== addresses[0]) {
      const start = addresses.indexOf(address);
      addresses = [...addresses.slice(start), ...addresses.slice(0, start)];
    }
    if (type === 'series' && address.url !== provider.url?.trim()) seriesBaseUrl = address.baseUrl;
  }

  return { allChannels, allCategories, completeStreamTypes, snapshotStates, failures, seriesBaseUrl };
}
