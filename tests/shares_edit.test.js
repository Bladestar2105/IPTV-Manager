import { describe, it, expect, vi, beforeEach } from 'vitest';

import { createShare, updateShare, deleteShare } from '../src/controllers/shareController.js';

const { clearChannelsCache } = vi.hoisted(() => ({ clearChannelsCache: vi.fn() }));
vi.mock('../src/services/cacheService.js', () => ({ clearChannelsCache }));
const mockRun = vi.fn();
const mockGet = vi.fn();
const mockAll = vi.fn();
const mockPrepare = vi.fn(() => ({
    run: mockRun,
    get: mockGet,
    all: mockAll
}));

vi.mock('../src/database/db.js', () => ({
    default: {
        prepare: (...args) => mockPrepare(...args)
    }
}));

describe('Share Controller', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockGet.mockReturnValue({ user_id: 1 });
    });

    it.each([
        ['invalid', null],
        [null, '2027-02-29T12:00:00Z'],
        ['2027-05-01', '2027-04-30'],
        [false, null],
        [null, ['2030-01-01']],
        [null, '1970-01-01T00:00:00Z']
    ])('rejects invalid share bounds %j to %j before writing', (start_time, end_time) => {
        const req = {
            params: { token: 'test-token' },
            body: { channels: [1], name: 'Test', start_time, end_time },
            user: { id: 1 },
            protocol: 'https', get: () => 'example.test', app: { get: () => false }
        };
        mockGet.mockReturnValue(undefined);
        for (const handler of [createShare, updateShare]) {
            const res = { json: vi.fn(), status: vi.fn().mockReturnThis() };
            handler(req, res);
            expect(mockRun).not.toHaveBeenCalled();
            expect(res.status).toHaveBeenCalledWith(400);
        }
        expect(clearChannelsCache).not.toHaveBeenCalled();
    });

    it.each([
        ['', null, null, null],
        ['2024-02-29T01:00:00+01:00', 1709164800000, 1709164800, 1709164800]
    ])('accepts optional and inclusive share bounds %j to %j', (start_time, end_time, start, end) => {
        mockRun.mockReturnValue({ changes: 1 });
        const res = { json: vi.fn(), status: vi.fn().mockReturnThis() };
        updateShare({
            params: { token: 'test-token' },
            body: { channels: [1], name: 'Test', start_time, end_time },
            user: { id: 1 }
        }, res);
        expect(mockRun).toHaveBeenCalledWith('[1]', 'Test', start, end, 'test-token', 1);
    });

    it('should update share successfully', () => {
        const req = {
            params: { token: 'test-token' },
            body: {
                name: 'Updated Name',
                channels: [1, 2, 3],
                start_time: '2023-01-01T00:00:00.000Z',
                end_time: '2023-01-02T00:00:00.000Z'
            },
            user: { id: 1, is_admin: false }
        };
        const res = {
            json: vi.fn(),
            status: vi.fn(() => res)
        };

        mockRun.mockReturnValue({ changes: 1 });

        updateShare(req, res);

        expect(mockPrepare).toHaveBeenCalledWith(expect.stringContaining('UPDATE shared_links'));
        expect(mockRun).toHaveBeenCalledWith(
            JSON.stringify([1, 2, 3]),
            'Updated Name',
            1672531200,
            1672617600,
            'test-token',
            1
        );
        expect(res.json).toHaveBeenCalledWith({ success: true, token: 'test-token' });
    });

    it('should return 404 if share not found', () => {
        const req = {
            params: { token: 'test-token' },
            body: { channels: [1] },
            user: { id: 1, is_admin: false }
        };
        const res = {
            json: vi.fn(),
            status: vi.fn(() => res)
        };

        mockRun.mockReturnValue({ changes: 0 });

        updateShare(req, res);

        expect(res.status).toHaveBeenCalledWith(404);
        expect(res.json).toHaveBeenCalledWith({ error: 'Share not found' });
    });
    it.each([updateShare, deleteShare])('invalidates the share owner when an administrator modifies a foreign share', handler => {
        mockGet.mockReturnValue({ user_id: 42 });
        mockRun.mockReturnValue({ changes: 1 });
        const res = { json: vi.fn(), status: vi.fn().mockReturnThis() };
        handler({ params: { token: 'foreign-share' }, body: { channels: [1] }, user: { id: 1, is_admin: true } }, res);
        expect(clearChannelsCache).toHaveBeenCalledWith(42);
    });

});
