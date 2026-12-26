(() => {
  'use strict';

  const el = id => document.getElementById(id);
  const params = new URLSearchParams(location.hash.slice(1));
  const phone = params.has('approve');
  let code = params.get('approve');
  let managerToken, username;
  let pollTimer, countdown, activePoll;

  document.documentElement.lang = currentLang;
  document.title = el('heading').textContent = t(phone ? 'pairTitle' : 'playerLogin');
  document.querySelectorAll('[data-i18n]').forEach(node => { node.textContent = t(node.dataset.i18n); });
  el('origin').textContent = location.origin;
  el('options').hidden = el('pair-start').hidden = phone;
  if (phone) history.replaceState(null, '', '/player-login.html#approve');
  window.addEventListener('hashchange', () => location.reload());
  window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });

  function show(view, message) {
    for (const id of ['login', 'pair', 'manual', 'consent']) el(id).hidden = view !== id;
    document.querySelector('main').classList.toggle('pairing', view === 'pair');
    document.querySelector('main').classList.toggle('device', view === 'login' && !phone);
    el('manual-link').hidden = phone || view !== 'login';
    el('status').textContent = message ? t(message) : '';
    el('status').hidden = !message;
  }

  function report(error) {
    const key = error.status === 429 ? 'pairLimited' : error.message;
    if (key === 'invalid_code') {
      show('manual');
      el('manual-code').focus();
    }
    el('error').textContent = typeof translations.en[key] === 'string' ? t(key) : t('login_failed');
    el('error').hidden = false;
  }

  async function request(path, body, token) {
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body) headers['Content-Type'] = 'application/json';
    const response = await fetch('/api/' + path, {
      method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout?.(15000)
    });
    if (response.ok) return response.json();
    const data = await response.json().catch(() => ({}));
    if (token && [401, 403].includes(response.status)) show('login', 'pairPhoneLogin');
    throw Object.assign(new Error(data.error), {status: response.status});
  }

  function bind(id, action) {
    const node = el(id);
    node.addEventListener(node.tagName === 'FORM' ? 'submit' : 'click', async event => {
      event.preventDefault();
      el('error').hidden = true;
      const buttons = document.querySelectorAll('button');
      buttons.forEach(button => { button.disabled = true; });
      try {
        // Serialize cancel/regenerate with redemption without stealing keyboard focus on every poll.
        if (activePoll && await activePoll === 'approved') return;
        await action();
      } catch (error) {
        if (error.message === 'otp_required') {
          el('mfa').hidden = false;
          el('otp').required = true;
          el('otp').focus();
        } else {
          report(error);
        }
      } finally {
        buttons.forEach(button => { button.disabled = false; });
      }
    });
  }

  const options = () => ({
    remember: el('remember-device').checked,
    label: el('device-label').value.trim() || t('playerTitle')
  });

  bind('login', async () => {
    const credentials = {username: el('username').value, password: el('password').value, otp_code: el('otp').value};
    if (phone) {
      const {user, token} = await request('login', credentials);
      el('login').reset();
      await verifyAccount(user, token);
    } else {
      await request('player/login', {...credentials, ...options()});
      el('login').reset();
      location.replace('/player.html');
    }
  });

  function stopPolling() {
    clearTimeout(pollTimer);
    clearInterval(countdown);
    el('pair-data').hidden = true;
    el('pair-qr').removeAttribute('src');
    el('pair-code').textContent = '';
  }

  async function startPair() {
    stopPolling();
    el('otp').value = el('password').value = '';
    el('otp').required = false;
    el('mfa').hidden = true;
    const pair = await request('player/pair', options());
    code = pair.code;
    el('pair-code').textContent = code;
    el('pair-qr').src = pair.qr;
    el('manual-url').textContent = pair.origin + '/player-login.html#approve';
    el('pair-data').hidden = false;
    show('pair');
    el('pair-code').focus();
    const end = Date.now() + pair.expires_in * 1000;
    let delay = 3000;
    function tick() {
      const seconds = Math.max(0, Math.ceil((end - Date.now()) / 1000));
      el('countdown').textContent = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
      if (!seconds) {
        stopPolling();
        show('pair', 'pairExpired');
      }
    }
    function schedulePoll() {
      pollTimer = setTimeout(() => { activePoll = poll(); }, delay);
    }
    async function poll() {
      try {
        const {status} = await request('player/poll', {code});
        el('error').hidden = true;
        if (status === 'approved') {
          location.replace('/player.html');
          return status;
        }
        if (status !== 'pending') {
          stopPolling();
          return show('pair', status === 'denied' ? 'pairDenied' : 'pairExpired');
        }
        delay = 3000;
      } catch (error) {
        report(error);
        if (error.status && error.status < 500 && error.status !== 429) return stopPolling();
        delay = Math.min(delay * 2, 30000);
      }
      if (Date.now() < end) schedulePoll();
    }
    tick();
    countdown = setInterval(tick, 1000);
    schedulePoll();
  }

  bind('pair-start', startPair);
  bind('pair-new', startPair);
  bind('pair-cancel', async () => {
    stopPolling();
    await request('player/cancel', {code});
    show('login');
    el('username').focus();
  });

  async function verifyAccount(user, token) {
    if (user.is_admin) throw new Error('player_user_required');
    if (user.force_password_change) throw new Error('force_password_change');
    managerToken = token;
    username = user.username;
    if (!code) return show('manual');
    show(null, 'loading');
    try {
      await verifyCode(code);
    } catch (error) {
      if (el('login').hidden) show('manual');
      throw error;
    }
  }

  async function verifyCode(input) {
    const pair = await request('player/verify', {code: input}, managerToken);
    code = pair.code;
    el('account').textContent = username;
    el('target').textContent = pair.label;
    el('duration').textContent = pair.remember ? t('pairDuration', {days: pair.remember_days}) : t('pairTemporary');
    el('approval-code').textContent = code;
    show('consent');
    el('approval-code').focus();
  }

  bind('manual', () => verifyCode(el('manual-code').value));
  for (const id of ['approve', 'decline']) {
    bind(id, async () => {
      const approve = id === 'approve';
      await request('player/approve', {code, approve}, managerToken);
      managerToken = null;
      show(null, approve ? 'pairApproved' : 'pairDenied');
    });
  }

  async function start() {
    show(null, 'loading');
    if (!window.isSecureContext) return show(null, 'https_required');
    if (phone) {
      const token = localStorage.getItem('jwt_token');
      if (token) {
        const session = await request('verify-token', null, token).catch(() => null);
        if (session?.user && (!session.user.otp_enabled || session.user.otp_authenticated)) {
          window.addEventListener('storage', event => {
            if (!event.key || event.key === 'jwt_token') location.reload();
          });
          show('login', 'pairPhoneLogin');
          return verifyAccount(session.user, token);
        }
      }
      show('login', 'pairPhoneLogin');
    } else {
      const session = await request('player/session').catch(() => null);
      if (session?.id) return location.replace('/player.html');
      const platform = navigator.userAgent.match(/Android|iPhone|iPad|Windows|Mac|Linux/)?.[0];
      el('device-label').value = t('playerTitle') + (platform ? ' · ' + platform : '');
      show('login');
    }
  }

  start().catch(report);
})();
