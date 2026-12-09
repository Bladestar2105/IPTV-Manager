import { createHmac } from 'node:crypto';
import { ENCRYPTION_KEY } from './crypto.js';

export const isPublicEpgAlias = value => typeof value === 'string' && /^mgr-epg-[a-f0-9]{64}$/.test(value);

// A guide ID is a join key across playlists and schedules. A random proxy
// grant would break that join. Reserve the alias format to prevent collisions
// with provider-supplied IDs, and keep the raw ID for storage and grants.
export function publicEpgId(value) {
  if (typeof value !== 'string' || (!value.includes('//') && !isPublicEpgAlias(value))) return value;
  return 'mgr-epg-' + createHmac('sha256', ENCRYPTION_KEY).update('public-epg-id\0').update(value).digest('hex');
}
