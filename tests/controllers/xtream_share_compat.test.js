import { decryptClientGrant } from '../helpers/clientResourceGrant.js';
import { describe, it, expect, vi, beforeEach, beforeAll, afterAll, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { get, request } from 'node:http';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import cors from 'cors';
import zlib from 'zlib';

const { mockDb } = vi.hoisted(() => ({
  mockDb: {
    prepare: vi.fn(),
  },
}));

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal();
  return { ...fs, open: vi.fn(fs.open) };
});

vi.mock('../../src/controllers/xtreamXmltvResponse.js', { spy: true });

vi.mock('../../src/database/db.js', () => ({
  default: mockDb,
  openDbConnection: vi.fn(() => ({ prepare: mockDb.prepare, close: vi.fn() })),
}));

vi.mock('../../src/services/authService.js', () => ({
  getXtreamUser: vi.fn(),
}));

vi.mock('../../src/services/epgService.js', () => ({
  getEpgPrograms: vi.fn(),
  getEpgProgramsForChannels: vi.fn(),
  getEpgXmlForChannels: vi.fn(),
}));

vi.mock('../../src/services/logoResolver.js', async importOriginal => ({
  ...(await importOriginal()),
  getEpgLogo: vi.fn(() => null),
  loadEpgLogosCache: vi.fn(),
}));

vi.mock('../../src/services/streamManager.js', () => ({
  default: {
    getUserConnectionCount: vi.fn().mockResolvedValue(0),
  },
}));

vi.mock('../../src/utils/crypto.js', async importOriginal => ({
  ...(await importOriginal()),
  decrypt: vi.fn((val) => val),
}));

vi.mock('../../src/utils/helpers.js', async importOriginal => ({
  ...(await importOriginal()),
  getBaseUrl: vi.fn().mockReturnValue('http://localhost'),
  safeLookup: vi.fn((hostname, options, callback) => callback(null, '127.0.0.1', 4)),
  providerSourceKey: vi.fn((url) => String(url || '')),
}));

vi.mock('../../src/config/constants.js', () => ({
  PORT: 3000,
  DATA_DIR: '/tmp',
  EPG_DB_PATH: '/tmp/epg.db',
}));

import { getXtreamUser } from '../../src/services/authService.js';
import { getEpgXmlForChannels } from '../../src/services/epgService.js';
import { getPlaylist, playerApi } from '../../src/controllers/xtreamController.js';
import { sendXmltvResponse } from '../../src/controllers/xtreamXmltvResponse.js';
import xtreamRoutes from '../../src/routes/xtream.js';

describe('xtreamController share compatibility', () => {
  let req, res;
  let server, downloadDir;

  beforeAll(async () => {
    downloadDir = mkdtempSync(join(tmpdir(), 'xmltv-http-test-'));
    const app = express();
    app.use(cors({ origin: true, credentials: true, exposedHeaders: ['X-Existing'] }));
    app.use(xtreamRoutes);
    await new Promise(resolve => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
  });

  afterAll(async () => {
    await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
    rmSync(downloadDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('SQLITE_TMPDIR', downloadDir);
    vi.stubEnv('TMPDIR', join(downloadDir, 'unavailable'));
    req = {
      query: {},
      params: {},
      hostname: 'localhost',
      secure: false,
    };
    res = {
      json: vi.fn(),
      send: vi.fn(),
      write: vi.fn(),
      end: vi.fn(),
      status: vi.fn().mockReturnThis(),
      setHeader: vi.fn(),
      sendStatus: vi.fn(),
    };
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  function xmltvUrl(query = '') {
    return `http://127.0.0.1:${server.address().port}/xmltv.php${query}`;
  }

  function downloadXmltv(query, options = {}) {
    return new Promise((resolve, reject) => {
      request(xmltvUrl(query), options, response => {
        const chunks = [];
        response.on('data', chunk => chunks.push(chunk));
        response.once('error', reject);
        response.once('end', () => resolve({
          status: response.statusCode,
          headers: response.headers,
          body: Buffer.concat(chunks)
        }));
      }).once('error', reject).end();
    });
  }

  async function expectClosedExport(type = 'fulfilled') {
    const handle = await open.mock.results.at(-1).value;
    await vi.waitFor(() => {
      expect(sendXmltvResponse.mock.settledResults.at(-1)?.type).toBe(type);
    });
    expect(handle.fd).toBe(-1);
  }

  it('serves share M3U via token-auth URLs with metadata-friendly header', async () => {
    req.query = { token: 'share-token', type: 'm3u_plus' };
    getXtreamUser.mockResolvedValue({
      id: 1,
      is_share_guest: true,
      allowed_channels: [100],
      share_start: null,
      share_end: null
    });

    mockDb.prepare.mockReturnValue({
      all: vi.fn().mockReturnValue([]),
      iterate: vi.fn().mockReturnValue([
        {
          user_channel_id: 100,
          custom_name: 'News HD',
          user_category_id: 8,
          name: 'News',
          logo: 'http://logo.test/logo.png',
          epg_channel_id: 'news.epg',
          manual_epg_id: null,
          stream_type: 'live',
          mime_type: 'ts',
          category_name: 'Live',
          tv_archive: 0,
          tv_archive_duration: 0
        }
      ])
    });

    await getPlaylist(req, res);

    const payload = res.write.mock.calls.map(call => call[0]).join('');
    expect(mockDb.prepare).toHaveBeenCalledWith(expect.stringContaining('JOIN authorized_user_channels uc'));
    expect(payload).toContain('url-tvg="http://localhost/xmltv.php?token=share-token"');
    expect(payload).toContain('http://localhost/live/token/auth/100.ts?token=share-token');
  });

  it('serves Xtream metadata for active share tokens', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    req.query = { token: 'share-token' };
    getXtreamUser.mockResolvedValue({
      id: 1,
      is_share_guest: true,
      allowed_channels: [100],
      share_start: nowSec - 300,
      share_end: nowSec + 600,
      max_connections: 1
    });

    await playerApi(req, res);

    expect(res.sendStatus).not.toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      user_info: expect.objectContaining({
        auth: 1,
        valid_from: String(nowSec - 300),
        valid_until: String(nowSec + 600),
        is_valid_now: 1
      })
    }));
  });

  it('returns updated validity window on subsequent metadata checks', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    req.query = { token: 'share-token' };

    getXtreamUser.mockResolvedValueOnce({
      id: 1,
      is_share_guest: true,
      allowed_channels: [100],
      share_start: nowSec - 120,
      share_end: nowSec + 120,
      max_connections: 1
    });

    await playerApi(req, res);
    expect(res.json).toHaveBeenLastCalledWith(expect.objectContaining({
      user_info: expect.objectContaining({
        valid_from: String(nowSec - 120),
        valid_until: String(nowSec + 120),
        is_valid_now: 1
      })
    }));

    getXtreamUser.mockResolvedValueOnce({
      id: 1,
      is_share_guest: true,
      allowed_channels: [100],
      share_start: nowSec + 240,
      share_end: nowSec + 900,
      max_connections: 1
    });

    await playerApi(req, res);
    expect(res.json).toHaveBeenLastCalledWith(expect.objectContaining({
      user_info: expect.objectContaining({
        valid_from: String(nowSec + 240),
        valid_until: String(nowSec + 900),
        is_valid_now: 0
      })
    }));
  });

  it('serves XMLTV for shares and limits it to share channels', async () => {
    getXtreamUser.mockResolvedValue({
      id: 1,
      is_share_guest: true,
      allowed_channels: [100, 101],
      share_start: null,
      share_end: null
    });

    mockDb.prepare.mockReturnValue({
      iterate: vi.fn().mockReturnValue([{ epg_id: 'news.epg' }])
    });

    getEpgXmlForChannels.mockImplementation(async function* () {
      yield '<channel id="news.epg"></channel>\n';
    });

    const response = await downloadXmltv('?token=share-token');

    expect(mockDb.prepare).toHaveBeenCalledWith(expect.stringContaining('uc.id IN (?,?)'));
    expect(mockDb.prepare).toHaveBeenCalledWith(expect.stringContaining('FROM authorized_user_channels uc'));
    expect(response.status).toBe(200);
    expect(response.body.toString('utf8')).toContain('<channel id="news.epg">');
  });

  it.each([
    ['custom', 3, 'icons/news.png', 'https://custom.test/feed/guide.xml', 'https://custom.test/feed/icons/news.png'],
    ['provider', 9, '//cdn.test/news.png', 'http://provider.test/guide.xml', 'http://cdn.test/news.png'],
    ['custom', 4, 'icons/news.png', null, null],
  ])('binds XMLTV icons to the selected row source (%s %s)', async (type, id, logo, base) => {
    getXtreamUser.mockResolvedValue({ id: 1 });
    mockDb.prepare.mockImplementation(sql => sql.includes('FROM authorized_user_channels')
      ? { iterate: () => [{ epg_id: 'duplicate.epg' }] }
      : { get: selectedId => selectedId === id && base ? { url: base } : undefined });
    getEpgXmlForChannels.mockImplementation(async function* (ids, mapLogo) {
      const channel = { id: 'duplicate.epg', logo, source_type: type, source_id: id };
      yield mapLogo(logo, channel);
    });
    const response = await downloadXmltv();
    const value = response.body.toString('utf8').match(/<tv>\n(.*)<\/tv>/)[1];
    expect(await decryptClientGrant(value)).toMatchObject({ epgChannelId: 'duplicate.epg', epgSourceType: type, epgSourceId: id, kind: 'image', requireMappedChannel: true });
    expect(await decryptClientGrant(value)).not.toHaveProperty('url');
  });

  function stubXmltvGenerator(generate) {
    getXtreamUser.mockResolvedValue({
      id: 1,
      is_share_guest: true,
      allowed_channels: [100],
      share_start: null,
      share_end: null
    });

    mockDb.prepare.mockReturnValue({
      iterate: vi.fn().mockReturnValue([{ epg_id: 'news.epg' }])
    });
    getEpgXmlForChannels.mockImplementation(generate);
  }

  const channelXml = '<channel id="news.epg"><display-name>Café &amp; 東京</display-name></channel>\n';
  const xmltvBody = Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>\n<tv>\n${channelXml}</tv>`);

  it.each([
    ['identity', '', {}],
    ['identity', '', { 'Accept-Encoding': 'gzip;q=0' }],
    ['identity', '', { 'Accept-Encoding': 'identity;q=1, gzip;q=0.5' }],
    ['identity', '', { 'Accept-Encoding': 'x-gzip' }],
    ['gzip', '?gzip=1', {}],
    ['gzip', '?gzip=1', { 'Accept-Encoding': 'gzip;q=0' }],
    ['gzip', '', { 'Accept-Encoding': 'gzip' }],
  ])('reports exact XMLTV sizes with %s encoding (%s %j)', async (encoding, query, headers) => {
    stubXmltvGenerator(async function* () {
      yield channelXml;
    });

    const response = await downloadXmltv(query, { headers: { ...headers, Origin: 'https://reader.example' } });
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('application/xml; charset=utf-8');
    expect(response.headers['content-length']).toBe(String(response.body.length));
    expect(response.headers['x-epg-uncompressed-length']).toBe(String(xmltvBody.length));
    expect(response.headers['content-encoding']).toBe(encoding === 'gzip' ? 'gzip' : undefined);
    expect(response.headers.vary.split(/,\s*/)).toEqual(expect.arrayContaining(['Origin', 'Accept-Encoding']));
    expect(response.headers['access-control-expose-headers'].split(/,\s*/)).toEqual(
      expect.arrayContaining(['X-Existing', 'X-EPG-Uncompressed-Length'])
    );
    expect(encoding === 'gzip' ? zlib.gunzipSync(response.body) : response.body).toEqual(xmltvBody);
    await expectClosedExport();
  });

  it('reports the gzip representation size for HEAD without sending XMLTV bytes', async () => {
    stubXmltvGenerator(async function* () {
      yield channelXml;
    });

    const head = await downloadXmltv('?gzip=1', { method: 'HEAD' });
    await expectClosedExport();
    const download = await downloadXmltv('?gzip=1');

    expect(head.status).toBe(200);
    expect(head.headers['content-encoding']).toBe('gzip');
    expect(head.headers['content-length']).toBe(String(download.body.length));
    expect(head.headers['x-epg-uncompressed-length']).toBe(String(xmltvBody.length));
    expect(head.body.length).toBe(0);
    await expectClosedExport();
  });

  it.each([[null, 401], [{ id: 1, is_share_guest: true, share_end: 1 }, 403]])(
    'rejects unauthorized XMLTV downloads (%s)',
    async (user, status) => {
      getXtreamUser.mockResolvedValue(user);
      const response = await downloadXmltv('?gzip=1');
      expect(response.status).toBe(status);
      expect(response.headers['x-epg-uncompressed-length']).toBeUndefined();
      expect(getEpgXmlForChannels).not.toHaveBeenCalled();
    }
  );

  it('returns an XML error and removes the partial file if XMLTV generation fails', async () => {
    stubXmltvGenerator(async function* () {
      yield channelXml;
      throw new Error('test generation failure');
    });
    const logError = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await downloadXmltv('?gzip=1');
      expect(response.status).toBe(500);
      expect(response.headers['content-encoding']).toBeUndefined();
      expect(response.headers['x-epg-uncompressed-length']).toBeUndefined();
      expect(response.body.toString('utf8')).toBe('<?xml version="1.0" encoding="UTF-8"?><tv></tv>');
      await vi.waitFor(() => expect(readdirSync(downloadDir)).toEqual([]));
    } finally {
      logError.mockRestore();
    }
  });

  it('closes the generator and removes the partial file after a client disconnects during preparation', async () => {
    const started = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const generatorClosed = Promise.withResolvers();
    const responseClosed = Promise.withResolvers();
    stubXmltvGenerator(async function* () {
      try {
        started.resolve();
        await resume.promise;
        yield channelXml;
        throw new Error('XMLTV generation continued after disconnect');
      } finally {
        generatorClosed.resolve();
      }
    });

    server.once('request', (_request, response) => response.once('close', responseClosed.resolve));
    const client = get(xmltvUrl());
    client.on('error', () => {});
    await started.promise;
    try {
      expect(readdirSync(downloadDir)).toEqual([]);
      client.destroy();
      await responseClosed.promise;
    } finally {
      client.destroy();
      resume.resolve();
      await generatorClosed.promise;
    }
    await expectClosedExport('rejected');
  });

  it('removes the prepared file after a client disconnects during download', async () => {
    const chunk = 'x'.repeat(65536);
    stubXmltvGenerator(async function* () {
      for (let i = 0; i < 128; i++) yield chunk;
    });

    const responseClosed = Promise.withResolvers();
    server.once('request', (_request, response) => {
      response.once('close', () => responseClosed.resolve(response.writableFinished));
    });
    const length = await new Promise((resolve, reject) => {
      get(xmltvUrl(), response => {
        response.once('error', reject);
        response.once('data', () => {
          response.destroy();
          resolve(Number(response.headers['content-length']));
        });
      }).once('error', reject);
    });

    expect(length).toBeGreaterThan(8 * 1024 * 1024);
    expect(await responseClosed.promise).toBe(false);
    await expectClosedExport('rejected');
  });

  it.each(['SIGTERM', 'SIGKILL'])('leaves no staged XMLTV payload after worker %s', async signal => {
    const worker = spawn(process.execPath, ['--input-type=module', '-e', `
      import express from 'express';
      import { get } from 'node:http';
      import { sendXmltvResponse } from ${JSON.stringify(new URL('../../src/controllers/xtreamXmltvResponse.js', import.meta.url).href)};

      const app = express();
      async function* guide() {
        yield '<channel id="sample"/>'.repeat(4096);
        process.send('generating');
        await new Promise(() => {});
      }

      app.get('/xmltv.php', (req, res) => sendXmltvResponse(req, res, guide(), false));
      const server = app.listen(0, '127.0.0.1', () => {
        get(\`http://127.0.0.1:\${server.address().port}/xmltv.php\`);
      });
    `], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });

    const exited = once(worker, 'exit');
    try {
      const [event] = await Promise.race([once(worker, 'message', { signal: AbortSignal.timeout(3000) }), exited]);
      expect(event).toBe('generating');
    } finally {
      worker.kill(signal);
      await exited;
      expect(readdirSync(downloadDir)).toEqual([]);
    }
  });
});
