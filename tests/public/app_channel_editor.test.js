import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { expect, test, vi } from 'vitest';

const source = readFileSync(new URL('../../public/app.js', import.meta.url), 'utf8');
function element() {
  return {
    children: [], dataset: {}, style: {}, classList: { add() {} }, value: '', setAttribute() {}, removeAttribute() {},
    set innerHTML(html) { this.html = html; this.children = []; },
    get innerHTML() { return this.html; },
    set textContent(text) { this.innerHTML = text; },
    get textContent() { return (this.html || '').replace(/<[^>]+>/g, ''); },
    appendChild(child) { this.children.push(child); }
  };
}

function editor() {
  const elements = new Map();
  const get = id => {
    if (id === 'btn-load-more-channels') return null;
    if (!elements.has(id)) elements.set(id, element());
    return elements.get(id);
  };
  get('channel-provider-select').value = '7';
  const context = vm.createContext({
    document: { getElementById: get, createElement: element, querySelector: () => null, body: { contains: () => true } },
    Sortable: { create: (_, options) => ({ ...options, destroy() {} }) },
    t: key => key, alert: vi.fn(), console: { log() {}, error() {}, warn() {} },
    fetchJSON: vi.fn(), updateChanBulkDeleteBtn: vi.fn(), setTimeout: fn => fn(), selectedCategoryId: 5, selectedUserId: 3,
    sessionGeneration: 1, currentUser: { is_admin: true }, globalSelectedChannels: new Set(),
    channelSortable: null, categorySortable: null, userChannelSearch: '', channelPage: 1,
    channelLimit: 50, channelSearch: '', channelTotal: 0, providerChannelRequest: 0, userChannelRequest: 0
  });
  for (const name of ['setLoadingState', 'escapeHtml', 'renderLoadingList', 'loadProviderChannels',
    'renderProviderChannels', 'loadUserCategoryChannels',
    'renderUserCategoryChannels', 'initChannelSortable', 'initCategorySortable']) {
    vm.runInContext(source.match(new RegExp(`(?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`))[0], context);
  }
  return { context, get };
}

test('dragging filtered channels keeps hidden positions and updates the position fields', async () => {
  const { context, get } = editor();
  const rows = [1, 2, 3].map(id => ({ user_channel_id: id, name: id === 2 ? 'Film' : 'News' }));
  context.userChannelSearch = 'news';
  context.userCategoryChannelsData = rows;
  context.renderUserCategoryChannels();
  const list = get('user-channel-list');
  list.children.reverse();
  context.fetchJSON.mockResolvedValueOnce({}).mockResolvedValueOnce([...rows].reverse());
  await context.channelSortable.onEnd({ oldIndex: 0, newIndex: 1 });
  expect(JSON.parse(context.fetchJSON.mock.calls[0][1].body).channel_ids).toEqual([3, 2, 1]);
  expect(list.children.map(row => row.children[1].value)).toEqual(['1', '3']);
});

test('dragging categories refreshes position controls and preserves the selected category', async () => {
  const { context, get } = editor();
  get('category-list').children = [2, 1].map(id => ({ dataset: { id } }));
  context.loadUserCategories = vi.fn();
  context.initCategorySortable();
  await context.categorySortable.onEnd({ oldIndex: 0, newIndex: 1 });
  expect(context.loadUserCategories).toHaveBeenCalledWith(true);
});

test.each(['success', 'denied'])('a late provider search %s cannot replace newer results', async outcome => {
  const { context, get } = editor();
  const first = Promise.withResolvers();
  context.fetchJSON.mockReturnValueOnce(first.promise).mockResolvedValueOnce([{ name: 'Latest' }]);
  const old = context.loadProviderChannels();
  get('provider-channel-search').value = context.channelSearch = 'Latest';
  await context.loadProviderChannels();
  if (outcome === 'success') first.resolve([{ name: 'Previous' }]);
  else first.reject(new Error('Access denied'));
  await old;
  expect(get('channel-provider-select').value).toBe('7');
  expect(get('provider-channel-list').children[0].children[0].textContent).toBe('Latest');
});

test('retrying load more requests the failed page again', async () => {
  const { context, get } = editor();
  context.fetchJSON.mockResolvedValueOnce({ channels: [{ name: 'First' }], total: 80 })
    .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([{ name: 'Next' }]);
  await context.loadProviderChannels();
  const more = get('provider-channel-list').children.at(-1).children[0];
  await more.onclick();
  await more.onclick();
  expect(context.fetchJSON.mock.calls.slice(1).map(([url]) => new URL(url, 'https://example.test').searchParams.get('page'))).toEqual(['2', '2']);
});

test('switching categories discards cached rows and ignores late responses even when switching back', async () => {
  const { context } = editor();
  const first = Promise.withResolvers();
  context.userCategoryChannelsData = [{ name: 'Previous' }];
  context.renderUserCategoryChannels = vi.fn();
  context.fetchJSON.mockReturnValueOnce(first.promise).mockResolvedValueOnce([]).mockResolvedValueOnce([{ name: 'Fresh' }]);
  const old = context.loadUserCategoryChannels();
  expect(context.userCategoryChannelsData).toEqual([]);
  context.selectedCategoryId = 6;
  await context.loadUserCategoryChannels();
  context.selectedCategoryId = 5;
  await context.loadUserCategoryChannels();
  first.resolve([{ name: 'Stale' }]);
  await old;
  expect(context.userCategoryChannelsData).toEqual([{ name: 'Fresh' }]);
});

test('a failed category load shows an error and a successful retry enables searching', async () => {
  const { context, get } = editor();
  context.fetchJSON.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([]);
  await context.loadUserCategoryChannels();
  expect(get('user-channel-list').innerHTML).toContain('loadingError');
  expect(get('user-channel-search').disabled).toBe(true);
  await context.loadUserCategoryChannels();
  expect(get('user-channel-search').disabled).toBe(false);
  expect(get('user-channel-list').innerHTML).toContain('noChannels');
});

test.each([true, false])('the add button keeps its icon after a request, success %s', async success => {
  const { context, get } = editor();
  context.loadUserCategoryChannels = vi.fn();
  context.renderProviderChannels([{ id: 1, name: 'News' }]);
  const add = get('provider-channel-list').children[0].children.at(-1);
  if (!success) context.fetchJSON.mockRejectedValueOnce(new Error('offline'));
  await add.onclick();
  expect(add.innerHTML).toContain('bi-plus');
  expect(add.disabled).toBe(false);
});
