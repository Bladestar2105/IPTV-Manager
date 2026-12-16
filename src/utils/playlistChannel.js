// Keep the URL hash used by existing playlists so their assignments retain the same IDs.
export function playlistStreamId(url) {
  let hash = 0;
  for (let i = 0; i < url.length; i++) hash = (31 * hash + url.charCodeAt(i)) | 0;
  return Math.abs(hash);
}

export function playlistMediaUrl(row) {
  if (typeof row.metadata !== 'string' || !row.metadata.includes('"original_url"')) return null;
  try {
    const { _catalog_source: source, original_url: url } = JSON.parse(row.metadata);
    if (typeof url !== 'string' || !url || source === 'xtream') return null;
    // Mirrored playlists keep the primary ID. Only legacy rows need the hash check.
    return source === 'm3u' || playlistStreamId(url) === Number(row.remote_stream_id) ? url : null;
  } catch {
    return null;
  }
}
