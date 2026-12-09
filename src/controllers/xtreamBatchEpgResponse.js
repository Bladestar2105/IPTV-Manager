import { guideRequests } from '../services/epgSelection.js';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setImmediate } from 'node:timers/promises';
import { getEpgProgramsPage, selectEpgChannels } from '../services/epgService.js';
import { formatXtreamEpgListing } from './xtreamControllerUtils.js';

export const streamBatchEpgResponse = async (res, channelsByStreamId, start, end, limit) => {
  // Keep the selected source stable while the response yields between pages.
  const selected = selectEpgChannels(guideRequests(Array.from(channelsByStreamId, ([id, channel]) =>
    ({ ...channel, id, epg_id: channel.epgId })), true));
  async function* body() {
    yield '{';
    let firstChannel = true;
    for (const [streamId, channel] of channelsByStreamId) {
      const { epgId } = channel;
      yield `${firstChannel ? '' : ','}${JSON.stringify(String(streamId))}:{"epg_listings":[`;
      firstChannel = false;
      let count = 0;
      while (count < limit) {
        const pageSize = Math.min(128, limit - count);
        const programs = getEpgProgramsPage(selected.get(streamId), start, end, pageSize, count);
        for (const program of programs) {
          yield `${count > 0 ? ',' : ''}${JSON.stringify(formatXtreamEpgListing(program, epgId, channel))}`;
          count++;
        }
        // Release each SQLite read before yielding to other requests or slow clients.
        await setImmediate();
        if (programs.length < pageSize) break;
      }
      yield ']}';
    }
    yield '}';
  }
  res.setHeader('Content-Type', 'application/json');
  await pipeline(Readable.from(body(), { objectMode: false, highWaterMark: 1024 }), res);
};
