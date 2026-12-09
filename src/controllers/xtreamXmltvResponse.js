import { once } from 'node:events';
import { mkdtemp, open, rm, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';

const xmlPrefix = '<?xml version="1.0" encoding="UTF-8"?>\n<tv>\n';
const xmlSuffix = '</tv>';

function logCleanupError(error) {
  console.error('xmltv temporary file cleanup error:', error.message);
}

export async function sendXmltvResponse(req, res, chunks, useGzip) {
  const controller = new AbortController();
  const { signal } = controller;
  const onClose = () => {
    if (!res.writableFinished) controller.abort();
  };
  res.once('close', onClose);

  let directory, file;
  try {
    if (res.destroyed) return;
    directory = await mkdtemp(join(process.env.SQLITE_TMPDIR || tmpdir(), 'iptv-xmltv-'));
    const filePath = join(directory, 'guide.xml');
    file = await open(filePath, 'wx+', 0o600);
    // Keep guide data reachable only through the descriptor, even if the worker dies.
    await unlink(filePath);
    await rmdir(directory);
    directory = undefined;
    signal.throwIfAborted();
    let xmlBytes = Buffer.byteLength(xmlPrefix) + Buffer.byteLength(xmlSuffix);

    async function* xmlDocument() {
      yield xmlPrefix;
      for await (const chunk of chunks) {
        xmlBytes += Buffer.byteLength(chunk);
        yield chunk;
      }
      yield xmlSuffix;
    }

    const source = Readable.from(xmlDocument(), { objectMode: false });
    const write = async (bytes, { signal: writeSignal }) => file.writeFile(bytes, { signal: writeSignal });
    const streams = useGzip ? [source, createGzip(), write] : [source, write];
    await pipeline(streams, { signal });
    const { size } = await file.stat();
    signal.throwIfAborted();

    let body;
    if (req.method !== 'HEAD') {
      body = file.createReadStream({ start: 0, signal });
      // Check the first read before committing the success response.
      await once(body, 'readable');
    }

    res.setHeader('Content-Type', 'application/xml; charset=utf-8');
    res.setHeader('Content-Length', size);
    res.setHeader('X-EPG-Uncompressed-Length', xmlBytes);
    res.vary('Accept-Encoding');
    res.append('Access-Control-Expose-Headers', 'X-EPG-Uncompressed-Length');
    if (useGzip) res.setHeader('Content-Encoding', 'gzip');

    if (body) await pipeline(body, res, { signal });
    else res.end();
  } finally {
    res.removeListener('close', onClose);
    await file?.close().catch(logCleanupError);
    if (directory) {
      await rm(directory, { recursive: true, force: true }).catch(logCleanupError);
    }
  }
}
