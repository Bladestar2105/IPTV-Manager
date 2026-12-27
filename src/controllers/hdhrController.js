import { sanitizeClientMetadataText } from '../utils/clientResourcePolicy.js';
import db from '../database/db.js';
import { getXtreamUser } from '../services/authService.js';
import { getBaseUrl } from '../utils/helpers.js';
import { normalizeContainerExtension } from '../utils/containerExtension.js';

// Only the path token may select a device account, including on the shared stream handlers.
export async function authorize(req, res, next) {
  const { token } = req.params;
  const deny = (status, error) => req.path.endsWith('.json')
    ? res.status(status).json({ error })
    : res.status(status).send(error);
  if (req.query.username != null || req.query.password != null ||
      (req.query.token != null && req.query.token !== token)) return deny(401, 'Unauthorized');
  const user = await getXtreamUser(req);
  if (!user || user.hdhr_token !== token) return deny(401, 'Unauthorized');
  if (user.is_share_guest || !user.hdhr_enabled) return deny(403, 'Access denied');
  req.hdhrUser = user;
  next();
}

export const discover = async (req, res) => {
  try {
    const user = req.hdhrUser;
    const deviceID = `1234${user.id.toString(16).padStart(4, '0')}`; // Simple unique ID
    // BaseURL uses the token, shielding the username/password
    const baseURL = `${getBaseUrl(req)}/hdhr/${user.hdhr_token}`;

    res.json({
      FriendlyName: `IPTV Manager (${user.username})`,
      ModelNumber: 'HDHR4-2US',
      FirmwareName: 'hdhomerun4_atsc',
      // libhdhomerun stores one byte. Keep the existing default for unlimited accounts.
      TunerCount: Number.isSafeInteger(user.max_connections) && user.max_connections > 0
        ? Math.min(user.max_connections, 255) : 3,
      DeviceID: deviceID,
      DeviceAuth: 'test',
      BaseURL: baseURL,
      LineupURL: `${baseURL}/lineup.json`
    });
  } catch (e) {
    console.error('HDHR discover error:', e);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

export const lineupStatus = async (req, res) => {
  try {
    res.json({
      ScanInProgress: 0,
      ScanPossible: 0,
      Source: "Cable",
      SourceList: ["Cable"]
    });
  } catch (e) {
    console.error('HDHR lineupStatus error:', e);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

export const lineup = async (req, res) => {
  try {
    const user = req.hdhrUser;
    const channels = db.prepare(`
      SELECT
        uc.id as user_channel_id,
        COALESCE(NULLIF(uc.custom_name, ''), pc.name) as name
      FROM authorized_user_channels uc
      JOIN provider_channels pc ON pc.id = uc.provider_channel_id
      JOIN user_categories cat ON cat.id = uc.user_category_id
      WHERE cat.user_id = ? AND pc.stream_type = 'live' AND uc.is_hidden = 0
      ORDER BY cat.sort_order, cat.id, uc.sort_order, uc.id
    `).all(user.id);

    const host = getBaseUrl(req);
    const result = [];

    channels.forEach((ch, index) => {
      const streamUrl = `${host}/hdhr/${user.hdhr_token}/stream/${ch.user_channel_id}.ts`;

      result.push({
        GuideNumber: String(index + 1),
        GuideName: sanitizeClientMetadataText(ch.name),
        URL: streamUrl
      });
    });

    res.json(result);
  } catch (e) {
    console.error('HDHR lineup error:', e);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

export const auto = async (req, res) => {
  try {
    const user = req.hdhrUser;
    const channelId = req.params.channelId;
    if (!channelId) return res.status(400).send('Bad Request');

    // Verify channel belongs to user
    const channel = db.prepare(`
      SELECT uc.id as user_channel_id, pc.stream_type, pc.mime_type
      FROM authorized_user_channels uc
      JOIN provider_channels pc ON pc.id = uc.provider_channel_id
      JOIN user_categories cat ON cat.id = uc.user_category_id
      WHERE uc.id = ? AND cat.user_id = ? AND uc.is_hidden = 0
    `).get(channelId, user.id);

    if (!channel) return res.status(404).send('Channel not found');

    let ext = 'ts';
    let typePath = 'stream'; // maps to proxyLive

    if (channel.stream_type === 'movie') {
        typePath = 'movie'; // maps to proxyMovie
        ext = normalizeContainerExtension(channel.mime_type);
    }

    const host = getBaseUrl(req);
    // Redirect to the tokenized stream URL which is handled by streamController via mapped routes
    const streamUrl = `${host}/hdhr/${user.hdhr_token}/${typePath}/${channel.user_channel_id}.${ext}`;

    res.redirect(streamUrl);

  } catch (e) {
    console.error('HDHR auto error:', e);
    res.status(500).send('Internal Server Error');
  }
};

export const deviceXml = async (req, res) => {
  try {
    const user = req.hdhrUser;
    const deviceID = `1234${user.id.toString(16).padStart(4, '0')}`;
    const baseURL = `${getBaseUrl(req)}/hdhr/${user.hdhr_token}`;
    const friendlyName = `IPTV Manager (${user.username})`;

    const escapeXml = (unsafe) => {
        return unsafe.replace(/[<>&'"]/g, function (c) {
            switch (c) {
                case '<': return '&lt;';
                case '>': return '&gt;';
                case '&': return '&amp;';
                case '\'': return '&apos;';
                case '"': return '&quot;';
            }
        });
    };

    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<root xmlns="urn:schemas-upnp-org:device-1-0">
  <specVersion>
    <major>1</major>
    <minor>0</minor>
  </specVersion>
  <URLBase>${baseURL}</URLBase>
  <device>
    <deviceType>urn:schemas-upnp-org:device:MediaServer:1</deviceType>
    <friendlyName>${escapeXml(friendlyName)}</friendlyName>
    <manufacturer>Silicondust</manufacturer>
    <modelName>HDHR4-2US</modelName>
    <modelNumber>HDHR4-2US</modelNumber>
    <serialNumber>${deviceID}</serialNumber>
    <UDN>uuid:${deviceID}</UDN>
  </device>
</root>`;

    res.set('Content-Type', 'application/xml');
    res.send(xml);
  } catch (e) {
    console.error('HDHR deviceXml error:', e);
    res.status(500).send('Internal Server Error');
  }
};
