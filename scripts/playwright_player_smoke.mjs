import assert from 'node:assert/strict';

export async function checkPlayerLayout(browser, baseUrl) {
  const page = await browser.newPage({ viewport: { width: 768, height: 800 }, hasTouch: true });
  try {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const channels = Array.from({ length: 201 }, (_, i) => ({ name: `Channel ${i}`, epg_id: String(i) }));
    channels[0].url = '/live/token/auth/1.m3u8';
    await page.route('**/vendor/cast/**', route => route.fulfill({ body: '' }));
    await page.route('**/api/player/channels.json*', route => {
      const type = new URL(route.request().url()).searchParams.get('type');
      return route.fulfill({ json: channels.map(channel => ({ ...channel, type })) });
    });
    await page.route('**/api/epg/schedule*', route => route.fulfill({ json: {} }));
    await page.goto(`${baseUrl}/player.html?token=fixture`);
    await page.locator('.channel-row').first().waitFor();

    const sidebar = page.locator('#channel-sidebar');
    assert.equal((await sidebar.boundingBox()).x, 0, 'Tablet users must be able to reach the channels');
    assert.ok((await page.locator('#search-input').boundingBox()).width >= 90, 'Search must remain usable');
    await sidebar.locator('button').click();
    assert.equal(await page.locator('.channel-row').count(), channels.length);

    const marker = page.locator('#current-time-indicator');
    const firstChannel = () => sidebar.evaluate(el =>
      Math.floor(el.scrollTop / el.querySelector('.channel-row').offsetHeight));
    await sidebar.evaluate(el => { el.scrollTop = 100 * el.querySelector('.channel-row').offsetHeight; });
    await page.locator('#guide-toggle').click();
    await marker.waitFor();
    assert.equal(await firstChannel(), 100, 'Opening the guide must preserve the visible channel');
    await page.locator('#guide-toggle').click();
    assert.equal(await firstChannel(), 100, 'Returning to channels must preserve the visible channel');
    await page.locator('#guide-toggle').click();
    await page.locator('#epg-next-day').click();
    await marker.waitFor({ state: 'hidden' });
    await page.locator('#epg-now').click();
    await marker.waitFor();

    await page.locator('#guide-toggle').click();
    const video = page.locator('#video');
    for (const [width, height, minVideoHeight] of [[854, 480, 300], [667, 300, 200], [568, 256, 160]]) {
      await page.setViewportSize({width, height});
      assert.ok((await video.boundingBox()).x >= (await sidebar.boundingBox()).width);
      assert.ok((await video.boundingBox()).height >= minVideoHeight);
    }
    await page.setViewportSize({ width: 390, height: 650 });
    const checkPortrait = async list => {
      const {width, height} = await video.boundingBox();
      assert.ok(Math.abs(height - width * 9 / 16) < 1, `Long catalogs must leave a 16:9 player, got ${width} × ${height}`);
      assert.ok(await list.evaluate(el => el.clientHeight >= 96 && el.scrollHeight > el.clientHeight));
    };
    await checkPortrait(sidebar);
    assert.ok((await sidebar.boundingBox()).y >= (await video.boundingBox()).height);
    assert.ok((await sidebar.boundingBox()).width >= 380);
    await page.locator('#guide-toggle').click();
    await marker.waitFor();
    assert.ok((await sidebar.boundingBox()).width >= 130);
    await checkPortrait(sidebar);
    await page.setViewportSize({ width: 864, height: 304 });
    const guide = await sidebar.boundingBox();
    assert.ok(guide.height >= 96 && guide.y + guide.height <= 304, 'Show at least two complete rows in landscape');
    await page.setViewportSize({ width: 390, height: 650 });
    await page.locator('#guide-toggle').click();
    const search = page.locator('#search-input');
    await search.fill('Channel 0');
    await search.press('Enter');
    assert.ok(await search.evaluate(el => document.activeElement !== el), 'Dismiss the keyboard after search');
    await page.locator('#search-input-clear').waitFor();
    for (const response of [
      { status: 403 },
      { body: '#EXTM3U\n' },
      { body: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=200000,CODECS="xxv9"\nabc.m3u8' }
    ]) {
      await page.route('**/live/token/auth/1.m3u8*', route => route.fulfill(response), { times: 1 });
      await page.locator('.channel-row').first().click();
      await page.locator('#playback-retry').waitFor({ timeout: 5000 });
      assert.equal(await page.locator('#transcode-switch').isChecked(), false);
      await page.locator('#playback-stop').click();
    }
    await page.locator('#player-tabs [data-type="movie"]').click();
    await page.locator('.vod-item').first().waitFor();
    await checkPortrait(page.locator('#list-view'));

    await page.keyboard.press('ArrowRight');
    const series = page.locator('#player-tabs [data-type="series"]');
    assert.ok(await series.evaluate(el => el === document.activeElement && el.getAttribute('aria-selected') === 'true'));
    await search.fill('Channel 0');
    const folder = page.locator('.vod-item');
    await page.waitForFunction(() => document.querySelectorAll('.vod-item').length === 1);
    const back = page.locator('#list-view button');
    await page.route('**/player_api.php?*', route => route.fulfill({ status: 503 }), { times: 1 });
    await folder.press('Enter');
    await page.locator('#list-view [role="alert"]').waitFor({ timeout: 3000 });
    await back.click();
    assert.equal(await search.inputValue(), 'Channel 0');
    assert.ok(await folder.evaluate(el => document.activeElement === el));
    await page.route('**/player_api.php?*', route => route.fulfill({ json: {
      info: { name: 'LongTitle'.repeat(12), cover: '/missing.png' }, episodes: {}
    }}), { times: 1 });
    await folder.tap();
    await page.locator('#list-view h5').waitFor();
    await page.locator('#list-view img').waitFor({ state: 'hidden', timeout: 3000 });
    assert.ok(await page.locator('#list-view').evaluate(el => el.scrollWidth <= el.clientWidth));
    await back.click();

    let userId = 1;
    await page.route('**/api/player/session', route => route.fulfill({ json: {id: userId} }));
    await page.route('**/api/player/channels.json*', route => route.fulfill({ json: [
      { type: 'live', name: 'Catalog ' + userId }
    ] }));
    await page.goto(`${baseUrl}/player.html`);
    await page.getByText('Catalog 1', {exact: true}).first().waitFor();
    userId = 2;
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', {persisted: true})));
    await page.getByText('Catalog 2', {exact: true}).first().waitFor({timeout: 5000});
    assert.equal(await page.getByText('Catalog 1').count(), 0, 'Discard catalogs from another device login');
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}
