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

    // At Bootstrap's tablet breakpoint the sidebar toggle is hidden.
    const sidebar = page.locator('#channel-sidebar');
    assert.equal((await sidebar.boundingBox()).x, 0, 'Tablet users must be able to reach the channels');
    assert.ok((await page.locator('#search-input').boundingBox()).width >= 90, 'Search must remain usable');
    await sidebar.locator('button').click();
    assert.equal(await page.locator('.channel-row').count(), channels.length);

    const marker = page.locator('#current-time-indicator');
    await marker.waitFor();
    await page.locator('#epg-next-day').click();
    await marker.waitFor({ state: 'hidden' });
    await page.locator('#epg-now').click();
    await marker.waitFor();

    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForFunction(() => document.querySelector('#channel-sidebar').getBoundingClientRect().right <= 0);
    await page.locator('#sidebar-toggle').click();
    await page.waitForFunction(() => document.querySelector('#channel-sidebar').getBoundingClientRect().left === 0);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}
