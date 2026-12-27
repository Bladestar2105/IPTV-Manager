import { chromium } from 'playwright';
import { checkPlayerLayout } from './playwright_player_smoke.mjs';
import bcrypt from 'bcrypt';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const configuredDataDir = process.env.DATA_DIR;
const smokeDataDir = configuredDataDir || mkdtempSync(join(tmpdir(), 'iptv-manager-playwright-'));
process.env.DATA_DIR = smokeDataDir;

let app;
let db;
let initDb;
let initEpgDb;
let encrypt;

function cleanupSmokeData() {
  try { db?.close(); } catch {}
  if (!configuredDataDir) rmSync(smokeDataDir, {recursive: true, force: true});
}

try {
  ({ default: db, initDb } = await import('../src/database/db.js'));
  ({ initEpgDb } = await import('../src/database/epgDb.js'));
  ({ encrypt } = await import('../src/utils/crypto.js'));
  ({ default: app } = await import('../src/app.js'));
} catch (error) {
  cleanupSmokeData();
  throw error;
}

async function waitForModal(page, id) {
  await page.locator(`#${id}`).waitFor({state: 'visible', timeout: 15000});
  await page.waitForFunction(modalId => {
    const modal = document.getElementById(modalId);
    // Bootstrap ignores hide() during its entry transition.
    return modal?.classList.contains('show') && modal.getAttribute('aria-modal') === 'true'
      && modal.getAnimations({subtree:true}).every(animation => animation.playState === 'finished');
  }, id, {timeout: 15000});
}

async function login(page, baseUrl, username, password, {reload = true} = {}) {
  if (reload) await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: 15000 });
  await page.locator('#login-modal.show').waitFor();
  await page.locator('#login-username').fill(username);
  await page.locator('#login-password').fill(password);
  await page.locator('#login-password').press('Enter');
  await page.locator('#main-content').waitFor({ state: 'visible', timeout: 15000 });
  await page.locator('#login-modal').waitFor({ state: 'hidden', timeout: 15000 });
}

async function assertVisible(locator, message) {
  try {
    await locator.waitFor({state: 'visible', timeout: 15000});
  } catch {
    throw new Error(message);
  }
}

async function assertHidden(locator, message) {
  try {
    await locator.waitFor({state: 'hidden', timeout: 15000});
  } catch {
    throw new Error(message);
  }
}

async function checkCategoryImport(page) {
  const categories = type => [1, 2].map(id => ({
    category_id: id, category_name: type + ' Group ' + id, channel_count: 2
  }));
  let releaseMovies;
  const movieResponse = new Promise(resolve => { releaseMovies = resolve; });
  const pattern = '**/api/providers/*/categories?type=*';
  await page.route(pattern, async route => {
    const type = new URL(route.request().url()).searchParams.get('type');
    if (type === 'movie') await movieResponse;
    await route.fulfill({json: categories(type)});
  });
  await page.locator('#import-categories-btn').click();
  await waitForModal(page, 'importCategoryModal');
  const choices = page.locator('#provider-categories-list .cat-checkbox');
  await choices.first().check();
  await page.locator('#category-import-search').fill('Group 2');
  await page.locator('#cat-select-all').click();
  if (await page.locator('#cat-selected-count').textContent() !== '2') throw new Error('Search lost a selected category');
  const movieDone = page.waitForResponse(pattern.replace('type=*', 'type=movie'));
  await page.locator('#import-type-movie').check();
  await page.locator('#import-type-series').check();
  await page.getByText('series Group 2', {exact: true}).waitFor();
  releaseMovies();
  await movieDone;
  await page.locator('#category-import-search-clear').click();
  if (await page.locator('#cat-selected-count').textContent() !== '0' ||
      !await page.getByText('series Group 1', {exact: true}).isVisible()) throw new Error('Stale category selection or results');
  await page.setViewportSize({width: 320, height: 640});
  const button = await page.locator('#btn-import-selected').boundingBox();
  if (button.x < 0 || button.x + button.width > 320) throw new Error('Import action is clipped');
  await page.keyboard.press('Escape');
  await page.locator('.modal-backdrop').waitFor({state: 'detached'});
  if (!await page.locator('#import-categories-btn:focus').count()) throw new Error('Lost keyboard focus after import');
  await page.unroute(pattern);
}

async function checkShareEditor(page) {
  const check = page.locator('.user-chan-check').first();
  await check.check();
  await page.locator('#chan-bulk-share-btn').click();
  await waitForModal(page, 'share-modal');
  await page.locator('#share-name').fill('Weekend');
  await page.locator('#create-share-btn').click();
  await page.locator('#share-result').waitFor();
  await page.keyboard.press('Escape');
  if (await check.isChecked()) throw new Error('Shared channel remains visibly selected');
  await page.locator('#header-shares-btn').click();
  await waitForModal(page, 'shares-list-modal');
  await page.locator('[data-action="action-edit-share"]').click();
  await waitForModal(page, 'share-modal');
  if (!await page.locator('body.modal-open').count()) throw new Error('Page scroll unlocked beneath share editor');
  await page.locator('#change-share-channels-btn').click();
  await check.waitFor({state: 'visible'});
  if (!await check.isChecked()) throw new Error('Share editor lost its selected channels');
  await page.locator('.user-chan-check').nth(1).check();
  await page.locator('#chan-bulk-share-btn').click();
  await waitForModal(page, 'share-modal');
  await page.locator('#create-share-btn').click();
  await waitForModal(page, 'shares-list-modal');
  await page.locator('#shares-list-tbody tr').filter({hasText: 'Weekend'}).getByText('2', {exact: true}).waitFor();
  await page.keyboard.press('Escape');
  if (await page.locator('.user-chan-check:checked').count()) throw new Error('Share update left selections behind');
}

async function checkStatisticsPolling(page) {
  let requests = 0;
  let grants = 0;
  await page.route('**/api/statistics', route => route.fulfill({ json: {
    active_streams: [],
    top_channels: [{ channel_id: 1, name: 'News', views: 2, logo: '/test-icon/' + (++grants) }]
  }}));
  await page.route('**/test-icon/*', route => {
    requests++;
    return route.fulfill({ contentType: 'image/png', path: 'public/apple-touch-icon.png' });
  });
  await page.locator('#nav-statistics').click();
  const logo = page.locator('#top-channels-tbody img');
  await logo.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => document.querySelector('#top-channels-tbody img')?.naturalWidth, null, {timeout: 3000});
  await page.evaluate(() => loadStatistics());
  await page.waitForFunction(() => document.querySelector('#top-channels-tbody img')?.naturalWidth, null, {timeout: 3000});
  if (grants < 2 || requests !== 1) throw new Error('Unchanged statistics artwork was downloaded again');
  await page.unroute('**/api/statistics');
  await page.unroute('**/test-icon/*');
  await page.locator('#nav-dashboard').click();
}

async function checkMobileManager(page, user, providerId) {
  const desktop = page.viewportSize();
  await page.setViewportSize({width: 1440, height: 900});
  await page.locator('#language-selector').selectOption('fr');
  await page.locator('[data-action="action-generate-user"]').click({trial: true, timeout: 3000});
  await page.locator('#language-selector').selectOption('en');
  await page.setViewportSize({width: 390, height: 680});
  // The provider card above the editor grows after the user is selected.
  await page.route('**/api/providers', async route => {
    const response = await route.fetch();
    const providers = await response.json();
    const provider = providers.find(p => p.id === providerId);
    const extra = Array.from({length: 5}, (_, i) => ({...provider, id: -i - 1, name: 'Another provider'}));
    await route.fulfill({response, json: [...providers, ...extra]});
  }, {times: 1});
  await user.click();
  await page.locator('#provider-list li').nth(5).waitFor({timeout: 3000});
  await page.locator('#category-list .editor-item-name').first().waitFor();
  await page.waitForFunction(() => {
    const top = document.getElementById('user-editor').getBoundingClientRect().top;
    return top > -1 && top < 150;
  }, null, {timeout: 3000});
  await page.locator('#category-list .editor-item-name').first().click();
  await page.locator('#channel-provider-select').selectOption(String(providerId));
  const available = page.locator('#provider-channel-search');
  const assigned = page.locator('#user-channel-search');
  await available.fill('Available');
  await page.locator('#assigned-channels-header').click();
  await assertHidden(available, 'Only the chosen list should be visible on a phone');
  await assigned.fill('last');
  await page.locator('#available-channels-header').click();
  await assertHidden(assigned, 'Switching lists should hide the other search');
  if (await available.inputValue() !== 'Available' || await assigned.inputValue() !== 'last') {
    throw new Error('Each list must keep its own search');
  }
  await available.fill('');
  await page.locator('#assigned-channels-header').click();
  await assigned.fill('');
  await checkCategoryImport(page);
  await checkShareEditor(page);
  await page.locator('#tab-stalker-btn').click();
  await page.locator('#stalker-device-mac').fill('00:1A:79:00:00:42');
  await page.locator('#stalker-device-form button').click();
  await page.locator('#stalker-device-list button').first().waitFor();
  if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) {
    throw new Error('Registered device controls must fit on a phone');
  }
  await page.setViewportSize({width: 844, height: 320});
  for (const view of ['statistics', 'dashboard']) {
    await page.locator('.navbar-toggler').click();
    await page.locator('#navbarNav.collapse.show').waitFor();
    await page.locator('#nav-' + view).click();
    await page.locator('#navbarNav').waitFor({state: 'hidden', timeout: 3000});
    await page.locator('#view-' + view).waitFor();
  }
  await page.locator('#tab-stalker-btn.active').waitFor({timeout: 3000});
  await page.setViewportSize(desktop);
}

async function checkClientLogGroups(page, firstSeen, lastSeen, archiveMinute) {
  const rows = page.locator('#client-logs-tbody tr');
  const incidents = rows.filter({hasText: 'Playwright repeated incident'});
  const repeated = incidents.filter({hasText: /First fixture stack/});
  const distinct = incidents.filter({hasText: /first fixture stack/});
  await assertVisible(repeated.getByRole('cell', {name: '2', exact: true}), 'Matching client logs must show two occurrences');
  await assertVisible(distinct.getByRole('cell', {name: '1', exact: true}), 'A different stack must form its own group');
  if (await incidents.count() !== 2) throw new Error('Expected exactly two separate stack groups');

  const seenDates = await page.evaluate(timestamps => {
    const format = new Intl.DateTimeFormat(document.documentElement.lang, {dateStyle: 'medium', timeStyle: 'medium'});
    return timestamps.map(timestamp => format.format(timestamp * 1000));
  }, [firstSeen, lastSeen]);
  const cells = await repeated.getByRole('cell').allTextContents();
  if (cells[3] !== seenDates[0] || cells[4] !== seenDates[1]) throw new Error('Client log group must show first and last occurrence');

  const details = repeated.locator('details');
  const stack = details.getByText('First fixture stack', {exact: true});
  await assertHidden(stack, 'Stack text must start collapsed');
  await details.locator('summary').click();
  await assertVisible(stack, 'Opening client log details must show the stack');
  await assertVisible(details.getByText(/Playwright fixture browser/), 'Details must show the user agent');

  db.prepare('INSERT INTO client_logs (level, message, timestamp) VALUES (?, ?, ?)')
    .run('error', 'Playwright new arrival', lastSeen + 2);
  const arrival = rows.getByText('Playwright new arrival', {exact: true});
  await page.locator('#client-log-next').click();
  await assertVisible(rows.getByText('Playwright pagination 30', {exact: true}), 'Next must show older groups');
  await page.locator('#client-log-prev').click();
  await assertVisible(repeated, 'Previous must restore the first page');
  await assertHidden(arrival, 'New arrivals must not shift existing pages');

  const minute = await page.evaluate(timestamp => {
    const date = new Date(timestamp * 1000);
    return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  }, archiveMinute);
  const search = page.locator('#client-log-search');
  const level = page.locator('#client-log-level');
  const from = page.locator('#client-log-from');
  const to = page.locator('#client-log-to');
  await level.selectOption('warn');
  await from.fill(minute);
  await to.fill(minute);
  await search.fill('archived incident');
  await page.waitForFunction(() => {
    const {rows} = document.getElementById('client-logs-tbody');
    return rows.length === 1 && rows[0].cells[1]?.textContent === 'Playwright archived incident target'
      && rows[0].cells[2]?.textContent === '2';
  }, undefined, {timeout: 15000});
  await assertHidden(page.locator('#client-log-pagination'), 'A single page must hide the pagination controls');

  await search.fill('Playwright client log does not exist');
  await search.press('Enter');
  await assertVisible(rows.getByText(await page.evaluate(() => t('noLogs')), {exact: true}), 'An empty client log search must show the empty state');

  await page.locator('#client-log-reset').click();
  await assertVisible(repeated, 'Reset must restore unfiltered results');
  await assertVisible(arrival, 'Reset must include new arrivals');
  const values = await Promise.all([level.inputValue(), from.inputValue(), to.inputValue(), search.inputValue()]);
  if (values.some(Boolean)) throw new Error('Reset must clear all client log filters');
}

async function run() {
  let server;
  let browser;
  let page;
  let adminPage;
  let grantedUserPage;

  try {
    initDb(true);
    initEpgDb();

  const adminUsername = `pw_admin_${Date.now()}`;
  const userUsername = `pw_user_${Date.now()}`;
  const clientUsername = `pw_client_${Date.now()}`;
  const adminPassword = 'AdminPassword123!';
  const userPassword = 'UserPassword123!';
  const userPasswordHash = await bcrypt.hash(userPassword, 4);

  db.prepare('INSERT INTO admin_users (username, password, is_active, force_password_change) VALUES (?, ?, 1, 1)')
    .run(adminUsername, userPasswordHash);
  const userId = db.prepare(`
    INSERT INTO users (username, password, plain_password, provider_access, webui_access)
    VALUES (?, ?, ?, 0, 1)
  `).run(userUsername, userPasswordHash, encrypt(userPassword)).lastInsertRowid;
  db.prepare('INSERT INTO users (username, password) VALUES (?, ?)').run(clientUsername, userPasswordHash);
  const providerName = `Playwright Provider ${Date.now()}`;
  const providerId = Number(db.prepare(`
    INSERT INTO providers (name, url, username, password, user_id)
    VALUES (?, ?, ?, ?, ?)
  `).run(providerName, 'http://provider.example', 'upstream', encrypt('secret'), userId).lastInsertRowid);
  const listFixtures = ['live', 'movie', 'series'].map((type, index) => {
    const categoryName = `Playwright ${type} Category ${Date.now()}`;
    const categoryId = Number(db.prepare(`
      INSERT INTO user_categories (user_id, name, type)
      VALUES (?, ?, ?)
    `).run(userId, categoryName, type).lastInsertRowid);
    const channelName = `Playwright ${type} Channel ${Date.now()}`;
    const providerChannelId = Number(db.prepare(`
      INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type, metadata)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      providerId,
      1001 + index,
      channelName,
      type,
      index === 0 ? JSON.stringify({
        original_url: 'http://upstream.example/live/user:secret',
        http_headers: {Authorization: 'Bearer header-secret'},
        drm: {license_key: 'license-secret'}
      }) : null
    ).lastInsertRowid);
    const userChannelId = Number(db.prepare(`
      INSERT INTO user_channels (user_category_id, provider_channel_id, sort_order, assignment_origin)
      VALUES (?, ?, 0, 'manual')
    `).run(categoryId, providerChannelId).lastInsertRowid);
    return {type, categoryName, categoryId, channelName, providerChannelId, userChannelId};
  });
  const liveFixture = listFixtures[0];
  for (const [position, name] of [[1, 'Excluded by filter'], [2, 'Playwright last']]) {
    const channel = db.prepare(`
      INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type) VALUES (?, ?, ?, 'live')
    `).run(providerId, 2100 + position, name);
    db.prepare(`
      INSERT INTO user_channels (user_category_id, provider_channel_id, sort_order, assignment_origin)
      VALUES (?, ?, ?, 'manual')
    `).run(liveFixture.categoryId, channel.lastInsertRowid, position);
  }
  const providerOnlyChannelName = `Playwright Available Channel ${Date.now()}`;
  db.prepare(`
    INSERT INTO provider_channels (provider_id, remote_stream_id, name, stream_type)
    VALUES (?, ?, ?, 'live')
  `).run(providerId, 2001, providerOnlyChannelName);

  server = app.listen(0);
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 3000;
  const baseUrl = `http://127.0.0.1:${port}`;

  browser = await chromium.launch({ headless: true });
  await checkPlayerLayout(browser, baseUrl);
  page = await browser.newPage();
  adminPage = await browser.newPage({timezoneId: 'Asia/Kolkata'});
  grantedUserPage = await browser.newPage();

    const response = await page.goto(baseUrl, { waitUntil: 'networkidle', timeout: 15000 });
    if (!response || response.status() >= 400) {
      throw new Error(`Unexpected response status: ${response ? response.status() : 'no response'}`);
    }

    const title = await page.title();
    if (!title || !title.toLowerCase().includes('iptv-manager')) {
      throw new Error(`Unexpected page title: "${title}"`);
    }

    // Smoke-check static container that is required by the web app.
    const toastContainer = await page.$('#toast-container');
    if (!toastContainer) {
      throw new Error('Missing #toast-container in UI');
    }

    const startupErrors = [];
    const captureStartupError = error => startupErrors.push(error.message);
    page.on('pageerror', captureStartupError);
    await page.evaluate(() => localStorage.setItem('language', 'de'));
    await page.route('**/i18n.js', route => route.abort(), {times: 1});
    await login(page, baseUrl, userUsername, userPassword);
    page.off('pageerror', captureStartupError);
    if (startupErrors.length) throw new Error(`Translation retry caused browser errors: ${startupErrors.join(', ')}`);
    if (await page.locator('html').getAttribute('lang') !== 'de' ||
        await page.evaluate(() => t('ai_title')) !== 'KI-Assistent') {
      throw new Error('Translation retry must restore the saved locale and AI translations');
    }

    const offlineTranslationsPage = await browser.newPage();
    try {
      const offlineErrors = [];
      offlineTranslationsPage.on('pageerror', error => offlineErrors.push(error.message));
      await offlineTranslationsPage.route('**/i18n.js', route => route.abort());
      let stalledRetry = false;
      await offlineTranslationsPage.route('**/i18n.js?retry=*', () => { stalledRetry = true; });
      await offlineTranslationsPage.goto(baseUrl, {waitUntil: 'domcontentloaded'});
      await assertVisible(offlineTranslationsPage.getByRole('alert').filter({hasText: 'Could not load translations'}),
        'The Web UI must explain when a retry for translations stalls');
      if (!stalledRetry) throw new Error('The translation retry was not requested');
      if (offlineErrors.length) throw new Error(`Missing translations caused browser errors: ${offlineErrors.join(', ')}`);
    } finally {
      await offlineTranslationsPage.close();
    }

    const languageSelector = page.locator('#language-selector');
    await page.waitForFunction(() => {
      const flag = document.getElementById('language-flag');
      return flag?.getAttribute('src') === 'flags/de.svg' && flag.complete && flag.naturalWidth > 0;
    });
    await languageSelector.selectOption('en');
    await assertHidden(page.locator('#user-section'), 'Regular users must not see User Management');
    await assertHidden(page.locator('#maintenance-jobs'), 'Regular users must not see maintenance jobs');
    await assertHidden(page.locator('#provider-section'), 'Provider section must be hidden by default');
    const providerResponse = await page.evaluate(async () => {
      const token = localStorage.getItem('jwt_token');
      const response = await fetch('/api/providers', {headers: {Authorization: `Bearer ${token}`}});
      return {status: response.status, body: await response.json()};
    });
    if (providerResponse.status !== 200) throw new Error(`Expected provider options, got ${providerResponse.status}`);
    if (providerResponse.body.some(provider => 'url' in provider || 'username' in provider || 'epg_url' in provider)) {
      throw new Error('Provider details must stay hidden when provider access is disabled');
    }
    const restrictedCatalogResponse = await page.evaluate(async ({providerId}) => {
      const token = localStorage.getItem('jwt_token');
      const response = await fetch(`/api/providers/${providerId}/channels?type=live&page=1&limit=50`, {
        headers: {Authorization: `Bearer ${token}`}
      });
      return {status: response.status, body: await response.json()};
    }, {providerId});
    if (restrictedCatalogResponse.status !== 200) {
      throw new Error(`Expected restricted provider catalog, got ${restrictedCatalogResponse.status}`);
    }
    const restrictedCatalog = Array.isArray(restrictedCatalogResponse.body)
      ? restrictedCatalogResponse.body
      : restrictedCatalogResponse.body.channels;
    if (!Array.isArray(restrictedCatalog) || restrictedCatalog.some(channel => 'metadata' in channel || JSON.stringify(channel).includes('secret'))) {
      throw new Error('Provider channel metadata must stay hidden when provider access is disabled');
    }
    await assertVisible(page.locator('#user-details-content'), 'Regular users must retain list editing details');
    const category = page.locator('#category-list').getByText(liveFixture.categoryName, {exact: true});
    await category.waitFor({state: 'visible', timeout: 15000});
    await category.click();
    await page.locator('#user-channel-list').getByText(liveFixture.channelName, {exact: true}).waitFor({state: 'visible', timeout: 15000});
    const search = page.locator('#user-channel-search');
    const assigned = page.locator('#user-channel-list li[data-id]');
    await search.fill('Playwright');
    await assigned.filter({hasText: 'Excluded by filter'}).waitFor({state: 'detached'});
    const reordered = page.waitForResponse(response =>
      response.url().endsWith(`/user-categories/${liveFixture.categoryId}/channels/reorder`) && response.request().method() === 'PUT',
      {timeout: 10000});
    await Promise.all([
      reordered.then(response => { if (!response.ok()) throw new Error('Filtered reorder failed'); }),
      assigned.filter({hasText: 'Playwright last'}).locator('.drag-handle')
        .dragTo(assigned.first(), {targetPosition: {x: 30, y: 4}})
    ]);
    await search.fill('');
    await assigned.filter({hasText: 'Excluded by filter'}).waitFor({state: 'visible'});
    const order = db.prepare(`
      SELECT pc.name, uc.sort_order FROM user_channels uc JOIN provider_channels pc ON pc.id = uc.provider_channel_id
      WHERE uc.user_category_id = ? ORDER BY uc.sort_order
    `).all(liveFixture.categoryId);
    for (const [index, name] of ['Playwright last', 'Excluded by filter', liveFixture.channelName].entries()) {
      if (order[index]?.name !== name || order[index].sort_order !== index ||
          !(await assigned.nth(index).innerText()).includes(name) ||
          await assigned.nth(index).locator('input[type=number]').inputValue() !== String(index + 1)) {
        throw new Error('Filtered drag must preserve hidden positions in the dashboard and database');
      }
    }
    await page.locator(`#channel-provider-select option[value="${providerId}"]`)
      .waitFor({state: 'attached', timeout: 15000});
    await page.locator('#channel-provider-select').selectOption(String(providerId));
    const availableChannel = page.locator('#provider-channel-list li').filter({hasText: providerOnlyChannelName});
    await availableChannel.waitFor({state: 'visible', timeout: 15000});
    await availableChannel.getByRole('button').click();
    await page.locator('#user-channel-list').getByText(providerOnlyChannelName, {exact: true})
      .waitFor({state: 'visible', timeout: 15000});
    for (const fixture of listFixtures.slice(1)) {
      await page.locator(`label[for="cat-filter-${fixture.type}"]`).click();
      const typeCategory = page.locator('#category-list').getByText(fixture.categoryName, {exact: true});
      await typeCategory.waitFor({state: 'visible', timeout: 15000});
      await typeCategory.click();
      await page.locator('#user-channel-list').getByText(fixture.channelName, {exact: true}).waitFor({state: 'visible', timeout: 15000});
    }
    const listEditStatuses = await page.evaluate(async ({categoryId, userChannelId}) => {
      const token = localStorage.getItem('jwt_token');
      const headers = {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'};
      const [categoryResponse, channelResponse] = await Promise.all([
        fetch(`/api/user-categories/${categoryId}`, {
          method: 'PUT',
          headers,
          body: JSON.stringify({name: 'Edited Playwright Category'})
        }),
        fetch(`/api/user-channels/${userChannelId}`, {
          method: 'PUT',
          headers,
          body: JSON.stringify({custom_name: 'Edited Playwright Channel'})
        })
      ]);
      return [categoryResponse.status, channelResponse.status];
    }, {categoryId: liveFixture.categoryId, userChannelId: liveFixture.userChannelId});
    if (listEditStatuses.some(status => status !== 200)) {
      throw new Error(`Regular user list editing failed: ${listEditStatuses.join(', ')}`);
    }

    await assertVisible(page.locator('#nav-epg-mapping'), 'Regular users must retain EPG Mapping');
    await page.locator('#nav-epg-mapping').click();
    await page.locator(`#epg-mapping-category-select option[value="${liveFixture.categoryId}"]`)
      .waitFor({state: 'attached', timeout: 15000});
    await page.locator('#epg-mapping-category-select').selectOption(String(liveFixture.categoryId));
    await page.locator('#epg-mapping-tbody').getByText(liveFixture.channelName, {exact: true})
      .waitFor({state: 'visible', timeout: 15000});
    const mappingStatuses = await page.evaluate(async ({providerChannelId}) => {
      const token = localStorage.getItem('jwt_token');
      const response = await fetch('/api/mapping/manual', {
        method: 'POST',
        headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
        body: JSON.stringify({provider_channel_id: providerChannelId, epg_channel_id: 'playwright-epg-channel'})
      });
      return response.status;
    }, liveFixture);
    if (mappingStatuses !== 200) throw new Error(`Regular user EPG mapping failed: ${mappingStatuses}`);

    const signInForChange = async () => {
      await adminPage.locator('#login-username').fill(adminUsername);
      await adminPage.locator('#login-password').fill(userPassword);
      await adminPage.locator('#login-password').press('Enter');
      await waitForModal(adminPage, 'change-password-modal');
    };
    await adminPage.goto(baseUrl);
    await signInForChange();
    await adminPage.reload();
    await waitForModal(adminPage, 'change-password-modal');
    await assertVisible(adminPage.locator('#mandatory-password-notice'), 'First login must require a password change after reload');
    const restricted = await adminPage.evaluate(async () => {
      const response = await fetch('/api/users', {headers: {Authorization: 'Bearer ' + localStorage.getItem('jwt_token')}});
      return response.status;
    });
    if (restricted !== 403) throw new Error('Pending password change allowed administration');
    await adminPage.keyboard.press('Escape');
    await waitForModal(adminPage, 'login-modal');
    if (await adminPage.evaluate(() => localStorage.getItem('jwt_token'))) throw new Error('Cancelled first login retained credentials');
    await signInForChange();
    await adminPage.locator('#old-password').fill(userPassword);
    await adminPage.locator('#new-password').fill(userPassword);
    await adminPage.locator('#confirm-password').fill(userPassword);
    await adminPage.locator('#change-password-btn').click();
    await assertVisible(adminPage.locator('#change-password-error'), 'Reusing the initial password must keep the dialog open');
    await adminPage.locator('#new-password').fill(adminPassword);
    await adminPage.locator('#confirm-password').fill(adminPassword);
    await adminPage.locator('#change-password-btn').click();
    await waitForModal(adminPage, 'login-modal');
    await assertVisible(adminPage.locator('#change-password-success'), 'Password change must return to login');

    const epgSourcesRoute = '**/api/epg-sources';
    await adminPage.route(epgSourcesRoute, route => route.fulfill({json: []}));
    await login(adminPage, baseUrl, adminUsername, adminPassword);
    await assertHidden(adminPage.locator('#maintenance-jobs'), 'Empty background tasks must stay hidden despite Bootstrap card styles');
    await assertVisible(adminPage.locator('#user-section'), 'Admins must see User Management');
    await adminPage.locator('[data-action="action-show-otp"]').click();
    await waitForModal(adminPage, 'otp-modal');
    await adminPage.locator('#otp-qr-code').waitFor();
    await adminPage.locator('#otp-verify-input').fill('12345');
    if (await adminPage.locator('#otp-verify-input').evaluate(el => el.checkValidity())) throw new Error('Incomplete code allowed');
    await adminPage.keyboard.press('Escape');
    if (await adminPage.locator('#otp-qr-code[src], #otp-modal[data-secret], #otp-secret-text:not(:empty)').count() ||
        await adminPage.locator('#otp-verify-input').inputValue()) throw new Error('Closed dialog retained OTP credentials');
    await adminPage.locator('#epg-sources-list button').click();
    const addEpgSourceModal = adminPage.locator('#add-epg-source-modal');
    await waitForModal(adminPage, 'add-epg-source-modal');
    await addEpgSourceModal.locator('.btn-close').click();
    await assertHidden(addEpgSourceModal, 'The add-source dialog must close');
    await adminPage.unroute(epgSourcesRoute);
    // The ephemeral smoke server intentionally has no scheduler: acceptance is
    // persisted and displayed as queued, without fetching the fake provider.
    await adminPage.evaluate(async ({providerId, userId}) => {
      await enqueueMaintenanceJob(`/api/providers/${providerId}/sync`, {user_id: userId});
    }, {providerId, userId});
    await assertVisible(adminPage.locator('#maintenance-jobs'), 'Accepted job must be visible');
    await adminPage.waitForFunction(() => document.getElementById('maintenance-jobs-list').textContent.includes(t('maintenanceQueued')));
    await adminPage.reload({waitUntil: 'domcontentloaded'});
    await adminPage.waitForFunction(() => document.getElementById('maintenance-jobs-list').textContent.includes(t('maintenanceQueued')));
    const queued = db.prepare("SELECT COUNT(*) AS count FROM maintenance_jobs WHERE status='queued'").get();
    if (queued.count !== 1) throw new Error('Queued job must survive browser reload without duplication');

    const userRow = adminPage.locator('#user-list li').filter({hasText: userUsername});
    await userRow.waitFor({state: 'visible', timeout: 15000});
    const clientRow = adminPage.locator('#user-list li').filter({hasText: clientUsername});
    await checkStatisticsPolling(adminPage);
    await checkMobileManager(adminPage, userRow.getByText(userUsername, {exact: false}).first(), providerId);
    await adminPage.locator('#tab-xtream-btn').click();
    await adminPage.locator('[data-toggle-password="xtream-pass"]').click();
    await adminPage.route('**/api/providers', route => route.fulfill({
      status: 503, json: {error: 'Test provider outage'}
    }), {times: 1});
    await clientRow.getByText(clientUsername, {exact: false}).click();
    if (await adminPage.locator('#editing-share-banner').isVisible() || await adminPage.locator('#share-name').inputValue()) {
      throw new Error('Previous share carried over to a different user');
    }
    await adminPage.getByText('Test provider outage').waitFor({timeout: 3000});
    if (await adminPage.locator('#provider-list button').count()) {
      throw new Error('Switching users must clear the previous provider actions even if the request fails');
    }
    const notice = adminPage.locator('#xtream-password-unavailable');
    await assertVisible(notice, 'Missing client password must show recovery instructions');
    const secretFields = adminPage.locator('#xtream-pass, #epg-url, #m3u-link');
    const actions = adminPage.locator('#tab-xtream fieldset button');
    if (await secretFields.evaluateAll(fields => fields.some(field => field.value || !field.matches(':disabled'))) ||
        await actions.evaluateAll(buttons => buttons.length !== 5 || buttons.some(button => !button.matches(':disabled')))) {
      throw new Error('Unavailable credentials must be cleared and disabled');
    }
    await clientRow.locator('button[aria-label="Edit User"]').click();
    await waitForModal(adminPage, 'edit-user-modal');
    const restoredPassword = 'Restored&+?123';
    await adminPage.locator('#edit-user-password').fill(restoredPassword);
    await adminPage.locator('#edit-user-form button[type="submit"]').click();
    await assertHidden(notice, 'Resetting the password must refresh the selected user');
    const playlist = new URL(await adminPage.locator('#m3u-link').inputValue());
    if (playlist.searchParams.get('username') !== clientUsername || playlist.searchParams.get('password') !== restoredPassword) {
      throw new Error('Password reset must regenerate the playlist link');
    }
    await userRow.getByText(userUsername, {exact: false}).first().click();
    if (await adminPage.locator('#xtream-pass').inputValue() !== userPassword ||
        await adminPage.locator('#xtream-pass').getAttribute('type') !== 'password' ||
        await actions.evaluateAll(buttons => buttons.some(button => button.matches(':disabled')))) {
      throw new Error('Switching users must restore copy actions and hide the password');
    }
    await adminPage.locator('#tab-channels-btn').click();
    await adminPage.locator(`#channel-provider-select option[value="${providerId}"]`)
      .waitFor({state: 'attached', timeout: 15000});
    await adminPage.locator('#channel-provider-select').selectOption(String(providerId));
    await adminPage.locator('#provider-channel-list').getByText(liveFixture.channelName, {exact: true})
      .waitFor({state: 'visible', timeout: 15000});
    await adminPage.locator('#nav-epg-mapping').click();
    await adminPage.locator(`#epg-mapping-provider-select option[value="${providerId}"]`)
      .waitFor({state: 'attached', timeout: 15000});
    await adminPage.locator('#epg-mapping-provider-select').selectOption(String(providerId));
    await adminPage.locator('#epg-mapping-tbody').getByText(liveFixture.channelName, {exact: true})
      .waitFor({state: 'visible', timeout: 15000});
    const desktop = adminPage.viewportSize();
    await adminPage.setViewportSize({width: 375, height: 640});
    if (await adminPage.locator('#view-epg-mapping th').evaluateAll(headers =>
      headers.some(header => header.scrollWidth > header.clientWidth))) {
      throw new Error('Mobile EPG headings must not overlap');
    }
    await adminPage.setViewportSize(desktop);
    // Reload recovers the accepted mapping job without submitting another request.
    let mappingStatus = 'running';
    let mappingStarts = 0;
    await adminPage.route('**/api/mapping/auto', async route => {
      mappingStarts++;
      await route.fulfill({json: {job_id: 'reload-proof'}});
    });
    await adminPage.route('**/api/mapping/jobs/reload-proof', route => route.fulfill({json: {
      status: mappingStatus, progress: mappingStatus === 'running' ? 42 : 100, matched: 7
    }}));
    adminPage.once('dialog', dialog => dialog.accept());
    await adminPage.locator('#auto-map-btn').click();
    await adminPage.waitForFunction(() => document.getElementById('epg-mapping-job-bar')?.textContent === '42%');
    await adminPage.reload({waitUntil: 'networkidle'});
    await adminPage.waitForFunction(() => document.getElementById('epg-mapping-job-bar')?.textContent === '42%');
    if (mappingStarts !== 1) throw new Error('Reload submitted another EPG mapping request');
    mappingStatus = 'completed';
    await adminPage.waitForFunction(() => document.getElementById('epg-mapping-job-bar')?.textContent === '100%');
    await adminPage.waitForFunction(() => !Object.keys(sessionStorage).some(key => key.startsWith('epg-mapping-job:')));
    await adminPage.unroute('**/api/mapping/auto');
    await adminPage.unroute('**/api/mapping/jobs/reload-proof');
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run('geoip_license_key', 'playwright-private-license');
    const clientLogIcons = {
      error: 'x-circle-fill', warn: 'exclamation-triangle-fill', info: 'info-circle-fill',
      debug: 'bug-fill', legacy: 'journal-text'
    };
    const logTime = Math.floor(Date.now() / 1000);
    const firstSeen = logTime - 121;
    const lastSeen = logTime - 1;
    const archiveMinute = Math.floor(logTime / 60) * 60 - 7200;
    const addLog = db.prepare('INSERT INTO client_logs (level, message, timestamp, stack, user_agent) VALUES (?, ?, ?, ?, ?)');
    for (const level of Object.keys(clientLogIcons)) {
      addLog.run(level, `Playwright client log ${level}`, logTime, null, null);
    }
    addLog.run('error', 'Playwright repeated incident', firstSeen, 'First fixture stack', 'Earlier fixture browser');
    addLog.run('error', 'Playwright repeated incident', lastSeen, 'First fixture stack', 'Playwright fixture browser');
    addLog.run('error', 'Playwright repeated incident', lastSeen, 'first fixture stack', 'Different fixture browser');
    for (let index = 0; index < 101; index++) {
      addLog.run('info', `Playwright pagination ${index}`, logTime - 110 + index, null, null);
    }
    for (const time of [archiveMinute, archiveMinute + 59]) {
      addLog.run('warn', 'Playwright archived incident target', time, null, null);
    }
    addLog.run('warn', 'Playwright archived incident target', archiveMinute - 1, null, null);
    addLog.run('info', 'Playwright archived incident wrong level', archiveMinute + 1, null, null);
    addLog.run('warn', 'Playwright separate fixture', archiveMinute + 1, null, null);
    await userRow.getByText(userUsername, {exact: false}).first().click();
    await adminPage.locator('#tab-stalker-btn').click();
    await adminPage.locator('#tab-stalker.show').waitFor();
    await adminPage.locator('#nav-security').click();
    await adminPage.waitForFunction(() => document.getElementById('setting-geoip-license-key').value === 'playwright-private-license');
    for (const [level, icon] of Object.entries(clientLogIcons)) {
      const row = adminPage.locator('#client-logs-tbody tr').filter({hasText: `Playwright client log ${level}`});
      const cell = row.getByRole('cell', {name: level, exact: true});
      await assertVisible(cell.locator(`.bi-${icon}[aria-hidden="true"]`), `Missing icon for client log level ${level}`);
    }
    await checkClientLogGroups(adminPage, firstSeen, lastSeen, archiveMinute);
    let releaseSettings, settingsStarted;
    const heldSettings = new Promise(resolve => { releaseSettings = resolve; });
    const startedSettings = new Promise(resolve => { settingsStarted = resolve; });
    await adminPage.route('**/api/settings', async route => {
      const response = await route.fetch();
      settingsStarted();
      await heldSettings;
      await route.fulfill({response});
    });
    await adminPage.route('**/api/client-logs/search', async route => {
      try {
        const response = await route.fetch();
        await heldSettings;
        await route.fulfill({response});
      } catch (error) {
        if (!route.request().failure()) throw error;
      }
    }, {times: 1});
    const startedClientLogs = adminPage.waitForRequest('**/api/client-logs/search', {timeout: 15000});
    await adminPage.evaluate(() => { window.privacyPendingLoad = loadSecurity(); });
    const [clientLogRequest] = await Promise.all([startedClientLogs, startedSettings]);
    const cancelledClientLogs = adminPage.waitForEvent('requestfailed', {
      predicate: request => request === clientLogRequest, timeout: 15000
    });
    await adminPage.locator('[data-action="action-logout"]').click();
    await waitForModal(adminPage, 'login-modal');
    await login(adminPage, baseUrl, userUsername, userPassword, {reload: false});
    releaseSettings();
    await Promise.all([cancelledClientLogs, adminPage.evaluate(() => window.privacyPendingLoad)]);
    await adminPage.unroute('**/api/settings');
    await assertHidden(adminPage.locator('#view-security'), 'Logout must hide the previous privileged view');
    await assertVisible(adminPage.locator('#view-dashboard'), 'The next account must start on the dashboard');
    await assertVisible(adminPage.locator('#tab-channels.active'), 'Regular users must not start on a hidden admin tab');
    await assertHidden(adminPage.locator('#tab-stalker'), 'Hide device management after logout');
    await adminPage.locator('#tab-channels-btn').press('End');
    await assertVisible(adminPage.locator('#tab-hdhr.active'), 'Keyboard navigation must skip the admin tab');
    await assertVisible(adminPage.locator('#hdhr-contact-admin'), 'Self-service profiles must direct users to their administrator');
    await assertHidden(adminPage.locator('#hdhr-disabled-section'), 'Self-service profiles cannot determine device status');
    if (await adminPage.locator('#hdhr-url').inputValue()) throw new Error('Device URL leaked into self-service profile');
    await adminPage.locator('#tab-hdhr-btn').press('Home');
    if (await adminPage.locator('#setting-geoip-license-key').inputValue()) throw new Error('Prior-session license key leaked into the next session');
    if (await adminPage.locator('#security-logs-tbody tr, #client-logs-tbody tr').count()) throw new Error('Prior-session logs leaked into the next session');
    await assertHidden(adminPage.locator('#provider-section'), 'Logout must clear provider access UI');
    await assertHidden(adminPage.locator('#epg-mapping-provider-container'), 'Logout must clear provider EPG UI');
    if (await adminPage.locator(`#epg-mapping-provider-select option[value="${providerId}"]`).count()) {
      throw new Error('Provider EPG options leaked into the next normal-user session');
    }
    if (await adminPage.locator('#provider-channel-list').getByText(liveFixture.channelName, {exact: true}).count()) {
      throw new Error('Provider catalog leaked into the next normal-user session');
    }
    await adminPage.locator('#nav-epg-mapping').click();
    await adminPage.locator(`#epg-mapping-category-select option[value="${liveFixture.categoryId}"]`)
      .waitFor({state: 'attached', timeout: 15000});
    await adminPage.locator('#epg-mapping-category-select').selectOption(String(liveFixture.categoryId));
    await adminPage.locator('#epg-mapping-tbody').getByText(liveFixture.channelName, {exact: true})
      .waitFor({state: 'visible', timeout: 15000});

    await adminPage.locator('[data-action="action-logout"]').click();
    await waitForModal(adminPage, 'login-modal');
    await login(adminPage, baseUrl, adminUsername, adminPassword, {reload: false});
    await adminPage.locator('#nav-dashboard').click();
    await adminPage.locator('#view-dashboard').waitFor({state: 'visible', timeout: 15000});
    await assertVisible(adminPage.locator('#user-section'), 'Admins must see User Management after relogin');
    await userRow.waitFor({state: 'visible', timeout: 15000});
    await userRow.locator('button[aria-label="Edit User"]').click();
    if (await adminPage.locator('#edit-user-provider-access').isChecked()) {
      throw new Error('Provider access must be disabled by default');
    }
    await adminPage.locator('#edit-user-provider-access').check();
    await Promise.all([
      adminPage.waitForResponse(response => response.url().includes(`/api/users/${userId}`) && response.request().method() === 'PUT'),
      adminPage.locator('#edit-user-form button[type="submit"]').click()
    ]);

    await login(grantedUserPage, baseUrl, userUsername, userPassword);
    await assertHidden(grantedUserPage.locator('#user-section'), 'Regular users must not see User Management after grant');
    await assertVisible(grantedUserPage.locator('#provider-section'), 'Granted users must see the Provider section');
    await assertVisible(grantedUserPage.locator('#nav-epg-mapping'), 'Granted users must retain EPG Mapping');
    await grantedUserPage.locator('#provider-list').getByText(providerName).waitFor({state: 'visible', timeout: 15000});

    const revokeStatus = await adminPage.evaluate(async ({userId}) => {
      const token = localStorage.getItem('jwt_token');
      const response = await fetch(`/api/users/${userId}`, {
        method: 'PUT',
        headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
        body: JSON.stringify({provider_access: false})
      });
      return response.status;
    }, {userId});
    if (revokeStatus !== 200) throw new Error(`Provider access revoke failed: ${revokeStatus}`);

    await grantedUserPage.locator(`#channel-provider-select option[value="${providerId}"]`)
      .waitFor({state: 'attached', timeout: 15000});
    await grantedUserPage.locator('#channel-provider-select').selectOption(String(providerId));
    await grantedUserPage.locator('#provider-channel-list').getByText(liveFixture.channelName, {exact: true})
      .waitFor({state: 'visible', timeout: 15000});
    if (await grantedUserPage.locator('#provider-channel-search').isDisabled()) {
      throw new Error('Provider catalog search must remain usable after permission refresh');
    }
    await assertHidden(grantedUserPage.locator('#provider-section'), 'Revoked users must lose the Provider section after catalog refresh');

    const deniedProviderMapping = await grantedUserPage.evaluate(async ({providerId}) => {
      try {
        await window.fetchJSON(`/api/mapping/${providerId}`);
        return {message: 'unexpected success', token: Boolean(localStorage.getItem('jwt_token'))};
      } catch (error) {
        return {message: error.message, token: Boolean(localStorage.getItem('jwt_token'))};
      }
    }, {providerId});
    if (deniedProviderMapping.message !== 'Access denied' || !deniedProviderMapping.token) {
      throw new Error(`Provider permission refresh must preserve the login session: ${JSON.stringify(deniedProviderMapping)}`);
    }
    await assertHidden(grantedUserPage.locator('#login-modal'), 'Provider denial must not show the login modal');
    await assertHidden(grantedUserPage.locator('#provider-section'), 'Revoked users must lose the Provider section');
    await assertVisible(grantedUserPage.locator('#user-details-content'), 'Provider denial must preserve list editing');

    const ownershipChangeStatus = await adminPage.evaluate(async ({providerId}) => {
      const token = localStorage.getItem('jwt_token');
      const response = await fetch(`/api/providers/${providerId}`, {
        method: 'PUT',
        headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
        body: JSON.stringify({
          name: 'Reassigned Playwright Provider',
          url: 'http://provider.example',
          username: 'upstream',
          password: 'secret',
          epg_url: 'http://provider.example/epg.xml',
          user_id: null,
          epg_enabled: false,
          max_connections: 1
        })
      });
      return response.status;
    }, {providerId});
    if (ownershipChangeStatus !== 200) throw new Error(`Provider ownership change failed: ${ownershipChangeStatus}`);

    const ownershipDeniedResponse = grantedUserPage.waitForResponse(response =>
      response.url().includes(`/api/providers/${providerId}/channels`) && response.status() === 403
    );
    await grantedUserPage.locator('#channel-provider-select').evaluate((select, value) => {
      select.value = String(value);
      select.dispatchEvent(new Event('change', {bubbles: true}));
    }, providerId);
    await ownershipDeniedResponse;
    await grantedUserPage.locator(`#channel-provider-select option[value="${providerId}"]`)
      .waitFor({state: 'detached', timeout: 15000});
    if (await grantedUserPage.locator('#provider-channel-list').getByText(liveFixture.channelName, {exact: true}).count()) {
      throw new Error('Ownership denial must clear stale provider catalog rows');
    }

    const restoreOwnershipStatus = await adminPage.evaluate(async ({providerId, userId}) => {
      const token = localStorage.getItem('jwt_token');
      const response = await fetch(`/api/providers/${providerId}`, {
        method: 'PUT',
        headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
        body: JSON.stringify({
          name: 'Playwright Provider',
          url: 'http://provider.example',
          username: 'upstream',
          password: 'secret',
          epg_url: 'http://provider.example/epg.xml',
          user_id: userId,
          epg_enabled: false,
          max_connections: 1
        })
      });
      return response.status;
    }, {providerId, userId});
    if (restoreOwnershipStatus !== 200) throw new Error(`Provider ownership restore failed: ${restoreOwnershipStatus}`);

    await grantedUserPage.locator('#nav-epg-mapping').click();
    await grantedUserPage.locator(`#epg-mapping-category-select option[value="${liveFixture.categoryId}"]`)
      .waitFor({state: 'attached', timeout: 15000});
    await grantedUserPage.locator('#epg-mapping-category-select').selectOption(String(liveFixture.categoryId));
    await grantedUserPage.locator('#epg-mapping-tbody').getByText(liveFixture.channelName, {exact: true})
      .waitFor({state: 'visible', timeout: 15000});
  } finally {
    for (const currentPage of [page, adminPage, grantedUserPage]) {
      try { await currentPage?.close(); } catch {}
    }
    try { await browser?.close(); } catch {}
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    cleanupSmokeData();
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
