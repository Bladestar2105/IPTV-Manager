import db from '../database/db.js';
import epgDb from '../database/epgDb.js';
import streamManager from '../services/streamManager.js';
import si from 'systeminformation';
import { createClientResourceUrl, createEpgIconUrl } from '../services/clientResourceService.js';
import { resolveEpgLogoUrl } from '../services/logoResolver.js';
import { publicEpgId } from '../utils/clientEpgId.js';
import { sanitizeClientMetadataText } from '../utils/clientResourcePolicy.js';

// OS metrics are optional. A failed probe must not hide the stream controls.
async function probe(read) {
  try { return await read(); } catch { return null; }
}

const measurement = value => Number.isFinite(value) && value >= 0 ? value : null;

function usage(total, used, available) {
  total = measurement(total) || null;
  used = measurement(used);
  if (total && used === null && measurement(available) !== null) used = total - available;
  if (!total || used < 0 || used > total) used = null;
  return {
    total, used,
    free: used === null ? null : total - used,
    utilization: used === null ? null : (used / total * 100).toFixed(2)
  };
}

function primaryNetwork(stats) {
  if (!Array.isArray(stats)) return null;
  const usable = stats.filter(net => net?.iface && !/^(?:lo\d*|loopback.*)$/i.test(net.iface) &&
    [net.rx_bytes, net.tx_bytes, net.rx_sec, net.tx_sec].some(value => measurement(value) !== null));
  return usable.find(net => net.operstate === 'up') ||
    usable.find(net => !net.operstate || net.operstate === 'unknown');
}

async function readNetwork() {
  // Querying all interfaces is expensive on container hosts. Prefer the default route.
  return primaryNetwork(await si.networkStats()) || primaryNetwork(await si.networkStats('*'));
}

let networkBaseline;
function bandwidth(net) {
  if (net && net.iface !== networkBaseline?.iface) networkBaseline = { iface: net.iface };
  function total(key) {
    const current = measurement(net?.[key]);
    if (current === null) return null;
    // Never subtract a different interface's counters, or counters from before a reset.
    const previous = networkBaseline[key];
    if (!previous || current < previous.last) networkBaseline[key] = { start: current };
    networkBaseline[key].last = current;
    return current - networkBaseline[key].start;
  }
  return {
    rx_sec: measurement(net?.rx_sec), tx_sec: measurement(net?.tx_sec),
    rx_total: total('rx_bytes'), tx_total: total('tx_bytes')
  };
}

const networkReady = probe(readNetwork).then(bandwidth);

async function systemInfo() {
  const [load, cpu, memory, disks, network] = await Promise.all([
    probe(si.currentLoad), probe(si.cpu), probe(si.mem), probe(si.fsSize),
    networkReady.then(() => probe(readNetwork)).then(bandwidth)
  ]);
  const disk = Array.isArray(disks) && (disks.find(fs => fs?.mount === '/') || disks[0]);
  const percent = measurement(load?.currentLoad);
  return {
    cpu: {
      utilization: percent !== null && percent <= 100 ? percent.toFixed(2) : null,
      cores: Number.isSafeInteger(cpu?.cores) && cpu.cores > 0 ? cpu.cores : (Array.isArray(load?.cpus) && load.cpus.length) || null
    },
    memory: usage(memory?.total, memory?.active, memory?.available),
    hdd: usage(disk?.size, disk?.used),
    bandwidth: network
  };
}

function channelLogo(req, channel) {
  if (!channel) return null;
  const epgId = channel.manual_epg_id || channel.epg_channel_id;
  if (channel.use_mapped_epg_icon && epgId) {
    try {
      // Retain the source identity so that old grants follow artwork changes and deletions.
      const icon = epgDb.prepare(`
        SELECT id, logo, source_type, source_id FROM epg_channels
        WHERE id = ? AND logo IS NOT NULL AND logo != '' ORDER BY rowid DESC LIMIT 1
      `).get(epgId);
      if (icon && resolveEpgLogoUrl(icon.logo, icon.source_type, icon.source_id)) {
        return createEpgIconUrl(req, req.user, icon);
      }
    } catch { /* The guide can be unavailable. Fall back to the provider icon. */ }
  }
  if (!channel.logo || !channel.provider_id) return null;
  return createClientResourceUrl(req, req.user, channel.logo, {
    baseUrl: channel.provider_url, providerId: channel.provider_id
  });
}

const channelFields = `
  pc.logo, pc.epg_channel_id, map.epg_channel_id AS manual_epg_id,
  p.use_mapped_epg_icon, p.id AS provider_id, p.url AS provider_url
  FROM provider_channels pc
  LEFT JOIN epg_channel_mappings map ON map.provider_channel_id = pc.id
  LEFT JOIN providers p ON p.id = pc.provider_id
`;

export const getStatistics = async (req, res) => {
  try {
    if (!req.user?.is_admin) return res.status(403).json({error: 'Access denied'});

    const topChannels = db.prepare(`
      SELECT SUM(ss.views) AS views, MAX(ss.last_viewed) AS last_viewed, pc.id AS channel_id, pc.name, ${channelFields}
      JOIN stream_stats ss ON ss.channel_id = pc.id
      GROUP BY ss.channel_id
      ORDER BY views DESC, last_viewed DESC, ss.channel_id
      LIMIT 10
    `).all().map(ch => ({
      channel_id: ch.channel_id, views: ch.views, last_viewed: ch.last_viewed,
      name: sanitizeClientMetadataText(ch.name),
      logo: channelLogo(req, ch),
      epg_channel_id: publicEpgId(ch.epg_channel_id),
      manual_epg_id: publicEpgId(ch.manual_epg_id),
      use_mapped_epg_icon: ch.use_mapped_epg_icon
    }));

    const allStreams = await streamManager.getAll();
    const getChannelStmt = db.prepare(`
      SELECT ${channelFields} WHERE pc.name = ? AND pc.provider_id = ? LIMIT 1
    `);
    const logos = new Map();
    const now = Date.now();
    const streams = allStreams.map(s => {
      let logo = null;
      if (s.channel_name && s.provider_id) {
        const key = `${s.provider_id}:${s.channel_name}`;
        if (!logos.has(key)) logos.set(key, channelLogo(req, getChannelStmt.get(s.channel_name, s.provider_id)));
        logo = logos.get(key);
      }
      const start = Number(s.start_time);
      const duration = Number.isFinite(start) && start > 0 ? Math.max(0, Math.floor((now - start) / 1000)) : null;
      const stream = { ...s, channel_name: sanitizeClientMetadataText(s.channel_name), logo, duration };
      delete stream.playback_context;
      return stream;
    });

    res.json({
      active_streams: streams,
      top_channels: topChannels,
      system_info: await systemInfo()
    });
  } catch (e) {
    res.status(500).json({error: e.message});
  }
};

export const terminateActiveStream = async (req, res) => {
  try {
    if (!req.user?.is_admin) return res.status(403).json({ error: 'Access denied' });

    const streamId = (req.params.streamId || '').trim();
    if (!streamId) return res.status(400).json({ error: 'Stream ID required' });

    const allStreams = await streamManager.getAll();
    const stream = allStreams.find(s => s.id === streamId);
    if (!stream) return res.status(404).json({ error: 'Stream not found' });

    if (await streamManager.remove(streamId) === false) {
      const expectedOwner = stream.owner_id || `legacy:${stream.worker_pid}`;
      if (req.body?.confirm_owner_stopped === true && req.body.owner_id === expectedOwner &&
          await streamManager.recoverStoppedOwner(streamId, expectedOwner)) {
        return res.json({ success: true, recovered: true });
      }
      return res.status(503).json({ error: 'Stream owner did not confirm termination' });
    }
    const forwarded = stream.owner_id ? stream.owner_id !== streamManager.ownerId : stream.worker_pid && stream.worker_pid !== process.pid;
    res.json({ success: true, ...(forwarded ? { forwarded: true } : {}) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};

export const resetStatistics = (req, res) => {
  try {
    if (!req.user?.is_admin) return res.status(403).json({error: 'Access denied'});
    db.prepare('DELETE FROM stream_stats').run();
    res.json({success: true});
  } catch (e) {
    res.status(500).json({error: e.message});
  }
};
