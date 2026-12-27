import { expect, test, vi } from 'vitest';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../../public/app.js', import.meta.url), 'utf8');
function functions(...names) {
  return names.map(name => source.match(new RegExp(`(?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`))?.[0] || '').join('\n');
}
function element() {
  const classes = new Set();
  return { value: 'previous secret', innerHTML: 'previous private rows', textContent: '', checked: false,
    style: {}, dataset: {}, classList: { add: (...names) => names.forEach(name => classes.add(name)), remove: (...names) => names.forEach(name => classes.delete(name)), contains: name => classes.has(name), toggle(name, force) { if (force) classes.add(name); else classes.delete(name); } },
    setAttribute() {}, removeAttribute() {}, reset() {}, querySelectorAll: () => [], children: [], appendChild(child) { this.children.push(child); },
    querySelector(selector) { if (selector === 'span') return { prepend: image => { this.image = image; } }; } };
}
function browser(fetch = vi.fn()) {
  const elements = new Map();
  const get = id => { if (!elements.has(id)) elements.set(id, element()); return elements.get(id); };
  const passwords = [element(), element()];
  const context = vm.createContext({
    fetch, sessionGeneration: 1, currentUser: { id: 1, is_admin: true }, getToken: () => 'token', isTokenExpired: () => false,
    document: { getElementById: get, createElement: () => element(), querySelector: () => null, querySelectorAll: selector => selector.includes('input') ? passwords : [] },
    window: { location: { href: 'http://manager.test/', origin: 'http://manager.test' } }, URL, bootstrap: { Modal: { getInstance: () => null } },
    stopMaintenancePolling() {}, updateChannelProviderSelect() {}, setEpgMappingJobProgress() {},
    setInterval, clearInterval, clearTimeout, t: key => key, console: { error() {} }, setLoadingState() {},
    clientLogPage: 0, clientLogSnapshot: undefined, clientLogTimer: null, clientLogRequest: null, loadClientLogs() {},
    updateStatsCounters: vi.fn(), setToken: vi.fn(), hideLoginModal() {}, applyPermissions() {}, alert() {},
    categorySortable: null, channelSortable: null, statsInterval: null, globalStatsInterval: null, statisticsRequest: null, AbortController,
    globalSelectedChannels: new Set([1]), editingShareToken: 'private', syncDialogRequest: 0, providerCategoryRequest: 0, availableEpgSources: [],
    selectedUserId: 1, selectedUser: { id: 1 }, selectedCategoryId: 1,
    removeToken: vi.fn(), showLoginModal: vi.fn(), refreshCurrentUserPermissions: vi.fn()
  });
  vm.runInContext(functions('cancelClientLogSearch', 'resetClientLogs', 'escapeHtml', 'getProxiedUrl', 'isAuthenticationFailure', 'fetchJSON', 'switchView', 'clearAdminSensitiveState', 'clearSessionSensitiveState', 'loadSecurity', 'loadSharesList', 'loadStatistics', 'loadEpgSources', 'handleExport', 'handleLogin', 'loadProviders', 'renderEpgMappingChannels', 'loadEpgSuggestions', 'filterEpgSelectionList'), context);
  vm.runInContext(functions('makeAccessible', 'showSyncDialog', 'showSyncConfigModal'), context);
  vm.runInContext(functions('updateDashboardCounters', 'formatBytes', 'formatDuration', 'renderSystemInfo', 'statisticsChannel'), context);
  return { context, get, passwords };
}

test('refreshing the selected user updates notes and removes disabled HDHomeRun links', () => {
  const { context, get } = browser();
  vm.runInContext(functions('renderUserProfile', 'renderXtreamCredentials'), context);
  const user = { id: 1, username: 'test', hdhr_enabled: true, hdhr_token: 'token' };
  context.renderUserProfile(user);
  expect(get('hdhr-url').value).toBe('http://manager.test/hdhr/token');
  context.renderUserProfile({ ...user, notes: '<b>private</b>', hdhr_enabled: false });
  expect(get('selected-user-label').innerHTML).toContain('&lt;b&gt;private&lt;/b&gt;');
  expect(get('hdhr-url').value).toBe('');
  expect(get('hdhr-enabled-section').classList.contains('d-none')).toBe(true);
});

test.each(['config', 'logs'])('sync %s ignores delayed results after switching users', async type => {
  const { context, get } = browser();
  context.fetchJSON = async () => type === 'config' ? null : [];
  context.bootstrap.Modal.getOrCreateInstance = vi.fn();
  const pending = context.showSyncDialog(1, type);
  context.selectedUserId = 2;
  await pending;
  expect(context.bootstrap.Modal.getOrCreateInstance).not.toHaveBeenCalled();
  expect(get('sync-user-id').value).toBe('previous secret');
  expect(get('sync-logs-tbody').innerHTML).toBe('previous private rows');
});

test('only an absent sync config opens defaults, a failed request cannot overwrite stored settings', async () => {
  const { context, get } = browser();
  const show = vi.fn();
  context.bootstrap.Modal.getOrCreateInstance = () => ({ show });
  context.showToast = vi.fn();
  context.fetchJSON = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(null);
  await context.showSyncDialog(1, 'config');
  expect(show).not.toHaveBeenCalled();
  expect(context.showToast).toHaveBeenCalledWith('offline', 'danger');
  await context.showSyncDialog(1, 'config');
  expect(show).toHaveBeenCalledTimes(1);
  expect(get('sync-interval').value).toBe('daily');
});

test.each([null, { id: 8 }])('saving sync settings uses the originally opened config %j', async config => {
  const { context, get } = browser();
  vm.runInContext(functions('saveSyncConfig'), context);
  const form = get('sync-config-form');
  for (const id of ['provider-id', 'user-id', 'enabled', 'interval', 'auto-categories', 'auto-channels', 'series-episodes']) {
    form['sync-' + id] = get('sync-' + id);
  }
  form.querySelector = () => element();
  context.bootstrap.Modal.getOrCreateInstance = () => ({ show() {} });
  context.bootstrap.Modal.getInstance = () => ({ hide() {} });
  context.showToast = vi.fn();
  context.fetchJSON = vi.fn().mockResolvedValueOnce(config);
  await context.showSyncDialog(2, 'config');
  get('sync-interval').value = 'weekly';
  await context.saveSyncConfig({ preventDefault() {}, target: form });
  expect(context.fetchJSON).toHaveBeenCalledTimes(2);
  const [url, options] = context.fetchJSON.mock.calls[1];
  expect(url).toBe(config ? '/api/sync-configs/8' : '/api/sync-configs');
  expect(options.method).toBe(config ? 'PUT' : 'POST');
  const body = JSON.parse(options.body);
  expect(body.sync_interval).toBe('weekly');
  if (!config) expect(body).toMatchObject({ provider_id: 2, user_id: 1 });
});

test('Xtream links require an available password, including on legacy user responses', () => {
  const { context, get } = browser();
  context.copyToClipboard = vi.fn();
  vm.runInContext(functions('renderXtreamCredentials', 'copyAllXtreamCredentials'), context);
  const user = { username: 'test+user', plain_password: 'a&b+ #=?' };
  context.renderXtreamCredentials(user);
  for (const id of ['epg-url', 'm3u-link']) {
    const url = new URL(get(id).value);
    expect(url.searchParams.get('username')).toBe(user.username);
    expect(url.searchParams.get('password')).toBe(user.plain_password);
  }

  for (const missing of [{}, { plain_password: '********' }, { ...user, has_client_password: false }]) {
    context.renderXtreamCredentials({ username: 'other', ...missing });
    for (const id of ['xtream-pass', 'epg-url', 'm3u-link']) expect(get(id).value).toBe('');
    context.copyAllXtreamCredentials();
    expect(context.copyToClipboard).not.toHaveBeenCalled();
  }

  context.renderXtreamCredentials({ username: 'restored', has_client_password: true, plain_password: '********' });
  context.copyAllXtreamCredentials();
  const [copied] = context.copyToClipboard.mock.calls[0];
  expect(copied).toContain('/xmltv.php?username=restored&password=********');
  expect(copied).toContain('/get.php?username=restored&password=********&type=m3u_plus&output=ts');
});

test('client diagnostics omit private dashboard query strings and fragments', async () => {
  const { context } = browser();
  context.window.location.href = 'https://manager.test/ui/?token=private#private';
  context.localStorage = { getItem: () => null };
  context.navigator = { userAgent: 'test' };
  vm.runInContext(functions('logToBackend'), context);
  await context.logToBackend('error', 'offline ' + context.window.location.href, 'trace at https://manager.test/ui/?token=private:1');
  expect(JSON.parse(context.fetch.mock.calls[0][1].body).message).toBe('offline https://manager.test/ui/');
  expect(JSON.parse(context.fetch.mock.calls[0][1].body).stack).toBe('trace at https://manager.test/ui/:1\nLocation: https://manager.test/ui/');
});

test('session cleanup hides privileged views and clears settings, private rows and password fields', () => {
  const { context, get, passwords } = browser();
  context.clientLogRequest = new AbortController();
  context.clientLogPage = 2;
  context.clientLogSnapshot = 123;
  get('client-log-filters').reset = vi.fn();
  get('view-security').classList.remove('d-none');
  context.clearSessionSensitiveState();
  expect(context.clientLogRequest.signal.aborted).toBe(true);
  expect(context.clientLogPage).toBe(0);
  expect(context.clientLogSnapshot).toBeUndefined();
  expect(get('client-log-filters').reset).toHaveBeenCalled();
  expect(get('client-log-pagination').hidden).toBe(true);
  expect(get('view-security').classList.contains('d-none')).toBe(true);
  expect(get('view-dashboard').classList.contains('d-none')).toBe(false);
  expect(get('sys-cpu').textContent).toBe('—');
  expect(get('stats-streams').textContent).toBe('—');
  expect(get('reset-stats-btn').disabled).toBe(true);
  for (const id of ['security-logs-tbody', 'client-logs-tbody', 'active-streams-tbody', 'epg-sources-list', 'shares-list-tbody', 'stalker-device-list', 'export-user-select', 'copy-user-select', 'editing-share-name-display']) expect(get(id).innerHTML, id).toBe('');
  expect(get('editing-share-banner').classList.contains('d-none')).toBe(true);
  expect(get('setting-geoip-license-key').value).toBe('');
  expect(passwords.map(input => input.value)).toEqual(['', '']);
});

test.each(['statistics', 'mapping', 'suggestions', 'selection'])('%s keeps same-origin image paths out of executable markup', async view => {
  const { context, get } = browser();
  const logo = '/"><button data-action="action-disable-otp">click</button><img src="/';
  const channel = { id: 1, name: 'News', logo };
  get('epg-mapping-search').value = '';
  get('epg-select-search').value = '';
  context.epgMappingChannels = [channel];
  context.currentMappingChannelId = 1;
  context.availableEpgChannels = [{ ...channel, id: 'news' }];
  context.isLoadingEpgChannels = false;
  let container;
  if (view === 'statistics') {
    context.fetchJSON = async () => ({ active_streams: [{ ...channel, username: 'Viewer', channel_name: 'News' }], top_channels: [] });
    await context.loadStatistics();
    container = get('active-streams-tbody');
  } else if (view === 'mapping') {
    context.renderEpgMappingChannels();
    container = get('epg-mapping-tbody');
  } else if (view === 'suggestions') {
    context.fetchJSON = async () => ({ suggestions: [{ confidence: 1, epgChannel: { ...channel, id: 'news' } }] });
    await context.loadEpgSuggestions(1);
    container = get('epg-suggest-list');
  } else {
    context.filterEpgSelectionList();
    container = get('epg-select-list');
  }
  expect(container.children).toHaveLength(1);
  if (view === 'suggestions' || view === 'selection') {
    context.selectEpgMapping = vi.fn();
    const option = container.children[0];
    expect(option.tabIndex).toBe(0);
    option.onkeydown({ key: 'Enter', preventDefault() {} });
    expect(context.selectEpgMapping).toHaveBeenCalledWith('news');
  }
  expect(container.children[0].innerHTML).not.toContain('<button data-action="action-disable-otp">');
  if (view === 'statistics') {
    expect(container.children[0].image.src).toBe(logo);
    expect(container.children[0].innerHTML).not.toContain('action-disable-otp');
    return;
  }
  expect(container.children[0].innerHTML).toContain('&lt;button data-action=&quot;action-disable-otp&quot;&gt;');
});

test('provider owner labels cannot inject management actions', async () => {
  const { context, get } = browser();
  context.fetchJSON = async () => [{ id: 1, user_id: 1, name: 'Provider', url: 'http://example.test', owner_name: '<button data-action="action-disable-otp">click</button>' }];
  await context.loadProviders();
  const markup = get('provider-list').children[0].children[0].innerHTML;
  expect(markup).not.toContain('<button data-action="action-disable-otp">');
  expect(markup).toContain('&lt;button data-action=&quot;action-disable-otp&quot;&gt;');
});

test.each(['response', 'json'])('a stale %s cannot return prior-session data or sign out the next user', async phase => {
  let resume;
  const wait = new Promise(resolve => { resume = resolve; });
  const res = { ok: true, status: 200, json: () => phase === 'json' ? wait : Promise.resolve({ secret: 'previous' }) };
  const { context } = browser(() => phase === 'response' ? wait : Promise.resolve(res));
  const result = context.fetchJSON('/api/settings');
  await Promise.resolve();
  context.sessionGeneration++;
  context.currentUser = { id: 2 };
  resume(phase === 'response' ? res : { secret: 'previous' });
  await expect(result).rejects.toThrow();
  expect(context.removeToken).not.toHaveBeenCalled();
});

test('a late authentication rejection cannot revoke a newer login', async () => {
  let resume;
  const { context } = browser(() => new Promise(resolve => { resume = resolve; }));
  const result = context.fetchJSON('/api/settings');
  context.sessionGeneration++;
  context.currentUser = { id: 2 };
  resume({ status: 401, ok: false, clone: () => ({ json: async () => ({ error: 'Invalid or expired token' }) }) });
  await expect(result).rejects.toThrow();
  expect(context.removeToken).not.toHaveBeenCalled();
  expect(context.currentUser.id).toBe(2);
});

test('a security settings response arriving after logout cannot repopulate the license key', async () => {
  let resume;
  const { context, get } = browser();
  context.fetchJSON = url => url === '/api/settings' ? new Promise(resolve => { resume = resolve; }) : Promise.resolve([]);
  const pending = context.loadSecurity();
  context.sessionGeneration++;
  context.currentUser = { id: 2, is_admin: false };
  get('setting-geoip-license-key').value = '';
  resume({ geoip_license_key: 'admin-only-key' });
  await pending;
  expect(get('setting-geoip-license-key').value).toBe('');
});

test('statistics discard old snapshots, clear stale actions on failure and recover on the next poll', async () => {
  const { context, get } = browser();
  let release;
  const empty = { active_streams: [], top_channels: [] };
  context.fetchJSON = vi.fn().mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
    .mockResolvedValueOnce({ ...empty, top_channels: [{ name: 'News', views: 2 }] })
    .mockRejectedValueOnce(new Error('503')).mockResolvedValueOnce(empty);
  const first = context.updateDashboardCounters();
  await context.loadStatistics();
  release({ ...empty, active_streams: [{ id: 'expired' }] });
  await first;
  expect(context.updateStatsCounters).toHaveBeenCalledTimes(1);
  expect(get('active-streams-tbody').innerHTML).toContain('noActiveStreams');
  expect(get('reset-stats-btn').disabled).toBe(false);
  get('active-streams-tbody').innerHTML = 'expired';
  get('sys-cpu').textContent = '1%';
  await context.loadStatistics();
  expect(get('active-streams-tbody').innerHTML).toContain('loadingError');
  expect(get('reset-stats-btn').disabled).toBe(true);
  expect(get('active-stream-count').textContent).toBe('—');
  expect(get('sys-cpu').textContent).toBe('—');
  await context.loadStatistics();
  expect(get('top-channels-tbody').innerHTML).toContain('noChannelViews');
  expect(get('reset-stats-btn').disabled).toBe(true);
  expect(context.updateStatsCounters).toHaveBeenLastCalledWith('streams', 0);
});

test('statistics display fractional network rates and handle unavailable readings', () => {
  const { context, get } = browser();
  context.renderSystemInfo({ bandwidth: { rx_sec: 0.2, tx_sec: -1, tx_total: 2048 }, memory: { utilization: 'NaN' } });
  expect(get('sys-net-rx').textContent).toBe('0.2 B/s');
  expect(get('sys-net-tx').textContent).toBe('—');
  expect(get('sys-net-tx-total').textContent).toBe('2 KB');
  expect(get('sys-mem').textContent).toBe('—');
  expect(context.formatDuration(-1)).toBe('—');
});

test.each(['loadStatistics', 'loadEpgSources'])('%s ignores privileged results after the account changes', async method => {
  let resume;
  const { context } = browser();
  context.fetchJSON = () => new Promise(resolve => { resume = resolve; });
  const pending = context[method]();
  context.sessionGeneration++;
  context.currentUser = { id: 2, is_admin: false };
  resume(method === 'loadStatistics' ? { active_streams: [], top_channels: [] } : []);
  await pending;
  expect(context.updateStatsCounters).not.toHaveBeenCalled();
});

test('a backup response completed after logout cannot start a download in the next session', async () => {
  let resume;
  const { context } = browser(async () => ({ ok: true, blob: () => new Promise(resolve => { resume = resolve; }) }));
  const createObjectURL = vi.fn(() => 'blob:private');
  context.window.URL = { createObjectURL };
  const pending = context.handleExport({ preventDefault() {}, target: { user_id: { value: '1' }, password: { value: 'long-password' } } });
  await new Promise(setImmediate);
  context.sessionGeneration++;
  context.currentUser = { id: 2, is_admin: false };
  resume({});
  await pending;
  expect(createObjectURL).not.toHaveBeenCalled();
});

test('a delayed login response cannot replace a newer account', async () => {
  let resume;
  const { context } = browser(async () => ({ ok: true, json: () => new Promise(resolve => { resume = resolve; }) }));
  const pending = context.handleLogin({ preventDefault() {} });
  await new Promise(setImmediate);
  context.sessionGeneration++;
  context.currentUser = { id: 2, is_admin: false };
  resume({ token: 'late-old-token', user: { id: 1, is_admin: true } });
  await pending;
  expect(context.currentUser.id).toBe(2);
  expect(context.setToken).not.toHaveBeenCalled();
});

test('share names, links and embedded JSON are escaped without interpreting entity payloads', async () => {
  const { context, get } = browser();
  context.fetchJSON = async () => [{ name: '<img src=x onerror=alert(1)> &quot; &#39;', channel_count: 1,
    token: 'token" onclick="evil', link: 'https://example.test/" onfocus="evil', channels: '[]' }];
  await context.loadSharesList();
  const markup = get('shares-list-tbody').children[0].innerHTML;
  expect(markup).not.toContain('<img src=x');
  expect(markup).not.toContain('value="https://example.test/" onfocus=');
  expect(markup).not.toContain('data-token="token" onclick=');
  const encoded = markup.match(/data-share='([^']*)'/)[1];
  const decoded = encoded.replace(/&(?:amp|quot|lt|gt|#039|#39);/g, entity => ({ '&amp;': '&', '&quot;': '"', '&lt;': '<', '&gt;': '>', '&#039;': "'", '&#39;': "'" })[entity]);
  expect(JSON.parse(decoded).name).toBe('<img src=x onerror=alert(1)> &quot; &#39;');
});
