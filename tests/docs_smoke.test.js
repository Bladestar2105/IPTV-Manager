import { describe, expect, it } from 'vitest';
import fs from 'fs';
import path from 'path';

const root = process.cwd();

function readRepoFile(relativePath) {
  return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

describe('documentation smoke checks', () => {
  it('keeps the Portainer example in sync with Compose except for the absolute host data path', () => {
    const example = readRepoFile('README.md').match(/#### Portainer[^\n]*[\s\S]*?```yaml\n([\s\S]*?)\n```/);
    const compose = readRepoFile('docker-compose.yml').split('\n')
      .filter(line => line.trim() && !line.trimStart().startsWith('#')).join('\n');
    expect(example?.[1]).toBe(compose.replace('./data:/data', '/opt/iptv-manager/data:/data'));
  });

  it('labels both AI connection options as experimental in the user documentation', () => {
    for (const file of ['README.md', 'docs/AI_INTEGRATION.md', 'docs/CONFIGURATION.md', 'docs/API_REFERENCE.md']) {
      const text = readRepoFile(file);
      expect(text, file).toMatch(/experimental[^\n]*AI|AI[^\n]*experimental/i);
      expect(text, file).toContain('ChatGPT');
    }
  });

  it('links the maintainer docs from the README', () => {
    const readme = readRepoFile('README.md');

    expect(readme).toContain('docs/DEVELOPMENT.md');
    expect(readme).toContain('docs/CONFIGURATION.md');
    expect(readme).toContain('docs/API_REFERENCE.md');
    expect(readme).toContain('docs/SHARE_COMPANION_INTEGRATION.md');
    expect(readme).toContain('docs/AI_INTEGRATION.md');
  });

  it('documents bootstrapping the latest updater before bare-metal updates', () => {
    const readme = readRepoFile('README.md');

    expect(readme).toContain('raw.githubusercontent.com/Bladestar2105/IPTV-Manager/main/scripts/update.sh');
    expect(readme).toContain('updater="$(mktemp)"');
    expect(readme).toContain('-o "$updater" && sudo bash "$updater"');
  });

  it('documents runtime environment variables used by the server', () => {
    const configuration = readRepoFile('docs/CONFIGURATION.md');

    [
      'PORT',
      'NODE_ENV',
      'DATA_DIR',
      'PLAYER_DEVICE_DAYS',
      'LIVE_COMPATIBILITY_MAX',
      'JWT_EXPIRES_IN',
      'BCRYPT_ROUNDS',
      'JWT_SECRET',
      'ENCRYPTION_KEY',
      'INITIAL_ADMIN_PASSWORD',
      'TRUST_PROXY',
      'IPTV_BIND_ADDRESS',
      'ALLOWED_ORIGINS',
      'API_RATE_LIMIT_MAX',
      'API_RATE_LIMIT_WINDOW_MS',
      'AUTH_RATE_LIMIT_MAX',
      'AUTH_RATE_LIMIT_WINDOW_MS',
      'CLIENT_LOG_RATE_LIMIT_MAX',
      'CLIENT_LOG_RATE_LIMIT_WINDOW_MS',
      'REDIS_URL',
      'STREAM_MAX_AGE_MS',
      'STREAM_INACTIVITY_TIMEOUT_MS',
      'CLUSTER_WORKERS',
      'IS_SCHEDULER',
      'EPISODE_SYNC_MAX_REQUESTS_PER_RUN',
      'EPISODE_SYNC_MIN_INTERVAL_MS',
      'EPISODE_SYNC_MAX_CONSECUTIVE_FAILURES',
      'EPISODE_SYNC_GIVE_UP_COOLDOWN_SECONDS',
      'MAXMIND_LICENSE_KEY',
    ].forEach((envVar) => {
      expect(configuration).toContain(`\`${envVar}\``);
    });
  });

  it('documents the current public and admin route inventory', () => {
    const apiReference = readRepoFile('docs/API_REFERENCE.md');

    [
      'POST /api/login',
      'GET /api/verify-token',
      'POST /api/auth/otp/generate',
      'POST /api/auth/otp/verify',
      'POST /api/auth/otp/disable',
      'POST /api/player/token',
      'POST /api/player/login',
      'GET /api/player/session',
      'POST /api/player/logout',
      'POST /api/player/pair',
      'POST /api/player/poll',
      'POST /api/player/cancel',
      'POST /api/player/verify',
      'POST /api/player/approve',
      'GET /api/player/devices',
      'POST /api/player/revoke',
      'POST /api/player/compatibility',
      'GET /player/compatibility/:id/:file',
      'POST /player/compatibility/:id/stop',
      'GET /api/users',
      'POST /api/users',
      'PUT /api/users/:id',
      'DELETE /api/users/:id',
      'GET /api/users/:userId/stalker-devices',
      'POST /api/users/:userId/stalker-devices',
      'PUT /api/users/:userId/stalker-devices/:deviceId',
      'DELETE /api/users/:userId/stalker-devices/:deviceId',
      'GET /api/providers',
      'POST /api/providers/bulk-url',
      'POST /api/providers/:id/sync',
      'GET /api/providers/:id/channels',
      'POST /api/providers/:providerId/import-category',
      'GET /api/users/:userId/categories',
      'POST /api/user-categories/bulk-delete',
      'PUT /api/user-categories/:id/adult',
      'GET /api/category-mappings/:providerId/:userId',
      'GET /api/epg/now',
      'GET /api/epg/schedule',
      'POST /api/epg-sources/update-all',
      'GET /api/epg-sources/available',
      'POST /api/mapping/auto',
      'GET /api/mapping/jobs/:id',
      'GET /api/users/:userId/backups',
      'POST /api/users/:userId/backups/:id/restore',
      'GET /api/settings',
      'POST /api/export',
      'POST /api/import',
      'GET /api/sync-configs/:providerId/:userId',
      'GET /api/statistics',
      'POST /api/statistics/streams/:streamId/terminate',
      'POST /api/geoip/update',
      'POST /api/shares',
      'GET /share/:slug',
      'GET /api/proxy/image?url=<url>&provider_id=<id>',
      'DELETE /api/proxy/picons',
      'GET /cpp',
      'GET /player_api.php',
      'GET /get.php',
      'GET /xmltv.php',
      'GET /api/player/playlist',
      'GET /api/player/channels.json',
      'GET /live/:username/:password/:stream_id.ts',
      'GET /live/:username/:password/:stream_id.m3u8',
      'GET /live/:username/:password/:stream_id.mp4',
      'GET /live/:username/:password/:stream_id.mp3',
      'GET /live/:username/:password/:stream_id.aac',
      'GET /live/segment/:username/:password/seg.ts',
      'GET /movie/:username/:password/:stream_id.:ext',
      'GET /series/:username/:password/:episode_id.:ext',
      'GET /timeshift/:username/:password/:duration/:start/:stream_id.ts',
      'GET /live/token/auth/:stream_id.ts',
      'GET /live/token/auth/:stream_id.mp3',
      'GET /live/token/auth/:stream_id.aac',
      'GET /movie/token/auth/:stream_id.:ext',
      'GET /series/token/auth/:episode_id.:ext',
      'GET /hdhr/:token/discover.json',
      'GET /hdhr/:token/lineup.json',
      'GET /hdhr/:token/auto/v:channelId',
      'GET /hdhr/:token/movie/:stream_id.:ext',
      'GET|POST /portal.php',
      'GET|POST /server/load.php',
    ].forEach((endpoint) => {
      expect(apiReference).toContain(`\`${endpoint}\``);
    });
  });

  it('documents every optional AI route and its operational boundaries', () => {
    const routes=readRepoFile('src/routes/ai.js');
    const reference=readRepoFile('docs/API_REFERENCE.md');
    for(const [,endpoint] of routes.matchAll(/router\.(?:get|post|put|delete)\('([^']+)'/g)) {
      expect(reference).toContain(`/api/ai${endpoint}`);
    }
    const guide=readRepoFile('docs/AI_INTEGRATION.md');
    for(const boundary of ['disabled','secret.key','ENCRYPTION_KEY','512 KiB','30 days','synthetic']) expect(guide).toContain(boundary);
  });
});
