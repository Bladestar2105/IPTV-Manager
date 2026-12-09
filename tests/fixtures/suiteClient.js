import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterAll, beforeAll } from 'vitest';
import request from 'supertest';

// Keep the loopback port stable across requests. Otherwise Supertest opens
// and closes a fresh listener for every assertion in these integration suites.
export function suiteClient(app) {
  const server = createServer(app);
  beforeAll(async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  });
  afterAll(() => new Promise(resolve => server.close(resolve)));
  return request(server);
}
