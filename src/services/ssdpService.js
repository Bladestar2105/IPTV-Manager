import dgram from 'dgram';
import os from 'os';
import db from '../database/db.js';
import { PORT } from '../config/constants.js';
import { BlockList } from 'node:net';
import { expiryEpoch } from '../utils/stalker.js';

const SSDP_ADDRESS = '239.255.255.250';
const SSDP_PORT = 1900;
const DEVICE_TYPE = 'urn:schemas-upnp-org:device:MediaServer:1';
const ROOT_DEVICE = 'upnp:rootdevice';
const SEARCH_TARGETS = [
    ROOT_DEVICE,
    'ssdp:all',
    DEVICE_TYPE
];

// Send unicast response to M-SEARCH
function sendResponse(socket, rinfo, user, localIp, st) {
    const deviceID = `1234${user.id.toString(16).padStart(4, '0')}`;
    const location = `http://${localIp}:${PORT}/hdhr/${user.hdhr_token}/device.xml`;
    const date = new Date().toUTCString();

    const targets = [];
    if (st === 'ssdp:all') {
        targets.push(ROOT_DEVICE);
        targets.push(`uuid:${deviceID}`);
        targets.push(DEVICE_TYPE);
    } else {
        targets.push(st);
    }

    targets.forEach(target => {
        let usn = `uuid:${deviceID}`;
        if (!target.startsWith('uuid:')) {
            usn += `::${target}`;
        }

        const response = [
            'HTTP/1.1 200 OK',
            'CACHE-CONTROL: max-age=1800',
            `DATE: ${date}`,
            'EXT:',
            `LOCATION: ${location}`,
            'SERVER: Node.js/14 UPnP/1.0 IPTV-Manager/1.0',
            `ST: ${target}`,
            `USN: ${usn}`,
            'BOOTID.UPNP.ORG: 1',
            'CONFIGID.UPNP.ORG: 1',
            '', ''
        ].join('\r\n');

        const message = Buffer.from(response);
        socket.send(message, 0, message.length, rinfo.port, rinfo.address, (err) => {
            if (err) console.error(`SSDP Response Error to ${rinfo.address}:`, err);
        });
    });
}

function sendNotify(socket, user, localIp) {
    const deviceID = `1234${user.id.toString(16).padStart(4, '0')}`;
    const location = `http://${localIp}:${PORT}/hdhr/${user.hdhr_token}/device.xml`;

    const notifications = [
        { nt: ROOT_DEVICE, usn: `uuid:${deviceID}::${ROOT_DEVICE}` },
        { nt: `uuid:${deviceID}`, usn: `uuid:${deviceID}` },
        { nt: DEVICE_TYPE, usn: `uuid:${deviceID}::${DEVICE_TYPE}` }
    ];

    notifications.forEach(({ nt, usn }) => {
        const notify = [
            'NOTIFY * HTTP/1.1',
            `HOST: ${SSDP_ADDRESS}:${SSDP_PORT}`,
            'CACHE-CONTROL: max-age=1800',
            `LOCATION: ${location}`,
            `NT: ${nt}`,
            'NTS: ssdp:alive',
            'SERVER: Node.js/14 UPnP/1.0 IPTV-Manager/1.0',
            `USN: ${usn}`,
            'BOOTID.UPNP.ORG: 1',
            'CONFIGID.UPNP.ORG: 1',
            '', ''
        ].join('\r\n');

        const message = Buffer.from(notify);
        socket.send(message, 0, message.length, SSDP_PORT, SSDP_ADDRESS, () => {
            // Suppress errors (often EHOSTUNREACH if no route)
        });
    });
}

export function startSSDP() {
    const id = process.env.HDHR_SSDP_USER_ID?.trim();
    const ip = process.env.HDHR_SSDP_INTERFACE?.trim();
    if (!id && !ip) return;

    try {
        const iface = Object.values(os.networkInterfaces()).flat().find(i =>
            i.family === 'IPv4' && !i.internal && i.address === ip);
        const prefix = Number(iface?.cidr?.split('/')[1]);
        const privateLan = new BlockList();
        privateLan.addSubnet('10.0.0.0', 8);
        privateLan.addSubnet('172.16.0.0', 12);
        privateLan.addSubnet('192.168.0.0', 16);
        if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)) ||
            !prefix || !privateLan.check(ip)) {
            console.warn('SSDP disabled. Set HDHR_SSDP_USER_ID and HDHR_SSDP_INTERFACE to one user ID and a local private IPv4 address.');
            return;
        }
        const subnet = new BlockList();
        subnet.addSubnet(ip, prefix);

        // LOCATION contains a bearer token. Recheck the account before every announcement.
        const lookup = db.prepare(`SELECT id, hdhr_token, expiry_date FROM users
            WHERE id = ? AND hdhr_enabled = 1 AND is_active = 1`);
        function selectedUser() {
            try {
                const user = lookup.get(Number(id));
                if (!user || !/^[a-f0-9]{32}$/i.test(user.hdhr_token)) return;
                const expires = expiryEpoch(user.expiry_date);
                if (!expires || expires > Date.now() / 1000) return user;
            } catch (e) {
                console.error('SSDP user lookup failed:', e.message);
            }
        }

        const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
        let timer;
        socket.on('error', err => {
            console.error('SSDP Socket Error:', err.message);
            clearInterval(timer);
            try { socket.close(); } catch {}
        });

        socket.on('listening', () => {
            try {
                socket.setMulticastTTL(1);
                socket.setMulticastInterface(ip);
                socket.addMembership(SSDP_ADDRESS, ip);
            } catch (e) {
                console.error('SSDP multicast setup failed:', e.message);
                socket.close();
                return;
            }
            console.log(`SSDP enabled for user ${id} on ${ip}. Devices on this network can access this account's lineup.`);
            timer = setInterval(() => {
                const user = selectedUser();
                if (user) sendNotify(socket, user, ip);
            }, 60000);
        });

        socket.on('message', (msg, rinfo) => {
            if (!privateLan.check(rinfo.address) || !subnet.check(rinfo.address)) return;
            const message = msg.toString();
            if (!message.startsWith('M-SEARCH * HTTP/1.1\r\n')) return;
            const headers = {};
            for (const line of message.split('\r\n')) {
                const colon = line.indexOf(':');
                if (colon > 0) headers[line.slice(0, colon).trim().toUpperCase()] = line.slice(colon + 1).trim();
            }
            if (headers.MAN !== '"ssdp:discover"' || !SEARCH_TARGETS.includes(headers.ST)) return;
            const user = selectedUser();
            if (user) sendResponse(socket, rinfo, user, ip, headers.ST);
        });
        socket.bind(SSDP_PORT, '0.0.0.0');
    } catch (e) {
        console.error('Failed to start SSDP service:', e.message);
    }
}
