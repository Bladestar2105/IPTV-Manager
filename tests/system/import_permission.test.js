import express from 'express';
import request from 'supertest';
import { expect, it, vi } from 'vitest';
import systemRoutes from '../../src/routes/system.js';

vi.mock('../../src/middleware/auth.js', () => ({
  authenticateToken(req, _res, next) {
    req.user = { is_admin: req.headers.authorization === 'Bearer admin-fixture' };
    next();
  }
}));

vi.mock('../../src/middleware/upload.js', () => ({
  upload: { single: () => (_req, res) => res.sendStatus(204) }
}));

it('allows only administrators to reach the system import uploader', async () => {
  const app = express();
  app.use('/api', systemRoutes);

  const denied = await request(app).post('/api/import').set('Authorization', 'Bearer user-fixture');
  expect(denied.status).toBe(403);
  expect(denied.body).toEqual({ error: 'Access denied' });

  const admitted = await request(app).post('/api/import').set('Authorization', 'Bearer admin-fixture');
  expect(admitted.status).toBe(204);
});
