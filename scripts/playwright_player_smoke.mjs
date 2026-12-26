import assert from 'node:assert/strict';

export async function checkPlayerLayout(browser, baseUrl) {
  const page = await browser.newPage({ viewport: { width: 768, height: 800 } });
  try {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const channels = Array.from({ length: 201 }, (_, i) => ({ type: 'live', name: `Channel ${i}`, epg_id: String(i) }));
    await page.route('**/vendor/cast/**', route => route.fulfill({ body: '' }));
    await page.route('**/api/player/channels.json*', route => route.fulfill({ json: channels }));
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
    await page.setViewportSize({ width: 854, height: 480 });
    assert.ok((await video.boundingBox()).x >= (await sidebar.boundingBox()).width);
    assert.ok((await video.boundingBox()).height >= 300);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok((await sidebar.boundingBox()).y >= (await video.boundingBox()).height);
    assert.ok((await sidebar.boundingBox()).width >= 380);
    await page.locator('#guide-toggle').click();
    await marker.waitFor();
    assert.ok((await sidebar.boundingBox()).width >= 130);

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
