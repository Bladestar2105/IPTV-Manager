import { expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

it('shares independent rate limits across workers and keeps them after a worker restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'iptv-rate-limit-cluster-'));
  const script = join(dir, 'cluster.mjs');
  const security = new URL('../../src/middleware/security.js', import.meta.url).href;
  const express = import.meta.resolve('express');
  writeFileSync(script, `
    import cluster from 'node:cluster';
    import { on, once } from 'node:events';
    import { createServer } from 'node:http';
    import express from ${JSON.stringify(express)};
    import * as security from ${JSON.stringify(security)};

    async function startWorker() {
      const worker = cluster.fork();
      for await (const [message] of on(worker, 'message', { close: ['exit'] })) {
        if (message.type === 'ready') return { worker, port: message.port };
      }
      throw new Error('Rate-limit worker exited before listening');
    }

    async function status({ port }, scope) {
      const response = await fetch('http://127.0.0.1:' + port + '/' + scope);
      await response.text();
      return response.status;
    }

    if (cluster.isPrimary) {
      try {
        await security.startClusterRateLimits?.();
        const [first, second] = await Promise.all([startWorker(), startWorker()]);
        if (first.port === second.port) throw new Error('Workers must listen on distinct ports');
        const results = {};
        for (const scope of ['auth', 'api', 'client-logs']) {
          results[scope] = [await status(first, scope), await status(second, scope), await status(second, scope)];
        }
        const exited = once(second.worker, 'exit');
        second.worker.kill();
        await exited;
        results.restarted = await status(await startWorker(), 'auth');
        console.log('LIMIT_RESULTS ' + JSON.stringify(results));
      } finally {
        for (const worker of Object.values(cluster.workers)) worker.kill();
      }
    } else {
      const app = express();
      const success = (_req, res) => res.sendStatus(200);
      app.get('/auth', security.authLimiter, success);
      app.get('/api', security.apiLimiter, success);
      app.get('/client-logs', security.clientLogLimiter, success);
      const server = createServer(app).listen({ host: '127.0.0.1', port: 0, exclusive: true });
      await once(server, 'listening');
      process.send({ type: 'ready', port: server.address().port });
    }
  `);

  try {
    const { stdout } = await promisify(execFile)(process.execPath, [script], {
      timeout: 10000,
      env: {
        ...process.env,
        DATA_DIR: dir,
        AUTH_RATE_LIMIT_MAX: '2',
        AUTH_RATE_LIMIT_WINDOW_MS: '60000',
        API_RATE_LIMIT_MAX: '2',
        API_RATE_LIMIT_WINDOW_MS: '60000',
        CLIENT_LOG_RATE_LIMIT_MAX: '2',
        CLIENT_LOG_RATE_LIMIT_WINDOW_MS: '60000',
      }
    });
    const result = stdout.split('\n').find(line => line.startsWith('LIMIT_RESULTS '));
    expect(JSON.parse(result.slice('LIMIT_RESULTS '.length))).toEqual({
      auth: [200, 200, 429],
      api: [200, 200, 429],
      'client-logs': [200, 200, 429],
      restarted: 429,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);
