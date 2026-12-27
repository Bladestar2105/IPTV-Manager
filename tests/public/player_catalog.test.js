import { expect, test } from 'vitest';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../../public/player.js', import.meta.url), 'utf8');
function element(tag = 'div') {
  return { tag, children: [], style: {}, classList: { add() {}, remove() {} }, setAttribute() {}, addEventListener() {}, focus() { this.focused = true; },
    set innerHTML(_value) { this.children = []; },
    appendChild(child) { if (child.tag === 'fragment') this.children.push(...child.children); else this.children.push(child); },
    querySelectorAll(selector) { return this.children.filter(child => child.className?.split(' ').includes(selector.slice(1))); } };
}
function player(type, count) {
  const listView = element(), sidebarEl = element();
  const context = vm.createContext({
    currentType: type, allChannels: Array.from({ length: count }, (_, i) => ({ name: `Channel ${i}`, group: i % 2 ? 'odd' : 'even', type, epg_id: `id-${i}` })),
    catSelect: { value: '' }, searchInput: { value: '' }, listView, sidebarEl,
    timelineRows: [], timelineView: element(), epgRowsEl: element(), timeHeaderEl: element(), epgGridEl: element(),
    document: { createElement: element, createDocumentFragment: () => element('fragment') },
    t: key => key, getProxiedUrl: url => url, activeStream: null, currentChannels: [], epgSchedule: null, liveSchedule: null,
    TIMELINE_HOURS: 1, PIXELS_PER_MINUTE: 4, ROW_HEIGHT: 48, timelineStart: 0,
    catalogLimit: 0, catalogFilter: '', seriesDetailGeneration: 0, programTimeFormatter: new Intl.DateTimeFormat([], { hour: '2-digit', minute: '2-digit' }), positionTooltip() {}, updateCurrentTimeLine() {}
  });
  const methods = ['makeAccessible', 'getCatalogRenderLimit', 'appendCatalogContinuation', 'renderView', 'renderList', 'renderTimeline', 'refreshTimelinePrograms',
    'canReplay', 'getReplayStream', 'getCurrentProgram', 'getNowTimelineStart', 'fetchEpgWindow', 'loadEpgSchedule', 'navigateEpg', 'updateNowPlayingInfo'];
  vm.runInContext(methods.map(name => source.match(new RegExp(`(?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n  \\}`))[0]).join('\n'), context);
  return { context, container: type === 'live' ? sidebarEl : listView };
}

function guide() {
  const { context } = player('live', 1);
  const requests = [], notices = [];
  Object.assign(context, {
    AbortController, pendingEpg: null, catalogViewGeneration: 1, TIMELINE_HOURS: 36, CATCHUP_PAST_HOURS: 12,
    window: { maxCatchupHours: 24 }, Date: class extends Date { static now() { return 12 * 3600000; } },
    activeStream: context.allChannels[0], nowPlayingProgram: {}, getAuthParams: () => 'token=test',
    loadingEl: { ...element(), querySelector: () => null }, showToast: message => notices.push(message),
    fetch: (url, options) => new Promise(resolve => requests.push({
      url, signal: options?.signal,
      reply: (title, hour) => resolve({ ok: true, json: async () => ({
        'id-0': [{ title, start: hour * 3600, stop: (hour + 1) * 3600 }]
      }) }),
      fail: () => resolve({ ok: false, status: 503 })
    }))
  });
  return { context, requests, notices };
}

test('clock ticks update live titles and replay status in place, including gaps and expired archives', () => {
  const { context } = guide();
  let now = 13 * 3600 - 10;
  context.Date = class extends Date { static now() { return now * 1000; } };
  let tick;
  context.setInterval = callback => { tick = callback; };
  context.updateClock = () => {};
  vm.runInContext(source.match(/setInterval\(function\(\) \{[\s\S]*?\n  \}, 30000\);/)[0], context);
  Object.assign(context.allChannels[0], { tv_archive: 1, tv_archive_duration: 1 });
  context.liveSchedule = context.epgSchedule = { 'id-0': [
    { title: 'First', start: 12 * 3600, stop: 13 * 3600 },
    { title: 'Second', start: 13 * 3600, stop: 14 * 3600 },
    { title: 'Third', start: 15 * 3600, stop: 16 * 3600 }
  ] };
  context.renderTimeline();
  const label = context.sidebarEl.children[0].children[0].children[1];
  const [first, second, third] = context.epgRowsEl.children[0].children;
  expect(label.textContent).toBe('First');
  second.focus();
  context.epgGridEl.scrollLeft = 1200;

  now += 30;
  tick();
  expect(label.textContent).toBe('Second');
  expect(context.nowPlayingProgram.textContent).toContain('Second');
  expect(first.className).toBe('program-bar catchup');
  expect(second.className).toBe('program-bar current');
  expect(context.epgRowsEl.children[0].children[1]).toBe(second);
  expect(second.focused).toBe(true);
  expect(context.epgGridEl.scrollLeft).toBe(1200);

  context.activeStream = { archiveProgram: context.epgSchedule['id-0'][0] };
  now = 14 * 3600;
  tick();
  expect(label.textContent).toBe('');
  expect(context.nowPlayingProgram.textContent).toContain('First');
  now = 15 * 3600;
  tick();
  expect(label.textContent).toBe('Third');
  expect(third.className).toBe('program-bar current');
  now = 36 * 3600 + 1;
  tick();
  expect(first.className).toBe('program-bar past');
  expect(second.className).toBe('program-bar catchup');
});

test.each([
  ['empty schedule', []],
  ['before the window', [{ start: 0, stop: 3600 }]],
  ['after the window', [{ start: 7200, stop: 7300 }]],
  ['too narrow to draw', [{ start: 3600, stop: 3601 }]]
])('an empty guide row plays live by mouse and keyboard (%s)', (_scenario, programs) => {
  const { context } = player('live', 1);
  context.timelineStart = 3600;
  context.epgSchedule = { 'id-0': programs };
  context.document.querySelectorAll = () => [];
  const played = [];
  context.playStream = stream => played.push(stream);
  context.renderTimeline();
  const row = context.epgRowsEl.children[0];
  expect(row.children).toHaveLength(0);
  expect(row.tabIndex).toBe(0);
  row.onclick();
  row.onkeydown({ key: 'Enter', preventDefault() {} });
  expect(played).toEqual([context.allChannels[0], context.allChannels[0]]);
});

function clickArchive(url, { days = 2, start = 3601, stop = 7202, now = 43200 } = {}) {
  const { context, notices } = guide();
  context.URL = URL;
  context.window.location = { origin: 'https://manager.test' };
  context.document.querySelectorAll = () => [];
  context.Date = class extends Date { static now() { return now * 1000; } };
  Object.assign(context.allChannels[0], { url, tv_archive: 1, tv_archive_duration: days });
  context.epgSchedule = { 'id-0': [{ start, stop, title: 'Archived programme' }] };
  context.timelineStart = start;
  let played;
  context.playStream = stream => { played = stream; context.activeStream = stream; };
  context.renderTimeline();
  context.epgRowsEl.children[0].children[0].onclick({ stopPropagation() {} });
  return { context, played, notices };
}

test.each([
  ['/live/token/auth/42.ts?token=a%2Bb', '/timeshift/token/auth/61/epoch-3601/42.m3u8?token=a%2Bb'],
  ['/live/42.ts/p%2Fa/42.ts?hint=42.ts', '/timeshift/42.ts/p%2Fa/61/epoch-3601/42.m3u8?hint=42.ts']
])('archive clicks retain auth and use exact epoch seconds with rounded-up minutes for %s', (url, expected) => {
  const { context, played } = clickArchive(url);
  expect(new URL(played.url, context.window.location.origin).href).toBe(context.window.location.origin + expected);
  context.updateNowPlayingInfo();
  expect(context.nowPlayingProgram.textContent).toContain('Archived programme');
});

test('archive links cap long programmes at one day and use the live assignment from DASH paths', () => {
  const { played } = clickArchive('/live/mpd/token/auth/42/manifest.mpd?token=test', { stop: 95000, now: 95000 });
  expect(played.url).toBe('https://manager.test/timeshift/token/auth/1440/epoch-3601/42.m3u8?token=test');
  expect(played.container_extension).toBe('m3u8');
});

test.each([{ days: 0 }, { days: 1, now: 90002 }])('unavailable archive clicks explain the failure without starting another stream (%o)', options => {
  const { played, notices } = clickArchive('/live/token/auth/42.ts', options);
  expect(played).toBeUndefined();
  expect(notices).toEqual(['catchupUnavailable']);
});

test('a late initial schedule supplies live titles without replacing the selected day', async () => {
  const { context, requests } = guide();
  const initial = context.loadEpgSchedule();
  const next = context.navigateEpg(24);
  requests[1].reply('Tomorrow', 36);
  await next;
  requests[0].reply('Live now', 12);
  await initial;
  context.renderTimeline();
  context.updateNowPlayingInfo();
  expect(context.epgSchedule['id-0'][0].title).toBe('Tomorrow');
  expect(context.sidebarEl.children[0].children[0].children[1].textContent).toBe('Live now');
  expect(context.nowPlayingProgram.textContent).toContain('Live now');
});

test('rapid navigation accumulates offsets but only the latest request controls the loader and guide', async () => {
  const { context, requests } = guide();
  const first = context.navigateEpg(24);
  const second = context.navigateEpg(24);
  expect(requests[1].url).toContain('start=' + 47 * 3600);
  requests[0].reply('Stale', 36);
  await first;
  expect(context.loadingEl.style.display).toBe('flex');
  expect(requests[0].signal.aborted).toBe(true);
  requests[1].reply('Selected', 60);
  await second;
  expect(context.loadingEl.style.display).toBe('none');
  expect(context.epgSchedule['id-0'].map(p => p.title)).toEqual(['Selected']);
});

test('a newer live window wins over initial data and the next programme starts exactly at the boundary', async () => {
  const { context, requests } = guide();
  const initial = context.loadEpgSchedule();
  const next = context.navigateEpg(6);
  requests[1].reply('Corrected', 12);
  await next;
  requests[0].reply('Old title', 12);
  await initial;
  expect(context.getCurrentProgram('id-0', 12 * 3600).title).toBe('Corrected');
  expect(context.getCurrentProgram('id-0', 13 * 3600)).toBeUndefined();
});

test('browsing replaces old windows and refreshes corrections without accumulating programmes', async () => {
  const { context, requests } = guide();
  for (const [offset, title, hour] of [[24, 'Tomorrow', 36], [24, 'Later', 60], [-24, 'Corrected', 36]]) {
    const pending = context.navigateEpg(offset);
    requests.at(-1).reply(title, hour);
    await pending;
    expect(context.epgSchedule['id-0'].map(p => p.title)).toEqual([title]);
  }
});

test('failed navigation retains the displayed range and leaves a newer catalog loader alone', async () => {
  const { context, requests, notices } = guide();
  const pending = context.navigateEpg(24);
  context.catalogViewGeneration++;
  requests[0].fail();
  await pending;
  expect(context.timelineStart).toBe(0);
  expect(context.loadingEl.style.display).toBe('flex');
  expect(notices).toContain('errorLoadingData');
});

test.each([['movie', 150], ['series', 150], ['live', 200]])('%s catalogs can continue beyond the first %i rows and retain expanded results during refresh', (type, firstPage) => {
  const { context, container } = player(type, firstPage * 2 + 1);
  context.renderView();
  expect(container.children.filter(node => node.tag !== 'button')).toHaveLength(firstPage);
  let more = container.children.find(node => node.tag === 'button');
  expect(more?.textContent).toContain('loadMore');
  expect(more?.type).toBe('button');
  more.onclick();
  expect(container.children.filter(node => node.tag !== 'button')).toHaveLength(firstPage * 2);
  expect(container.children[firstPage].focused).toBe(true);
  context.renderView();
  expect(container.children.filter(node => node.tag !== 'button')).toHaveLength(firstPage * 2);
  more = container.children.find(node => node.tag === 'button');
  more.onclick();
  expect(container.children).toHaveLength(firstPage * 2 + 1);
  expect(container.children.some(node => node.tag === 'button')).toBe(false);
});

test.each(['live', 'movie', 'series'])('%s artwork is lazy before assigning src starts the request', type => {
  const { context } = player(type, 1);
  context.allChannels[0].logo = '/artwork.png';
  const requests = [];
  context.document.createElement = tag => {
    const node = element(tag);
    if (tag === 'img') Object.defineProperty(node, 'src', { set() { requests.push(node.loading); } });
    return node;
  };
  context.renderView();
  expect(requests).toEqual(['lazy']);
});

test('scrolling the channel list still moves the guide after horizontal navigation', () => {
  const { context } = player('live', 20);
  context.renderTimeline();
  const { sidebarEl, epgGridEl } = context;
  sidebarEl.scrollTop = epgGridEl.scrollTop = 0;
  epgGridEl.scrollLeft = 100;
  epgGridEl.onscroll();
  sidebarEl.scrollTop = 96;
  sidebarEl.onscroll();
  expect(epgGridEl.scrollTop).toBe(96);
  epgGridEl.scrollTop = 192;
  epgGridEl.onscroll();
  expect(sidebarEl.scrollTop).toBe(192);
});

test('the current time marker disappears outside the guide window and returns at its start', () => {
  const { context } = player('live', 1);
  context.Date = { now: () => 3600000 };
  context.currentTimeIndicator = element();
  vm.runInContext(source.match(/function updateCurrentTimeLine\(\) \{[\s\S]*?\n  \}/)[0], context);
  for (const start of [0, 7200]) {
    context.timelineStart = start;
    context.updateCurrentTimeLine();
    expect(context.currentTimeIndicator.hidden).toBe(true);
  }
  context.timelineStart = 3600;
  context.updateCurrentTimeLine();
  expect(context.currentTimeIndicator.hidden).toBe(false);
  expect(context.currentTimeIndicator.style.left).toBe('0px');
});

test('EPG redraws reuse one time formatter across all program bars', () => {
  const { context } = player('live', 1);
  let constructions = 0, formats = 0;
  context.Intl = { DateTimeFormat: class { constructor() { constructions++; } format() { formats++; return 'formatted time'; } } };
  context.Date = class extends Date { toLocaleTimeString() { throw new Error('repeated locale formatter construction'); } };
  vm.runInContext(source.match(/const programTimeFormatter = [^\n]+;/)?.[0] || '', context);
  context.TIMELINE_HOURS = 36;
  context.epgSchedule = { 'id-0': Array.from({ length: 100 }, (_, i) => ({ start: i * 60, stop: (i + 1) * 60, title: `Program ${i}` })) };
  context.renderTimeline(); context.renderTimeline();
  expect(constructions).toBe(1);
  expect(formats).toBeGreaterThanOrEqual(200);
  expect(context.epgRowsEl.children[0].children[0].children[0].textContent).toBe('formatted time');
});

test.each(['movie', 'series', 'live'])('%s category and search changes reset the page and retain all matches', type => {
  const { context, container } = player(type, 501);
  context.renderView();
  const more = container.children.find(node => node.tag === 'button');
  expect(more).toBeDefined();
  more.onclick();
  context.catSelect.value = 'odd';
  context.searchInput.value = 'Channel 499';
  context.renderView();
  expect(container.children).toHaveLength(1);
  context.searchInput.value = '';
  context.renderView();
  expect(container.children.filter(node => node.tag !== 'button')).toHaveLength(type === 'live' ? 200 : 150);
  container.children.find(node => node.tag === 'button').onclick();
  expect(container.children).toHaveLength(250);
});
