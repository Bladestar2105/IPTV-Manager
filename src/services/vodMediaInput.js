import { spawn } from 'child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { FFMPEG_PATH } from '../config/constants.js';
import { withUpstreamCookies } from '../utils/clientCookies.js';
import { discardBody, fetchSafe } from '../utils/network.js';

// These demuxers read single media files. MOV external tracks are disabled by
// FFmpeg by default. Playlist and concat demuxers can open independent inputs.
const formats = 'mov,matroska,avi,asf,flv,mpeg,mpegts,ogg,mp3,aac,ac3,eac3,flac,wav';
const responseHeaders = ['content-type', 'content-length', 'content-range', 'accept-ranges'];

export async function createVodMediaInput(upstreamUrl, context) {
  const inputUrl = `http://vod.invalid:80/${randomBytes(18).toString('base64url')}`;
  const server = createServer(async (req, res) => {
    // FFmpeg uses an absolute request target in proxy mode. The URL is only
    // an opaque handle; neither its host nor its path selects an upstream.
    if (req.method !== 'GET' || req.url !== inputUrl) {
      res.writeHead(404).end();
      return;
    }

    const range = req.headers.range;
    if (range && !/^bytes=\d+-\d*$/.test(range)) {
      res.writeHead(416).end();
      return;
    }

    const controller = new AbortController();
    const abort = () => controller.abort();
    res.once('close', abort);
    let upstream;
    try {
      const headers = { ...context.headers };
      if (range) headers.Range = range;
      upstream = await fetchSafe(upstreamUrl, { ...context, headers, compress: false, signal: controller.signal });
      if (res.destroyed) return;
      if (upstream.status !== 200 && upstream.status !== 206) {
        res.writeHead(upstream.status === 416 ? 416 : 502).end();
        return;
      }
      const encoding = upstream.headers.get('content-encoding');
      if (encoding && encoding.toLowerCase() !== 'identity') {
        // Range offsets refer to the unencoded media file.
        res.writeHead(502).end();
        return;
      }

      context = withUpstreamCookies(context.headers, upstream, upstreamUrl, context.cookieJar, context.headerOrigin);
      for (const header of responseHeaders) {
        const value = upstream.headers.get(header);
        if (value) res.setHeader(header, value);
      }
      res.writeHead(upstream.status);
      await pipeline(upstream.body, res);
    } catch {
      if (!res.headersSent && !res.destroyed) res.writeHead(502).end();
      else if (!res.destroyed) res.destroy();
    } finally {
      discardBody(upstream);
      res.off('close', abort);
    }
  });
  server.unref();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const proxy = `http://127.0.0.1:${server.address().port}`;
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^(?:https?|all|no)_proxy$/i.test(name)));
  env.http_proxy = proxy;

  return {
    spawn(outputArgs, stdio) {
      return spawn(FFMPEG_PATH, [
        '-hide_banner', '-nostdin',
        '-protocol_whitelist', 'http,tcp',
        '-format_whitelist', formats,
        '-i', inputUrl, ...outputArgs,
      ], { stdio, env });
    },
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
