import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { errorHandler } from '../../src/middleware/errorHandler.js';

const password = 'archive-password';
let directory, db, app, decryptWithPassword, limits;

beforeEach(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'iptv-archive-limits-'));
  limits = { json: 4096, file: 4096 };
  vi.resetModules();
  vi.doMock('../../src/config/constants.js', async original => ({
    ...await original(),
    DATA_DIR: directory,
    get MAX_ARCHIVE_JSON_BYTES() { return limits.json; },
    get MAX_ARCHIVE_BYTES() { return limits.file; }
  }));
  const database = await import('../../src/database/db.js');
  db = database.default;
  database.initDb(true);
  db.prepare('INSERT INTO users (username, password, notes) VALUES (?, ?, ?)').run('test', 'hash', '🔥'.repeat(150));
  const { exportData, importData } = await import('../../src/controllers/systemDataController.js');
  ({ decryptWithPassword } = await import('../../src/utils/crypto.js'));
  // Keep the compressed length stable across exports of the same snapshot.
  vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  app = express();
  app.use(express.json(), (req, res, next) => {
    req.user = { is_admin: true };
    next();
  });
  app.post('/export', exportData);
  const initial = await download().expect(200);
  limits.file = initial.body.length;
  limits.json = zlib.gunzipSync(decryptWithPassword(initial.body, password)).length;
  const { upload } = await import('../../src/middleware/upload.js');
  app.post('/import', upload.single('file'), importData);
  app.use(errorHandler);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock('../../src/config/constants.js');
  db.close();
  fs.rmSync(directory, { recursive: true, force: true });
});

function download() {
  return request(app).post('/export').send({ password });
}

function restore(file) {
  return request(app).post('/import').field('password', password).attach('file', file, 'backup.bin');
}

it('round trips the exact UTF-8 and encrypted limits and rejects a larger multipart file', async () => {
  const archive = await download().expect(200);
  expect(archive.body.length).toBe(limits.file);
  db.prepare('DELETE FROM users').run();
  await restore(Buffer.concat([archive.body, Buffer.of(0)])).expect(400, { error: 'File too large' });
  const result = await restore(archive.body).expect(200);
  expect(result.body.stats.users_imported).toBe(1);
  expect(db.prepare('SELECT notes FROM users').get().notes).toBe('🔥'.repeat(150));
  expect(fs.readdirSync(path.join(directory, 'temp_uploads'))).toEqual([]);
});

it('refuses JSON one UTF-8 byte over the limit on both export and import', async () => {
  const archive = await download().expect(200);
  limits.json--;
  const response = await download().expect(413);
  expect(response.headers['content-disposition']).toBeUndefined();
  expect(response.body.error).toMatch(/uncompressed/i);
  db.prepare('DELETE FROM users').run();
  await restore(archive.body).expect(400, { error: 'Decompression failed or file too large.' });
  expect(db.prepare('SELECT * FROM users').all()).toEqual([]);
});

it('counts encryption overhead before sending an attachment', async () => {
  limits.file--;
  const response = await download().expect(413);
  expect(response.headers['content-disposition']).toBeUndefined();
  expect(response.body.error).toMatch(/encrypted/i);
});
