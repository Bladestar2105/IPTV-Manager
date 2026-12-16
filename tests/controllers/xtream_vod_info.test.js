import { decryptClientGrant } from '../helpers/clientResourceGrant.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock dependencies
const { mockDb, mockFetch } = vi.hoisted(() => {
  return {
    mockDb: {
      prepare: vi.fn(),
    },
    mockFetch: vi.fn(),
  };
});

vi.mock('../../src/database/db.js', () => ({
  default: mockDb,
  openDbConnection: vi.fn(() => ({ prepare: mockDb.prepare, close: vi.fn() })),
}));

vi.mock('node-fetch', () => ({
  default: mockFetch,
}));

vi.mock('../../src/services/authService.js', () => ({
  getXtreamUser: vi.fn(),
}));

vi.mock('../../src/services/epgService.js', () => ({
  getEpgPrograms: vi.fn(),
  getEpgProgramsForChannels: vi.fn(),
  getEpgXmlForChannels: vi.fn(),
}));

vi.mock('../../src/config/constants.js', () => ({
  PORT: 3000,
  DATA_DIR: '/tmp',
  EPG_DB_PATH: '/tmp/epg.db',
}));

vi.mock('../../src/utils/crypto.js', async importOriginal => ({
  ...(await importOriginal()),
  decrypt: vi.fn((val) => val), // Simple pass-through for test
}));

// Import the controller after mocking
import { playerApi } from '../../src/controllers/xtreamController.js';
import { getXtreamUser } from '../../src/services/authService.js';

describe('xtreamController - get_vod_info', () => {
  let req, res;

  beforeEach(() => {
    vi.clearAllMocks();
    req = {
      query: {},
      params: {},
      hostname: 'localhost',
      secure: false,
      protocol: 'http',
      get: vi.fn(() => 'localhost'),
      app: { get: vi.fn(() => false) },
    };
    res = {
      json: vi.fn(),
      status: vi.fn().mockReturnThis(),
    };
  });

  it('should return empty object if vod_id is missing', async () => {
    req.query = {
      action: 'get_vod_info',
    };
    getXtreamUser.mockResolvedValue({ id: 1, is_share_guest: false });

    await playerApi(req, res);

    expect(res.json).toHaveBeenCalledWith({});
  });

  it.each(['primary', 'backup'])('returns movie info from the %s panel and updates stream_id correctly', async source => {
    const user = { id: 1, is_share_guest: false };
    const vodId = 100;
    const remoteVodId = 555;
    const providerUrl = 'http://provider.com';

    req.query = {
      action: 'get_vod_info',
      vod_id: String(vodId),
    };

    getXtreamUser.mockResolvedValue(user);

    const channelData = {
      user_channel_id: vodId,
      remote_stream_id: remoteVodId,
      url: source === 'primary' ? providerUrl : 'https://playlist.test/list?token=private',
      backup_urls: source === 'backup' ? JSON.stringify([providerUrl]) : null,
      username: 'user',
      password: 'enc_password',
      provider_id: 10,
    };

    const mockGet = vi.fn().mockReturnValue(channelData);
    mockDb.prepare.mockReturnValue({ get: mockGet });

    const upstreamResponse = {
      info: { title: 'Test Movie', subtitle: 'captions/en.vtt', movie_image: 'https://provider.test/poster.jpg', website: 'https://provider.test/page', youtube_trailer: 'https://www.youtube.com/watch?v=public-trailer', drm: { license_key: '../license|Authorization=Bearer%20secret-token|R{SSM}|JBlicense' } },
      movie_data: {
        direct_source: 'https://provider.test/private-stream',
        stream_id: remoteVodId, // Should be replaced
        container_extension: 'mp4',
      },
    };

    mockFetch.mockResolvedValue({
      ok: true,
      url: 'https://cdn.example/details/movie.json',
      json: async () => upstreamResponse,
    });

    await playerApi(req, res);

    expect(mockDb.prepare).toHaveBeenCalled();
    // Verify DB query args
    expect(mockGet).toHaveBeenCalledWith(vodId, user.id);

    // Verify Fetch call
    const expectedFetchUrl = `${providerUrl}/player_api.php?username=${channelData.username}&password=${channelData.password}&action=get_vod_info&vod_id=${remoteVodId}`;
    expect(mockFetch).toHaveBeenCalledWith(expectedFetchUrl, expect.any(Object));

    const payload = res.json.mock.calls[0][0];
    expect(payload.movie_data.stream_id).toBe(vodId);
    expect(payload.movie_data.direct_source).toBe('');
    expect(payload.movie_data.container_extension).toBe('mp4');
    expect(payload.info.title).toBe('Test Movie');
    expect(await decryptClientGrant(payload.info.subtitle)).toMatchObject({ channelId: vodId, url: 'https://cdn.example/details/captions/en.vtt' });
    expect(await decryptClientGrant(payload.info.website)).toMatchObject({ channelId: vodId, kind: 'resource' });
    expect(await decryptClientGrant(payload.info.drm.license_key)).toMatchObject({ channelId: vodId, providerId: 10, kind: 'license', url: 'https://cdn.example/license', headers: { Authorization: 'Bearer secret-token' } });
    expect(payload.info.drm.license_key).toContain('||R{SSM}|JBlicense');
    expect(payload.info.youtube_trailer).toBe('https://www.youtube.com/watch?v=public-trailer');
    expect(JSON.stringify(payload)).not.toContain('secret-token');
    expect(JSON.stringify(payload)).not.toContain('https://provider.test');

  });

  it('should return empty object if channel not found', async () => {
    req.query = {
      action: 'get_vod_info',
      vod_id: '999',
    };
    getXtreamUser.mockResolvedValue({ id: 1 });

    mockDb.prepare.mockReturnValue({ get: vi.fn().mockReturnValue(undefined) });

    await playerApi(req, res);

    expect(res.json).toHaveBeenCalledWith({});
  });

  it('should return empty object if upstream fails', async () => {
    req.query = {
      action: 'get_vod_info',
      vod_id: '100',
    };
    getXtreamUser.mockResolvedValue({ id: 1 });

    const channelData = {
      user_channel_id: 100,
      remote_stream_id: 555,
      url: 'http://provider.com',
      username: 'user',
      password: 'enc_password',
    };
    mockDb.prepare.mockReturnValue({ get: vi.fn().mockReturnValue(channelData) });

    mockFetch.mockResolvedValue({ ok: false });

    await playerApi(req, res);

    expect(res.json).toHaveBeenCalledWith({});
  });
});
