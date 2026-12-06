import { parentPort, workerData } from 'worker_threads';
import { ChannelMatcher } from '../services/channelMatcher.js';
import { loadAllEpgChannels } from '../services/epgService.js';

export function matchChannels(channels, allEpgChannels = null, onProgress = null) {
    const updates = [];
    let matched = 0;

    const catalog = allEpgChannels || [];
    const populated = catalog.filter(ch => ch.has_programmes === true || ch.has_programmes === 1);
    // API-only providers can supply channel identities without a downloaded guide.
    const matcher = new ChannelMatcher(populated.length ? populated : catalog);
    let fallbackMatcher = populated.length ? null : matcher;
    const exactIds = new Set(catalog.map(ch => ch.id));
    const populatedIds = new Set(populated.map(ch => ch.id));
    const caseIds = new Map();
    const nameIds = new Map();
    for (const ch of catalog) {
      const key = ch.id.toLowerCase();
      if (!caseIds.has(key)) caseIds.set(key, new Set());
      caseIds.get(key).add(ch.id);
      if (populatedIds.has(ch.id)) {
        if (!nameIds.has(ch.name)) nameIds.set(ch.name, new Set());
        nameIds.get(ch.name).add(ch.id);
      }
    }
    let lastProgress = 10;

    channels.forEach((ch, index) => {
       let epgId;
       if (ch.mapping_id != null) {
         const selected = ch.mapped_epg_id;
         // Existing choices are repaired only by an unambiguous identity match.
         if (selected && !exactIds.has(selected)) {
           const candidates = caseIds.get(selected.toLowerCase());
           if (candidates?.size === 1) {
             const candidate = candidates.values().next().value;
             if (populatedIds.has(candidate)) epgId = candidate;
           } else if (!candidates?.size && selected === ch.epg_channel_id) {
             const names = nameIds.get(ch.name);
             if (names?.size === 1) epgId = names.values().next().value;
           }
         }
       } else {
         const exactNative = exactIds.has(ch.epg_id);
         const emptyNative = exactNative && !populatedIds.has(ch.epg_id);
         const ambiguousNative = !exactNative && caseIds.get(ch.epg_id?.toLowerCase())?.size > 1;
         // Filtering programme-empty rows must not invent an unambiguous ID match.
         const result = matcher.match(ch.name, emptyNative || ambiguousNative ? null : ch.epg_id);
         if (result.epgChannel && (!emptyNative || result.confidence >= 0.9)) epgId = result.epgChannel.id;
         if (!epgId) {
           fallbackMatcher ??= new ChannelMatcher(catalog);
           epgId = fallbackMatcher.match(ch.name, ch.epg_id).epgChannel?.id;
         }
       }

       if (epgId) {
         updates.push({pid: ch.id, eid: epgId});
         matched++;
       }

       if (onProgress && channels.length > 0) {
         const progress = 10 + Math.floor(((index + 1) / channels.length) * 75);
         if (progress > lastProgress) {
           lastProgress = progress;
           onProgress(progress);
         }
       }
    });

    return { updates, matched };
}

async function run() {
  if (!workerData) return; // Not running in worker thread

  const { channels } = workerData;

  try {
    parentPort.postMessage({ type: 'progress', progress: 10 });
    const allEpgChannels = await loadAllEpgChannels({ includeProgrammeAvailability: true });
    if (!allEpgChannels || allEpgChannels.length === 0) {
      parentPort.postMessage({ success: true, updates: [], matched: 0, epgEmpty: true });
      return;
    }

    const { updates, matched } = matchChannels(channels, allEpgChannels || [], progress => {
      parentPort.postMessage({ type: 'progress', progress });
    });
    parentPort.postMessage({ success: true, updates, matched });

  } catch (e) {
    parentPort.postMessage({ success: false, error: e.message });
  }
}

run();
