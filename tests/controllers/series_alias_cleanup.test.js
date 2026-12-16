import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';

const { TEST_DB_DIR } = vi.hoisted(() => {
  const fsModule = require('fs');
  const osModule = require('os');
  const pathModule = require('path');
  return { TEST_DB_DIR: fsModule.mkdtempSync(pathModule.join(osModule.tmpdir(), 'iptv-alias-cleanup-')) };
});

vi.mock('../../src/config/constants.js', async (importOriginal) => {
  const path = require('path');
  const actual = await importOriginal();
  return {
    ...actual,
    DATA_DIR: TEST_DB_DIR,
    EPG_DB_PATH: path.join(TEST_DB_DIR, 'epg.db'),
    PORT: 3000,
    BCRYPT_ROUNDS: 1,
    JWT_EXPIRES_IN: '1h',
    AUTH_CACHE_TTL: 60000,
    AUTH_CACHE_MAX_SIZE: 100
  };
});

vi.mock('../../src/utils/crypto.js', () => ({
  JWT_SECRET: 'test-secret',
  ENCRYPTION_KEY: 'test-key-32-bytes-length-12345678',
  encrypt: value => value,
  decrypt: value => value,
}));

vi.mock('../../src/utils/helpers.js', async importOriginal => ({
  ...await importOriginal(),
  isSafeUrl: () => true
}));

import db, { initDb } from '../../src/database/db.js';
import { initEpgDb } from '../../src/database/epgDb.js';
import { deleteUserCategory } from '../../src/controllers/channelController.js';
import { bulkUpdateProviderUrls, deleteProvider } from '../../src/controllers/providerController.js';
import { getSeriesEpisode } from '../../src/controllers/streamControllerHelpers.js';
import { deleteUser } from '../../src/controllers/userController.js';

const response = () => ({ status: vi.fn().mockReturnThis(), json: vi.fn() });

describe('series episode aliases and provider changes', () => {
  beforeAll(() => { initDb(true); initEpgDb(); });

  beforeEach(() => {
    db.pragma('foreign_keys = OFF');
    for (const table of [
      'series_episode_aliases', 'provider_series_episodes', 'provider_series_state',
      'user_channels', 'category_mappings', 'epg_channel_mappings', 'stream_stats',
      'provider_channels', 'sync_configs', 'sync_logs', 'provider_icon_cache',
      'providers', 'user_categories', 'temporary_tokens', 'shared_links',
      'user_backups', 'security_logs', 'users'
    ]) {
      db.prepare(`DELETE FROM ${table}`).run();
    }
    db.pragma('foreign_keys = ON');
  });

  afterAll(() => {
    db.close();
    fs.rmSync(TEST_DB_DIR, { recursive: true, force: true });
  });

  const createFixture = (url = 'http://panel.test') => {
    const userId = db.prepare("INSERT INTO users (username, password) VALUES (?, 'password')").run(url).lastInsertRowid;
    const providerId = db.prepare(`
      INSERT INTO providers (name, url, username, password, user_id)
      VALUES ('Provider', ?, 'provider-user', 'provider-pass', ?)
    `).run(url, userId).lastInsertRowid;
    const providerChannelId = db.prepare(`
      INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type)
      VALUES (?, 55, 'Series', 'series')
    `).run(providerId).lastInsertRowid;
    const categoryId = db.prepare("INSERT INTO user_categories (user_id, name, type) VALUES (?, 'Series', 'series')")
      .run(userId).lastInsertRowid;
    const userChannelId = db.prepare(`
      INSERT INTO user_channels (user_category_id, provider_channel_id)
      VALUES (?, ?)
    `).run(categoryId, providerChannelId).lastInsertRowid;
    const aliasId = db.prepare(`
      INSERT INTO series_episode_aliases
        (user_channel_id, source_key, series_remote_id, remote_episode_id)
      VALUES (?, 'http://panel.test:80', 55, 77)
    `).run(userChannelId).lastInsertRowid;
    return { userId, providerId, categoryId, userChannelId, aliasId };
  };

  const aliasCount = () => db.prepare('SELECT COUNT(*) AS count FROM series_episode_aliases').get().count;

  const oldKey = 'http://panel.test:80';
  const newKey = 'https://new.test:443/panel';
  const move = async (from = 'http://panel.test/', to = 'https://NEW.test/panel/') => {
    const res = response();
    await bulkUpdateProviderUrls({
      user: { is_admin: true, username: 'admin' }, ip: '127.0.0.1',
      body: { from_url: from, to_url: to }
    }, res);
    return res;
  };
  const seedCache = () => {
    db.prepare(`INSERT INTO provider_series_episodes
      (source_key, series_remote_id, remote_episode_id, title) VALUES (?, 55, 77, 'Original')`).run(oldKey);
    db.prepare("INSERT INTO provider_series_state VALUES (?, 55, 'v1', 1234)").run(oldKey);
  };

  it('keeps published episode IDs and sync state after a confirmed provider move', async () => {
    const { userId, aliasId } = createFixture();
    seedCache();
    const res = await move();
    expect(res.json).toHaveBeenCalledWith({ success: true, updated: 1 });
    expect(getSeriesEpisode(aliasId, userId)).toMatchObject({
      episode_source_key: newKey, url: 'https://NEW.test/panel', title: 'Original'
    });
    expect(db.prepare('SELECT source_key FROM provider_series_episodes').all()).toEqual([{ source_key: newKey }]);
    expect(db.prepare('SELECT * FROM provider_series_state').all()).toEqual([
      { source_key: newKey, series_remote_id: 55, last_modified: 'v1', synced_at: 1234 }
    ]);
  });

  it('retains the original cache and aliases for unmatched accounts on the same panel', async () => {
    const moved = createFixture();
    const sibling = createFixture('http://PANEL.test:80/');
    seedCache();
    db.prepare(`INSERT INTO provider_series_episodes
      (source_key, series_remote_id, remote_episode_id) VALUES (?, 55, 78)`).run(oldKey);
    db.prepare("INSERT INTO provider_series_state VALUES (?, 99, 'other', 5678)").run(oldKey);
    const res = await move();
    expect(res.json).toHaveBeenCalledWith({ success: true, updated: 1 });
    expect(getSeriesEpisode(moved.aliasId, moved.userId)?.episode_source_key).toBe(newKey);
    expect(getSeriesEpisode(sibling.aliasId, sibling.userId)?.episode_source_key).toBe(oldKey);
    expect(getSeriesEpisode(moved.aliasId, sibling.userId)).toBeNull();
    const episodes = db.prepare('SELECT remote_episode_id FROM provider_series_episodes WHERE source_key = ? ORDER BY 1').pluck();
    expect(episodes.all(oldKey)).toEqual([77, 78]);
    expect(episodes.all(newKey)).toEqual([77, 78]);
    const states = db.prepare('SELECT series_remote_id FROM provider_series_state WHERE source_key = ? ORDER BY 1').pluck();
    expect(states.all(oldKey)).toEqual([55, 99]);
    expect(states.all(newKey)).toEqual([55]);
  });

  it('respects a published destination alias if an assignment returns to a previous URL', async () => {
    const { userId, userChannelId } = createFixture();
    seedCache();
    const alias = db.prepare(`INSERT INTO series_episode_aliases
      (user_channel_id, source_key, series_remote_id, remote_episode_id) VALUES (?, ?, 55, 77)`)
      .run(userChannelId, newKey).lastInsertRowid;
    expect((await move()).json).toHaveBeenCalledWith({ success: true, updated: 1 });
    expect(getSeriesEpisode(alias, userId)?.episode_source_key).toBe(newKey);
  });

  it.each(['episodes', 'empty state'])('preserves destination %s without mixing series snapshots', async kind => {
    createFixture();
    seedCache();
    if (kind === 'episodes') {
      db.prepare(`INSERT INTO provider_series_episodes
        (source_key, series_remote_id, remote_episode_id, title) VALUES (?, 55, 88, 'Destination')`).run(newKey);
    } else {
      db.prepare("INSERT INTO provider_series_state VALUES (?, 55, 'v2', 5678)").run(newKey);
    }
    const res = await move();
    expect(res.json).toHaveBeenCalledWith({ success: true, updated: 1 });
    expect(db.prepare('SELECT title FROM provider_series_episodes').pluck().all())
      .toEqual(kind === 'episodes' ? ['Destination'] : []);
    expect(db.prepare('SELECT last_modified FROM provider_series_state').pluck().all())
      .toEqual(kind === 'episodes' ? [] : ['v2']);
  });

  it('leaves the cache alone for unmatched and equivalent provider URLs', async () => {
    const { userId, aliasId } = createFixture();
    seedCache();
    expect((await move('http://PANEL.test')).json).toHaveBeenCalledWith({ success: true, updated: 0 });
    expect((await move(undefined, 'http://panel.test:80')).json).toHaveBeenCalledWith({ success: true, updated: 1 });
    expect(getSeriesEpisode(aliasId, userId)?.episode_source_key).toBe(oldKey);
    expect(db.prepare('SELECT source_key FROM provider_series_state').pluck().all()).toEqual([oldKey]);
  });

  it('rolls back the provider move and both snapshots when alias migration fails', async () => {
    const { userId, aliasId } = createFixture();
    seedCache();
    db.exec(`CREATE TRIGGER reject_move BEFORE UPDATE ON series_episode_aliases
      BEGIN SELECT RAISE(ABORT, 'test'); END`);
    try {
      expect((await move()).status).toHaveBeenCalledWith(500);
      expect(getSeriesEpisode(aliasId, userId)?.episode_source_key).toBe(oldKey);
      expect(db.prepare('SELECT source_key FROM provider_series_state').pluck().all()).toEqual([oldKey]);
    } finally {
      db.exec('DROP TRIGGER reject_move');
    }
  });

  it('removes aliases when an assignment is permanently deleted', () => {
    const fixture = createFixture();

    db.prepare('DELETE FROM user_channels WHERE id = ?').run(fixture.userChannelId);

    expect(aliasCount()).toBe(0);
  });

  it('removes aliases for every assignment deleted with a category', () => {
    const fixture = createFixture();

    deleteUserCategory({
      params: { id: String(fixture.categoryId) },
      user: { id: 1, is_admin: true, username: 'admin' },
      ip: '127.0.0.1'
    }, response());

    expect(aliasCount()).toBe(0);
  });

  it('removes aliases for assignments deleted with a provider', () => {
    const fixture = createFixture();

    deleteProvider({ user: { is_admin: true }, params: { id: String(fixture.providerId) } }, response());

    expect(aliasCount()).toBe(0);
  });

  it('removes all aliases for a deleted user', async () => {
    const fixture = createFixture();

    await deleteUser({ user: { is_admin: true }, params: { id: String(fixture.userId) } }, response());

    expect(aliasCount()).toBe(0);
  });
});
