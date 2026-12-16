// The same account can be reached through multiple bases. Keep the original URL
// for direct playlist requests, which may depend on the exact path or query.
export function providerAddresses({ url, backup_urls: backups }) {
  if (typeof backups === 'string') {
    try { backups = JSON.parse(backups); }
    catch { backups = backups.split('\n'); }
  }

  const addresses = new Map();
  for (const raw of [url, ...(Array.isArray(backups) ? backups : [])]) {
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!/^https?:\/\//i.test(value) || !URL.canParse(value)) continue;
    // Appending /player_api.php here would put the credentials in the
    // playlist query or fragment instead of making an API request.
    const baseUrl = /[?#]/.test(value) ? null : value.replace(/\/+$/, '');
    const key = new URL(baseUrl || value).href;
    if (!addresses.has(key)) addresses.set(key, { url: value, baseUrl });
  }
  return [...addresses.values()];
}

export function providerBaseUrls(provider) {
  return providerAddresses(provider).map(address => address.baseUrl).filter(Boolean);
}
