import { clearChannelsCache } from '../services/cacheService.js';
import crypto from 'crypto';
import db from '../database/db.js';
import { getBaseUrl } from '../utils/helpers.js';

function generateSlug(name) {
    return name.toString().toLowerCase()
        .replace(/\s+/g, '-')           // Replace spaces with -
        .replace(/[^\w\-]+/g, '')       // Remove all non-word chars
        .replace(/\-\-+/g, '-')         // Replace multiple - with single -
        .replace(/^-+/, '')             // Trim - from start
        .replace(/-+$/, '');            // Trim - from end
}

function shareTime(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'string') {
    const date = /^(\d{4}-\d{2}-\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/i.exec(value);
    if (!date) return NaN;
    // Date normalizes impossible calendar dates such as February 30.
    const day = new Date(date[1]);
    if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== date[1]) return NaN;
  } else if (typeof value !== 'number') {
    return NaN;
  }
  return new Date(value).getTime();
}

function shareWindow(start, end) {
  const from = shareTime(start);
  const to = shareTime(end);
  // Playback treats epoch second zero as an absent bound.
  if ([from, to].some(ms => ms !== null && (!Number.isFinite(ms) || Math.floor(ms / 1000) === 0))) return null;
  if (from !== null && to !== null && from > to) return null;
  return {
    startTime: from === null ? null : Math.floor(from / 1000),
    endTime: to === null ? null : Math.floor(to / 1000)
  };
}

export const createShare = (req, res) => {
  try {
    const { channels, name, start_time, end_time } = req.body;
    let user_id = req.user.id;

    if (req.user.is_admin && req.body.user_id) {
        user_id = req.body.user_id;
    }

    if (!channels || !Array.isArray(channels) || channels.length === 0) {
      return res.status(400).json({ error: 'Channels array required' });
    }
    if (!name || !name.toString().trim()) {
      return res.status(400).json({ error: 'Name required' });
    }

    const bounds = shareWindow(start_time, end_time);
    if (!bounds) return res.status(400).json({ error: 'Invalid share time range' });
    const { startTime, endTime } = bounds;
    const normalizedName = name.toString().trim();
    const token = crypto.randomUUID();

    let baseSlug = generateSlug(normalizedName);
    if (!baseSlug) baseSlug = 'share';

    let slug;
    while (true) {
        slug = `${baseSlug}-${crypto.randomBytes(8).toString('hex')}`;
        const existing = db.prepare('SELECT token FROM shared_links WHERE slug = ?').get(slug);
        if (!existing) break;
    }

    db.prepare(`
      INSERT INTO shared_links (token, user_id, name, channels, start_time, end_time, slug)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(token, user_id, normalizedName, JSON.stringify(channels), startTime, endTime, slug);

    const baseUrl = getBaseUrl(req);
    const link = `${baseUrl}/player.html?token=${encodeURIComponent(token)}`;
    const shortLink = `${baseUrl}/share/${slug}`;

    clearChannelsCache(user_id);
    res.json({ success: true, token, link, short_link: shortLink, slug });
  } catch (e) {
    console.error('Create share error:', e);
    res.status(500).json({ error: e.message });
  }
};

export const updateShare = (req, res) => {
  try {
    const token = req.params.token;
    const { channels, name, start_time, end_time } = req.body;

    if (!channels || !Array.isArray(channels) || channels.length === 0) {
      return res.status(400).json({ error: 'Channels array required' });
    }

    const bounds = shareWindow(start_time, end_time);
    if (!bounds) return res.status(400).json({ error: 'Invalid share time range' });
    const { startTime, endTime } = bounds;

    // Note: We don't currently support updating the slug to avoid breaking existing links
    // If user wants a new slug, they can recreate the share.

    const share = db.prepare('SELECT user_id FROM shared_links WHERE token = ?').get(token);
    if (!share) return res.status(404).json({ error: 'Share not found' });
    let info;
    if (req.user.is_admin) {
        info = db.prepare('UPDATE shared_links SET channels = ?, name = ?, start_time = ?, end_time = ? WHERE token = ?')
                 .run(JSON.stringify(channels), name || 'Shared Link', startTime, endTime, token);
    } else {
        info = db.prepare('UPDATE shared_links SET channels = ?, name = ?, start_time = ?, end_time = ? WHERE token = ? AND user_id = ?')
                 .run(JSON.stringify(channels), name || 'Shared Link', startTime, endTime, token, req.user.id);
    }

    if (info.changes === 0) return res.status(404).json({ error: 'Share not found' });

    clearChannelsCache(share.user_id);
    res.json({ success: true, token });
  } catch (e) {
    console.error('Update share error:', e);
    res.status(500).json({ error: e.message });
  }
};

export const deleteShare = (req, res) => {
  try {
    const token = req.params.token;

    const share = db.prepare('SELECT user_id FROM shared_links WHERE token = ?').get(token);
    if (!share) return res.status(404).json({ error: 'Share not found' });
    let info;
    if (req.user.is_admin) {
        info = db.prepare('DELETE FROM shared_links WHERE token = ?').run(token);
    } else {
        info = db.prepare('DELETE FROM shared_links WHERE token = ? AND user_id = ?').run(token, req.user.id);
    }

    if (info.changes === 0) return res.status(404).json({ error: 'Share not found' });

    clearChannelsCache(share.user_id);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};

export const getShares = (req, res) => {
  try {
    let user_id = req.user.id;
    if (req.user.is_admin && req.query.user_id) {
        user_id = req.query.user_id;
    }

    const shares = db.prepare('SELECT * FROM shared_links WHERE user_id = ? ORDER BY created_at DESC').all(user_id);

    const baseUrl = getBaseUrl(req);
    const result = shares.map(s => {
        let count = 0;
        try { count = JSON.parse(s.channels).length; } catch {}
        return {
            ...s,
            link: `${baseUrl}/player.html?token=${encodeURIComponent(s.token)}`,
            short_link: s.slug ? `${baseUrl}/share/${s.slug}` : null,
            channel_count: count
        };
    });

    res.json(result);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};

export const handleShortLink = (req, res) => {
    try {
        const slug = req.params.slug;
        if (!slug) return res.status(404).send('Not Found');

        const share = db.prepare('SELECT token FROM shared_links WHERE slug = ?').get(slug);

        if (!share) {
            return res.status(404).send('Share link not found or expired');
        }

        const baseUrl = getBaseUrl(req);
        res.redirect(`${baseUrl}/player.html?token=${encodeURIComponent(share.token)}`);
    } catch (e) {
        console.error('Short link error:', e);
        res.status(500).send('Internal Server Error');
    }
};
