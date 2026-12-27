import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import dgram from 'dgram';
import os from 'os';
import db from '../../src/database/db.js';
import { startSSDP } from '../../src/services/ssdpService.js';

vi.mock('../../src/config/constants.js', () => ({ PORT: 3000 }));
vi.mock('../../src/database/db.js', async () => {
    const { default: Database } = await import('better-sqlite3');
    const database = new Database(':memory:');
    database.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, hdhr_token TEXT, expiry_date INTEGER, hdhr_enabled INTEGER, is_active INTEGER)');
    return { default: database };
});
vi.mock('dgram');
vi.mock('os');

const ip = '192.168.1.100';
const token = 'a'.repeat(32);
const other = 'b'.repeat(32);
let socket;

function search(address = '192.168.1.50', st = 'ssdp:all', man = 'ssdp:discover') {
    socket.emit('message', Buffer.from([
        'M-SEARCH * HTTP/1.1', 'HOST: 239.255.255.250:1900',
        `MAN: "${man}"`, 'MX: 1', `ST: ${st}`, '', ''
    ].join('\r\n')), { address, port: 12345 });
}

describe('SSDP Service', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.stubEnv('HDHR_SSDP_USER_ID', '2');
        vi.stubEnv('HDHR_SSDP_INTERFACE', ip);
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
        socket = Object.assign(new EventEmitter(), {
            bind: vi.fn(() => socket.emit('listening')), addMembership: vi.fn(),
            setMulticastInterface: vi.fn(), setMulticastTTL: vi.fn(), send: vi.fn(), close: vi.fn()
        });
        dgram.createSocket.mockReturnValue(socket);
        os.networkInterfaces.mockReturnValue({
            vpn: [{ family: 'IPv4', internal: false, address: '10.0.0.1', cidr: '10.0.0.1/24' }],
            lan: [{ family: 'IPv4', internal: false, address: ip, cidr: ip + '/24' }],
            wan: [{ family: 'IPv4', internal: false, address: '203.0.113.1', cidr: '203.0.113.1/24' }]
        });
        db.exec('DELETE FROM users');
        db.prepare('INSERT INTO users VALUES (1, ?, NULL, 1, 1), (2, ?, NULL, 1, 1)').run(other, token);
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.clearAllMocks();
        vi.unstubAllEnvs();
        vi.useRealTimers();
    });

    it.each([
        [undefined, undefined], ['1', undefined], [undefined, ip], ['1,2', ip],
        ['0', ip], ['1e0', ip], ['1', '203.0.113.1'], ['1', '192.168.3.1']
    ])('does not open a socket without a single ID and trusted interface (%s, %s)', (id, address) => {
        vi.stubEnv('HDHR_SSDP_USER_ID', id);
        vi.stubEnv('HDHR_SSDP_INTERFACE', address);
        startSSDP();
        expect(dgram.createSocket).not.toHaveBeenCalled();
    });

    it('sends replies and periodic NOTIFY only for the selected account on its LAN', () => {
        startSSDP();
        expect(socket.bind).toHaveBeenCalledWith(1900, '0.0.0.0');
        expect(socket.setMulticastTTL).toHaveBeenCalledWith(1);
        expect(socket.setMulticastInterface).toHaveBeenCalledWith(ip);
        expect(socket.addMembership).toHaveBeenCalledExactlyOnceWith('239.255.255.250', ip);
        search();
        vi.advanceTimersByTime(60000);
        expect(socket.send).toHaveBeenCalledTimes(6);
        for (const [i, [payload, , , port, destination]] of socket.send.mock.calls.entries()) {
            expect(payload.toString()).toContain(i < 3 ? 'HTTP/1.1 200 OK' : 'NOTIFY * HTTP/1.1');
            expect(payload.toString()).toContain(`LOCATION: http://${ip}:3000/hdhr/${token}/device.xml`);
            expect(payload.toString()).not.toContain(other);
            expect([port, destination]).toEqual(i < 3 ? [12345, '192.168.1.50'] : [1900, '239.255.255.250']);
        }
    });

    it('ignores requests from other subnets, invalid discovery and unsupported targets', () => {
        startSSDP();
        search('10.0.0.2');
        search('192.168.2.7');
        search('203.0.113.20');
        search(undefined, 'ssdp:all', 'ssdp:invalid');
        search(undefined, 'unknown');
        expect(socket.send).not.toHaveBeenCalled();
        search(undefined, 'upnp:rootdevice');
        expect(socket.send).toHaveBeenCalledTimes(1);
        expect(socket.send.mock.calls[0][0].toString()).toContain('ST: upnp:rootdevice');
    });

    it.each(['hdhr_enabled=0', 'is_active=0', 'expiry_date=1', "hdhr_token='bad'", 'hdhr_token=NULL'])(
        'stops disclosing the token immediately after %s', change => {
            startSSDP();
            search();
            expect(socket.send).toHaveBeenCalledTimes(3);
            db.exec(`UPDATE users SET ${change} WHERE id=2`);
            search();
            vi.advanceTimersByTime(60000);
            expect(socket.send).toHaveBeenCalledTimes(3);
        });

    it('never sends stale data on a failed lookup', () => {
        startSSDP();
        db.exec('ALTER TABLE users RENAME TO offline');
        try {
            search();
            vi.advanceTimersByTime(60000);
            expect(socket.send).not.toHaveBeenCalled();
            expect(console.error).toHaveBeenCalledTimes(2);
        } finally {
            db.exec('ALTER TABLE offline RENAME TO users');
        }
    });

    it('closes on multicast setup failure without periodic announcements', () => {
        socket.setMulticastInterface.mockImplementation(() => { throw new Error('Unavailable'); });
        startSSDP();
        vi.advanceTimersByTime(60000);
        expect(socket.close).toHaveBeenCalled();
        expect(socket.send).not.toHaveBeenCalled();
    });

    it('logs failed replies and stops the timer after socket errors', () => {
        socket.send.mockImplementation((msg, offset, length, port, address, cb) => cb(new Error('Send failed')));
        startSSDP();
        search(undefined, 'upnp:rootdevice');
        expect(console.error).toHaveBeenCalledWith(expect.stringContaining('SSDP Response Error'), expect.any(Error));
        socket.emit('error', new Error('Socket failure'));
        expect(socket.close).toHaveBeenCalled();
        vi.advanceTimersByTime(60000);
        expect(socket.send).toHaveBeenCalledTimes(1);
    });
});
