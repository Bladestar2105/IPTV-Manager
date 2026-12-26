import assert from 'node:assert/strict';
import { checkSegment } from './live_hls_smoke.mjs';
import { generateSecret, generateSync } from 'otplib';

async function credentials(page, username, password, secret) {
  await page.fill('#username', username);
  await page.fill('#password', password);
  await page.click('#sign-in');
  await page.locator('#otp').waitFor();
  await page.fill('#otp', generateSync({secret}));
  await page.click('#sign-in');
}

async function monitor(page) {
  await page.evaluate(() => {
    const video = document.querySelector('#video');
    const context = new AudioContext();
    const analyser = context.createAnalyser();
    context.createMediaElementSource(video).connect(analyser).connect(context.destination);
    const bins = new Float32Array(analyser.frequencyBinCount);
    window.tone = () => {
      analyser.getFloatFrequencyData(bins);
      const peak = Math.max(...bins);
      return peak < -65 ? 0 : bins.indexOf(peak) * context.sampleRate / analyser.fftSize;
    };
  });
}

async function checkMedia(page, action, width, tone) {
  const started = Date.now();
  await action();
  await page.waitForFunction(([width, tone]) => {
    const video = document.querySelector('#video');
    return !video.paused && video.videoWidth === width && video.webkitDecodedFrameCount > 1 &&
      video.webkitAudioDecodedByteCount > 0 && Math.abs(window.tone() - tone) < 30;
  }, [width, tone], {timeout: 30000});
  const first = Date.now() - started;
  const time = await page.locator('#video').evaluate(video => video.currentTime);
  await page.waitForFunction(time => document.querySelector('#video').currentTime > time + 1, time);
  console.log(`Verified ${width}px, ${tone} Hz and advancing playback. First picture with tone after ${first} ms`);
}

async function checkOutput(page, manifest, width) {
  const response = await page.request.get(manifest);
  assert.equal(response.status(), 200);
  assert.match(response.headers()['cache-control'], /no-store/);
  const playlist = await response.text();
  assert.doesNotMatch(playlist, /https?:|token=|password|audio\.invalid/i);
  const files = playlist.split('\n').filter(line => line && !line.startsWith('#'));
  assert.ok(files.length && files.length <= 6);
  for (const file of files) assert.match(file, /^part\d+\.ts$/);
  const part = new URL(files[0], manifest).href;
  const segment = await page.request.get(part);
  assert.equal(segment.status(), 200);
  checkSegment(await segment.body(), width);
  return part;
}

async function checkBlockedStart(page, start, manifest, count) {
  // Simulate the autoplay policy on this element only. Keep real HLS refreshes and the real deadline.
  await page.evaluate(() => {
    const video = document.querySelector('#video');
    video.autoplay = false;
    video.play = () => Promise.reject(new DOMException('Gesture required', 'NotAllowedError'));
  });
  let playlists = 0;
  const track = response => { if (response.url().endsWith('/index.m3u8') && response.ok()) playlists++; };
  page.on('response', track);
  await start();
  const play = page.locator('#playback-play');
  await play.waitFor();
  const first = await manifest();
  assert.equal(count(), 1);
  assert.doesNotMatch(await page.innerText('#player-status'), /HLS · H.264/);
  const started = Date.now();
  await page.waitForResponse(r => r.url().endsWith('/stop') && r.ok(), {timeout: 25000});
  page.off('response', track);
  assert.ok(playlists > 1, 'The paused client must still have refreshed its playlist');
  assert.equal(count(), 0);
  assert.equal((await page.request.get(first)).status(), 410);
  console.log(`Blocked autoplay released the conversion after ${Date.now() - started} ms with ${playlists} playlist requests`);

  await page.click('#playback-retry');
  await play.waitFor();
  assert.notEqual(await manifest(), first);
  await page.evaluate(() => { delete document.querySelector('#video').play; });
  await checkMedia(page, () => play.click(), 1536, 440);
  await page.getByText('HLS · H.264 + AAC', {exact: true}).waitFor();
  await page.locator('#video').evaluate(video => video.pause());
  assert.equal(count(), 1);
  await page.locator('#video').evaluate(video => video.play());
}

export async function checkDevicePlayback({ browser, baseUrl, username, password, db, encrypt, live, sourceStart }) {
  const secret = generateSecret();
  db.prepare('UPDATE users SET otp_enabled=1, otp_secret=? WHERE username=?').run(encrypt(secret), username);
  const device = await browser.newPage({locale: 'de-DE'});
  const phone = await browser.newPage({viewport: {width: 390, height: 844}});
  const errors = [];
  const starts = [];
  for (const page of [phone, device]) {
    page.setDefaultTimeout(10000);
    page.on('pageerror', err => errors.push(err.name));
    await page.route('**/vendor/cast/**', route => route.abort());
  }
  device.on('response', r => {
    if (r.url().endsWith('/api/player/compatibility')) starts.push(r);
  });
  const login = baseUrl + '/player-login.html';
  const row = i => device.locator('.channel-row').getByText(live[i], {exact: true}).click();
  const count = () => db.prepare('SELECT count(*) n FROM live_conversions').get().n;
  const manifest = async () => baseUrl + (await starts.at(-1).json()).manifest;
  try {
    await device.goto(baseUrl);
    await device.click('#player-login-link');
    assert.equal(await device.isChecked('#remember-device'), false);
    await device.check('#remember-device');
    await device.fill('#device-label', 'Living room');
    await device.click('#pair-start');
    await device.locator('#pair-qr').waitFor();
    const code = await device.textContent('#pair-code');
    assert.match(code, /^[A-Z0-9]{8}$/);
    await phone.goto(login + '#approve=' + code);
    await credentials(phone, username, password, secret);
    await phone.locator('#approve').waitFor();
    assert.equal(await phone.textContent('#approval-code'), code);
    assert.equal(await phone.textContent('#target'), 'Living room');
    assert.equal((await device.request.get(baseUrl + '/api/player/session')).status(), 401);
    await phone.click('#approve');
    await device.locator('.channel-row').first().waitFor();
    assert.equal(device.url(), baseUrl + '/player.html');
    for (const page of [phone, device]) {
      assert.equal(await page.evaluate(() => localStorage.getItem('jwt_token')), null);
    }
    assert.equal((await phone.request.get(baseUrl + '/api/player/session')).status(), 401);
    assert.equal(await device.inputValue('#compatibility-mode'), 'off');
    await monitor(device);
    await device.selectOption('#compatibility-mode', 'auto');
    await device.selectOption('#compatibility-profile', '720p');
    await checkMedia(device, () => row(0), 1536, 440);
    assert.equal(starts.length, 0);
    await checkMedia(device, () => row(3), 1280, 440);
    assert.equal(starts.length, 1);
    assert.equal(count(), 1);
    const first = await manifest();
    const part = await checkOutput(device, first, 1280);
    assert.equal((await phone.request.get(part)).status(), 403);
    // The paced generator starts at PTS zero. Sample a presented frame after a full playlist window.
    await device.waitForFunction(() => document.querySelector('#video').currentTime >= 14, null, {timeout: 30000});
    const delay = await device.locator('#video').evaluate((video, start) => new Promise(resolve => {
      video.requestVideoFrameCallback((_, frame) => resolve(Math.round(Date.now() - start - frame.mediaTime * 1000)));
    }), sourceStart());
    console.log(`Estimated fixture-to-screen delay at 14 s: ${delay} ms`);
    await checkMedia(device, () => device.selectOption('#audio-track-select', '1'), 1280, 880);
    assert.equal((await device.request.get(first)).status(), 410);
    await Promise.all([
      device.waitForResponse(r => r.url().endsWith('/stop') && r.ok()),
      device.click('#playback-stop')
    ]);
    assert.equal(count(), 0);
    await device.selectOption('#compatibility-mode', 'force');
    await device.selectOption('#compatibility-profile', 'original');
    await checkBlockedStart(device, () => row(0), manifest, count);
    await checkOutput(device, await manifest(), 1536);

    await phone.setViewportSize({width: 1360, height: 900});
    await phone.goto(baseUrl);
    await phone.fill('#login-username', username);
    await phone.fill('#login-password', password);
    await phone.click('#login-btn');
    await phone.fill('#login-otp', generateSync({secret}));
    await phone.click('#login-btn');
    await phone.click('#my-devices');
    phone.once('dialog', dialog => dialog.accept());
    await phone.locator('.revoke-device').click();
    await phone.locator('.revoke-device').waitFor({state: 'detached'});
    assert.ok([403, 410].includes((await device.request.get(await manifest())).status()));
    await device.goto(login);
    await credentials(device, username, password, secret);
    await device.locator('.channel-row').first().waitFor();
    await device.click('#player-logout');
    await device.locator('#pair-start').waitFor();
    await device.click('#pair-start');
    await device.locator('#pair-qr').waitFor();
    await phone.goto(login + '#approve');
    await phone.fill('#manual-code', await device.textContent('#pair-code'));
    await phone.click('#verify-code');
    await phone.click('#approve');
    await device.locator('.channel-row').first().waitFor();
    assert.equal(count(), 0);
    assert.deepEqual(errors, []);
    console.log('Verified MFA, QR approval, remote revoke, manual login, logout and signed-in manual pairing');
  } finally {
    await device.close();
    await phone.close();
    db.prepare('UPDATE users SET otp_enabled=0, otp_secret=NULL WHERE username=?').run(username);
  }
}
