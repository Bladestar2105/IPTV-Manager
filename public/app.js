/**
 * Author: Bladestar2105
 * License: MIT
 */

window.onerror = function(msg, url, line, col, error) {
   if (msg === 'Script error.' || msg === 'Script error') return true;
   let stack = error ? error.stack : '';
   if (!stack) {
       stack = `URL: ${url}\nLine: ${line}\nCol: ${col}`;
   }
   logToBackend('error', msg, stack);
};

window.onunhandledrejection = function(event) {
   logToBackend('error', 'Unhandled Rejection: ' + event.reason, '');
};

async function logToBackend(level, message, stack) {
   try {
      if (message.includes('Failed to log')) return;

      const token = localStorage.getItem('jwt_token');
      const headers = {'Content-Type': 'application/json'};
      if (token) headers['Authorization'] = `Bearer ${token}`;

      const page = new URL(window.location.href);
      const location = page.origin + page.pathname;
      // Browsers often omit the fragment in stack frames.
      const withoutFragment = page.href.split('#')[0];
      const clean = value => String(value || '').replaceAll(page.href, () => location)
        .replaceAll(withoutFragment, () => location);
      const trace = clean(stack);
      const enhancedStack = `${trace}\nLocation: ${location}`;

      await fetch('/api/client-logs', {
         method: 'POST',
         headers: headers,
         body: JSON.stringify({
            level,
            message: clean(message),
            stack: enhancedStack,
            user_agent: navigator.userAgent
         })
      });
   } catch(e) { console.error('Failed to log to backend', e); }
}

// JWT Token Management
function getToken() {
  return localStorage.getItem('jwt_token');
}

function setToken(token) {
  localStorage.setItem('jwt_token', token);
}

function removeToken() {
  localStorage.removeItem('jwt_token');
}

function isTokenExpired() {
  const token = getToken();
  if (!token) return true;
  
  try {
    const payload = JSON.parse(atob(token.split('.')[1]));
    return payload.exp * 1000 < Date.now();
  } catch {
    return true;
  }
}

function isAuthenticationFailure(status, error) {
  return status === 401 || (status === 403 && [
    'Invalid or expired token',
    'Account expired',
    'User is inactive or deleted',
    'Token revoked (password changed)',
    'WebUI access revoked',
    'Access denied from your region'
  ].includes(error));
}

async function fetchJSON(url, options = {}) {
  // Add JWT token to requests
  const token = getToken();
  const requestGeneration = sessionGeneration;
  const ensureCurrentSession = () => {
    if (requestGeneration !== sessionGeneration || getToken() !== token) throw new Error('Session changed');
  };
  if (token && !isTokenExpired()) {
    options.headers = {
      ...options.headers,
      'Authorization': `Bearer ${token}`
    };
  }
  
  const res = await fetch(url, options);
  ensureCurrentSession();
  
  // Handle expired sessions separately from permission denials.
  if (res.status === 401 || res.status === 403) {
    let errorData = null;
    try {
      errorData = await res.clone().json();
    } catch {}
    ensureCurrentSession();

    if (isAuthenticationFailure(res.status, errorData?.error)) {
      clearSessionSensitiveState();
      currentUser = null;
      removeToken();
      showLoginModal();
      throw new Error('Authentication required');
    }

    clearSessionSensitiveState({preserveUserState: true});
    await refreshCurrentUserPermissions();
    const error = new Error(errorData?.message || errorData?.error || `HTTP ${res.status}`);
    error.response = errorData;
    throw error;
  }
  
  if (!res.ok) {
    // Try to parse error response
    try {
      const errorData = await res.json();
      ensureCurrentSession();
      const error = new Error(errorData.message || errorData.error || 'HTTP ' + res.status);
      error.response = errorData;
      throw error;
    } catch (e) {
      if (e.response) throw e; // Re-throw if we successfully parsed the error
      throw new Error('HTTP ' + res.status);
    }
  }
  const data = await res.json();
  ensureCurrentSession();
  return data;
}

async function refreshCurrentUserPermissions() {
  const token = getToken();
  if (!token || isTokenExpired()) return;

  try {
    const response = await fetch('/api/verify-token', {
      headers: {Authorization: `Bearer ${token}`}
    });
    if (!response.ok || getToken() !== token) return;

    const data = await response.json();
    if (data.user && getToken() === token) {
      currentUser = data.user;
      applyPermissions({preserveUserState: true});
    }
  } catch {}
}

function getProxiedUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return '';
  url = url.trim();
  if (/^data:image\/(?:png|gif|jpe?g|webp|avif|bmp|x-icon);base64,[a-z0-9+/=\s]+$/i.test(url)) return url;
  try {
    const parsed = new URL(url, window.location.href);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (parsed.origin === window.location.origin) return url;
    const token = getToken();
    if (!token) return '';
    return '/api/proxy/image?url=' + encodeURIComponent(parsed.href) + '&token=' + encodeURIComponent(token);
  } catch { return ''; }
}

let currentUser = null;
let maintenanceJobs = new Map();
let maintenancePoll = null;
let maintenanceGeneration = 0;

function stopMaintenancePolling() {
  clearTimeout(maintenancePoll);
  maintenancePoll = null;
  maintenanceGeneration += 1;
  maintenanceJobs.clear();
  const panel = document.getElementById('maintenance-jobs');
  if (panel) panel.hidden = true;
  const list = document.getElementById('maintenance-jobs-list');
  if (list) list.replaceChildren();
}

function renderMaintenanceJobs() {
  const panel = document.getElementById('maintenance-jobs');
  const list = document.getElementById('maintenance-jobs-list');
  if (!panel || !list) return;
  panel.hidden = !currentUser?.is_admin || !maintenanceJobs.size;
  list.replaceChildren();
  if (!currentUser?.is_admin) return;
  if (!maintenanceJobs.size) list.textContent = t('maintenanceEmpty');
  const statuses = { queued: 'maintenanceQueued', running: 'maintenanceRunning', success: 'maintenanceSuccess', partial: 'maintenancePartial', error: 'maintenanceError' };
  const types = { provider_sync: 'maintenanceProvider', epg_source: 'maintenanceEpg', provider_epg: 'maintenanceProviderEpg' };
  for (const job of maintenanceJobs.values()) {
    const item = document.createElement('li');
    item.className = 'list-group-item py-1 px-2 small';
    let detail = job.error || job.result?.warning || '';
    if (job.type === 'provider_sync' && ['success', 'partial'].includes(job.status) && ['channels_added', 'channels_updated', 'categories_added'].every(key => Number.isFinite(job.result?.[key]))) {
      detail = t('syncSuccess', { added: job.result.channels_added, updated: job.result.channels_updated, categories: job.result.categories_added }) + (detail ? ` — ${detail}` : '');
    }
    item.textContent = `${t(types[job.type] || 'maintenanceTitle')} #${job.target_id}${job.user_id ? ` · ${t('maintenanceUser')} #${job.user_id}` : ''}: ${t(statuses[job.status] || 'maintenanceQueued')}${detail ? ` — ${detail}` : ''}`;
    list.appendChild(item);
  }
}

async function refreshMaintenanceJobs() {
  clearTimeout(maintenancePoll);
  maintenancePoll = null;
  if (!currentUser?.is_admin) { stopMaintenancePolling(); return; }
  const generation = ++maintenanceGeneration;
  let retry = false;
  try {
    const jobs = await fetchJSON('/api/maintenance-jobs');
    if (generation !== maintenanceGeneration || !currentUser?.is_admin) return;
    const finished = jobs.some(job => ['queued', 'running'].includes(maintenanceJobs.get(job.id)?.status)
      && ['success', 'partial', 'error'].includes(job.status));
    maintenanceJobs = new Map(jobs.filter(job => ['queued', 'running'].includes(job.status)
      || !job.updated_at || Date.now() - job.updated_at * 1000 < 60000).map(job => [job.id, job]));
    if (finished && document.getElementById('epg-sources-list')?.getClientRects().length) void loadEpgSources();
    renderMaintenanceJobs();
    document.getElementById('maintenance-jobs-error').textContent = '';
  } catch {
    if (generation !== maintenanceGeneration || !currentUser?.is_admin) return;
    document.getElementById('maintenance-jobs').hidden = false;
    document.getElementById('maintenance-jobs-error').textContent = t('maintenanceUnavailable');
    retry = true;
  }
  if (generation === maintenanceGeneration && currentUser?.is_admin && (retry || maintenanceJobs.size)) {
    maintenancePoll = setTimeout(refreshMaintenanceJobs, retry ? 5000 : 2000);
  }
}

async function enqueueMaintenanceJob(url, body = {}) {
  const generation = sessionGeneration;
  let response;
  try {
    response = await fetchJSON(url, { method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({...body, enqueue: true}) });
  } catch (error) {
    throw new Error(`${t('maintenanceAcceptFailed')} ${error.message}`);
  }
  if (generation !== sessionGeneration || !currentUser?.is_admin) return;
  for (const job of response.jobs) maintenanceJobs.set(job.id, job);
  renderMaintenanceJobs();
  showToast(t(response.jobs.length ? 'maintenanceAccepted' : 'maintenanceEmpty'), 'info');
  void refreshMaintenanceJobs();
}

let selectedUser = null;
let selectedUserId = null;
let selectedCategoryId = null;
let categorySortable = null;
let channelSortable = null;
let globalSelectedChannels = new Set();
let editingShareToken = null;

// Pagination State
let channelPage = 1;
let channelLimit = 50;
let channelSearch = '';
let channelTotal = 0;
let providerChannelRequest = 0;
let categoryRequest = 0;
let userChannelRequest = 0;
let sessionGeneration = 0;
let userChannelSearch = '';
let userCategoryChannelsData = [];

// Utility: Debounce
function debounce(func, wait) {
  let timeout;
  return function(...args) {
    const context = this;
    clearTimeout(timeout);
    timeout = setTimeout(() => func.apply(context, args), wait);
  };
}

// Utility: Accessibility Helper
function makeAccessible(element, clickHandler) {
  element.tabIndex = 0;
  element.role = 'button';
  element.onclick = clickHandler;
  element.onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      clickHandler(e);
    }
  };
}

// Utility: XSS Protection
function escapeHtml(unsafe) {
    if (unsafe === null || unsafe === undefined) return '';
    return String(unsafe)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#039;");
}

// Utility: Loading State Helper
function setLoadingState(btn, isLoading, textKey = 'loading', showText = true) {
  if (!btn) return;
  if (isLoading) {
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    if (!btn.dataset.originalText) {
      btn.dataset.originalText = btn.innerHTML;
    }
    const spinner = `<span class="spinner-border spinner-border-sm" role="status" aria-hidden="true"></span>`;
    if (showText) {
      const text = escapeHtml(t(textKey) || 'Loading...');
      btn.innerHTML = `${spinner} ${text}`;
    } else {
      btn.innerHTML = spinner;
    }
  } else {
    btn.disabled = false;
    btn.removeAttribute('aria-busy');
    if (btn.dataset.originalText) {
      btn.innerHTML = btn.dataset.originalText;
      delete btn.dataset.originalText;
    }
  }
}

// Utility: List/Table Loading State Helpers
function renderLoadingList(elementId, textKey = 'loading') {
  const list = document.getElementById(elementId);
  if (list) {
    list.innerHTML = `<li class="list-group-item text-center text-muted py-3">
      <span class="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span>
      ${t(textKey)}
    </li>`;
  }
}

function renderLoadingTable(tbodyId, colSpan = 5, textKey = 'loading') {
  const tbody = document.getElementById(tbodyId);
  if (tbody) {
    tbody.innerHTML = `<tr><td colspan="${colSpan}" class="text-center p-4 text-muted">
      <span class="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span>
      ${t(textKey)}
    </td></tr>`;
  }
}

// Utility: Clearable Input Helper
function initClearableInput(inputId) {
  const input = document.getElementById(inputId);
  if (!input) return;

  const clearBtn = document.getElementById(inputId + '-clear');
  if (!clearBtn) return;

  const updateVisibility = () => {
    if (input.value) clearBtn.classList.remove('d-none');
    else clearBtn.classList.add('d-none');
  };

  input.addEventListener('input', updateVisibility);

  // Initial check
  updateVisibility();

  clearBtn.addEventListener('click', () => {
    input.value = '';
    input.focus();
    updateVisibility();
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function retryTranslations() {
  return new Promise(resolve => {
    const script = document.createElement('script');
    script.src = `i18n.js?retry=${Date.now()}`;
    const finish = () => {
      clearTimeout(timeout);
      script.remove();
      resolve(Boolean(window.availableLanguages));
    };
    const timeout = setTimeout(finish, 5000);
    script.onload = finish;
    script.onerror = finish;
    document.head.appendChild(script);
  });
}

function showTranslationStartupError() {
  const alert = document.createElement('div');
  alert.className = 'alert alert-danger m-3';
  alert.setAttribute('role', 'alert');
  alert.textContent = 'Could not load translations. Reload the page to try again.';
  document.body.prepend(alert);
}

// i18n: Seite übersetzen
function translatePage() {
  // Texte übersetzen
  document.querySelectorAll('[data-i18n]').forEach(el => {
    const key = el.getAttribute('data-i18n');
    el.textContent = t(key);
  });
  
  // Platzhalter übersetzen
  document.querySelectorAll('[data-i18n-placeholder]').forEach(el => {
    const key = el.getAttribute('data-i18n-placeholder');
    el.placeholder = t(key);
  });

  // ARIA Labels übersetzen
  document.querySelectorAll('[data-i18n-label]').forEach(el => {
    const key = el.getAttribute('data-i18n-label');
    el.setAttribute('aria-label', t(key));
  });

  // Tooltips (title) übersetzen
  document.querySelectorAll('[data-i18n-title]').forEach(el => {
    const key = el.getAttribute('data-i18n-title');
    el.title = t(key);
  });
  
  // HTML title
  document.title = t('title');
  
  // HTML lang Attribut
  document.documentElement.lang = currentLang;
  
  console.log(`Page translated to: ${currentLang}`);
}

// Language Switcher
function initLanguageSelector() {
  const langSelector = document.getElementById('language-selector');
  if (langSelector) {
    const flag = document.getElementById('language-flag');
    const updateFlag = () => {
      const source = langSelector.selectedOptions[0]?.dataset.flag;
      if (flag && source) flag.src = source;
    };
    langSelector.value = currentLang;
    updateFlag();
    langSelector.addEventListener('change', (e) => {
      if (setLanguage(e.target.value)) {
        updateFlag();
        translatePage();
        document.getElementById('available-channels-header').textContent = t('available', {count: channelTotal});
        document.getElementById('assigned-channels-header').textContent = t('assigned', {count: document.querySelectorAll('.user-chan-check').length});
        if (!document.getElementById('view-security').classList.contains('d-none')) {
          loadClientLogs(clientLogPage, clientLogSnapshot);
        }
        // Listen neu laden
        if (selectedUserId) {
          loadUserCategories(true);
        }
      }
    });
  }
}

function updateStatsCounters(type, value) {
    const el = document.getElementById(`stats-${type}`);
    if (el) el.textContent = value;
}

// === User Management ===
function generateUser() {
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    let user = '';
    let pass = '';
    for (let i = 0; i < 9; i++) {
        user += chars.charAt(Math.floor(Math.random() * chars.length));
        pass += chars.charAt(Math.floor(Math.random() * chars.length));
    }

    // Ensure user starts with letter
    const letters = 'abcdefghijklmnopqrstuvwxyz';
    user = letters.charAt(Math.floor(Math.random() * letters.length)) + user;
    pass = letters.charAt(Math.floor(Math.random() * letters.length)) + pass;

    const form = document.getElementById('user-form');
    if (form) {
        form.username.value = user;
        form.password.value = pass;
    }
}

function copyToClipboard(text, btnElement) {
    if (!text || btnElement?.getAttribute('aria-disabled') === 'true') return;

    const handleSuccess = () => {
        if (btnElement && !btnElement.hasAttribute('aria-disabled')) {
            const originalHtml = btnElement.innerHTML;
            const originalClass = btnElement.className;
            const originalTitle = btnElement.getAttribute('title');
            const originalAriaLabel = btnElement.getAttribute('aria-label');

            // Keep focus inside the modal so Escape still works after copying.
            btnElement.setAttribute('aria-disabled', 'true');

            // Visual feedback
            const isSmallBtn = btnElement.textContent.trim().length <= 2;
            const successText = t('copied') || 'Copied!';

            if (isSmallBtn) {
                btnElement.innerHTML = '<i class="bi bi-check-circle" aria-hidden="true"></i>';
                btnElement.className = 'btn btn-success ' + btnElement.className.replace('btn-outline-secondary', '');
            } else {
                const width = btnElement.offsetWidth;
                btnElement.style.width = width + 'px'; // Fix width
                btnElement.innerHTML = `<i class="bi bi-check-circle" aria-hidden="true"></i> ${successText}`;
                btnElement.className = 'btn btn-success w-100';
            }

            // Accessibility: Update title and aria-label
            btnElement.setAttribute('title', successText);
            btnElement.setAttribute('aria-label', successText);

            setTimeout(() => {
                btnElement.innerHTML = originalHtml;
                btnElement.className = originalClass;
                btnElement.style.width = '';
                btnElement.removeAttribute('aria-disabled');

                // Restore attributes
                if (originalTitle) btnElement.setAttribute('title', originalTitle);
                else btnElement.removeAttribute('title');

                if (originalAriaLabel) btnElement.setAttribute('aria-label', originalAriaLabel);
                else btnElement.removeAttribute('aria-label');
            }, 2000);
        }

        // UX: Show Toast
        showToast(t('copiedToClipboard') || 'Copied to clipboard', 'success');
    };

    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(handleSuccess).catch(err => {
            console.error('Clipboard API failed', err);
            fallbackCopyTextToClipboard(text, btnElement, handleSuccess);
        });
    } else {
        fallbackCopyTextToClipboard(text, btnElement, handleSuccess);
    }
}

function fallbackCopyTextToClipboard(text, btnElement, successCallback) {
    const textArea = document.createElement("textarea");
    textArea.value = text;

    // Avoid scrolling to bottom
    textArea.style.top = "0";
    textArea.style.left = "0";
    textArea.style.position = "fixed";

    document.body.appendChild(textArea);
    textArea.focus();
    textArea.select();

    try {
        const successful = document.execCommand('copy');
        if (successful && successCallback) successCallback();
    } catch (err) {
        console.error('Fallback: Oops, unable to copy', err);
    }

    document.body.removeChild(textArea);
}

function togglePasswordVisibility(inputId, btn) {
    const input = document.getElementById(inputId);
    if (!input) return;

    const isPassword = input.type === 'password';
    input.type = isPassword ? 'text' : 'password';

    // Update Button
    btn.innerHTML = isPassword ? '<i class="bi bi-eye-slash" aria-hidden="true"></i>' : '<i class="bi bi-eye" aria-hidden="true"></i>';

    // Update ARIA and Title
    const labelKey = isPassword ? 'hide_password' : 'show_password';
    const label = t(labelKey);
    btn.setAttribute('aria-label', label);
    btn.title = label;
}

function renderXtreamCredentials(u) {
    // Older servers use eight asterisks for a missing password without a separate flag.
    const pass = u.plain_password;
    const available = !!pass && (u.has_client_password ?? pass !== '********');
    const baseUrl = window.location.origin;
    const query = available ? `username=${encodeURIComponent(u.username)}&password=${encodeURIComponent(pass)}` : '';
    document.getElementById('xtream-url').value = baseUrl;
    document.getElementById('xtream-user').value = u.username;
    const input = document.getElementById('xtream-pass');
    if (input.type === 'text') {
        togglePasswordVisibility(input.id, document.querySelector('[data-toggle-password="xtream-pass"]'));
    }
    input.value = available ? pass : '';
    document.getElementById('epg-url').value = available ? `${baseUrl}/xmltv.php?${query}` : '';
    document.getElementById('m3u-link').value = available ? `${baseUrl}/get.php?${query}&type=m3u_plus&output=ts` : '';
    document.querySelectorAll('#tab-xtream fieldset').forEach(group => { group.disabled = !available; });

    const notice = document.getElementById('xtream-password-unavailable');
    notice.hidden = available;
    if (!available) {
        notice.dataset.i18n = currentUser.is_admin ? 'clientPasswordUnavailable' : 'clientPasswordSelf';
        notice.textContent = t(notice.dataset.i18n);
    }
}

function copyAllXtreamCredentials(btnElement) {
    const url = document.getElementById('xtream-url').value;
    const user = document.getElementById('xtream-user').value;
    const pass = document.getElementById('xtream-pass').value;
    if (!pass) return;
    const epg = document.getElementById('epg-url').value;
    const m3u = document.getElementById('m3u-link').value;

    const text = `### ${t('credentialsFor', {name: user})} ###\n` +
                 `${t('url') || 'URL'}: ${url}\n` +
                 `${t('usernameCaps')}: ${user}\n` +
                 `${t('passwordCaps')}: ${pass}\n` +
                 `${t('epgUrlCaps')}: ${epg}\n` +
                 `${t('m3uUrlCaps')}: ${m3u}\n` +
                 `######`;

    copyToClipboard(text, btnElement);
}

async function loadStalkerDevices(userId) {
    const requestGeneration = sessionGeneration;
    const list = document.getElementById('stalker-device-list');
    if (!list || !userId) return;
    list.innerHTML = `<li class="list-group-item text-muted">${escapeHtml(t('stalkerLoadingDevices'))}</li>`;

    try {
        const devices = await fetchJSON(`/api/users/${userId}/stalker-devices`);
        if (requestGeneration !== sessionGeneration || selectedUserId !== userId || !currentUser) return;
        list.innerHTML = '';

        if (devices.length === 0) {
            list.innerHTML = `<li class="list-group-item text-muted">${escapeHtml(t('stalkerNoDevices'))}</li>`;
            return;
        }

        devices.forEach(device => {
            const item = document.createElement('li');
            item.className = 'list-group-item d-flex flex-wrap justify-content-between align-items-center gap-2';

            const details = document.createElement('div');
            const seen = device.last_seen ? new Date(device.last_seen * 1000).toLocaleString() : t('stalkerNever');
            const pinStatus = device.parental_pin_configured ? t('stalkerPinConfigured') : t('stalkerPinNotConfigured');
            details.innerHTML = `<strong>${escapeHtml(device.mac)}</strong><br><small class="text-muted">${escapeHtml(t('stalkerLastSeen', { value: seen }))} · ${escapeHtml(pinStatus)}</small>`;

            const actions = document.createElement('div');
            actions.className = 'd-flex flex-wrap align-items-center gap-1';

            const toggle = document.createElement('button');
            toggle.type = 'button';
            toggle.className = device.enabled ? 'btn btn-sm btn-outline-warning' : 'btn btn-sm btn-outline-success';
            toggle.textContent = device.enabled ? t('stalkerDisable') : t('stalkerEnable');
            toggle.onclick = async () => {
                try {
                    await fetchJSON(`/api/users/${userId}/stalker-devices/${device.id}`, {
                        method: 'PUT',
                        headers: {'Content-Type': 'application/json'},
                        body: JSON.stringify({ enabled: !device.enabled })
                    });
                    loadStalkerDevices(userId);
                } catch (error) {
                    alert(t('stalkerDeviceError', { error: error.message }));
                }
            };

            const setPin = document.createElement('button');
            setPin.type = 'button';
            setPin.className = 'btn btn-sm btn-outline-primary';
            setPin.textContent = t('stalkerSetPin');
            const pinInput = document.createElement('input');
            pinInput.type = 'password';
            pinInput.inputMode = 'numeric';
            pinInput.pattern = '[0-9]{4,8}';
            pinInput.required = true;
            pinInput.maxLength = 8;
            pinInput.autocomplete = 'new-password';
            pinInput.className = 'form-control form-control-sm';
            pinInput.style.width = '10rem';
            pinInput.placeholder = t('stalkerParentalPinOptional');
            pinInput.setAttribute('aria-label', t('stalkerParentalPin'));
            setPin.onclick = async () => {
                if (!pinInput.reportValidity()) return;
                try {
                    await fetchJSON(`/api/users/${userId}/stalker-devices/${device.id}`, {
                        method: 'PUT',
                        headers: {'Content-Type': 'application/json'},
                        body: JSON.stringify({ parental_pin: pinInput.value })
                    });
                    loadStalkerDevices(userId);
                } catch (error) {
                    alert(t('stalkerDeviceError', { error: error.message }));
                }
            };

            const clearPin = document.createElement('button');
            clearPin.type = 'button';
            clearPin.className = 'btn btn-sm btn-outline-secondary';
            clearPin.textContent = t('stalkerClearPin');
            clearPin.onclick = async () => {
                if (!confirm(t('stalkerClearPinConfirm', { mac: device.mac }))) return;
                try {
                    await fetchJSON(`/api/users/${userId}/stalker-devices/${device.id}`, {
                        method: 'PUT',
                        headers: {'Content-Type': 'application/json'},
                        body: JSON.stringify({ parental_pin: null })
                    });
                    loadStalkerDevices(userId);
                } catch (error) {
                    alert(t('stalkerDeviceError', { error: error.message }));
                }
            };

            const remove = document.createElement('button');
            remove.type = 'button';
            remove.className = 'btn btn-sm btn-outline-danger';
            remove.textContent = t('stalkerDelete');
            remove.onclick = async () => {
                if (!confirm(t('stalkerDeleteDeviceConfirm', { mac: device.mac }))) return;
                try {
                    await fetchJSON(`/api/users/${userId}/stalker-devices/${device.id}`, { method: 'DELETE' });
                    loadStalkerDevices(userId);
                } catch (error) {
                    alert(t('stalkerDeviceError', { error: error.message }));
                }
            };

            actions.append(toggle, pinInput, setPin);
            if (device.parental_pin_configured) actions.append(clearPin);
            actions.append(remove);
            item.append(details, actions);
            list.appendChild(item);
        });
    } catch (error) {
        if (requestGeneration !== sessionGeneration) return;
        list.innerHTML = `<li class="list-group-item text-danger">${escapeHtml(t('stalkerDeviceError', { error: error.message }))}</li>`;
    }
}

function renderUserProfile(u) {
    const notes = u.notes ? ` - <em>${escapeHtml(u.notes)}</em>` : '';
    document.getElementById('selected-user-label').innerHTML = `${escapeHtml(u.username)} (id=${u.id})${notes}`;
    renderXtreamCredentials(u);
    const admin = !!currentUser?.is_admin;
    const enabled = admin && !!u.hdhr_enabled && !!u.hdhr_token;
    document.getElementById('hdhr-enabled-section').classList.toggle('d-none', !enabled);
    document.getElementById('hdhr-disabled-section').classList.toggle('d-none', !admin || enabled);
    document.getElementById('hdhr-contact-admin').classList.toggle('d-none', admin);
    document.getElementById('hdhr-url').value = enabled ? `${window.location.origin}/hdhr/${u.hdhr_token}` : '';
}

function renderUserDetails(u) {
    if (selectedUserId !== u.id) {
        resetShareSelection();
        document.getElementById('provider-list').innerHTML = '';
        updateChannelProviderSelect([]);
    }
    selectedUser = u;
    selectedUserId = u.id;
    renderUserProfile(u);

    const emptyState = document.getElementById('user-details-empty');
    if (emptyState) emptyState.classList.add('d-none');

    const contentState = document.getElementById('user-details-content');
    if (contentState) contentState.classList.remove('d-none');

    const playBtn = document.getElementById('header-play-btn');
    if (playBtn) {
        playBtn.classList.remove('d-none');
        playBtn.onclick = async () => {
            const newWindow = window.open('', '_blank');
            if (newWindow) {
                newWindow.document.write('Loading player...');
            } else {
                alert(t('popupBlocked'));
                return;
            }

            try {
                playBtn.disabled = true;
                const res = await fetchJSON('/api/player/token', {
                    method: 'POST',
                    headers: {'Content-Type': 'application/json'},
                    body: JSON.stringify({user_id: u.id})
                });
                newWindow.location.href = `player.html?token=${encodeURIComponent(res.token)}`;
            } catch(e) {
                newWindow.close();
                alert(t('errorPrefix') + ' ' + e.message);
            } finally {
                playBtn.disabled = false;
            }
        };
    }

    const sharesBtn = document.getElementById('header-shares-btn');
    if (sharesBtn) {
        // Show for admins or self-management
        // Allow if admin OR if viewing own profile
        const canManage = (currentUser && currentUser.is_admin) || (currentUser && currentUser.id === u.id);
        if (canManage) sharesBtn.classList.remove('d-none');
        else sharesBtn.classList.add('d-none');
        sharesBtn.onclick = showSharesList;
    }

    // Show Share Button in Channel List
    const shareBtn = document.getElementById('chan-bulk-share-btn');
    if (shareBtn) {
        shareBtn.classList.remove('d-none');
        shareBtn.onclick = openShareModal;
    }

    const stalkerTab = document.getElementById('tab-stalker-item');
    const canManageStalker = !!(currentUser && currentUser.is_admin);
    if (stalkerTab) stalkerTab.classList.toggle('d-none', !canManageStalker);
    // Bootstrap's arrow keys skip disabled tabs, but can activate a hidden tab.
    const stalkerButton = document.getElementById('tab-stalker-btn');
    stalkerButton.disabled = !canManageStalker;
    if (!canManageStalker && stalkerButton.classList.contains('active')) {
        bootstrap.Tab.getOrCreateInstance(document.getElementById('tab-channels-btn')).show();
    }
    const stalkerPortalUrl = document.getElementById('stalker-portal-url');
    if (stalkerPortalUrl) stalkerPortalUrl.value = `${window.location.origin}/stalker_portal/c/`;
    if (canManageStalker) loadStalkerDevices(u.id);

    loadUserCategories();
    loadUserBackups();

    // Update provider form user select if not editing
    const provForm = document.getElementById('provider-form');
    if (provForm && !provForm.provider_id.value) {
        if(provForm.user_id) provForm.user_id.value = u.id;
    }
    return loadProviders(u.id).catch(error => {
        if (selectedUser === u) showToast(error.message, 'danger');
    });
}

document.getElementById('stalker-device-form').addEventListener('submit', async event => {
    event.preventDefault();
    if (!selectedUserId) return;

    const input = document.getElementById('stalker-device-mac');
    const pinInput = document.getElementById('stalker-device-pin');
    const button = event.target.querySelector('button[type="submit"]');
    setLoadingState(button, true, 'saving');
    try {
        await fetchJSON(`/api/users/${selectedUserId}/stalker-devices`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
                mac: input.value,
                parental_pin: pinInput.value || undefined
            })
        });
        input.value = '';
        pinInput.value = '';
        loadStalkerDevices(selectedUserId);
    } catch (error) {
        alert(t('stalkerDeviceError', { error: error.message }));
    } finally {
        setLoadingState(button, false);
    }
});

async function loadUsers() {
  const requestGeneration = sessionGeneration;
  if (!currentUser || !currentUser.is_admin) {
      // Self-management uses the authenticated profile instead of the admin user list.
      const user = currentUser;

      renderUserDetails(user);

      // Hide user list and management
      document.getElementById('user-list').innerHTML = `<li class="list-group-item text-muted">${t('managed_by_admin')}</li>`;

      updateExportUserSelect([user]);
      return;
  }

  renderLoadingList('user-list');
  const users = await fetchJSON('/api/users');
  if (requestGeneration !== sessionGeneration || !currentUser || !currentUser.is_admin) return;
  updateStatsCounters('users', users.length);
  const list = document.getElementById('user-list');
  list.innerHTML = '';
  
  users.forEach(u => {
    const li = document.createElement('li');
    li.className = 'list-group-item d-flex justify-content-between align-items-center';
    
    if (selectedUserId === u.id) {
        li.classList.add('active');
        renderUserProfile(u);
    }

    const span = document.createElement('span');
    let displayExpiry = '';
    if (u.expiry_date) {
        const d = new Date(u.expiry_date);
        displayExpiry = ` - ${t('expires')}: ${d.toLocaleDateString()}`;
        if (d < new Date()) {
            displayExpiry = ` - <span class="text-danger">${t('expired')}</span>`;
        }
    }
    let displayNotes = '';
    if (u.notes) {
        displayNotes = `<br><small class="text-muted" style="font-size: 0.75rem;">${escapeHtml(u.notes)}</small>`;
    }
    span.innerHTML = `${escapeHtml(u.username)} (id=${u.id})${displayExpiry}${displayNotes}`;
    span.className = 'flex-grow-1 py-1 text-break';
    span.style.cursor = 'pointer';
    makeAccessible(span, async () => {
      document.querySelectorAll('#user-list .list-group-item').forEach(el => el.classList.remove('active'));
      li.classList.add('active');
      // The provider card above the editor changes height when its rows arrive.
      await renderUserDetails(u);
      if (selectedUser === u && !document.getElementById('view-dashboard').classList.contains('d-none')
          && window.matchMedia('(max-width: 991.98px)').matches) {
        document.querySelector('#user-tabs .active')?.focus({preventScroll: true});
        document.getElementById('user-editor').scrollIntoView();
      }
    });
    
    const btnGroup = document.createElement('div');

    const playBtn = document.createElement('button');
    playBtn.className = 'btn btn-sm btn-outline-success me-1';
    playBtn.innerHTML = '<i class="bi bi-play-fill" aria-hidden="true"></i>'; // Play icon
    playBtn.title = t('openWebPlayer') || 'Open Web Player';
    playBtn.setAttribute('aria-label', t('openWebPlayer') || 'Open Web Player');
    playBtn.onclick = async () => {
        // Open window immediately to bypass popup blockers (especially on iOS/Safari)
        const newWindow = window.open('', '_blank');
        if (newWindow) {
            newWindow.document.write('Loading player...');
        } else {
            alert(t('popupBlocked'));
            return;
        }

        try {
            playBtn.disabled = true;
            const res = await fetchJSON('/api/player/token', {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({user_id: u.id})
            });
            newWindow.location.href = `player.html?token=${encodeURIComponent(res.token)}`;
        } catch(e) {
            newWindow.close();
            alert(t('errorPrefix') + ' ' + e.message);
        } finally {
            playBtn.disabled = false;
        }
    };

    const editBtn = document.createElement('button');
    editBtn.className = 'btn btn-sm btn-outline-secondary me-1';
    editBtn.innerHTML = '<i class="bi bi-pencil" aria-hidden="true"></i>'; // Edit icon
    editBtn.setAttribute('aria-label', t('editUser') || t('edit'));
    editBtn.title = t('editUser') || t('edit');
    editBtn.onclick = () => showEditUserModal(u);

    const delBtn = document.createElement('button');
    delBtn.className = 'btn btn-sm btn-danger';
    delBtn.innerHTML = '<i class="bi bi-trash" aria-hidden="true"></i>';
    delBtn.setAttribute('aria-label', t('deleteAction'));
    delBtn.title = t('deleteAction');
    delBtn.onclick = async () => {
      if (!confirm(t('deleteUserConfirm', {name: u.username}))) return;
      setLoadingState(delBtn, true, '', false);
      try {
        await fetchJSON(`/api/users/${u.id}`, {method: 'DELETE'});

        // Clear state if deleted user was selected
        if (selectedUserId === u.id) {
            resetShareSelection();
            selectedUser = null;
            selectedUserId = null;
            selectedCategoryId = null;
            document.getElementById('selected-user-label').innerHTML = `<em data-i18n="noUserSelected">${t('noUserSelected')}</em>`;

            const emptyState = document.getElementById('user-details-empty');
            if (emptyState) emptyState.classList.remove('d-none');

            const contentState = document.getElementById('user-details-content');
            if (contentState) contentState.classList.add('d-none');

            document.getElementById('category-list').innerHTML = '';
            document.getElementById('user-channel-list').innerHTML = '';

            // Reset headers
            const availHeader = document.getElementById('available-channels-header');
            if (availHeader) availHeader.textContent = t('available', {count: 0});
            const assignedHeader = document.getElementById('assigned-channels-header');
            if (assignedHeader) assignedHeader.textContent = t('assigned', {count: 0});

            if (categorySortable) { categorySortable.destroy(); categorySortable = null; }
            if (channelSortable) { channelSortable.destroy(); channelSortable = null; }
        }

        loadUsers();
      } catch (e) {
        setLoadingState(delBtn, false);
        alert(t('errorPrefix') + ' ' + e.message);
      }
    };
    
    btnGroup.appendChild(playBtn);
    if (currentUser && currentUser.is_admin) {
        btnGroup.appendChild(editBtn);
        btnGroup.appendChild(delBtn);
    }
    li.appendChild(span);
    li.appendChild(btnGroup);
    list.appendChild(li);
  });

  updateExportUserSelect(users);
  updateCopyUserSelect(users);
}

function updateExportUserSelect(users) {
  const select = document.getElementById('export-user-select');
  if (!select) return;
  const currentVal = select.value;
  // Keep the 'all' option and clear others
  select.innerHTML = `<option value="all" data-i18n="allUsers">${t('allUsers')}</option>`;

  users.forEach(u => {
    const opt = document.createElement('option');
    opt.value = u.id;
    opt.textContent = u.username;
    select.appendChild(opt);
  });
  if (currentVal && (currentVal === 'all' || users.find(u => u.id == currentVal))) {
      select.value = currentVal;
  }
}

function updateCopyUserSelect(users) {
  const select = document.getElementById('copy-user-select');
  if (!select) return;
  const currentVal = select.value;

  select.innerHTML = `<option value="" data-i18n="copyFromUser">${t('copyFromUser') || 'Copy from...'}</option>`;

  users.forEach(u => {
    const opt = document.createElement('option');
    opt.value = u.id;
    opt.textContent = u.username;
    select.appendChild(opt);
  });

  if (currentVal) select.value = currentVal;
}

function showEditUserModal(user) {
  const modal = bootstrap.Modal.getOrCreateInstance(document.getElementById('edit-user-modal'));
  document.getElementById('edit-user-id').value = user.id;
  document.getElementById('edit-user-username').value = user.username;
  document.getElementById('edit-user-password').value = '';
  document.getElementById('edit-user-max-connections').value = user.max_connections || 0;
  document.getElementById('edit-user-notes').value = user.notes || '';
  document.getElementById('edit-user-notes-count').textContent = (user.notes ? user.notes.length : 0) + '/50';

  if (user.expiry_date) {
    // Attempt to format assuming ISO date (e.g. 2024-12-31T00:00:00.000Z) or YYYY-MM-DD
    const isoDate = new Date(user.expiry_date).toISOString().split('T')[0];
    document.getElementById('edit-user-expiry-date').value = isoDate;
  } else {
    document.getElementById('edit-user-expiry-date').value = '';
  }
  // Profiles without webui_access retain the legacy enabled default.
  const webuiAccess = user.webui_access !== undefined ? user.webui_access === 1 : true;
  document.getElementById('edit-user-webui-access').checked = webuiAccess;
  document.getElementById('edit-user-provider-access').checked = user.provider_access === 1;
  document.getElementById('edit-user-hdhr-enabled').checked = (user.hdhr_enabled === 1);

  // Set selected countries
  const allowedCountriesSelect = document.getElementById('edit-user-allowed-countries');
  const userCountries = (user.allowed_countries && user.allowed_countries !== 'null' && user.allowed_countries !== 'undefined') ? user.allowed_countries.split(',').map(c => c.trim().toUpperCase()) : [];
  Array.from(allowedCountriesSelect.options).forEach(opt => {
      opt.selected = userCountries.includes(opt.value);
  });

  modal.show();
}

document.getElementById('edit-user-form').addEventListener('submit', async e => {
  e.preventDefault();
  const btn = e.target.querySelector('button[type="submit"]');
  setLoadingState(btn, true, 'saving');

  const id = document.getElementById('edit-user-id').value;
  const username = document.getElementById('edit-user-username').value;
  const password = document.getElementById('edit-user-password').value;
  const maxConnections = document.getElementById('edit-user-max-connections').value;
  const expiryDate = document.getElementById('edit-user-expiry-date').value;
  const webuiAccess = document.getElementById('edit-user-webui-access').checked;
  const providerAccess = document.getElementById('edit-user-provider-access').checked;
  const hdhrEnabled = document.getElementById('edit-user-hdhr-enabled').checked;
  const notes = document.getElementById('edit-user-notes').value;

  const allowedCountriesSelect = document.getElementById('edit-user-allowed-countries');
  const allowedCountries = Array.from(allowedCountriesSelect.selectedOptions).map(opt => opt.value).join(',');

  const body = {
      username,
      webui_access: webuiAccess,
      provider_access: providerAccess,
      hdhr_enabled: hdhrEnabled,
      max_connections: maxConnections,
      expiry_date: expiryDate ? expiryDate : null,
      allowed_countries: allowedCountries || null,
      notes: notes
  };
  if (password) body.password = password;

  try {
    await fetchJSON(`/api/users/${id}`, {
      method: 'PUT',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(body)
    });
    bootstrap.Modal.getInstance(document.getElementById('edit-user-modal')).hide();
    loadUsers();
    showToast(t('userUpdated'), 'success');
  } catch (e) {
    alert(t('errorPrefix') + ' ' + (e.message || 'Error'));
  } finally {
    setLoadingState(btn, false);
  }
});

// === Provider Management ===
async function loadProviders(filterUserId = null) {
  const section = document.getElementById('provider-section');
  const requestGeneration = sessionGeneration;
  const providers = await fetchJSON('/api/providers');
  if (requestGeneration !== sessionGeneration || !currentUser) return;
  if (!currentUser.is_admin) await refreshCurrentUserPermissions();
  if (requestGeneration !== sessionGeneration || !currentUser) return;
  if (filterUserId !== null && filterUserId !== selectedUserId) return;

  const canViewProviders = currentUser.is_admin || Number(currentUser.provider_access) === 1;

  updateChannelProviderSelect(providers);

  if (!canViewProviders) {
    updateStatsCounters('providers', 0);
    if (section) section.classList.add('d-none');
    const userSection = document.getElementById('user-section');
    if (userSection) {
      userSection.classList.remove('col-md-6');
      userSection.classList.add('col-md-12');
    }
    return;
  }

  updateStatsCounters('providers', providers.length);

  const list = document.getElementById('provider-list');
  list.innerHTML = '';

  const targetUserId = filterUserId || selectedUserId;
  const userSection = document.getElementById('user-section');
  if (section) {
      if (targetUserId || (currentUser && currentUser.is_admin)) {
          section.classList.remove('d-none');
          if (userSection) {
              userSection.classList.remove('col-md-12');
              userSection.classList.add('col-md-6');
          }
      } else {
          section.classList.add('d-none');
          if (userSection) {
              userSection.classList.remove('col-md-6');
              userSection.classList.add('col-md-12');
          }
      }
  }

  // Hide "Add Provider" button for non-admins
  const addProviderBtn = document.getElementById('add-provider-btn');
  if (addProviderBtn) {
      addProviderBtn.style.display = (currentUser && currentUser.is_admin) ? 'block' : 'none';
  }

  const bulkUrlForm = document.getElementById('provider-bulk-url-form');
  if (bulkUrlForm) {
      bulkUrlForm.classList.toggle('d-none', !(currentUser && currentUser.is_admin));
  }

  // Filter for display
  const providersToRender = targetUserId
      ? providers.filter(p => p.user_id == targetUserId)
      : [];

  if (providersToRender.length === 0) {
      list.innerHTML = `<li class="list-group-item text-muted small text-center py-3">${t('noProviders')}</li>`;
  }

  providersToRender.forEach(p => {
    const li = document.createElement('li');
    li.className = 'list-group-item';
    
    const epgStatus = p.epg_enabled ? '<i class="bi bi-check-circle" aria-hidden="true"></i>' : '<i class="bi bi-x-circle" aria-hidden="true"></i>';
    const lastUpdate = p.epg_last_updated ? new Date(p.epg_last_updated * 1000).toLocaleString() : t('never');
    const epgInfo = p.epg_url ? `<br><small class="text-muted">EPG: ${epgStatus} (${p.epg_update_interval/3600}h) | ${t('lastEpgUpdate')}: ${lastUpdate}</small>` : '';
    const ownerInfo = p.owner_name ? `<br><small class="text-primary">${t('owner')}: ${escapeHtml(p.owner_name)}</small>` : '';

    let expiryInfo = '';
    if (p.expiry_date) {
        const expDate = new Date(p.expiry_date * 1000);
        const now = new Date();
        const diffDays = Math.ceil((expDate - now) / (1000 * 60 * 60 * 24));
        let colorClass = 'text-muted';
        if (diffDays < 0) colorClass = 'text-danger fw-bold';
        else if (diffDays < 7) colorClass = 'text-warning fw-bold';
        else colorClass = 'text-success';

        expiryInfo = `<br><small class="${colorClass}">${t('expiryDate') || 'Expires'}: ${expDate.toLocaleDateString()} (${diffDays} ${t('days')})</small>`;
    }

    const row = document.createElement('div');
    row.className = 'd-flex flex-wrap justify-content-between align-items-center gap-2 text-break';
    row.innerHTML = `<div><strong>${escapeHtml(p.name)}</strong> <small>(${escapeHtml(p.url)})</small>${ownerInfo}${expiryInfo}${epgInfo}</div>`;
    
    const btnGroup = document.createElement('div');
    const isAdmin = currentUser && currentUser.is_admin;
    
    if (isAdmin) {
        const editBtn = document.createElement('button');
        editBtn.className = 'btn btn-sm btn-outline-secondary me-1';
        editBtn.innerHTML = '<i class="bi bi-pencil" aria-hidden="true"></i>';
        editBtn.setAttribute('aria-label', t('edit'));
        editBtn.title = t('edit');
        editBtn.onclick = () => prepareEditProvider(p);
        btnGroup.appendChild(editBtn);

        const syncBtn = document.createElement('button');
        syncBtn.className = 'btn btn-sm btn-outline-primary me-1';
        syncBtn.innerHTML = '<i class="bi bi-arrow-repeat" aria-hidden="true"></i>';
        syncBtn.title = t('sync') || 'Sync';
        syncBtn.setAttribute('aria-label', t('sync') || 'Sync');
        syncBtn.onclick = async () => {
          if (!selectedUserId) {
            alert(t('pleaseSelectUserFirst'));
            return;
          }
          setLoadingState(syncBtn, true, 'syncing');
          try {
            await enqueueMaintenanceJob(`/api/providers/${p.id}/sync`, {user_id: selectedUserId});
          } catch (e) {
            showToast(e.message, 'danger');
          } finally {
            setLoadingState(syncBtn, false);
          }
        };
        btnGroup.appendChild(syncBtn);

        const configBtn = document.createElement('button');
        configBtn.className = 'btn btn-sm btn-outline-secondary me-1';
        configBtn.innerHTML = '<i class="bi bi-gear" aria-hidden="true"></i>';
        configBtn.title = t('syncConfig');
        configBtn.setAttribute('aria-label', t('syncConfig'));
        configBtn.onclick = () => showSyncDialog(p.id, 'config');
        btnGroup.appendChild(configBtn);

        const logsBtn = document.createElement('button');
        logsBtn.className = 'btn btn-sm btn-outline-info me-1';
        logsBtn.innerHTML = '<i class="bi bi-bar-chart-fill" aria-hidden="true"></i>';
        logsBtn.title = t('syncLogs');
        logsBtn.setAttribute('aria-label', t('syncLogs'));
        logsBtn.onclick = () => showSyncDialog(p.id, 'logs');
        btnGroup.appendChild(logsBtn);
    }
    
    if (isAdmin) {
        const delBtn = document.createElement('button');
        delBtn.className = 'btn btn-sm btn-danger';
        delBtn.innerHTML = '<i class="bi bi-trash" aria-hidden="true"></i>';
        delBtn.setAttribute('aria-label', t('deleteAction'));
        delBtn.title = t('deleteAction');
        delBtn.onclick = async () => {
          if (!confirm(t('deleteProviderConfirm', {name: p.name}))) return;
          setLoadingState(delBtn, true, '', false);
          try {
            await fetchJSON(`/api/providers/${p.id}`, {method: 'DELETE'});
            loadProviders();
          } catch (e) {
            setLoadingState(delBtn, false);
            alert(t('errorPrefix') + ' ' + e.message);
          }
        };
        btnGroup.appendChild(delBtn);
    }
    row.appendChild(btnGroup);
    li.appendChild(row);
    list.appendChild(li);
  });
}

function updateChannelProviderSelect(providers) {
  const select = document.getElementById('channel-provider-select');
  if (!select) return;

  const previous = select.value;
  select.innerHTML = `<option value="">${t('selectProviderPlaceholder')}</option>`;

  const filtered = selectedUserId
    ? providers.filter(p => p.user_id == selectedUserId)
    : [];

  filtered.forEach(p => {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.name;
    opt.selected = String(p.id) === previous;
    select.appendChild(opt);
  });
  if (previous && !select.value) loadProviderChannels();
}

function prepareEditProvider(p) {
  document.getElementById('add-provider-modalLabel').textContent = t('editProvider');
  const form = document.getElementById('provider-form');
  form.provider_id.value = p.id;
  form.name.value = p.name;
  form.url.value = p.url;
  form.username.value = p.username;
  form.password.value = p.plain_password || '********';
  form.epg_url.value = p.epg_url || '';
  form.user_agent.value = p.user_agent || '';
  form.timeshift_timezone.value = p.timeshift_timezone || '';
  form.user_id.value = p.user_id || '';
  form.epg_update_interval.value = p.epg_update_interval || 86400;
  form.epg_enabled.checked = p.epg_enabled !== 0;
  form.use_mapped_epg_icon.checked = p.use_mapped_epg_icon !== 0;
  form.max_connections.value = p.max_connections || 0;

  const backupInput = document.getElementById('provider-backup-urls');
  if (backupInput) {
      backupInput.value = (p.backup_urls || []).join('\n');
  }

  const expiryInput = document.getElementById('provider-expiry-date');
  if (expiryInput) {
      if (p.expiry_date) {
          const date = new Date(p.expiry_date * 1000);
          expiryInput.value = date.toLocaleDateString() + ' ' + date.toLocaleTimeString();
      } else {
          expiryInput.value = '';
      }
  }

  document.getElementById('save-provider-btn').textContent = t('saveChanges') || 'Save';

  // Show Modal
  const modalEl = document.getElementById('add-provider-modal');
  const modal = bootstrap.Modal.getOrCreateInstance(modalEl);
  modal.show();
}

function showAddProviderModal() {
    const modal = bootstrap.Modal.getOrCreateInstance(document.getElementById('add-provider-modal'));
    resetProviderForm();
    modal.show();
}

function resetProviderForm() {
  document.getElementById('add-provider-modalLabel').textContent = t('addProvider');
  const form = document.getElementById('provider-form');
  form.reset();
  form.provider_id.value = '';
  document.getElementById('save-provider-btn').textContent = t('addProvider');
  if (selectedUserId && form.user_id) form.user_id.value = selectedUserId;

  const expiryInput = document.getElementById('provider-expiry-date');
  if (expiryInput) expiryInput.value = '';
}

async function handleProviderBulkUrlUpdate(e) {
  e.preventDefault();
  const fromInput = document.getElementById('provider-bulk-url-from');
  const toInput = document.getElementById('provider-bulk-url-to');
  const btn = document.getElementById('provider-bulk-url-btn');
  const fromUrl = fromInput.value.trim();
  const toUrl = toInput.value.trim();

  if (!fromUrl || !toUrl) return;
  if (!confirm(t('bulkProviderUrlConfirm', { from: fromUrl, to: toUrl }))) return;

  setLoadingState(btn, true, 'updating');
  try {
    const result = await fetchJSON('/api/providers/bulk-url', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ from_url: fromUrl, to_url: toUrl })
    });
    showToast(t('bulkProviderUrlSuccess', {count: result.updated}), 'success');
    fromInput.value = '';
    toInput.value = '';
    await loadProviders(selectedUserId);
  } catch (err) {
    showToast(err.message, 'danger');
  } finally {
    setLoadingState(btn, false);
  }
}

// === Category Management ===
async function moveListItemToPosition({ids, itemId, position, url, payloadKey, reload}) {
  const requested = Number(position);
  const currentIndex = ids.indexOf(Number(itemId));
  if (!Number.isInteger(requested) || requested < 1 || currentIndex < 0) return false;

  const targetIndex = Math.min(requested - 1, ids.length - 1);
  if (targetIndex === currentIndex) return true;

  const reordered = ids.slice();
  reordered.splice(currentIndex, 1);
  reordered.splice(targetIndex, 0, Number(itemId));

  await fetchJSON(url, {
    method: 'PUT',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({[payloadKey]: reordered})
  });
  await reload();
  return true;
}

async function loadUserCategories(preserveSelection = false) {
  if (!selectedUserId) return;
  const request = ++categoryRequest;
  const requestGeneration = sessionGeneration;
  const requestUserId = Number(selectedUserId);
  const categoryToKeep = preserveSelection ? selectedCategoryId : null;
  renderLoadingList('category-list');
  selectedCategoryId = null;
  userChannelRequest++;
  userCategoryChannelsData = [];
  document.getElementById('user-channel-search').disabled = true;

  // Reset Assigned List
  const userChanList = document.getElementById('user-channel-list');
  if (userChanList) userChanList.innerHTML = '';

  const assignedHeader = document.getElementById('assigned-channels-header');
  if (assignedHeader) assignedHeader.textContent = t('assigned', {count: 0});

  const chanSelectAll = document.getElementById('chan-select-all-toggle');
  if (chanSelectAll) chanSelectAll.checked = false;
  updateChanBulkDeleteBtn();

  const list = document.getElementById('category-list');
  const isCurrent = () => request === categoryRequest && requestGeneration === sessionGeneration &&
    Number(selectedUserId) === requestUserId && (currentUser?.is_admin || Number(currentUser?.id) === requestUserId);
  let cats;
  try {
    cats = await fetchJSON(`/api/users/${requestUserId}/categories`);
  } catch (error) {
    if (!isCurrent()) return;
    list.innerHTML = `<li class="list-group-item text-danger">${t('loadingError')}</li>`;
    console.error('Category load error:', error);
    return;
  }
  if (!isCurrent()) return;
  list.innerHTML = '';
  const typeRadio = document.querySelector('.category-type-filter:checked');
  const type = typeRadio ? typeRadio.value : 'live';

  // Filter categories by type (and handle legacy ones defaulting to 'live' if null, though backend sets default)
  const filtered = cats.filter(c => (c.type || 'live') === type);

  if (filtered.length === 0) {
      list.innerHTML = `<li class="list-group-item text-muted small">${t('noResults', {search: ''})}</li>`;
      return;
  }

  const categoryIds = filtered.map(category => Number(category.id));

  filtered.forEach((c, index) => {
    const li = document.createElement('li');
    li.className = 'list-group-item d-flex justify-content-between align-items-center';
    li.dataset.id = c.id;
    
    // Adult-Kennzeichnung
    if (c.is_adult) {
      li.style.borderLeft = '4px solid #dc3545';
    }
    
    // Checkbox
    const checkDiv = document.createElement('div');
    checkDiv.className = 'form-check d-flex align-items-center me-2 mb-0';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'form-check-input user-cat-check';
    checkbox.value = c.id;
    checkbox.setAttribute('aria-label', c.name);
    checkbox.onclick = (e) => { e.stopPropagation(); updateCatBulkDeleteBtn(); };
    checkDiv.appendChild(checkbox);
    li.appendChild(checkDiv);

    const positionInput = document.createElement('input');
    positionInput.type = 'number';
    positionInput.className = 'form-control form-control-sm me-2';
    positionInput.style.width = '4rem';
    positionInput.style.flex = '0 0 4rem';
    positionInput.min = '1';
    positionInput.max = String(categoryIds.length);
    positionInput.value = String(index + 1);
    positionInput.title = t('sortPosition');
    positionInput.setAttribute('aria-label', t('sortPosition'));
    positionInput.onclick = (e) => e.stopPropagation();
    positionInput.onchange = async () => {
      const previous = index + 1;
      try {
        const moved = await moveListItemToPosition({
          ids: categoryIds,
          itemId: c.id,
          position: positionInput.value,
          url: `/api/users/${selectedUserId}/categories/reorder`,
          payloadKey: 'category_ids',
          reload: () => loadUserCategories(true)
        });
        if (!moved) positionInput.value = String(previous);
      } catch (e) {
        positionInput.value = String(previous);
        alert(t('errorPrefix') + ' ' + e.message);
        loadUserCategories();
      }
    };
    li.appendChild(positionInput);

    // Drag Handle
    const dragHandle = document.createElement('span');
    dragHandle.className = 'drag-handle me-2';
    dragHandle.innerHTML = '<i class="bi bi-grip-vertical" aria-hidden="true"></i>';
    dragHandle.title = t('dragToSort');
    li.appendChild(dragHandle);
    
    const span = document.createElement('span');
    if (c.is_adult) {
        span.innerHTML = `<i class="bi bi-explicit text-danger me-1" aria-hidden="true" title="${t('adult')}"></i> ${escapeHtml(c.name)}`;
    } else {
        span.textContent = c.name;
    }
    span.style.cursor = 'pointer';
    span.className = 'editor-item-name';
    makeAccessible(span, () => {
      [...list.children].forEach(el => el.classList.remove('active'));
      li.classList.add('active');
      selectedCategoryId = c.id;
      loadUserCategoryChannels();
    });
    li.appendChild(span);
    
    const btnGroup = document.createElement('div');
    
    // Adult-Toggle Button
    const adultBtn = document.createElement('button');
    adultBtn.className = c.is_adult ? 'btn btn-sm btn-danger me-1' : 'btn btn-sm btn-outline-secondary me-1';
    adultBtn.textContent = t('adult');
    adultBtn.title = c.is_adult ? t('markedAsAdult') : t('markAsAdult');
    adultBtn.onclick = async () => {
      const newState = c.is_adult ? 0 : 1;
      await fetchJSON(`/api/user-categories/${c.id}/adult`, {
        method: 'PUT',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({is_adult: newState})
      });
      loadUserCategories();
    };
    btnGroup.appendChild(adultBtn);
    
    const editBtn = document.createElement('button');
    editBtn.className = 'btn btn-sm btn-outline-secondary me-1';
    editBtn.innerHTML = '<i class="bi bi-pencil" aria-hidden="true"></i>';
    editBtn.title = t('edit');
    editBtn.setAttribute('aria-label', t('edit'));
    editBtn.onclick = async () => {
      const newName = prompt(t('newName'), c.name);
      if (!newName) return;
      await fetchJSON(`/api/user-categories/${c.id}`, {
        method: 'PUT',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({name: newName})
      });
      loadUserCategories();
    };
    
    const delBtn = document.createElement('button');
    delBtn.className = 'btn btn-sm btn-danger';
    delBtn.innerHTML = '<i class="bi bi-trash" aria-hidden="true"></i>';
    delBtn.setAttribute('aria-label', t('deleteAction'));
    delBtn.title = t('deleteAction');
    delBtn.onclick = async () => {
      if (!confirm(t('deleteCategoryConfirm', {name: c.name}))) return;
      setLoadingState(delBtn, true, '', false);
      try {
        await fetchJSON(`/api/user-categories/${c.id}`, {method: 'DELETE'});
        loadUserCategories();
      } catch (e) {
        setLoadingState(delBtn, false);
        alert(t('errorPrefix') + ' ' + e.message);
      }
    };
    
    btnGroup.appendChild(editBtn);
    btnGroup.appendChild(delBtn);
    li.appendChild(btnGroup);
    
    list.appendChild(li);
  });

  initCategorySortable();
  if (categoryToKeep && filtered.some(category => Number(category.id) === Number(categoryToKeep))) {
    const selectedLi = Array.from(list.children).find(li => Number(li.dataset.id) === Number(categoryToKeep));
    if (selectedLi) {
      selectedCategoryId = categoryToKeep;
      selectedLi.classList.add('active');
      await loadUserCategoryChannels();
    }
  }
}

function initCategorySortable() {
  if (categorySortable) {
    categorySortable.destroy();
  }
  
  const list = document.getElementById('category-list');
  if (!list || list.children.length === 0) return;
  
  try {
    categorySortable = Sortable.create(list, {
      animation: 150,
      handle: '.drag-handle',
      ghostClass: 'sortable-ghost',
      dragClass: 'sortable-drag',
      onEnd: async function(evt) {
        if (evt.oldIndex === evt.newIndex) return;
        const categoryIds = Array.from(list.children).map(li => Number(li.dataset.id));

        try {
          await fetchJSON(`/api/users/${selectedUserId}/categories/reorder`, {
            method: 'PUT',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({category_ids: categoryIds})
          });
        } catch (e) {
          console.error(' Save error:', e);
          alert(t('errorPrefix') + ' ' + e.message);
        }
        await loadUserCategories(true);
      }
    });
  } catch(e) { console.warn('Sortable init error', e); }
}

// === Provider Category Import ===
let providerCategoryRequest = 0;

function clearAdminSensitiveState() {
  resetClientLogs();
  renderSystemInfo();
  document.getElementById('active-stream-count').textContent = '—';
  document.getElementById('stats-streams').textContent = '—';
  document.getElementById('reset-stats-btn').disabled = true;
  for (const id of ['security-logs-tbody', 'client-logs-tbody', 'blocked-ip-list', 'whitelisted-ip-list',
    'active-streams-tbody', 'top-channels-tbody', 'epg-sources-list', 'available-epg-sources-list', 'user-list', 'export-user-select', 'copy-user-select']) {
    const element = document.getElementById(id);
    if (element) element.innerHTML = '';
  }
  const license = document.getElementById('setting-geoip-license-key');
  if (license) license.value = '';
  document.querySelectorAll('#view-security input, #view-import-export input, #user-form input, #edit-user-form input, #edit-user-form textarea').forEach(input => {
    if (input.type === 'checkbox' || input.type === 'radio') input.checked = false;
    else input.value = '';
  });
  if (['security', 'statistics', 'import-export'].some(view => !document.getElementById(`view-${view}`)?.classList.contains('d-none'))) switchView('dashboard');
}

function clearSessionSensitiveState({preserveUserState = false} = {}) {
  stopMaintenancePolling();
  window.aiUI?.clear();
  clearAdminSensitiveState();
  if (!preserveUserState) {
    sessionGeneration += 1;
    switchView('dashboard');
    if (globalStatsInterval) clearInterval(globalStatsInterval);
    globalStatsInterval = null;
    selectedUser = null;
    selectedUserId = null;
    availableEpgSources = [];
    editingShareToken = null;
    globalSelectedChannels.clear();
    for (const id of ['shares-list-tbody', 'stalker-device-list', 'player-devices', 'backups-tbody', 'sync-logs-tbody', 'epg-select-list', 'selected-user-label', 'otp-secret-text', 'editing-share-name-display']) {
      const element = document.getElementById(id);
      if (element) element.innerHTML = '';
    }
    document.querySelectorAll('form').forEach(form => form.reset());
    document.querySelectorAll('input[type="password"], input[name="password"], input[id$="-password"], input[autocomplete="one-time-code"]').forEach(input => { input.value = ''; });
    for (const id of ['xtream-url', 'xtream-user', 'xtream-pass', 'epg-url', 'm3u-link', 'hdhr-url', 'stalker-portal-url', 'share-link-output']) {
      const element = document.getElementById(id);
      if (element) element.value = '';
    }
    const qr = document.getElementById('otp-qr-code');
    if (qr) qr.removeAttribute('src');
    const otpModal = document.getElementById('otp-modal');
    if (otpModal) delete otpModal.dataset.secret;
    document.getElementById('editing-share-banner')?.classList.add('d-none');
    document.getElementById('user-details-content')?.classList.add('d-none');
    document.getElementById('user-details-empty')?.classList.remove('d-none');
    document.getElementById('main-navbar')?.classList.add('d-none');
    document.getElementById('main-content')?.classList.add('d-none');
    document.querySelectorAll('.modal.show').forEach(element => bootstrap.Modal.getInstance(element)?.hide());
    userCategoryChannelsData = [];
    userChannelSearch = '';
    document.getElementById('user-channel-search').value = '';
    document.getElementById('user-channel-search-clear').classList.add('d-none');
    document.getElementById('show-available').checked = true;
    selectedCategoryId = null;
    epgMappingChannels = [];
    availableEpgChannels = [];
    isLoadingEpgChannels = false;
    epgMappingMode = 'provider';
    currentMappingChannelId = null;
  }
  if (!preserveUserState) {
    channelPage = 1;
    channelSearch = '';
    channelTotal = 0;
    providerCategoryRequest++;
  }

  const section = document.getElementById('provider-section');
  if (section) section.classList.add('d-none');
  const userSection = document.getElementById('user-section');
  if (userSection) {
    userSection.classList.remove('col-md-6');
    userSection.classList.add('col-md-12');
  }

  const providerList = document.getElementById('provider-list');
  if (providerList) providerList.innerHTML = '';
  const channelList = document.getElementById('provider-channel-list');
  if (channelList && !preserveUserState) channelList.innerHTML = '';
  const categoryList = document.getElementById('provider-categories-list');
  if (categoryList && !preserveUserState) categoryList.innerHTML = '';
  const searchInput = document.getElementById('provider-channel-search');
  if (searchInput && !preserveUserState) {
    searchInput.value = '';
    searchInput.disabled = true;
  }
  const searchClear = document.getElementById('provider-channel-search-clear');
  if (searchClear && !preserveUserState) searchClear.classList.add('d-none');
  const categorySearch = document.getElementById('category-import-search');
  if (categorySearch && !preserveUserState) categorySearch.value = '';
  const bulkFrom = document.getElementById('provider-bulk-url-from');
  if (bulkFrom) bulkFrom.value = '';
  const bulkTo = document.getElementById('provider-bulk-url-to');
  if (bulkTo) bulkTo.value = '';
  const providerForm = document.getElementById('provider-form');
  if (providerForm) {
    providerForm.reset();
    if (providerForm.provider_id) providerForm.provider_id.value = '';
  }
  const saveProviderButton = document.getElementById('save-provider-btn');
  if (saveProviderButton) saveProviderButton.textContent = t('addProvider');
  const availableHeader = document.getElementById('available-channels-header');
  if (availableHeader && !preserveUserState) availableHeader.textContent = t('available', {count: 0});
  if (!preserveUserState) updateChannelProviderSelect([]);
  updateStatsCounters('providers', 0);

  if (!preserveUserState) {
    const userCategoryList = document.getElementById('category-list');
    if (userCategoryList) userCategoryList.innerHTML = '';
    const userChannelList = document.getElementById('user-channel-list');
    if (userChannelList) userChannelList.innerHTML = '';
    const userList = document.getElementById('user-list');
    if (userList) userList.innerHTML = '';
    if (categorySortable) {
      categorySortable.destroy();
      categorySortable = null;
    }
    if (channelSortable) {
      channelSortable.destroy();
      channelSortable = null;
    }
    const assignedHeader = document.getElementById('assigned-channels-header');
    if (assignedHeader) assignedHeader.textContent = t('assigned', {count: 0});
    const chanSelectAll = document.getElementById('chan-select-all-toggle');
    if (chanSelectAll) chanSelectAll.checked = false;

    const epgProviderContainer = document.getElementById('epg-mapping-provider-container');
    if (epgProviderContainer) epgProviderContainer.classList.add('d-none');
    const epgCategoryContainer = document.getElementById('epg-mapping-category-container');
    if (epgCategoryContainer) epgCategoryContainer.classList.add('d-none');
    const epgProviderMode = document.getElementById('epg-mode-provider');
    if (epgProviderMode) epgProviderMode.checked = true;
    const epgCategoryMode = document.getElementById('epg-mode-category');
    if (epgCategoryMode) epgCategoryMode.checked = false;
    const epgProviderSelect = document.getElementById('epg-mapping-provider-select');
    if (epgProviderSelect) epgProviderSelect.innerHTML = `<option value="">${t('selectProviderPlaceholder')}</option>`;
    const epgAllProviders = document.getElementById('epg-all-providers');
    if (epgAllProviders) epgAllProviders.checked = false;
    const epgUserSelect = document.getElementById('epg-mapping-user-select');
    if (epgUserSelect) epgUserSelect.innerHTML = '';
    const epgCategorySelect = document.getElementById('epg-mapping-category-select');
    if (epgCategorySelect) epgCategorySelect.innerHTML = `<option value="">${t('selectCategoryPlaceholder')}</option>`;
    const epgTable = document.getElementById('epg-mapping-tbody');
    if (epgTable) epgTable.innerHTML = `<tr><td colspan="5" class="text-center p-4 text-muted">${t('select_options_to_load')}</td></tr>`;
    const epgSearch = document.getElementById('epg-mapping-search');
    if (epgSearch) epgSearch.value = '';
    const epgSuggestContainer = document.getElementById('epg-suggest-container');
    if (epgSuggestContainer) epgSuggestContainer.classList.add('d-none');
    const epgSuggestList = document.getElementById('epg-suggest-list');
    if (epgSuggestList) epgSuggestList.innerHTML = '';
    const epgSelectSearch = document.getElementById('epg-select-search');
    if (epgSelectSearch) epgSelectSearch.value = '';
    setEpgMappingJobProgress(0, false);

    for (const modalId of ['add-provider-modal', 'importCategoryModal', 'epg-select-modal']) {
      const modalElement = document.getElementById(modalId);
      const modal = modalElement && bootstrap.Modal.getInstance(modalElement);
      if (modal) modal.hide();
    }
  }
}

async function loadProviderCategories() {
  if (!selectedUserId) {
    alert(t('pleaseSelectUserFirst'));
    return;
  }

  const select = document.getElementById('channel-provider-select');
  const providerId = select.value;
  
  if (!providerId) {
    alert(t('pleaseSelectProvider'));
    return;
  }

  const typeRadio = document.querySelector('.import-type-radio:checked');
  const type = typeRadio ? typeRadio.value : 'live';

  const modalEl = document.getElementById('importCategoryModal');
  const list = document.getElementById('provider-categories-list');
  list.innerHTML = `<li class="list-group-item text-muted">${t('loadingCategories')}</li>`;
  updateSelectedCount();
  document.getElementById('category-import-empty').classList.add('d-none');
  const request = ++providerCategoryRequest;
  const requestGeneration = sessionGeneration;
  const isCurrent = () => request === providerCategoryRequest && requestGeneration === sessionGeneration &&
    currentUser && select.value === providerId;
  
  if (!modalEl.classList.contains('show')) {
      const modal = bootstrap.Modal.getOrCreateInstance(modalEl);
      modal.show();
  }

  try {
    const categories = await fetchJSON(`/api/providers/${providerId}/categories?type=${type}`);
    if (!isCurrent()) return;
    if (!currentUser.is_admin) await refreshCurrentUserPermissions();
    if (!isCurrent()) return;
    renderProviderCategories(categories);
  } catch (e) {
    if (!isCurrent()) return;
    console.error(' Error:', e);
    if (e.message === 'Access denied') {
      select.value = '';
      list.innerHTML = `<li class="list-group-item text-muted">${t('pleaseSelectProvider')}</li>`;
      try { await loadProviders(selectedUserId); } catch {}
      return;
    }
    list.innerHTML = `<li class="list-group-item text-danger">${t('loadingError')}</li>`;
  }
}

function filterProviderCategories() {
  const search = document.getElementById('category-import-search').value.trim().toLowerCase();
  const choices = document.querySelectorAll('.cat-checkbox');
  let matches = 0;
  choices.forEach(cb => {
    const match = cb.dataset.name.toLowerCase().includes(search);
    cb.closest('li').classList.toggle('d-none', !match);
    if (match) matches++;
  });
  const empty = document.getElementById('category-import-empty');
  empty.classList.toggle('d-none', !choices.length || matches > 0);
  empty.textContent = t('noResults', {search});
}

function renderProviderCategories(providerCategories) {
  const list = document.getElementById('provider-categories-list');
  list.innerHTML = '';
  
  if (!providerCategories || providerCategories.length === 0) {
    list.innerHTML = `<li class="list-group-item text-muted">${t('noCategoriesFound')}</li>`;
    return;
  }

  providerCategories.forEach(cat => {
    const li = document.createElement('li');
    li.className = 'list-group-item d-flex align-items-center';
    
    if (cat.is_adult) {
      li.style.borderLeft = '4px solid #dc3545';
    }

    // Checkbox
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'form-check-input me-3 cat-checkbox';
    checkbox.value = cat.category_id;
    checkbox.dataset.name = cat.category_name;
    checkbox.setAttribute('aria-label', cat.category_name);
    checkbox.onchange = updateSelectedCount;
    li.appendChild(checkbox);

    const contentDiv = document.createElement('div');
    contentDiv.className = 'flex-grow-1';
    
    const row = document.createElement('div');
    row.className = 'd-flex flex-column flex-md-row justify-content-between align-items-md-center gap-2 text-break';
    
    const info = document.createElement('div');
    const catNameDisplay = cat.is_adult ? `<i class="bi bi-explicit text-danger me-1" aria-hidden="true" title="${t('adult')}"></i> ${escapeHtml(cat.category_name)}` : escapeHtml(cat.category_name);
    info.innerHTML = `
      <strong>${catNameDisplay}</strong><br>
      <small class="text-muted">${cat.channel_count} ${escapeHtml(t('channels'))}</small>
    `;
    row.appendChild(info);
    
    const btnGroup = document.createElement('div');
    btnGroup.className = 'd-flex flex-wrap gap-1';

    const importBtn = document.createElement('button');
    importBtn.className = 'btn btn-sm btn-primary me-1';
    importBtn.innerHTML = `<i class="bi bi-box-arrow-in-down" aria-hidden="true"></i> ${t('importCategoryOnly')}`;
    importBtn.onclick = async () => {
      setLoadingState(importBtn, true, 'loading', false);
      await importCategory(cat, false);
      if (document.body.contains(importBtn)) setLoadingState(importBtn, false);
    };
    
    const importWithChannelsBtn = document.createElement('button');
    importWithChannelsBtn.className = 'btn btn-sm btn-success';
    importWithChannelsBtn.innerHTML = `<i class="bi bi-box-arrow-in-down" aria-hidden="true"></i> ${t('importWithChannels')}`;
    importWithChannelsBtn.onclick = async () => {
      setLoadingState(importWithChannelsBtn, true, 'loading', false);
      await importCategory(cat, true);
      if (document.body.contains(importWithChannelsBtn)) setLoadingState(importWithChannelsBtn, false);
    };
    
    btnGroup.appendChild(importBtn);
    btnGroup.appendChild(importWithChannelsBtn);
    row.appendChild(btnGroup);
    
    contentDiv.appendChild(row);
    li.appendChild(contentDiv);
    list.appendChild(li);
  });
  filterProviderCategories();
}

function updateSelectedCount() {
    const count = document.querySelectorAll('.cat-checkbox:checked').length;
    const badge = document.getElementById('cat-selected-count');
    if(badge) badge.textContent = count;
}

async function importSelectedCategories(withChannels) {
  if (!selectedUserId) {
    alert(t('pleaseSelectUserFirst'));
    return;
  }

  const select = document.getElementById('channel-provider-select');
  const providerId = select.value;

  const checkboxes = document.querySelectorAll('.cat-checkbox:checked');
  if (checkboxes.length === 0) {
    alert(t('noSelection'));
    return;
  }

  const typeRadio = document.querySelector('.import-type-radio:checked');
  const type = typeRadio ? typeRadio.value : 'live';

  const categories = Array.from(checkboxes).map(cb => ({
    id: cb.value,
    name: cb.dataset.name,
    import_channels: withChannels,
    type: type
  }));

  if (!confirm(t('importCategories') + ` (${categories.length})?`)) return;

  const btnId = withChannels ? 'btn-import-selected-channels' : 'btn-import-selected';
  const btn = document.getElementById(btnId);
  if(btn) setLoadingState(btn, true, 'loading');

  try {
    const result = await fetchJSON(`/api/providers/${providerId}/import-categories`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        user_id: selectedUserId,
        categories: categories
      })
    });

    let msg = t('categoriesImported', {count: result.categories_imported});
    if (result.channels_imported > 0) {
        msg += `, ${result.channels_imported} ${t('channels')}`;
    }
    alert(msg);

    // Refresh user categories in background
    loadUserCategories();

    // Uncheck all
    checkboxes.forEach(cb => cb.checked = false);
    updateSelectedCount();

  } catch (e) {
    console.error(' Import error:', e);
    alert(t('errorPrefix') + ' ' + e.message);
  } finally {
      if(btn) setLoadingState(btn, false);
  }
}

async function importCategory(cat, withChannels) {
  if (!selectedUserId) {
    alert(t('pleaseSelectUserFirst'));
    return;
  }

  const select = document.getElementById('channel-provider-select');
  const providerId = select.value;

  const typeRadio = document.querySelector('.import-type-radio:checked');
  const type = typeRadio ? typeRadio.value : 'live';

  try {
    const result = await fetchJSON(`/api/providers/${providerId}/import-category`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        user_id: selectedUserId,
        category_id: cat.category_id,
        category_name: cat.category_name,
        import_channels: withChannels,
        type: type
      })
    });

    let msg = withChannels 
      ? t('categoryImportedWithChannels', {name: cat.category_name, count: result.channels_imported})
      : t('categoryImportedOnly', {name: cat.category_name});
    
    if (result.is_adult) {
      msg += '\n' + t('markedAsAdultContent');
    }
    
    alert(msg);

    loadUserCategories();
    
    const modalEl = document.getElementById('importCategoryModal');
    const modalInstance = bootstrap.Modal.getInstance(modalEl);
    if (modalInstance) {
      modalInstance.hide();
    }
  } catch (e) {
    console.error(' Import error:', e);
    alert(t('errorPrefix') + ' ' + e.message);
  }
}

// === Channel Management ===
async function loadProviderChannels(reset = true) {
  const select = document.getElementById('channel-provider-select');
  const providerId = select.value;
  const searchInput = document.getElementById('provider-channel-search');
  const list = document.getElementById('provider-channel-list');
  
  if (!providerId) {
    providerChannelRequest++;
    channelTotal = 0;
    channelSearch = '';
    list.innerHTML = `<li class="list-group-item text-muted">${t('pleaseSelectProvider')}</li>`;
    searchInput.disabled = true;
    searchInput.value = '';
    document.getElementById('provider-channel-search-clear')?.classList.add('d-none');
    const header = document.getElementById('available-channels-header');
    if (header) header.textContent = t('available', {count: 0});
    return;
  }

  if (reset) {
    channelPage = 1;
    channelSearch = searchInput.value.trim();

    renderLoadingList('provider-channel-list', 'loadingChannels');
  }

  searchInput.disabled = false;
  const requestGeneration = sessionGeneration;
  
  const typeRadio = document.querySelector('.channel-type-filter:checked');
  const type = typeRadio ? typeRadio.value : 'live';
  // Xtream providers expose radio sources through their live stream list.
  const providerType = type === 'radio' ? 'live' : type;

  const request = ++providerChannelRequest;
  const page = reset ? 1 : channelPage + 1;
  const isCurrent = () => request === providerChannelRequest && requestGeneration === sessionGeneration &&
    currentUser && select.value === providerId && searchInput.value.trim() === channelSearch;
  
  try {
    const url = `/api/providers/${providerId}/channels?type=${providerType}&page=${page}&limit=${channelLimit}&search=${encodeURIComponent(channelSearch)}`;
    const res = await fetchJSON(url);

    if (!isCurrent()) return;
    if (!currentUser.is_admin) await refreshCurrentUserPermissions();
    if (!isCurrent()) return;

    // Accept paginated responses and legacy arrays.
    let channels = [];
    if (Array.isArray(res)) {
        channels = res;
        channelTotal = res.length;
    } else {
        channels = res.channels;
        channelTotal = res.total;
    }

    if (reset) list.innerHTML = '';
    renderProviderChannels(channels);
    channelPage = page;

  } catch(e) {
    if (!isCurrent()) return;
    if (e.message === 'Access denied') {
        select.value = '';
        await loadProviderChannels();
        try { await loadProviders(selectedUserId); } catch {}
        return;
    }
    if (reset) {
        list.innerHTML = `<li class="list-group-item text-danger">${t('loadingError')}</li>`;
    }
    console.error('Channel load error:', e);
  }
}

function renderProviderChannels(channels) {
  const list = document.getElementById('provider-channel-list');
  
  // Update Header
  const availHeader = document.getElementById('available-channels-header');
  if (availHeader) availHeader.textContent = t('available', {count: channelTotal});

  // Remove existing "Load More" or "Loading" indicators if appending
  const oldLoadMore = document.getElementById('btn-load-more-channels');
  if (oldLoadMore) oldLoadMore.parentElement.remove();

  if (channels.length === 0 && list.children.length === 0) {
    list.innerHTML = `<li class="list-group-item text-muted">${t('noResults', {search: escapeHtml(channelSearch)})}</li>`;
    return;
  }
  
  channels.forEach(ch => {
    const li = document.createElement('li');
    li.className = 'list-group-item d-flex justify-content-between align-items-center';
    
    const nameSpan = document.createElement('span');
    nameSpan.textContent = ch.name; // textContent is safe
    nameSpan.title = ch.name; // Tooltip for full name
    nameSpan.style.flex = '1';
    nameSpan.style.overflow = 'hidden';
    nameSpan.style.textOverflow = 'ellipsis';
    li.appendChild(nameSpan);
    
    if (ch.logo) {
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.src = getProxiedUrl(ch.logo);
      img.alt = ch.name; // Accessible alt text
      img.style.width = '20px';
      img.style.height = '20px';
      img.style.marginLeft = '5px';
      img.onerror = () => img.style.display = 'none';
      li.appendChild(img);
    }
    
    const btn = document.createElement('button');
    btn.className = 'btn btn-sm btn-success ms-2';
    btn.innerHTML = '<i class="bi bi-plus" aria-hidden="true"></i>';
    btn.title = t('add');
    btn.setAttribute('aria-label', `${t('add')} ${ch.name}`); // Accessible label
    btn.onclick = async () => {
      if (!selectedUserId || !selectedCategoryId) {
        alert(t('selectUserAndCategory'));
        return;
      }

      const originalClass = btn.className;
      setLoadingState(btn, true, 'loading', false);

      try {
        await fetchJSON(`/api/user-categories/${selectedCategoryId}/channels`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({provider_channel_id: ch.id})
        });

        loadUserCategoryChannels();

        // Success state
        btn.disabled = true; // Keep disabled during success message
        btn.innerHTML = `<i class="bi bi-check-circle" aria-hidden="true"></i> ${t('added')}`;
        btn.className = 'btn btn-sm btn-outline-success ms-2';

        setTimeout(() => {
             btn.className = originalClass;
             setLoadingState(btn, false);
        }, 1500);

      } catch (e) {
        alert(t('errorPrefix') + ' ' + e.message);
        setLoadingState(btn, false);
      }
    };
    
    li.appendChild(btn);
    list.appendChild(li);
  });
  
  // Check if we need "Load More" button
  const currentCount = list.children.length; // Approximate
  if (currentCount < channelTotal) {
      const li = document.createElement('li');
      li.className = 'list-group-item text-center p-2';

      const btn = document.createElement('button');
      btn.id = 'btn-load-more-channels';
      btn.className = 'btn btn-sm btn-outline-primary w-100';
      btn.textContent = t('loadMore');
      btn.onclick = async function() {
          setLoadingState(this, true, 'loading');

          await loadProviderChannels(false);

          if (document.body.contains(this)) {
              setLoadingState(this, false);
          }
      };

      li.appendChild(btn);
      list.appendChild(li);
  }
}

async function loadUserCategoryChannels() {
  if (!selectedCategoryId) return;
  const request = ++userChannelRequest;
  const requestGeneration = sessionGeneration;
  const requestUserId = Number(selectedUserId);
  const requestCategoryId = Number(selectedCategoryId);
  const searchInput = document.getElementById('user-channel-search');
  if (searchInput) searchInput.disabled = true;
  userCategoryChannelsData = [];

  renderLoadingList('user-channel-list');
  const isCurrent = () => request === userChannelRequest && requestGeneration === sessionGeneration &&
    currentUser && Number(selectedUserId) === requestUserId && Number(selectedCategoryId) === requestCategoryId;
  let channels;
  try {
    channels = await fetchJSON(`/api/user-categories/${requestCategoryId}/channels`);
  } catch (error) {
    if (!isCurrent()) return;
    document.getElementById('user-channel-list').innerHTML = `<li class="list-group-item text-danger">${t('loadingError')}</li>`;
    console.error('Assigned channel load error:', error);
    return;
  }
  if (!isCurrent()) return;
  if (searchInput) searchInput.disabled = false;
  userCategoryChannelsData = channels;

  renderUserCategoryChannels();
}

function renderUserCategoryChannels() {
  const list = document.getElementById('user-channel-list');
  if (!list) return;
  list.innerHTML = '';

  const search = userChannelSearch.toLowerCase();
  const channelIds = userCategoryChannelsData.map(channel => Number(channel.user_channel_id));

  userCategoryChannelsData.forEach((ch, index) => {
    if (search && !ch.name?.toLowerCase().includes(search) && !ch.custom_name?.toLowerCase().includes(search)) return;
    const li = document.createElement('li');
    li.className = 'list-group-item d-flex justify-content-between align-items-center';
    li.dataset.id = ch.user_channel_id;
    
    const displayName = ch.custom_name ? `${ch.name} [${ch.custom_name}]` : ch.name;

    // Checkbox
    const checkDiv = document.createElement('div');
    checkDiv.className = 'form-check d-flex align-items-center me-2 mb-0';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.className = 'form-check-input user-chan-check';
    checkbox.value = ch.user_channel_id;
    checkbox.setAttribute('aria-label', displayName);
    checkbox.onclick = (e) => {
        e.stopPropagation();
        const val = Number(checkbox.value);
        if (checkbox.checked) {
            globalSelectedChannels.add(val);
        } else {
            globalSelectedChannels.delete(val);
        }
        updateChanBulkDeleteBtn();
    };
    checkDiv.appendChild(checkbox);
    li.appendChild(checkDiv);

    const positionInput = document.createElement('input');
    positionInput.type = 'number';
    positionInput.className = 'form-control form-control-sm me-2';
    positionInput.style.width = '4rem';
    positionInput.style.flex = '0 0 4rem';
    positionInput.min = '1';
    positionInput.max = String(channelIds.length);
    positionInput.value = String(index + 1);
    positionInput.title = t('sortPosition');
    positionInput.setAttribute('aria-label', t('sortPosition'));
    positionInput.onclick = (e) => e.stopPropagation();
    positionInput.onchange = async () => {
      const previous = index + 1;
      try {
        const moved = await moveListItemToPosition({
          ids: channelIds,
          itemId: ch.user_channel_id,
          position: positionInput.value,
          url: `/api/user-categories/${selectedCategoryId}/channels/reorder`,
          payloadKey: 'channel_ids',
          reload: loadUserCategoryChannels
        });
        if (!moved) positionInput.value = String(previous);
      } catch (e) {
        positionInput.value = String(previous);
        alert(t('errorPrefix') + ' ' + e.message);
        loadUserCategoryChannels();
      }
    };
    li.appendChild(positionInput);

    // Drag Handle
    const dragHandle = document.createElement('span');
    dragHandle.className = 'drag-handle me-2';
    dragHandle.innerHTML = '⋮⋮';
    dragHandle.title = t('dragToSort');
    li.appendChild(dragHandle);
    
    const nameSpan = document.createElement('span');
    nameSpan.textContent = displayName; // textContent is safe
    nameSpan.title = displayName; // Tooltip for full name
    nameSpan.className = 'editor-item-name';
    li.appendChild(nameSpan);
    
    if (ch.logo) {
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.src = getProxiedUrl(ch.logo);
      img.alt = displayName; // Accessible alt text
      img.style.width = '20px';
      img.style.height = '20px';
      img.style.marginLeft = '5px';
      img.onerror = () => img.style.display = 'none';
      li.appendChild(img);
    }
    
    // Action Buttons Container
    const actionDiv = document.createElement('div');
    actionDiv.className = 'd-flex ms-2';

    const renameBtn = document.createElement('button');
    renameBtn.className = 'btn btn-sm btn-outline-secondary me-1';
    renameBtn.innerHTML = '<i class="bi bi-pencil" aria-hidden="true"></i>';
    renameBtn.title = t('renameChannel');
    renameBtn.setAttribute('aria-label', t('renameChannel'));
    renameBtn.onclick = async () => {
      const newName = prompt(t('enterNewChannelName'), ch.custom_name || ch.name);
      if (newName !== null) {
        await fetchJSON(`/api/user-channels/${ch.user_channel_id}`, {
          method: 'PUT',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({ custom_name: newName.trim() })
        });
        loadUserCategoryChannels();
      }
    };
    actionDiv.appendChild(renameBtn);

    const delBtn = document.createElement('button');
    delBtn.className = 'btn btn-sm btn-danger';
    delBtn.innerHTML = '<i class="bi bi-trash" aria-hidden="true"></i>';
    delBtn.setAttribute('aria-label', `${t('deleteAction')} ${displayName}`); // Accessible label
    delBtn.title = t('deleteAction');
    delBtn.onclick = async () => {
      setLoadingState(delBtn, true, '', false);
      try {
        await fetchJSON(`/api/user-channels/${ch.user_channel_id}`, {method: 'DELETE'});
        loadUserCategoryChannels();
      } catch (e) {
        setLoadingState(delBtn, false);
        alert(t('errorPrefix') + ' ' + e.message);
      }
    };
    
    actionDiv.appendChild(delBtn);
    li.appendChild(actionDiv);
    list.appendChild(li);
  });
  
  const count = list.children.length;
  const assignedHeader = document.getElementById('assigned-channels-header');
  if (assignedHeader) assignedHeader.textContent = t('assigned', {count});
  updateChanBulkDeleteBtn();
  initChannelSortable(channelIds);
  if (!count) {
    const message = channelIds.length ? t('noResults', {search: escapeHtml(userChannelSearch)}) : t('noChannels');
    list.innerHTML = `<li class="list-group-item text-muted">${message}</li>`;
  }
}

function initChannelSortable(originalIds) {
  if (channelSortable) {
    channelSortable.destroy();
    channelSortable = null;
  }
  
  const list = document.getElementById('user-channel-list');
  if (!list || list.children.length === 0) return;
  
  try {
    channelSortable = Sortable.create(list, {
      animation: 150,
      handle: '.drag-handle',
      ghostClass: 'sortable-ghost',
      dragClass: 'sortable-drag',
      onEnd: async function(evt) {
        if (evt.oldIndex === evt.newIndex) return;
        const visible = Array.from(list.children, li => Number(li.dataset.id));
        const visibleIds = new Set(visible);
        // Only permute visible slots so filtered-out channels keep their positions.
        let next = 0;
        const channelIds = originalIds.map(id => visibleIds.has(id) ? visible[next++] : id);

        try {
          await fetchJSON(`/api/user-categories/${selectedCategoryId}/channels/reorder`, {
            method: 'PUT',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({channel_ids: channelIds})
          });
        } catch (e) {
          console.error(' Save error:', e);
          alert(t('errorPrefix') + ' ' + e.message);
        }
        await loadUserCategoryChannels();
      }
    });
  } catch(e) { console.warn('Sortable init error', e); }
}

// === Form Handlers ===
document.getElementById('user-form').addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.target;
  const btn = f.querySelector('button[type="submit"]');
  setLoadingState(btn, true, 'saving');

  try {
    const body = {
        username: f.username.value,
        password: f.password.value,
        max_connections: f.max_connections ? f.max_connections.value : 0
    };

    if (f.expiry_date && f.expiry_date.value) {
        body.expiry_date = f.expiry_date.value;
    }

    if (f.allowed_countries && f.allowed_countries.selectedOptions) {
        const selected = Array.from(f.allowed_countries.selectedOptions).map(opt => opt.value);
        if (selected.length > 0) {
            body.allowed_countries = selected.join(',');
        }
    }

    if (f.notes && f.notes.value) {
        body.notes = f.notes.value;
    }

    if (f.copy_from_user_id && f.copy_from_user_id.value) {
        body.copy_from_user_id = f.copy_from_user_id.value;
    }

    await fetchJSON('/api/users', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(body)
    });
    f.reset();
    loadUsers();
    showToast(t('userCreated'), 'success');
  } catch (e) {
    // Show user-friendly error message
    const errorData = e.response || {};
    const errorMessage = errorData.message || e.message || 'Unknown error';
    showToast(errorMessage, 'danger');
  } finally {
    setLoadingState(btn, false);
  }
});

document.getElementById('provider-form').addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.target;
  const btn = document.getElementById('save-provider-btn');
  setLoadingState(btn, true, 'saving');

  const id = f.provider_id.value;

  let backupUrls = [];
  const backupInput = document.getElementById('provider-backup-urls');
  if (backupInput && backupInput.value.trim()) {
      backupUrls = backupInput.value.split('\n').map(u => u.trim()).filter(u => u);
  }

  const body = {
    name: f.name.value,
    url: f.url.value,
    username: f.username.value,
    password: f.password.value,
    epg_url: f.epg_url.value || null,
    user_agent: f.user_agent.value || null,
    user_id: f.user_id.value || null,
    epg_update_interval: f.epg_update_interval.value,
    epg_enabled: f.epg_enabled.checked,
    use_mapped_epg_icon: f.use_mapped_epg_icon.checked,
    timeshift_timezone: f.timeshift_timezone.value.trim() || null,
    backup_urls: backupUrls,
    max_connections: f.max_connections.value || 0
  };

  try {
    if (id) {
      await fetchJSON(`/api/providers/${id}`, {
        method: 'PUT',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(body)
      });
      showToast(t('providerUpdated'), 'success');
      resetProviderForm();
    } else {
      await fetchJSON('/api/providers', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(body)
      });
      f.reset();
      // Keep selected user if any
      if (selectedUserId) f.user_id.value = selectedUserId;
      showToast(t('providerCreated'), 'success');
    }

    // Close Modal
    const modalEl = document.getElementById('add-provider-modal');
    const modal = bootstrap.Modal.getInstance(modalEl);
    if (modal) modal.hide();

    loadProviders(selectedUserId);
  } catch (e) {
    showToast(e.message, 'danger');
  } finally {
    setLoadingState(btn, false);
  }
});

const providerBulkUrlForm = document.getElementById('provider-bulk-url-form');
if (providerBulkUrlForm) {
  providerBulkUrlForm.addEventListener('submit', handleProviderBulkUrlUpdate);
}

document.getElementById('category-form').addEventListener('submit', async e => {
  e.preventDefault();
  if (!selectedUserId) {
    alert(t('pleaseSelectUserFirst'));
    return;
  }
  const f = e.target;
  const btn = f.querySelector('button[type="submit"]');
  setLoadingState(btn, true, null, false);

  const typeRadio = document.querySelector('.category-type-filter:checked');
  const type = typeRadio ? typeRadio.value : 'live';

  try {
    await fetchJSON(`/api/users/${selectedUserId}/categories`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({name: f.name.value, type: type})
    });
    f.reset();
    loadUserCategories();
    showToast(t('categoryCreated'), 'success');
  } catch (e) {
    showToast(e.message, 'danger');
  } finally {
    setLoadingState(btn, false);
  }
});

// === Event Handlers ===
document.getElementById('channel-provider-select').addEventListener('change', loadProviderChannels);

document.getElementById('provider-channel-search').addEventListener('input', debounce(() => loadProviderChannels(), 500));

document.getElementById('user-channel-search').addEventListener('input', debounce((e) => {
  userChannelSearch = e.target.value.trim();
  if (!e.target.disabled) renderUserCategoryChannels();
}, 200));

// === Sync Configuration Management ===
let syncDialogRequest = 0;

function showSyncConfigModal(providerId, userId, config) {
  const modal = document.getElementById('sync-config-modal');
  const form = document.getElementById('sync-config-form');
  form.dataset.configId = config?.id ?? '';

  // Set form values
  document.getElementById('sync-provider-id').value = providerId;
  document.getElementById('sync-user-id').value = userId;
  document.getElementById('sync-enabled').checked = config ? config.enabled : true;
  document.getElementById('sync-interval').value = config ? config.sync_interval : 'daily';
  document.getElementById('sync-auto-categories').checked = config ? config.auto_add_categories : true;
  document.getElementById('sync-auto-channels').checked = config ? config.auto_add_channels : true;
  document.getElementById('sync-series-episodes').checked = config ? (config.sync_series_episodes === undefined || config.sync_series_episodes === null ? true : !!config.sync_series_episodes) : true;
  
  // Show last sync info if available
  const lastSyncInfo = document.getElementById('last-sync-info');
  if (config && config.last_sync) {
    const date = new Date(config.last_sync * 1000);
    lastSyncInfo.textContent = `${t('lastSync')}: ${date.toLocaleString()}`;
    lastSyncInfo.classList.remove('d-none');
  } else {
    lastSyncInfo.classList.add('d-none');
  }
  
  bootstrap.Modal.getOrCreateInstance(modal).show();
}

async function saveSyncConfig(e) {
  e.preventDefault();
  const form = e.target;
  const request = syncDialogRequest;
  const generation = sessionGeneration;
  const configId = form.dataset.configId;
  const userId = Number(form['sync-user-id'].value);
  if (userId !== selectedUserId || !currentUser?.is_admin) return;
  const body = {
    enabled: form['sync-enabled'].checked,
    sync_interval: form['sync-interval'].value,
    auto_add_categories: form['sync-auto-categories'].checked,
    auto_add_channels: form['sync-auto-channels'].checked,
    sync_series_episodes: form['sync-series-episodes'].checked
  };
  if (!configId) {
    body.provider_id = Number(form['sync-provider-id'].value);
    body.user_id = userId;
  }

  const submit = form.querySelector('button[type="submit"]');
  setLoadingState(submit, true, 'saving');
  try {
    await fetchJSON(configId ? `/api/sync-configs/${configId}` : '/api/sync-configs', {
      method: configId ? 'PUT' : 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(body)
    });
    if (generation !== sessionGeneration || request !== syncDialogRequest) return;
    showToast(t('syncConfigSaved'), 'success');
    bootstrap.Modal.getInstance(document.getElementById('sync-config-modal')).hide();
  } catch (e) {
    if (generation === sessionGeneration && request === syncDialogRequest) showToast(e.message, 'danger');
  } finally {
    setLoadingState(submit, false);
  }
}

async function showSyncDialog(providerId, type) {
  const request = ++syncDialogRequest;
  const requestGeneration = sessionGeneration;
  const userId = selectedUserId;
  if (!userId) {
    alert(t('pleaseSelectUserFirst'));
    return;
  }
  const isCurrent = () => request === syncDialogRequest && requestGeneration === sessionGeneration &&
    currentUser?.is_admin && userId === selectedUserId && !document.getElementById('view-dashboard').classList.contains('d-none') &&
    !document.querySelector('.modal.show');
  try {
    if (type === 'config') {
      const config = await fetchJSON(`/api/sync-configs/${providerId}/${userId}`);
      if (isCurrent()) showSyncConfigModal(providerId, userId, config);
      return;
    }

    const logs = await fetchJSON(`/api/sync-logs?provider_id=${providerId}&user_id=${userId}&limit=20`);
    if (!isCurrent()) return;
    
    const tbody = document.getElementById('sync-logs-tbody');
    tbody.innerHTML = '';
    
    if (logs.length === 0) {
      tbody.innerHTML = '<tr><td colspan="6" class="text-center">' + t('noSyncLogs') + '</td></tr>';
    } else {
      logs.forEach(log => {
        const tr = document.createElement('tr');
        const date = new Date(log.sync_time * 1000);
        const statusClass = log.status === 'success' ? 'success' : (log.status === 'partial' ? 'warning' : 'danger');
        // Same reason as the toast: the amber badge needs dark text to be legible.
        const statusText = statusClass === 'warning' ? ' text-dark' : '';
        
        // Escape upstream error text before rendering the log markup.
        tr.innerHTML = `
          <td data-label="${escapeHtml(t('time'))}">${escapeHtml(date.toLocaleString())}</td>
          <td data-label="${escapeHtml(t('status'))}"><span class="badge bg-${statusClass}${statusText}">${escapeHtml(log.status)}</span></td>
          <td data-label="${escapeHtml(t('added'))}">${Number(log.channels_added) || 0}</td>
          <td data-label="${escapeHtml(t('updated'))}">${Number(log.channels_updated) || 0}</td>
          <td data-label="${escapeHtml(t('categories'))}">${Number(log.categories_added) || 0}</td>
          <td data-label="${escapeHtml(t('error'))}">${escapeHtml(log.error_message || '-')}</td>
        `;
        tbody.appendChild(tr);
      });
    }
    
    bootstrap.Modal.getOrCreateInstance(document.getElementById('sync-logs-modal')).show();
  } catch (e) {
    if (isCurrent()) showToast(e.message, 'danger');
  }
}

// === EPG Sources Management ===
let availableEpgSources = [];

async function loadEpgSources() {
  if (!currentUser || !currentUser.is_admin) return;
  const requestGeneration = sessionGeneration;

  try {
    const sources = await fetchJSON('/api/epg-sources');
    if (requestGeneration !== sessionGeneration || !currentUser?.is_admin) return;
    updateStatsCounters('epg', sources.length);
    const list = document.getElementById('epg-sources-list');
    list.innerHTML = '';
    
    if (sources.length === 0) {
      list.innerHTML = `<li class="list-group-item text-center py-4 text-muted">
        <div class="mb-2">${t('noEpgSourcesConfigured')}</div>
        <button type="button" class="btn btn-sm btn-primary mt-2" data-action="action-add-epg-source">
          <i class="bi bi-plus-lg" aria-hidden="true"></i> ${t('addEpgSource')}
        </button>
      </li>`;
      return;
    }
    
    sources.forEach(source => {
      const li = document.createElement('li');
      li.className = 'list-group-item d-flex flex-wrap justify-content-between align-items-center gap-2 text-break';
      
      const isProvider = typeof source.id === 'string' && source.id.startsWith('provider_');
      const lastUpdate = source.last_update ? new Date(source.last_update * 1000).toLocaleString() : t('never');
      const isUpdating = source.is_updating ? `<i class="bi bi-arrow-repeat me-1" aria-hidden="true"></i>${t('updating')}` : '';
      const enabledStatus = source.enabled ? `<i class="bi bi-check-circle text-success" aria-hidden="true"></i> ${t('enabled')}` : `<i class="bi bi-x-circle text-danger" aria-hidden="true"></i> ${t('disable')}`;
      
      const info = document.createElement('div');
      info.innerHTML = `
        <strong>${escapeHtml(source.name)}</strong>
        <br><small class="text-muted">${escapeHtml(source.url)}</small>
        <br><small>${enabledStatus} | ${t('updateInterval')}: ${source.update_interval / 3600}h | ${t('lastEpgUpdate')}: ${lastUpdate} ${isUpdating}</small>
      `;
      
      const btnGroup = document.createElement('div');
      btnGroup.className = 'd-flex gap-1';
      
      // Update button
      const updateBtn = document.createElement('button');
      updateBtn.className = 'btn btn-sm btn-outline-info';
      updateBtn.innerHTML = '<i class="bi bi-arrow-repeat" aria-hidden="true"></i>';
      updateBtn.title = t('updateNow');
      updateBtn.setAttribute('aria-label', t('updateNow'));
      updateBtn.onclick = async () => {
        setLoadingState(updateBtn, true, null, false);
        try {
          await enqueueMaintenanceJob(`/api/epg-sources/${source.id}/update`);
        } catch (e) {
          showToast(e.message, 'danger');
        } finally {
          setLoadingState(updateBtn, false);
        }
      };
      
      btnGroup.appendChild(updateBtn);
      
      // Only show edit/toggle/delete for non-provider sources
      if (!isProvider) {
        const editBtn = document.createElement('button');
        editBtn.className = 'btn btn-sm btn-outline-secondary';
        editBtn.innerHTML = '<i class="bi bi-pencil" aria-hidden="true"></i>';
        editBtn.title = t('edit');
        editBtn.setAttribute('aria-label', t('edit'));
        editBtn.onclick = () => showEditEpgSourceModal(source);
        
        const toggleBtn = document.createElement('button');
        toggleBtn.className = `btn btn-sm ${source.enabled ? 'btn-warning' : 'btn-success'}`;
        toggleBtn.textContent = source.enabled ? t('disable') : t('enable');
        toggleBtn.onclick = async () => {
          await fetchJSON(`/api/epg-sources/${source.id}`, {
            method: 'PUT',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({enabled: !source.enabled})
          });
          loadEpgSources();
        };
        
        const delBtn = document.createElement('button');
        delBtn.className = 'btn btn-sm btn-danger';
        delBtn.innerHTML = '<i class="bi bi-trash" aria-hidden="true"></i>';
        delBtn.setAttribute('aria-label', t('deleteAction'));
        delBtn.title = t('deleteAction');
        delBtn.onclick = async () => {
          if (!confirm(t('confirmDeleteEpgSource', {name: source.name}))) return;
          setLoadingState(delBtn, true, '', false);
          try {
            await fetchJSON(`/api/epg-sources/${source.id}`, {method: 'DELETE'});
            loadEpgSources();
          } catch (e) {
            setLoadingState(delBtn, false);
            alert(t('errorPrefix') + ' ' + e.message);
          }
        };
        
        btnGroup.appendChild(editBtn);
        btnGroup.appendChild(toggleBtn);
        btnGroup.appendChild(delBtn);
      }
      
      li.appendChild(info);
      li.appendChild(btnGroup);
      list.appendChild(li);
    });
  } catch (e) {
    console.error('Failed to load EPG sources:', e);
  }
}

async function showEditEpgSourceModal(source) {
  const modal = bootstrap.Modal.getOrCreateInstance(document.getElementById('edit-epg-source-modal'));
  document.getElementById('edit-epg-source-id').value = source.id;
  document.getElementById('edit-epg-source-name').value = source.name;
  document.getElementById('edit-epg-source-url').value = source.url;
  document.getElementById('edit-epg-update-interval').value = source.update_interval;
  document.getElementById('edit-epg-source-enabled').checked = source.enabled;
  modal.show();
}

async function editEpgSource(e) {
  e.preventDefault();
  const form = e.target;
  const id = form['edit-epg-source-id'].value;
  
  try {
    await fetchJSON(`/api/epg-sources/${id}`, {
      method: 'PUT',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        name: form['edit-epg-source-name'].value,
        url: form['edit-epg-source-url'].value,
        enabled: form['edit-epg-source-enabled'].checked,
        update_interval: Number(form['edit-epg-update-interval'].value)
      })
    });
    
    bootstrap.Modal.getInstance(document.getElementById('edit-epg-source-modal')).hide();
    loadEpgSources();
    showToast(t('epgSourceUpdated'), 'success');
  } catch (e) {
    showToast(e.message, 'danger');
  }
}

async function showAddEpgSourceModal() {
  const modal = bootstrap.Modal.getOrCreateInstance(document.getElementById('add-epg-source-modal'));
  document.getElementById('add-epg-source-form').reset();
  modal.show();
}

async function addEpgSource(e) {
  e.preventDefault();
  const form = e.target;
  
  try {
    await fetchJSON('/api/epg-sources', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        name: form['epg-source-name'].value,
        url: form['epg-source-url'].value,
        enabled: form['epg-source-enabled'].checked,
        update_interval: Number(form['epg-update-interval'].value),
        source_type: 'custom'
      })
    });
    
    bootstrap.Modal.getInstance(document.getElementById('add-epg-source-modal')).hide();
    loadEpgSources();
    showToast(t('epgSourceAdded'), 'success');
  } catch (e) {
    showToast(e.message, 'danger');
  }
}

async function showBrowseEpgSourcesModal() {
  const requestGeneration = sessionGeneration;
  const modal = bootstrap.Modal.getOrCreateInstance(document.getElementById('browse-epg-sources-modal'));
  modal.show();
  
  const list = document.getElementById('available-epg-sources-list');
  list.innerHTML = `<li class="list-group-item text-muted">${t('loading')}</li>`;
  
  try {
    const sources = await fetchJSON('/api/epg-sources/available');
    if (requestGeneration !== sessionGeneration || !currentUser?.is_admin) return;
    availableEpgSources = sources;
    renderAvailableEpgSources();
  } catch (e) {
    if (requestGeneration === sessionGeneration) list.innerHTML = `<li class="list-group-item text-danger">${t('failedToLoadSources')}</li>`;
  }
}

function renderAvailableEpgSources() {
  const list = document.getElementById('available-epg-sources-list');
  const search = document.getElementById('epg-browse-search').value.toLowerCase();
  
  const filtered = availableEpgSources.filter(s => 
    s.name.toLowerCase().includes(search)
  );
  
  list.innerHTML = '';
  
  if (filtered.length === 0) {
    list.innerHTML = `<li class="list-group-item text-muted">${t('noSourcesFound')}</li>`;
    return;
  }
  
  filtered.forEach(source => {
    const li = document.createElement('li');
    li.className = 'list-group-item d-flex justify-content-between align-items-center gap-2 text-break';
    
    const info = document.createElement('div');
    info.innerHTML = `
      <strong>${escapeHtml(source.name)}</strong>
      <br><small class="text-muted">${(source.size / 1024 / 1024).toFixed(2)} MB</small>
    `;
    
    const addBtn = document.createElement('button');
    addBtn.className = 'btn btn-sm btn-primary flex-shrink-0';
    addBtn.textContent = t('add');
    addBtn.onclick = async () => {
      try {
        await fetchJSON('/api/epg-sources', {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            name: source.name,
            url: source.url,
            enabled: true,
            update_interval: 86400,
            source_type: 'globetv'
          })
        });
        
        showToast(t('epgSourceAddedName', {name: source.name}), 'success');
        loadEpgSources();
      } catch (e) {
        showToast(e.message, 'danger');
      }
    };
    
    li.appendChild(info);
    li.appendChild(addBtn);
    list.appendChild(li);
  });
}

// === Import/Export Handlers ===
async function handleExport(e) {
    const requestGeneration = sessionGeneration;
    e.preventDefault();
    const f = e.target;
    const userId = f.user_id.value;
    const password = f.password.value;

    if (!password || password.length < 8) {
        alert(t('password_too_short'));
        return;
    }

    const btn = document.getElementById('export-btn');
    setLoadingState(btn, true, 'processing');

    try {
        const token = getToken();
        // Construct URL
        const url = `/api/export`;

        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ user_id: userId, password: password })
        });

        if (!response.ok) {
            const err = await response.json();
            throw new Error(err.error || 'Export failed');
        }

        const blob = await response.blob();
        if (requestGeneration !== sessionGeneration || !currentUser?.is_admin) return;
        const downloadUrl = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = downloadUrl;
        // Use filename from header or default
        const contentDisp = response.headers.get('Content-Disposition');
        let filename = `iptv_export_${Date.now()}.bin`;
        if (contentDisp && contentDisp.indexOf('filename="') !== -1) {
            filename = contentDisp.split('filename="')[1].split('"')[0];
        }
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();

        alert(t('exportSuccess'));
        f.reset();
    } catch(e) {
        alert(t('errorPrefix') + ' ' + e.message);
    } finally {
        setLoadingState(btn, false);
    }
}

async function handleImport(e) {
    const requestGeneration = sessionGeneration;
    e.preventDefault();
    const f = e.target;
    const file = f.file.files[0];
    const password = f.password.value;

    if (!file) return;

    if (!confirm(t('confirmImport'))) {
        return;
    }

    const btn = document.getElementById('import-btn');
    setLoadingState(btn, true, 'processing');

    const formData = new FormData();
    formData.append('file', file);
    formData.append('password', password);

    try {
        const token = getToken();
        const response = await fetch('/api/import', {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${token}` },
            body: formData
        });

        const res = await response.json();
        if (requestGeneration !== sessionGeneration || !currentUser?.is_admin) return;
        if (!response.ok) throw new Error(res.error || 'Import failed');

        const stats = res.stats;
        alert(`${t('importSuccess')}\n\n${t('totalUsers')}: ${stats.users_imported} (${t('skipped')}: ${stats.users_skipped})\n${t('providers')}: ${stats.providers}\n${t('categories')}: ${stats.categories}\n${t('channels')}: ${stats.channels}`);

        f.reset();
        loadUsers();
        loadProviders();
    } catch(e) {
        alert(t('errorPrefix') + ' ' + e.message);
    } finally {
        setLoadingState(btn, false);
    }
}

// === Init ===
const COUNTRY_CODES = {
  "AF": "Afghanistan", "AL": "Albania", "DZ": "Algeria", "AD": "Andorra", "AO": "Angola", "AG": "Antigua and Barbuda", "AR": "Argentina", "AM": "Armenia", "AU": "Australia", "AT": "Austria", "AZ": "Azerbaijan", "BS": "Bahamas", "BH": "Bahrain", "BD": "Bangladesh", "BB": "Barbados", "BY": "Belarus", "BE": "Belgium", "BZ": "Belize", "BJ": "Benin", "BT": "Bhutan", "BO": "Bolivia", "BA": "Bosnia and Herzegovina", "BW": "Botswana", "BR": "Brazil", "BN": "Brunei", "BG": "Bulgaria", "BF": "Burkina Faso", "BI": "Burundi", "CV": "Cabo Verde", "KH": "Cambodia", "CM": "Cameroon", "CA": "Canada", "CF": "Central African Republic", "TD": "Chad", "CL": "Chile", "CN": "China", "CO": "Colombia", "KM": "Comoros", "CG": "Congo", "CD": "Congo (DRC)", "CR": "Costa Rica", "HR": "Croatia", "CU": "Cuba", "CY": "Cyprus", "CZ": "Czechia", "DK": "Denmark", "DJ": "Djibouti", "DM": "Dominica", "DO": "Dominican Republic", "EC": "Ecuador", "EG": "Egypt", "SV": "El Salvador", "GQ": "Equatorial Guinea", "ER": "Eritrea", "EE": "Estonia", "SZ": "Eswatini", "ET": "Ethiopia", "FJ": "Fiji", "FI": "Finland", "FR": "France", "GA": "Gabon", "GM": "Gambia", "GE": "Georgia", "DE": "Germany", "GH": "Ghana", "GR": "Greece", "GD": "Grenada", "GT": "Guatemala", "GN": "Guinea", "GW": "Guinea-Bissau", "GY": "Guyana", "HT": "Haiti", "HN": "Honduras", "HU": "Hungary", "IS": "Iceland", "IN": "India", "ID": "Indonesia", "IR": "Iran", "IQ": "Iraq", "IE": "Ireland", "IL": "Israel", "IT": "Italy", "JM": "Jamaica", "JP": "Japan", "JO": "Jordan", "KZ": "Kazakhstan", "KE": "Kenya", "KI": "Kiribati", "KP": "North Korea", "KR": "South Korea", "KW": "Kuwait", "KG": "Kyrgyzstan", "LA": "Laos", "LV": "Latvia", "LB": "Lebanon", "LS": "Lesotho", "LR": "Liberia", "LY": "Libya", "LI": "Liechtenstein", "LT": "Lithuania", "LU": "Luxembourg", "MG": "Madagascar", "MW": "Malawi", "MY": "Malaysia", "MV": "Maldives", "ML": "Mali", "MT": "Malta", "MH": "Marshall Islands", "MR": "Mauritania", "MU": "Mauritius", "MX": "Mexico", "FM": "Micronesia", "MD": "Moldova", "MC": "Monaco", "MN": "Mongolia", "ME": "Montenegro", "MA": "Morocco", "MZ": "Mozambique", "MM": "Myanmar", "NA": "Namibia", "NR": "Nauru", "NP": "Nepal", "NL": "Netherlands", "NZ": "New Zealand", "NI": "Nicaragua", "NE": "Niger", "NG": "Nigeria", "MK": "North Macedonia", "NO": "Norway", "OM": "Oman", "PK": "Pakistan", "PW": "Palau", "PA": "Panama", "PG": "Papua New Guinea", "PY": "Paraguay", "PE": "Peru", "PH": "Philippines", "PL": "Poland", "PT": "Portugal", "QA": "Qatar", "RO": "Romania", "RU": "Russia", "RW": "Rwanda", "KN": "Saint Kitts and Nevis", "LC": "Saint Lucia", "VC": "Saint Vincent and the Grenadines", "WS": "Samoa", "SM": "San Marino", "ST": "Sao Tome and Principe", "SA": "Saudi Arabia", "SN": "Senegal", "RS": "Serbia", "SC": "Seychelles", "SL": "Sierra Leone", "SG": "Singapore", "SK": "Slovakia", "SI": "Slovenia", "SB": "Solomon Islands", "SO": "Somalia", "ZA": "South Africa", "SS": "South Sudan", "ES": "Spain", "LK": "Sri Lanka", "SD": "Sudan", "SR": "Suriname", "SE": "Sweden", "CH": "Switzerland", "SY": "Syria", "TW": "Taiwan", "TJ": "Tajikistan", "TZ": "Tanzania", "TH": "Thailand", "TL": "Timor-Leste", "TG": "Togo", "TO": "Tonga", "TT": "Trinidad and Tobago", "TN": "Tunisia", "TR": "Turkey", "TM": "Turkmenistan", "TV": "Tuvalu", "UG": "Uganda", "UA": "Ukraine", "AE": "United Arab Emirates", "GB": "United Kingdom", "US": "United States", "UY": "Uruguay", "UZ": "Uzbekistan", "VU": "Vanuatu", "VA": "Vatican City", "VE": "Venezuela", "VN": "Vietnam", "YE": "Yemen", "ZM": "Zambia", "ZW": "Zimbabwe"
};

function populateCountryDropdown(selectId) {
    const select = document.getElementById(selectId);
    if (!select) return;

    // Sort by name
    const entries = Object.entries(COUNTRY_CODES).sort((a, b) => a[1].localeCompare(b[1]));

    entries.forEach(([code, name]) => {
        const option = document.createElement('option');
        option.value = code;
        option.textContent = `[${code}] ${name}`;
        select.appendChild(option);
    });
}

document.addEventListener('DOMContentLoaded', async () => {
  if (!window.availableLanguages) {
    if (!await retryTranslations()) {
      showTranslationStartupError();
      return;
    }
    if (typeof registerAiTranslations === 'function') registerAiTranslations();
  }
  initLanguageSelector();
  initClientLogFilters();

  // Populate country dropdowns
  populateCountryDropdown('user-allowed-countries');
  populateCountryDropdown('edit-user-allowed-countries');

  const notesInput = document.getElementById('edit-user-notes');
  if (notesInput) {
      notesInput.addEventListener('input', (e) => {
          document.getElementById('edit-user-notes-count').textContent = e.target.value.length + '/50';
      });
  }

  // Make dashboard stats cards interactive
  const cardActions = {
    'stats-users': () => {
      const el = document.getElementById('user-form');
      if (el) {
        el.scrollIntoView({behavior: 'smooth'});
        if (el.username) el.username.focus();
      }
    },
    'stats-providers': () => {
      const section = document.getElementById('provider-section');
      if (section && section.style.display !== 'none') {
        section.scrollIntoView({behavior: 'smooth'});
      } else {
        const el = document.getElementById('user-form');
        if (el) {
          el.scrollIntoView({behavior: 'smooth'});
          if (el.username) el.username.focus();
        }
      }
    },
    'stats-streams': () => switchView('statistics'),
    'stats-epg': () => {
      const el = document.getElementById('epg-sources-card');
      if (el) el.scrollIntoView({behavior: 'smooth'});
    }
  };

  for (const [id, action] of Object.entries(cardActions)) {
    const el = document.getElementById(id);
    if (el) {
      const card = el.closest('.card');
      if (card) {
        makeAccessible(card, action);
        card.style.cursor = 'pointer';
      }
    }
  }

  // Fix for tab switching issues (overlapping content)
  const triggerTabList = [].slice.call(document.querySelectorAll('#user-tabs button'));
  triggerTabList.forEach(function (triggerEl) {
    triggerEl.addEventListener('show.bs.tab', function (event) {
      const targetId = triggerEl.getAttribute('data-bs-target');
      document.querySelectorAll('#user-tab-content .tab-pane').forEach(pane => {
          if ('#' + pane.id !== targetId) {
              pane.classList.remove('show', 'active');
          }
      });
    });
  });

  // Seite übersetzen
  translatePage();
  
  const importBtn = document.getElementById('import-categories-btn');
  if (importBtn) {
    importBtn.addEventListener('click', loadProviderCategories);
  }
  
  const catSearch = document.getElementById('category-import-search');
  if (catSearch) {
    catSearch.addEventListener('input', filterProviderCategories);
  }

  document.querySelectorAll('.import-type-radio').forEach(el => {
      el.addEventListener('change', loadProviderCategories);
  });

  document.querySelectorAll('.channel-type-filter').forEach(el => {
      el.addEventListener('change', (e) => {
          loadProviderChannels();
          // Sync category filter
          const type = e.target.value;
          const categoryRadio = document.querySelector(`.category-type-filter[value="${type}"]`);
          if (categoryRadio && !categoryRadio.checked) {
              categoryRadio.checked = true;
              loadUserCategories();
          }
      });
  });

  document.querySelectorAll('.category-type-filter').forEach(el => {
      el.addEventListener('change', (e) => {
          loadUserCategories();
          // Sync channel filter
          const type = e.target.value;
          // Xtream has no provider radio stream type; radio categories use live sources.
          const channelType = type === 'radio' ? 'live' : type;
          const channelRadio = document.querySelector(`.channel-type-filter[value="${channelType}"]`);
          if (channelRadio) {
              channelRadio.checked = true;
              loadProviderChannels();
          }
      });
  });

  const btnCreateBackup = document.getElementById('btn-create-backup');
  if (btnCreateBackup) btnCreateBackup.addEventListener('click', createUserBackup);

  const btnUpdateGeoip = document.getElementById('btn-update-geoip');
  if (btnUpdateGeoip) {
      btnUpdateGeoip.addEventListener('click', async () => {
          setLoadingState(btnUpdateGeoip, true, 'updating');
          const license_key = document.getElementById('setting-geoip-license-key')?.value || '';
          try {
              const res = await fetchJSON('/api/geoip/update', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ license_key })
              });
              showToast(res.message || t('success'), 'success');
          } catch (e) {
              showToast(t('errorPrefix') + ' ' + e.message, 'danger');
          } finally {
              setLoadingState(btnUpdateGeoip, false);
          }
      });
  }

  // Bulk Import Events
  const btnSelectAll = document.getElementById('cat-select-all');
  if (btnSelectAll) {
      btnSelectAll.addEventListener('click', () => {
          document.querySelectorAll('#provider-categories-list li:not(.d-none) .cat-checkbox').forEach(cb => cb.checked = true);
          updateSelectedCount();
      });
  }
  const btnDeselectAll = document.getElementById('cat-deselect-all');
  if (btnDeselectAll) {
      btnDeselectAll.addEventListener('click', () => {
          document.querySelectorAll('.cat-checkbox').forEach(cb => cb.checked = false);
          updateSelectedCount();
      });
  }
  const btnImportSelected = document.getElementById('btn-import-selected');
  if (btnImportSelected) {
      btnImportSelected.addEventListener('click', () => importSelectedCategories(false));
  }
  const btnImportSelectedChannels = document.getElementById('btn-import-selected-channels');
  if (btnImportSelectedChannels) {
      btnImportSelectedChannels.addEventListener('click', () => importSelectedCategories(true));
  }

  const resetStatsBtn = document.getElementById('reset-stats-btn');
  if (resetStatsBtn) {
      resetStatsBtn.addEventListener('click', resetStatistics);
  }
  
  const syncConfigForm = document.getElementById('sync-config-form');
  if (syncConfigForm) {
    syncConfigForm.addEventListener('submit', saveSyncConfig);
  }
  
  const addEpgSourceBtn = document.getElementById('add-epg-source-btn');
  if (addEpgSourceBtn) {
    addEpgSourceBtn.addEventListener('click', showAddEpgSourceModal);
  }
  
  const browseEpgSourcesBtn = document.getElementById('browse-epg-sources-btn');
  if (browseEpgSourcesBtn) {
    browseEpgSourcesBtn.addEventListener('click', showBrowseEpgSourcesModal);
  }
  
  const updateAllEpgBtn = document.getElementById('update-all-epg-btn');
  const clearEpgBtn = document.getElementById('clear-epg-btn');
  if (updateAllEpgBtn) {
    updateAllEpgBtn.addEventListener('click', async () => {
      if (!confirm(t('epgUpdateAllConfirm'))) return;
      setLoadingState(updateAllEpgBtn, true, 'updating');
      try {
        await enqueueMaintenanceJob('/api/epg-sources/update-all');
      } catch (e) {
        showToast(e.message, 'danger');
      } finally {
        setLoadingState(updateAllEpgBtn, false);
      }
    });
  }

  if (clearEpgBtn) {
    clearEpgBtn.addEventListener('click', async () => {
      if (!confirm(t('confirmClearEpg') || 'Are you sure you want to clear all EPG data? This will not remove mappings.')) return;
      setLoadingState(clearEpgBtn, true, 'loading', false);
      try {
        await fetchJSON('/api/epg-sources/clear', { method: 'POST' });
        showToast(t('success') || 'EPG cleared', 'success');
      } catch (e) {
        showToast(e.message || 'Error', 'danger');
      } finally {
        setLoadingState(clearEpgBtn, false);
      }
    });
  }
  
  const addEpgSourceForm = document.getElementById('add-epg-source-form');
  if (addEpgSourceForm) {
    addEpgSourceForm.addEventListener('submit', addEpgSource);
  }
  
  const editEpgSourceForm = document.getElementById('edit-epg-source-form');
  if (editEpgSourceForm) {
    editEpgSourceForm.addEventListener('submit', editEpgSource);
  }
  
  const epgBrowseSearch = document.getElementById('epg-browse-search');
  if (epgBrowseSearch) {
    epgBrowseSearch.addEventListener('input', renderAvailableEpgSources);
  }
  
  // EPG Mapping Events
  const epgMappingProviderSelect = document.getElementById('epg-mapping-provider-select');
  if (epgMappingProviderSelect) {
    epgMappingProviderSelect.addEventListener('change', loadEpgMappingChannels);
  }

  const epgAllProviders = document.getElementById('epg-all-providers');
  if (epgAllProviders) {
    epgAllProviders.addEventListener('change', loadEpgMappingChannels);
  }

  const epgMappingCategorySelect = document.getElementById('epg-mapping-category-select');
  if (epgMappingCategorySelect) {
      epgMappingCategorySelect.addEventListener('change', loadEpgMappingChannels);
  }

  // Mode Switcher Events
  document.querySelectorAll('input[name="epg-mode"]').forEach(radio => {
      radio.addEventListener('change', (e) => {
          epgMappingMode = e.target.value;
          renderEpgMappingControls();
      });
  });

  const autoMapBtn = document.getElementById('auto-map-btn');
  if (autoMapBtn) {
    autoMapBtn.addEventListener('click', handleAutoMap);
  }

  const resetMapBtn = document.getElementById('reset-map-btn');
  if (resetMapBtn) {
    resetMapBtn.addEventListener('click', handleResetMapping);
  }

  const epgMappingSearch = document.getElementById('epg-mapping-search');
  if (epgMappingSearch) {
    epgMappingSearch.addEventListener('input', renderEpgMappingChannels);
  }

  const epgSelectSearch = document.getElementById('epg-select-search');
  if (epgSelectSearch) {
    epgSelectSearch.addEventListener('input', filterEpgSelectionList);
  }

  // Bulk Delete Listeners - Categories
  const catSelectAll = document.getElementById('cat-select-all-toggle');
  if (catSelectAll) {
    catSelectAll.addEventListener('change', (e) => {
      document.querySelectorAll('.user-cat-check').forEach(cb => cb.checked = e.target.checked);
      updateCatBulkDeleteBtn();
    });
  }

  const catBulkDeleteBtn = document.getElementById('cat-bulk-delete-btn');
  if (catBulkDeleteBtn) {
    catBulkDeleteBtn.addEventListener('click', async () => {
       const selected = Array.from(document.querySelectorAll('.user-cat-check:checked')).map(cb => Number(cb.value));
       if (selected.length === 0) return;

       if (!confirm(t('deleteCategoryConfirm', {name: `${selected.length} items`}))) return;

       try {
         await fetchJSON('/api/user-categories/bulk-delete', {
           method: 'POST',
           headers: {'Content-Type': 'application/json'},
           body: JSON.stringify({ids: selected})
         });
         loadUserCategories();
         if (catSelectAll) catSelectAll.checked = false;
         updateCatBulkDeleteBtn();
       } catch (e) {
         alert(t('errorPrefix') + ' ' + e.message);
       }
    });
  }

  // Bulk Delete Listeners - Channels
  const chanSelectAll = document.getElementById('chan-select-all-toggle');
  if (chanSelectAll) {
    chanSelectAll.addEventListener('change', (e) => {
      document.querySelectorAll('.user-chan-check').forEach(cb => {
          const val = Number(cb.value);
          if (e.target.checked) globalSelectedChannels.add(val);
          else globalSelectedChannels.delete(val);
      });
      updateChanBulkDeleteBtn();
    });
  }

  const chanBulkDeleteBtn = document.getElementById('chan-bulk-delete-btn');
  if (chanBulkDeleteBtn) {
    chanBulkDeleteBtn.addEventListener('click', async () => {
       const selected = Array.from(globalSelectedChannels);
       if (selected.length === 0) return;

       if (!confirm(t('deleteChannelConfirm', {count: selected.length}))) return;

       try {
         await fetchJSON('/api/user-channels/bulk-delete', {
           method: 'POST',
           headers: {'Content-Type': 'application/json'},
           body: JSON.stringify({ids: selected})
         });
         globalSelectedChannels.clear();
         loadUserCategoryChannels();
         if (chanSelectAll) chanSelectAll.checked = false;
         updateChanBulkDeleteBtn();
       } catch (e) {
         alert(t('errorPrefix') + ' ' + e.message);
       }
    });
  }

  // Security Forms
  const blockForm = document.getElementById('block-ip-form');
  if (blockForm) {
      blockForm.addEventListener('submit', async (e) => {
          e.preventDefault();
          const ip = blockForm.ip.value;
          const reason = blockForm.reason.value;
          let duration = blockForm.duration.value;

          if (duration === 'manual') {
             const mins = prompt(t('minutes'), '60');
             if (!mins) return;
             duration = Number(mins) * 60;
          } else {
             duration = Number(duration);
          }

          const btn = blockForm.querySelector('button');
          setLoadingState(btn, true, 'loading', false);

          try {
              await fetchJSON('/api/security/block', {
                  method: 'POST',
                  headers: {'Content-Type': 'application/json'},
                  body: JSON.stringify({ip, reason, duration})
              });
              blockForm.reset();
              // Reset select default
              if(blockForm.duration) blockForm.duration.value = '3600';
              loadSecurity();
          } catch(e) {
              alert(e.message);
          } finally {
              if (document.body.contains(btn)) setLoadingState(btn, false);
          }
      });
  }

  const settingsForm = document.getElementById('security-settings-form');
  if (settingsForm) {
      settingsForm.addEventListener('submit', async (e) => {
          e.preventDefault();
          const btn = settingsForm.querySelector('button[type="submit"]');
          setLoadingState(btn, true, 'saving', false);

          try {
              const body = {
                  admin_block_threshold: document.getElementById('setting-admin-threshold').value,
                  iptv_block_threshold: document.getElementById('setting-iptv-threshold').value,
                  admin_block_duration: document.getElementById('setting-admin-duration').value,
                  iptv_block_duration: document.getElementById('setting-iptv-duration').value,
                  geoip_license_key: document.getElementById('setting-geoip-license-key').value
              };

              await fetchJSON('/api/settings', {
                  method: 'POST',
                  headers: {'Content-Type': 'application/json'},
                  body: JSON.stringify(body)
              });
              alert(t('settingsSaved'));
          } catch(e) {
              alert(e.message);
          } finally {
              if (document.body.contains(btn)) setLoadingState(btn, false);
          }
      });
  }

  const whitelistForm = document.getElementById('whitelist-ip-form');
  if (whitelistForm) {
      whitelistForm.addEventListener('submit', async (e) => {
          e.preventDefault();
          const ip = whitelistForm.ip.value;
          const description = whitelistForm.description.value;
          const btn = whitelistForm.querySelector('button');
          setLoadingState(btn, true, 'loading', false);

          try {
              await fetchJSON('/api/security/whitelist', {
                  method: 'POST',
                  headers: {'Content-Type': 'application/json'},
                  body: JSON.stringify({ip, description: description || 'Manual'})
              });
              whitelistForm.reset();
              loadSecurity();
          } catch(e) {
              alert(e.message);
          } finally {
              if (document.body.contains(btn)) setLoadingState(btn, false);
          }
      });
  }

  // Import/Export Forms
  const exportForm = document.getElementById('export-form');
  if (exportForm) {
      exportForm.addEventListener('submit', handleExport);
  }

  const importForm = document.getElementById('import-form');
  if (importForm) {
      importForm.addEventListener('submit', handleImport);
  }

  const loginForm = document.getElementById('login-form');
  if (loginForm) {
      loginForm.addEventListener('submit', handleLogin);
  }

  const changePasswordForm = document.getElementById('change-password-form');
  if (changePasswordForm) {
      changePasswordForm.addEventListener('submit', handleChangePassword);
  }

  // Init Headers
  const availHeader = document.getElementById('available-channels-header');
  if (availHeader) availHeader.textContent = t('available', {count: 0});
  const assignedHeader = document.getElementById('assigned-channels-header');
  if (assignedHeader) assignedHeader.textContent = t('assigned', {count: 0});
  
  // Initialize clearable inputs
  ['provider-channel-search', 'user-channel-search', 'epg-mapping-search', 'category-import-search', 'epg-browse-search', 'epg-select-search'].forEach(id => {
      initClearableInput(id);
  });

  // Global Error Handler for Images (Delegation)
  document.addEventListener('error', (e) => {
      if (e.target.tagName === 'IMG' && e.target.dataset.onError === 'hide') {
          e.target.style.display = 'none';
      }
  }, true);

  // Global Keyboard Shortcuts
  document.addEventListener('keydown', (e) => {
    // '/' to focus search
    // Ensure no modifier keys are pressed and we are not in an input/editable field
    if (e.key === '/' &&
        !e.ctrlKey && !e.metaKey && !e.altKey &&
        !['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName) &&
        !document.activeElement.isContentEditable) {

      e.preventDefault();

      const candidates = [
        // Modals (Higher priority)
        'category-import-search',
        'epg-browse-search',
        'epg-select-search',
        // Views
        'provider-channel-search',
        'user-channel-search',
        'epg-mapping-search'
      ];

      for (const id of candidates) {
        const el = document.getElementById(id);
        // Check if element exists, is visible (has dimensions), and not disabled
        if (el && (el.offsetWidth > 0 || el.offsetHeight > 0) && !el.disabled) {
          el.focus();
          // Select text if any
          if (el.value) el.select();
          break;
        }
      }
    }
  });

  // Global Click Handlers (Delegation)
  document.addEventListener('click', (e) => {
    // 1. switchView links
    const viewBtn = e.target.closest('[data-view]');
    if (viewBtn || e.target.closest('[data-action="action-logout"]')) {
        bootstrap.Collapse.getInstance(document.getElementById('navbarNav'))?.hide();
    }
    if (viewBtn) {
        e.preventDefault();
        switchView(viewBtn.dataset.view);
        return;
    }

    // 2. copyToClipboard buttons
    const copyBtn = e.target.closest('[data-copy-target]');
    if (copyBtn) {
        const targetId = copyBtn.dataset.copyTarget;
        const targetEl = document.getElementById(targetId);
        if (targetEl) {
            copyToClipboard(targetEl.value || targetEl.textContent, copyBtn);
        }
        return;
    }
    const copyTextBtn = e.target.closest('[data-copy-text]');
    if (copyTextBtn) {
        copyToClipboard(copyTextBtn.dataset.copyText, copyTextBtn);
        return;
    }

    // 3. togglePasswordVisibility buttons
    const togglePassBtn = e.target.closest('[data-toggle-password]');
    if (togglePassBtn) {
        togglePasswordVisibility(togglePassBtn.dataset.togglePassword, togglePassBtn);
        return;
    }

    const terminateBtn = e.target.closest('.terminate-stream-btn');
    if (terminateBtn) {
        terminateActiveStream(terminateBtn.dataset.streamId);
        return;
    }

    // 4. Simple action buttons (no args)
    const actionMap = {
        'action-logout': handleLogout,
        'action-my-devices': showMyDevices,
        'action-show-change-password': showChangePasswordModal,
        'action-show-otp': showOtpModal,
        'action-generate-user': generateUser,
        'action-add-provider': showAddProviderModal,
        'action-add-epg-source': showAddEpgSourceModal,
        'action-copy-all-xtream': () => copyAllXtreamCredentials(e.target.closest('[data-action]')),
        'action-clear-security-logs': clearSecurityLogs,
        'action-clear-client-logs': clearClientLogs,
        'action-prune-picons': prunePiconCache,
        'action-disable-otp': disableOtp
    };

    const actionBtn = e.target.closest('[data-action]');
    if (actionBtn) {
        const action = actionBtn.dataset.action;
        if (actionMap[action]) {
            actionMap[action]();
            return;
        }

        // Actions with parameters (via data attributes)
        if (action === 'action-edit-share') {
            try {
                const data = JSON.parse(actionBtn.dataset.share);
                editShare(data);
            } catch(e) { console.error('Failed to parse share data', e); }
            return;
        }
        if (action === 'action-delete-share') {
            deleteShare(actionBtn.dataset.token);
            return;
        }
    }
  });

  document.addEventListener('show.bs.modal', event => {
    const opener = document.activeElement;
    event.target.addEventListener('hidden.bs.modal', () => {
      for (const button of event.target.querySelectorAll('[data-toggle-password]')) {
        const id = button.dataset.togglePassword;
        if (document.getElementById(id).type === 'text') togglePasswordVisibility(id, button);
      }
      if (!document.querySelector('.modal.show')) opener?.focus({preventScroll: true});
    }, {once: true});
  });

  // Global Modal Autofocus
  document.addEventListener('shown.bs.modal', function (event) {
    const modal = event.target;
    // Prefer autofocus, then an enabled field without type="hidden".
    const input = modal.querySelector('[autofocus]') ||
                  modal.querySelector('input:not([type="hidden"]):not([disabled]), textarea:not([disabled]), select:not([disabled])');
    if (input) {
      input.focus();
      // Select text if it's a text input
      if (input.tagName === 'INPUT' && (input.type === 'text' || input.type === 'password' || input.type === 'number')) {
          input.select();
      }
    }
  });

  // The login dialog can open synchronously, so register modal focus first.
  checkAuthentication();
  console.log(' IPTV-Manager loaded with i18n & local assets');
});

// === View Management ===
let statsInterval = null;
let globalStatsInterval = null;
let statisticsRequest = null;

function updateDashboardCounters() {
    if (!statisticsRequest && !document.getElementById('view-dashboard').classList.contains('d-none')) {
        return loadStatistics(true);
    }
}

function switchView(viewName) {
  if (['statistics', 'security', 'import-export'].includes(viewName) && !currentUser?.is_admin) viewName = 'dashboard';
  // Hide all views
  document.getElementById('view-dashboard').classList.add('d-none');
  document.getElementById('view-epg-mapping').classList.add('d-none');
  document.getElementById('view-statistics').classList.add('d-none');
  document.getElementById('view-security').classList.add('d-none');
  document.getElementById('view-import-export').classList.add('d-none');
  document.getElementById('view-ai').classList.add('d-none');

  // Discard the previous view's snapshot, even if its response arrives late.
  statisticsRequest?.abort();
  statisticsRequest = null;
  if (statsInterval) {
      clearInterval(statsInterval);
      statsInterval = null;
  }

  // Update nav active state
  document.querySelectorAll('#navbarNav [data-view]').forEach(el => {
    el.classList.remove('active');
    el.removeAttribute('aria-current');
  });

  // Show selected view
  if (viewName === 'ai') {
    document.getElementById('view-ai').classList.remove('d-none');
    document.getElementById('nav-ai').classList.add('active');
    document.getElementById('nav-ai').setAttribute('aria-current', 'page');
    window.aiUI?.open();
  } else if (viewName === 'dashboard') {
    document.getElementById('view-dashboard').classList.remove('d-none');
    document.getElementById('nav-dashboard').classList.add('active');
    document.getElementById('nav-dashboard').setAttribute('aria-current', 'page');
  } else if (viewName === 'epg-mapping') {
    document.getElementById('view-epg-mapping').classList.remove('d-none');
    document.getElementById('nav-epg-mapping').classList.add('active');
    document.getElementById('nav-epg-mapping').setAttribute('aria-current', 'page');
    renderEpgMappingControls();
  } else if (viewName === 'statistics') {
    document.getElementById('view-statistics').classList.remove('d-none');
    document.getElementById('nav-statistics').classList.add('active');
    document.getElementById('nav-statistics').setAttribute('aria-current', 'page');
    renderSystemInfo();
    document.getElementById('active-stream-count').textContent = '—';
    document.getElementById('reset-stats-btn').disabled = true;
    renderLoadingTable('active-streams-tbody', 5);
    renderLoadingTable('top-channels-tbody', 4);
    loadStatistics();
    statsInterval = setInterval(() => {
      if (!statisticsRequest) loadStatistics();
    }, 5000);
  } else if (viewName === 'security') {
    document.getElementById('view-security').classList.remove('d-none');
    document.getElementById('nav-security').classList.add('active');
    document.getElementById('nav-security').setAttribute('aria-current', 'page');
    loadSecurity();
  } else if (viewName === 'import-export') {
    document.getElementById('view-import-export').classList.remove('d-none');
    document.getElementById('nav-import-export').classList.add('active');
    document.getElementById('nav-import-export').setAttribute('aria-current', 'page');
    loadUsers(); // Ensure dropdown is populated
  }
}

async function loadSecurity() {
  if (!currentUser?.is_admin) return;
  loadClientLogs();
  const requestGeneration = sessionGeneration;
  try {
    const [logs, blocked, whitelist, settings] = await Promise.all([
      fetchJSON('/api/security/logs'),
      fetchJSON('/api/security/blocked'),
      fetchJSON('/api/security/whitelist'),
      fetchJSON('/api/settings')
    ]);
    if (requestGeneration !== sessionGeneration || !currentUser?.is_admin) return;

    // Render Settings
    if (document.getElementById('setting-admin-threshold')) {
        document.getElementById('setting-admin-threshold').value = settings.admin_block_threshold || '5';
    }
    if (document.getElementById('setting-iptv-threshold')) {
        document.getElementById('setting-iptv-threshold').value = settings.iptv_block_threshold || '10';
    }
    if (document.getElementById('setting-admin-duration')) {
        document.getElementById('setting-admin-duration').value = settings.admin_block_duration || '3600';
    }
    if (document.getElementById('setting-iptv-duration')) {
        document.getElementById('setting-iptv-duration').value = settings.iptv_block_duration || '3600';
    }
    if (document.getElementById('setting-geoip-license-key')) {
        document.getElementById('setting-geoip-license-key').value = settings.geoip_license_key || '';
    }

    // Render Logs
    const logBody = document.getElementById('security-logs-tbody');
    logBody.innerHTML = '';
    if (logs.length === 0) {
        logBody.innerHTML = `<tr><td colspan="4" class="text-center text-muted">${t('noLogs')}</td></tr>`;
    } else {
        logs.forEach(log => {
            const tr = document.createElement('tr');

            const tdDate = document.createElement('td');
            tdDate.textContent = new Date(log.timestamp * 1000).toLocaleString();

            const tdIp = document.createElement('td');
            tdIp.textContent = log.ip + (log.country ? ` [${log.country}]` : '');

            const tdAction = document.createElement('td');
            tdAction.textContent = log.action;

            const tdDetails = document.createElement('td');
            tdDetails.textContent = log.details || '';

            tr.appendChild(tdDate);
            tr.appendChild(tdIp);
            tr.appendChild(tdAction);
            tr.appendChild(tdDetails);

            logBody.appendChild(tr);
        });
    }

    // Render Blocked
    const blockedList = document.getElementById('blocked-ip-list');
    blockedList.innerHTML = '';
    if (blocked.length === 0) {
        const li = document.createElement('li');
        li.className = 'list-group-item text-muted';
        li.textContent = t('none');
        blockedList.appendChild(li);
    }
    blocked.forEach(b => {
        const li = document.createElement('li');
        li.className = 'list-group-item d-flex justify-content-between align-items-center';

        const div = document.createElement('div');
        const strong = document.createElement('strong');
        strong.textContent = b.ip + (b.country ? ` [${b.country}]` : '');
        const br = document.createElement('br');
        const small = document.createElement('small');
        small.textContent = `${b.reason || ''} (Exp: ${new Date(b.expires_at * 1000).toLocaleString()})`;

        div.appendChild(strong);
        div.appendChild(br);
        div.appendChild(small);

        const btn = document.createElement('button');
        btn.className = 'btn btn-sm btn-outline-danger py-0';
        btn.innerHTML = '<i class="bi bi-trash" aria-hidden="true"></i>';
        btn.title = t('unblock');
        btn.setAttribute('aria-label', t('unblock'));
        btn.onclick = () => unblockIp(b.id);

        li.appendChild(div);
        li.appendChild(btn);
        blockedList.appendChild(li);
    });

    // Render Whitelist
    const whitelistList = document.getElementById('whitelisted-ip-list');
    whitelistList.innerHTML = '';
    if (whitelist.length === 0) {
        const li = document.createElement('li');
        li.className = 'list-group-item text-muted';
        li.textContent = t('none');
        whitelistList.appendChild(li);
    }
    whitelist.forEach(w => {
        const li = document.createElement('li');
        li.className = 'list-group-item d-flex justify-content-between align-items-center';

        const div = document.createElement('div');
        const strong = document.createElement('strong');
        strong.textContent = w.ip;
        const br = document.createElement('br');
        const small = document.createElement('small');
        small.textContent = w.description || '';

        div.appendChild(strong);
        div.appendChild(br);
        div.appendChild(small);

        const btn = document.createElement('button');
        btn.className = 'btn btn-sm btn-outline-danger py-0';
        btn.innerHTML = '<i class="bi bi-trash" aria-hidden="true"></i>';
        btn.title = t('remove');
        btn.setAttribute('aria-label', t('remove'));
        btn.onclick = () => removeWhitelist(w.id);

        li.appendChild(div);
        li.appendChild(btn);
        whitelistList.appendChild(li);
    });

  } catch(e) {
    console.error('Security load error:', e);
  }
}

async function clearSecurityLogs() {
    if(!confirm(t('confirmClearLogs'))) return;
    try {
        await fetchJSON('/api/security/logs', {method: 'DELETE'});
        loadSecurity();
    } catch(e) { alert(e.message); }
}

const clientLogPageSize = 50;
let clientLogPage = 0;
let clientLogSnapshot;
let clientLogTimer;
let clientLogRequest;

function cancelClientLogSearch() {
  clearTimeout(clientLogTimer);
  clientLogRequest?.abort();
}

function resetClientLogs() {
  cancelClientLogSearch();
  clientLogPage = 0;
  clientLogSnapshot = undefined;
  document.getElementById('client-log-filters')?.reset();
  const pagination = document.getElementById('client-log-pagination');
  if (pagination) pagination.hidden = true;
}

function initClientLogFilters() {
  const form = document.getElementById('client-log-filters');
  if (!form) return;
  form.addEventListener('submit', event => {
    event.preventDefault();
    loadClientLogs();
  });
  for (const id of ['client-log-level', 'client-log-from', 'client-log-to']) {
    document.getElementById(id).addEventListener('change', () => loadClientLogs());
  }
  document.getElementById('client-log-search').addEventListener('input', () => {
    cancelClientLogSearch();
    clientLogPage = 0;
    document.getElementById('client-log-pagination').hidden = true;
    clientLogTimer = setTimeout(() => loadClientLogs(), 300);
  });
  document.getElementById('client-log-reset').addEventListener('click', () => {
    resetClientLogs();
    loadClientLogs();
  });
  document.getElementById('client-log-prev').addEventListener('click', () => loadClientLogs(clientLogPage - 1, clientLogSnapshot));
  document.getElementById('client-log-next').addEventListener('click', () => loadClientLogs(clientLogPage + 1, clientLogSnapshot));
}

function showClientLogStatus(message) {
  const body = document.getElementById('client-logs-tbody');
  body.replaceChildren();
  const cell = body.insertRow().insertCell();
  cell.colSpan = 5;
  cell.className = 'text-center';
  const status = document.createElement('span');
  status.setAttribute('role', 'status');
  status.textContent = message;
  cell.append(status);
}

async function loadClientLogs(page = 0, snapshot) {
  const form = document.getElementById('client-log-filters');
  if (!currentUser?.is_admin || !form) return;
  cancelClientLogSearch();
  const pagination = document.getElementById('client-log-pagination');
  const previous = document.getElementById('client-log-prev');
  const next = document.getElementById('client-log-next');
  const level = document.getElementById('client-log-level').value;
  const search = document.getElementById('client-log-search').value;
  const from = document.getElementById('client-log-from').value;
  const to = document.getElementById('client-log-to').value;
  const filters = {snapshot, offset: page * clientLogPageSize, limit: clientLogPageSize};
  if (level) filters.level = level;
  if (search) filters.search = search;
  // datetime-local uses the viewer's time zone. Include the whole final minute.
  if (from) filters.from = new Date(from).getTime() / 1000;
  if (to) filters.to = new Date(to).getTime() / 1000 + 59;
  if (!form.checkValidity() || filters.from < 0 || filters.to < 0 || filters.from > filters.to) {
    pagination.hidden = true;
    showClientLogStatus(t('logInvalidRange'));
    return;
  }

  clientLogRequest = new AbortController();
  const {signal} = clientLogRequest;
  previous.disabled = next.disabled = true;
  showClientLogStatus(t('loading'));
  try {
    const {logs, hasMore, snapshot: resultSnapshot} = await fetchJSON('/api/client-logs/search', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(filters),
      signal
    });
    if (signal.aborted || !currentUser?.is_admin) return;
    clientLogPage = page;
    clientLogSnapshot = resultSnapshot;
    renderClientLogs(logs);
    previous.disabled = page === 0;
    next.disabled = !hasMore;
    pagination.hidden = page === 0 && !hasMore;
    document.getElementById('client-log-page').textContent = t('logPage', {page: page + 1});
  } catch (error) {
    if (signal.aborted || !currentUser?.is_admin) return;
    pagination.hidden = true;
    showClientLogStatus(t('errorLoadingData'));
    console.error('Client log search failed', error);
  }
}

function renderClientLogs(logs) {
  if (!logs.length) {
    showClientLogStatus(t('noLogs'));
    return;
  }
  const body = document.getElementById('client-logs-tbody');
  body.replaceChildren();
  const dates = new Intl.DateTimeFormat(currentLang, {dateStyle: 'medium', timeStyle: 'medium'});
  const icons = {
    error: 'x-circle-fill', warn: 'exclamation-triangle-fill', info: 'info-circle-fill', debug: 'bug-fill'
  };
  for (const log of logs) {
    const row = body.insertRow();
    if (log.level === 'error') row.className = 'table-danger';
    const level = row.insertCell();
    level.className = 'text-nowrap';
    const icon = document.createElement('i');
    const iconName = Object.hasOwn(icons, log.level) ? icons[log.level] : 'journal-text';
    icon.className = `bi bi-${iconName} me-2`;
    icon.setAttribute('aria-hidden', 'true');
    level.append(icon, log.level ?? '');

    const message = row.insertCell();
    if (log.stack || log.user_agent) {
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = log.message;
      details.append(summary);
      if (log.stack) {
        const stack = document.createElement('pre');
        stack.textContent = log.stack;
        details.append(stack);
      }
      if (log.user_agent) {
        const browser = document.createElement('small');
        browser.textContent = `${t('logLatestBrowser')}: ${log.user_agent}`;
        details.append(browser);
      }
      message.append(details);
    } else {
      message.textContent = log.message;
    }
    const count = row.insertCell();
    count.className = 'text-end';
    count.dataset.label = t('logCount');
    count.textContent = log.count;
    const first = row.insertCell();
    first.dataset.label = t('logFirstSeen');
    first.textContent = dates.format(log.first_seen * 1000);
    const last = row.insertCell();
    last.dataset.label = t('logLastSeen');
    last.textContent = dates.format(log.last_seen * 1000);
  }
}

async function clearClientLogs() {
    if(!confirm(t('confirmClearAllClientLogs'))) return;
    try {
        await fetchJSON('/api/client-logs', {method: 'DELETE'});
        loadClientLogs();
    } catch(e) { alert(e.message); }
}

async function unblockIp(id) {
    if(!confirm(t('confirmUnblock'))) return;
    try {
        await fetchJSON(`/api/security/block/${id}`, {method: 'DELETE'});
        loadSecurity();
    } catch(e) { alert(e.message); }
}

async function removeWhitelist(id) {
    if(!confirm(t('confirmRemoveWhitelist'))) return;
    try {
        await fetchJSON(`/api/security/whitelist/${id}`, {method: 'DELETE'});
        loadSecurity();
    } catch(e) { alert(e.message); }
}

async function prunePiconCache() {
    if (!confirm(t('confirmPrunePicons'))) return;
    try {
        const res = await fetchJSON('/api/proxy/picons', { method: 'DELETE' });
        alert(t('piconsPrunedSuccess', {count: res.deleted}));
    } catch (e) {
        alert(t('errorPrefix') + ' ' + e.message);
    }
}

function formatBytes(bytes, rate = false) {
    if (!Number.isFinite(bytes) || bytes < 0) return '—';
    const sizes = ['B', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB'];
    const i = Math.min(sizes.length - 1, Math.floor(Math.log2(Math.max(1, bytes)) / 10));
    return `${Number((bytes / 1024 ** i).toFixed(2))} ${sizes[i]}${rate ? '/s' : ''}`;
}

function renderSystemInfo({ cpu, memory, hdd, bandwidth } = {}) {
    const percent = value => value != null && Number.isFinite(Number(value)) ? `${value}%` : '—';
    const usage = info => info?.total ? `${formatBytes(info.used)} / ${formatBytes(info.total)}` : '—';
    document.getElementById('sys-cpu').textContent = percent(cpu?.utilization);
    document.getElementById('sys-cpu-cores').textContent = cpu?.cores ?? '—';
    document.getElementById('sys-mem').textContent = percent(memory?.utilization);
    document.getElementById('sys-mem-detail').textContent = usage(memory);
    document.getElementById('sys-hdd').textContent = percent(hdd?.utilization);
    document.getElementById('sys-hdd-detail').textContent = usage(hdd);
    document.getElementById('sys-net-rx').textContent = formatBytes(bandwidth?.rx_sec, true);
    document.getElementById('sys-net-tx').textContent = formatBytes(bandwidth?.tx_sec, true);
    document.getElementById('sys-net-rx-total').textContent = formatBytes(bandwidth?.rx_total);
    document.getElementById('sys-net-tx-total').textContent = formatBytes(bandwidth?.tx_total);
}

function statisticsChannel(row, logo, key, icons) {
    if (!logo) return;
    let image = icons.get(key);
    if (!image || (image.complete && !image.naturalWidth)) {
        const url = getProxiedUrl(logo);
        if (!url) return;
        image = document.createElement('img');
        image.loading = 'lazy';
        image.alt = '';
        image.width = 20;
        image.className = 'me-1';
        image.dataset.onError = 'hide';
        if (key) image.dataset.logoKey = key;
        image.src = url;
    }
    row.querySelector('span').prepend(image);
}

async function loadStatistics(countersOnly = false) {
  if (!currentUser?.is_admin) return;
  const requestGeneration = sessionGeneration;
  statisticsRequest?.abort();
  const request = new AbortController();
  statisticsRequest = request;
  const isCurrent = () => !request.signal.aborted && requestGeneration === sessionGeneration && currentUser?.is_admin;
  const activeTbody = document.getElementById('active-streams-tbody');
  const topTbody = document.getElementById('top-channels-tbody');
  const resetBtn = document.getElementById('reset-stats-btn');
  const badge = document.getElementById('active-stream-count');
  const message = (cols, text) => `<tr><td colspan="${cols}" class="text-center text-muted">${escapeHtml(text)}</td></tr>`;
  try {
    const data = await fetchJSON('/api/statistics', { signal: request.signal });
    if (!isCurrent()) return;
    updateStatsCounters('streams', data.active_streams.length);
    if (countersOnly) return;
    renderSystemInfo(data.system_info ?? {});

    // Fresh grants have new URLs on every poll. Reuse the images in this view until the row disappears.
    const icons = new Map(Array.from(document.querySelectorAll('#view-statistics img[data-logo-key]'),
        image => [image.dataset.logoKey, image]));
    const focusedId = document.activeElement?.dataset?.streamId;
    badge.textContent = data.active_streams.length;
    activeTbody.innerHTML = data.active_streams.length ? '' : message(5, t('noActiveStreams'));
    for (const s of data.active_streams) {
        const tr = document.createElement('tr');
        const actionLabel = escapeHtml(t('terminateStream'));
        tr.innerHTML = `
            <td data-label="${escapeHtml(t('username'))}">${escapeHtml(s.username)}</td>
            <td data-label="${escapeHtml(t('channelName'))}"><span>${escapeHtml(s.channel_name)}</span></td>
            <td data-label="${escapeHtml(t('duration'))}"><span class="text-nowrap">${formatDuration(s.duration)}</span></td>
            <td data-label="${escapeHtml(t('ip'))}">${escapeHtml(s.ip || '—')}</td>
            <td>
              <button class="btn btn-sm btn-outline-danger text-light border border-danger text-nowrap terminate-stream-btn" data-stream-id="${escapeHtml(s.id)}"
                aria-label="${actionLabel} – ${escapeHtml(s.username)} – ${escapeHtml(s.channel_name)}">
                ${actionLabel}
              </button>
            </td>
        `;
        statisticsChannel(tr, s.logo, 'stream:' + s.id, icons);
        activeTbody.appendChild(tr);
        if (focusedId && focusedId === String(s.id)) tr.querySelector('button').focus({ preventScroll: true });
    }

    topTbody.innerHTML = data.top_channels.length ? '' : message(4, t('noChannelViews'));
    resetBtn.disabled = !data.top_channels.length || !!resetBtn.dataset.originalText;
    data.top_channels.forEach((ch, idx) => {
        const tr = document.createElement('tr');
        const lastDate = ch.last_viewed ? new Date(ch.last_viewed * 1000).toLocaleString() : '—';
        tr.innerHTML = `
            <td data-label="#">${idx + 1}</td>
            <td data-label="${escapeHtml(t('channelName'))}"><span>${escapeHtml(ch.name)}</span></td>
            <td data-label="${escapeHtml(t('streamCount'))}">${escapeHtml(ch.views)}</td>
            <td data-label="${escapeHtml(t('lastViewed'))}">${escapeHtml(lastDate)}</td>
        `;
        statisticsChannel(tr, ch.logo, ch.channel_id && 'channel:' + ch.channel_id, icons);
        topTbody.appendChild(tr);
    });
  } catch(e) {
    if (!isCurrent()) return;
    updateStatsCounters('streams', '—');
    if (!countersOnly) {
        renderSystemInfo();
        badge.textContent = '—';
        resetBtn.disabled = true;
        activeTbody.innerHTML = message(5, t('loadingError'));
        topTbody.innerHTML = message(4, t('loadingError'));
    }
    console.error('Stats error:', e);
  } finally {
    if (statisticsRequest === request) statisticsRequest = null;
  }
}

async function terminateActiveStream(streamId) {
    if (!currentUser?.is_admin || !streamId || !confirm(t('confirmTerminateStream'))) return;
    const generation = sessionGeneration;
    try {
        await fetchJSON(`/api/statistics/streams/${encodeURIComponent(streamId)}/terminate`, { method: 'POST' });
        if (generation === sessionGeneration) await loadStatistics(!statsInterval);
    } catch (e) {
        if (generation === sessionGeneration && currentUser?.is_admin) alert(`${t('errorPrefix')} ${e.message}`);
    }
}

async function resetStatistics() {
    const btn = document.getElementById('reset-stats-btn');
    if (!currentUser?.is_admin || btn.disabled || !confirm(t('confirmResetStats'))) return;
    const generation = sessionGeneration;
    setLoadingState(btn, true, 'resetting');
    try {
        await fetchJSON('/api/statistics/reset', { method: 'POST' });
        if (generation !== sessionGeneration || !currentUser?.is_admin) return;
        document.getElementById('top-channels-tbody').innerHTML = '';
        loadStatistics(!statsInterval);
        showToast(t('statsResetSuccess'), 'success');
    } catch(e) {
        if (generation === sessionGeneration && currentUser?.is_admin) alert(t('errorPrefix') + ' ' + e.message);
    } finally {
        setLoadingState(btn, false);
        btn.disabled = !document.querySelector('#top-channels-tbody td[data-label]');
    }
}

function formatDuration(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '—';
    if (!sec) return `0${t('time_s')}`;
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = Math.floor(sec % 60);
    if (h > 0) return `${h}${t('time_h')} ${m}${t('time_m')}`;
    return `${m}${t('time_m')} ${s}${t('time_s')}`;
}

// === EPG Mapping Logic ===
let epgMappingChannels = [];
let availableEpgChannels = [];
let isLoadingEpgChannels = false;
let epgMappingMode = 'provider'; // 'provider' or 'category'
let epgMappingWatch = null;

function isAllProviderMappingSelected() {
    const checkbox = document.getElementById('epg-all-providers');
    return epgMappingMode === 'provider' && currentUser && currentUser.is_admin && checkbox && checkbox.checked;
}

function setEpgMappingJobProgress(progress, visible = true) {
    const container = document.getElementById('epg-mapping-job-container');
    const bar = document.getElementById('epg-mapping-job-bar');
    if (!container || !bar) return;

    const safeProgress = Math.max(0, Math.min(100, Math.round(Number(progress) || 0)));
    container.classList.toggle('d-none', !visible);
    container.setAttribute('aria-valuenow', String(safeProgress));
    bar.style.width = `${safeProgress}%`;
    bar.textContent = `${safeProgress}%`;
}

function showAllProvidersMappingState() {
    const tbody = document.getElementById('epg-mapping-tbody');
    const autoMapBtn = document.getElementById('auto-map-btn');
    const resetMapBtn = document.getElementById('reset-map-btn');
    const providerSelect = document.getElementById('epg-mapping-provider-select');

    if (providerSelect) providerSelect.disabled = true;
    if (tbody) tbody.innerHTML = `<tr><td colspan="5" class="text-center p-4 text-muted">${t('allProvidersSelected')}</td></tr>`;
    epgMappingChannels = [];
    updateMappingStats();

    if (autoMapBtn) {
        autoMapBtn.disabled = Boolean(epgMappingWatch);
        autoMapBtn.classList.remove('d-none');
    }
    if (resetMapBtn) {
        resetMapBtn.disabled = false;
        resetMapBtn.classList.remove('d-none');
    }
}

function renderEpgMappingControls() {
    const isAdmin = currentUser && currentUser.is_admin;
    const providerContainer = document.getElementById('epg-mapping-provider-container');
    const categoryContainer = document.getElementById('epg-mapping-category-container');
    const switcher = document.getElementById('epg-mode-switcher');
    const allProvidersContainer = document.getElementById('all-providers-container');
    const allProvidersCheckbox = document.getElementById('epg-all-providers');
    const providerSelect = document.getElementById('epg-mapping-provider-select');

    // Switcher Visibility
    if (switcher) {
        if (isAdmin) switcher.classList.remove('d-none');
        else switcher.classList.add('d-none');
    }

    // Force mode for non-admin
    if (!isAdmin) epgMappingMode = 'category';

    // Show/Hide Containers
    if (epgMappingMode === 'provider') {
        if (providerContainer) providerContainer.classList.remove('d-none');
        if (categoryContainer) categoryContainer.classList.add('d-none');
        if (allProvidersContainer) allProvidersContainer.classList.toggle('d-none', !isAdmin);
        if (providerSelect) providerSelect.disabled = isAllProviderMappingSelected();
        loadEpgMappingProviders();
    } else {
        if (providerContainer) providerContainer.classList.add('d-none');
        if (categoryContainer) categoryContainer.classList.remove('d-none');
        if (allProvidersContainer) allProvidersContainer.classList.add('d-none');
        if (allProvidersCheckbox) allProvidersCheckbox.checked = false;
        if (providerSelect) providerSelect.disabled = false;

        // User Select Visibility (Admin only)
        const userSelectContainer = document.getElementById('epg-category-user-select-container');
        if (userSelectContainer) userSelectContainer.style.display = isAdmin ? 'block' : 'none';

        loadEpgMappingUsersAndCategories();
    }

    // Clear table
    document.getElementById('epg-mapping-tbody').innerHTML = `<tr><td colspan="5" class="text-center p-4 text-muted">${t('select_options_to_load')}</td></tr>`;
    epgMappingChannels = [];
    updateMappingStats();
    setEpgMappingJobProgress(0, false);

    if (isAllProviderMappingSelected()) showAllProvidersMappingState();
}

async function loadEpgMappingProviders() {
  const requestGeneration = sessionGeneration;
  const providers = await fetchJSON('/api/providers');
  if (requestGeneration !== sessionGeneration || !currentUser || !currentUser.is_admin || epgMappingMode !== 'provider') return;
  const select = document.getElementById('epg-mapping-provider-select');
  if(!select) return;
  const currentVal = select.value;

  select.innerHTML = `<option value="" data-i18n="selectProviderPlaceholder">${t('selectProviderPlaceholder')}</option>`;

  providers.forEach(p => {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.name;
    select.appendChild(opt);
  });

  if (currentVal) select.value = currentVal;
}

async function loadEpgMappingUsersAndCategories() {
    const requestGeneration = sessionGeneration;
    const userSelect = document.getElementById('epg-mapping-user-select');
    const catSelect = document.getElementById('epg-mapping-category-select');
    const isAdmin = currentUser && currentUser.is_admin;

    // Populate Users if Admin
    if (isAdmin && userSelect && userSelect.children.length === 0) {
        const users = await fetchJSON('/api/users');
        if (requestGeneration !== sessionGeneration || !currentUser || !currentUser.is_admin || epgMappingMode !== 'category') return;
        userSelect.innerHTML = `<option value="">${t('selectUserPlaceholder')}</option>`;
        users.forEach(u => {
            const opt = document.createElement('option');
            opt.value = u.id;
            opt.textContent = u.username;
            userSelect.appendChild(opt);
        });

        userSelect.onchange = () => loadEpgCategoriesForMapping(userSelect.value);
    } else if (!isAdmin && currentUser) {
        // Non-admin: Load categories for self immediately
        loadEpgCategoriesForMapping(currentUser.id);
    }
}

async function loadEpgCategoriesForMapping(userId) {
    const catSelect = document.getElementById('epg-mapping-category-select');
    if (!catSelect) return;
    const requestGeneration = sessionGeneration;
    const requestUserId = Number(userId);

    catSelect.innerHTML = `<option value="">${t('loading')}</option>`;

    if (!userId) {
        catSelect.innerHTML = `<option value="">${t('selectUserFirst')}</option>`;
        return;
    }

    try {
        const cats = await fetchJSON(`/api/users/${requestUserId}/categories`);
        const selectedUser = currentUser && currentUser.is_admin
          ? Number(document.getElementById('epg-mapping-user-select')?.value)
          : Number(currentUser?.id);
        if (requestGeneration !== sessionGeneration || !currentUser || epgMappingMode !== 'category' || selectedUser !== requestUserId) return;
        catSelect.innerHTML = `<option value="">${t('selectCategoryPlaceholder')}</option>`;

        const liveCats = cats.filter(c => !c.type || c.type === 'live');

        liveCats.forEach(c => {
            const opt = document.createElement('option');
            opt.value = c.id;
            opt.textContent = c.name;
            catSelect.appendChild(opt);
        });
    } catch(e) {
        if (requestGeneration !== sessionGeneration || !currentUser || epgMappingMode !== 'category') return;
        catSelect.innerHTML = `<option value="">${t('error')}</option>`;
    }
}

async function loadEpgMappingChannels() {
  const tbody = document.getElementById('epg-mapping-tbody');
  const autoMapBtn = document.getElementById('auto-map-btn');
  const resetMapBtn = document.getElementById('reset-map-btn');
  const requestGeneration = sessionGeneration;
  const requestMode = epgMappingMode;

  // Determine source based on mode
  if (epgMappingMode === 'provider') {
      if (isAllProviderMappingSelected()) {
          showAllProvidersMappingState();
          return;
      }

      const providerSelect = document.getElementById('epg-mapping-provider-select');
      if (providerSelect) providerSelect.disabled = false;
      const providerId = providerSelect.value;
      if (!providerId) return; // Wait for selection

      renderLoadingTable('epg-mapping-tbody', 5);
      if(autoMapBtn) autoMapBtn.disabled = true;
      if(resetMapBtn) resetMapBtn.disabled = true;

      try {
        const [channels, mappings] = await Promise.all([
          fetchJSON(`/api/providers/${providerId}/channels?type=live`),
          fetchJSON(`/api/mapping/${providerId}`)
        ]);
        if (requestGeneration !== sessionGeneration || requestMode !== epgMappingMode || !currentUser?.is_admin || providerSelect.value !== providerId) return;

        epgMappingChannels = channels.map(ch => ({
          ...ch,
          current_epg_id: ch.epg_channel_id,
          manual_epg_id: mappings[ch.id] || null
        }));

        finishLoadingMapping();
      } catch (e) {
        if (requestGeneration !== sessionGeneration) return;
        tbody.innerHTML = `<tr><td colspan="5" class="text-center p-4 text-danger">${t('errorPrefix')} ${escapeHtml(e.message)}</td></tr>`;
      }
  } else {
      // Category Mode
      const catSelect = document.getElementById('epg-mapping-category-select');
      const catId = catSelect.value;
      if (!catId) return;

      renderLoadingTable('epg-mapping-tbody', 5);

      // Disable buttons while loading
      if(autoMapBtn) autoMapBtn.disabled = true;
      if(resetMapBtn) resetMapBtn.disabled = true;

      try {
          const channels = await fetchJSON(`/api/user-categories/${catId}/channels`);
          if (requestGeneration !== sessionGeneration || requestMode !== epgMappingMode || catSelect.value !== catId || !currentUser) return;
          epgMappingChannels = channels.map(ch => ({
              id: ch.id,
              name: ch.name,
              logo: ch.logo,
              current_epg_id: ch.epg_channel_id,
              manual_epg_id: ch.manual_epg_id || null
          }));

          finishLoadingMapping();
      } catch(e) {
          if (requestGeneration !== sessionGeneration) return;
          tbody.innerHTML = `<tr><td colspan="5" class="text-center p-4 text-danger">${t('errorPrefix')} ${escapeHtml(e.message)}</td></tr>`;
      }
  }
}

function finishLoadingMapping() {
    renderEpgMappingChannels();
    updateMappingStats();
    loadAvailableEpgChannels();

    const autoMapBtn = document.getElementById('auto-map-btn');
    const resetMapBtn = document.getElementById('reset-map-btn');

    // Enable buttons if we have a valid selection (provider or category)
    if (autoMapBtn) {
        autoMapBtn.disabled = Boolean(epgMappingWatch);
        autoMapBtn.classList.remove('d-none');
    }
    if (resetMapBtn) {
        resetMapBtn.disabled = false;
        resetMapBtn.classList.remove('d-none');
    }
}

function renderEpgMappingChannels() {
  const tbody = document.getElementById('epg-mapping-tbody');
  const search = document.getElementById('epg-mapping-search').value.toLowerCase();

  const filtered = epgMappingChannels.filter(ch =>
    ch.name.toLowerCase().includes(search) ||
    (ch.manual_epg_id && ch.manual_epg_id.toLowerCase().includes(search)) ||
    (ch.current_epg_id && ch.current_epg_id.toLowerCase().includes(search))
  );

  tbody.innerHTML = '';

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" class="text-center p-4 text-muted">${t('noResults', {search: escapeHtml(search)})}</td></tr>`;
    return;
  }

  // Render only first 100 for performance
  const toRender = filtered.slice(0, 100);

  toRender.forEach((ch, idx) => {
    const tr = document.createElement('tr');

    // Highlight manual mappings
    if (ch.manual_epg_id) {
      tr.classList.add('table-info');
    }

    // Escape all user data
    const safeName = escapeHtml(ch.name);
    const safeManualId = ch.manual_epg_id ? escapeHtml(ch.manual_epg_id) : null;
    const safeCurrentId = ch.current_epg_id ? escapeHtml(ch.current_epg_id) : null;

    const displayEpgId = safeManualId || safeCurrentId || '<span class="text-muted">-</span>';
    const manualDisplay = safeManualId ? `<b>${safeManualId}</b>` : '<span class="text-muted">-</span>';

    tr.innerHTML = `
      <td class="d-none d-md-table-cell">${idx + 1}</td>
      <td class="text-break">
        <div class="d-flex align-items-center">
          ${ch.logo ? `<img loading="lazy" src="${escapeHtml(getProxiedUrl(ch.logo))}" alt="${safeName}" width="24" height="24" class="me-2 flex-shrink-0" data-on-error="hide">` : ''}
          <span title="${safeName}">${safeName}</span>
        </div>
      </td>
      <td class="d-none d-sm-table-cell text-break">${displayEpgId}</td>
      <td class="text-break">${manualDisplay}</td>
      <td class="text-end">
        <div class="btn-group btn-group-sm flex-wrap">
          <button class="btn btn-outline-primary map-btn" data-id="${ch.id}" title="${t('map')}" aria-label="${t('map')}"><i class="bi bi-link-45deg" aria-hidden="true"></i></button>
          ${ch.manual_epg_id ? `<button class="btn btn-outline-danger unmap-btn" data-id="${ch.id}" title="${t('unmap')}" aria-label="${t('unmap')}"><i class="bi bi-trash" aria-hidden="true"></i></button>` : ''}
        </div>
      </td>
    `;

    tbody.appendChild(tr);
  });

  // Add listeners
  tbody.querySelectorAll('.map-btn').forEach(btn => {
    btn.onclick = () => showEpgSelectionModal(Number(btn.dataset.id));
  });

  tbody.querySelectorAll('.unmap-btn').forEach(btn => {
    btn.onclick = () => handleUnmap(Number(btn.dataset.id));
  });

  if (filtered.length > 100) {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td colspan="5" class="text-center text-muted">${t('moreChannels', {count: filtered.length - 100})}</td>`;
    tbody.appendChild(tr);
  }
}

function updateMappingStats() {
  const total = epgMappingChannels.length;
  const mapped = epgMappingChannels.filter(ch => ch.manual_epg_id || ch.current_epg_id).length;
  const manual = epgMappingChannels.filter(ch => ch.manual_epg_id).length;

  const stats = document.getElementById('mapping-stats');
  if (stats) {
    stats.textContent = t('mappingStats', {
        total: total,
        mapped: mapped,
        percent: total > 0 ? Math.round(mapped/total*100) : 0,
        manual: manual
    });
  }
}

function mappingJobStorageKey() {
  return `epg-mapping-job:${currentUser.is_admin ? 'admin' : 'user'}:${currentUser.id}`;
}

async function resumeEpgMappingJob() {
  if (!currentUser) return;
  if (epgMappingWatch?.generation === sessionGeneration) return;
  let jobId;
  try { jobId = sessionStorage.getItem(mappingJobStorageKey()); } catch { /* Reset stale UI even without storage. */ }
  if (jobId) await watchEpgMappingJob(jobId);
  else {
    epgMappingWatch = null;
    setEpgMappingJobProgress(0, false);
    setLoadingState(document.getElementById('auto-map-btn'), false);
  }
}

async function watchEpgMappingJob(jobId) {
  const generation = sessionGeneration;
  if (epgMappingWatch?.jobId === jobId && epgMappingWatch.generation === generation) return;
  const watch = {jobId, generation};
  epgMappingWatch = watch;
  const storageKey = mappingJobStorageKey();
  const btn = document.getElementById('auto-map-btn');
  setLoadingState(btn, true, 'autoMap');
  try {
    const job = await pollMappingJob(jobId, generation);
    if (!job || generation !== sessionGeneration || !currentUser) return;
    try { sessionStorage.removeItem(storageKey); } catch { /* Storage may be unavailable. */ }
    if (job.status === 'failed') throw new Error(job.error || t('mappingJobFailed'));
    showToast(t('autoMapSuccess', {count: job.matched || 0}), 'success');
    await loadEpgMappingChannels();
  } catch (e) {
    if (generation === sessionGeneration && currentUser) showToast(t('errorPrefix') + ' ' + e.message, 'danger');
  } finally {
    if (epgMappingWatch === watch) {
      epgMappingWatch = null;
      if (generation === sessionGeneration && currentUser) setLoadingState(btn, false);
    }
  }
}

async function pollMappingJob(jobId, generation = sessionGeneration) {
  setEpgMappingJobProgress(1, true);

  while (generation === sessionGeneration && currentUser) {
    const job = await fetchJSON(`/api/mapping/jobs/${encodeURIComponent(jobId)}`);
    if (generation !== sessionGeneration || !currentUser) return null;
    setEpgMappingJobProgress(job.progress || 0, true);

    if (job.status === 'completed' || job.status === 'failed') return job;

    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  return null;
}

async function loadAvailableEpgChannels() {
  if (isLoadingEpgChannels) return;
  const requestGeneration = sessionGeneration;
  isLoadingEpgChannels = true;
  try {
    const channels = await fetchJSON('/api/epg/channels');
    if (requestGeneration !== sessionGeneration || !currentUser) return;
    availableEpgChannels = channels;
  } catch (e) {
    console.error('Failed to load EPG channels', e);
    if (requestGeneration === sessionGeneration && currentUser) {
      showToast(t('errorPrefix') + ' ' + e.message, 'danger');
    }
  } finally {
    isLoadingEpgChannels = false;
    if (requestGeneration !== sessionGeneration) return;
    // If modal is open, refresh the list
    const modalEl = document.getElementById('epg-select-modal');
    if (modalEl && modalEl.classList.contains('show')) {
        filterEpgSelectionList();
    }
  }
}

// === Auto Mapping ===
async function handleAutoMap() {
  const generation = sessionGeneration;
  let providerId, categoryId;
  const allProviders = isAllProviderMappingSelected();
  if (epgMappingMode === 'provider' && !allProviders) {
      providerId = document.getElementById('epg-mapping-provider-select').value;
      if (!providerId) return;
  } else if (epgMappingMode === 'category') {
      categoryId = document.getElementById('epg-mapping-category-select').value;
      if (!categoryId) return;
  }

  if (!confirm(t(allProviders ? 'autoMapAllConfirm' : 'autoMapConfirm'))) return;

  const btn = document.getElementById('auto-map-btn');
  setLoadingState(btn, true, 'autoMap');

  const onlyUsed = document.getElementById('epg-only-used') ? document.getElementById('epg-only-used').checked : false;

  try {
    const res = await fetchJSON('/api/mapping/auto', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
          provider_id: providerId,
          category_id: categoryId,
          only_used: onlyUsed,
          all_providers: allProviders,
          background: true
      })
    });

    if (generation !== sessionGeneration || !currentUser) return;
    if (res.job_id) {
      try { sessionStorage.setItem(mappingJobStorageKey(), res.job_id); } catch { /* Poll without reload recovery. */ }
      await watchEpgMappingJob(res.job_id);
    } else {
      showToast(t('autoMapSuccess', {count: res.matched || 0}), 'success');
      await loadEpgMappingChannels();
    }
  } catch (e) {
    if (generation === sessionGeneration && currentUser) showToast(t('errorPrefix') + ' ' + e.message, 'danger');
  } finally {
    if (generation === sessionGeneration && currentUser) setLoadingState(btn, false);
  }
}

async function handleResetMapping() {
  let providerId, categoryId;
  const allProviders = isAllProviderMappingSelected();
  if (epgMappingMode === 'provider' && !allProviders) {
      providerId = document.getElementById('epg-mapping-provider-select').value;
      if (!providerId) return;
  } else if (epgMappingMode === 'category') {
      categoryId = document.getElementById('epg-mapping-category-select').value;
      if (!categoryId) return;
  }

  if (!confirm(t(allProviders ? 'resetAllMappingsConfirm' : 'resetMappingConfirm'))) return;

  const btn = document.getElementById('reset-map-btn');
  setLoadingState(btn, true, 'resetMapping');

  try {
    await fetchJSON('/api/mapping/reset', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
          provider_id: providerId,
          category_id: categoryId,
          all_providers: allProviders
      })
    });

    showToast(t('resetMappingSuccess'), 'success');
    await loadEpgMappingChannels();
  } catch (e) {
    showToast(t('errorPrefix') + ' ' + e.message, 'danger');
  } finally {
    setLoadingState(btn, false);
  }
}

// === Manual Mapping ===
let currentMappingChannelId = null;

function showEpgSelectionModal(channelId) {
  currentMappingChannelId = channelId;
  const modal = bootstrap.Modal.getOrCreateInstance(document.getElementById('epg-select-modal'));

  // Reset search
  const search = document.getElementById('epg-select-search');
  search.value = '';
  search.dispatchEvent(new Event('input'));

  // Load suggestions
  loadEpgSuggestions(channelId);

  modal.show();
}

async function loadEpgSuggestions(channelId) {
  const container = document.getElementById('epg-suggest-container');
  const list = document.getElementById('epg-suggest-list');

  const channel = epgMappingChannels.find(ch => ch.id === channelId);
  if (!channel) return;
  const requestGeneration = sessionGeneration;

  container.classList.remove('d-none');
  list.innerHTML = `<li class="list-group-item text-center text-muted py-3">
    <span class="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span>
    ${t('loadingSuggestions') || 'Loading suggestions...'}
  </li>`;

  try {
    const res = await fetchJSON('/api/mapping/suggest', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ channel_name: channel.name, epg_id: channel.epg_id })
    });
    if (requestGeneration !== sessionGeneration || currentMappingChannelId !== channelId || !currentUser) return;

    list.innerHTML = '';

    if (!res.suggestions || res.suggestions.length === 0) {
        list.innerHTML = `<li class="list-group-item text-center text-muted">${t('noSuggestionsFound') || 'No suggestions found'}</li>`;
        return;
    }

    res.suggestions.forEach(sug => {
      const li = document.createElement('li');
      li.className = 'list-group-item list-group-item-action list-group-item-info';
      li.style.cursor = 'pointer';

      const safeName = escapeHtml(sug.epgChannel.name);
      const safeId = escapeHtml(sug.epgChannel.id);
      const safeSource = sug.epgChannel.source_type ? `<span class="badge bg-secondary ms-2">${escapeHtml(sug.epgChannel.source_type)}</span>` : '';
      const confidence = Math.round(sug.confidence * 100);

      li.innerHTML = `
        <div class="d-flex justify-content-between align-items-center">
          <div>
            <strong>${safeName}</strong> ${safeSource}
            <span class="badge ${confidence > 80 ? 'bg-success' : 'bg-warning text-dark'} ms-2">${t('confidence') || 'Confidence'}: ${confidence}%</span>
            <br>
            <small class="text-muted">${safeId}</small>
          </div>
          ${sug.epgChannel.logo ? `<img loading="lazy" src="${escapeHtml(getProxiedUrl(sug.epgChannel.logo))}" alt="${safeName}" height="30" data-on-error="hide">` : ''}
        </div>
      `;

      makeAccessible(li, () => selectEpgMapping(sug.epgChannel.id));
      list.appendChild(li);
    });

  } catch (e) {
    if (requestGeneration === sessionGeneration && currentMappingChannelId === channelId && currentUser) {
      list.innerHTML = `<li class="list-group-item text-center text-danger">${t('errorPrefix')} ${escapeHtml(e.message)}</li>`;
    }
  }
}

function filterEpgSelectionList() {
  const list = document.getElementById('epg-select-list');
  const search = document.getElementById('epg-select-search').value.toLowerCase();

  list.innerHTML = '';

  if (isLoadingEpgChannels) {
    list.innerHTML = `<li class="list-group-item text-center text-muted py-3">
      <span class="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span>
      ${t('loading')}
    </li>`;
    return;
  }

  const filtered = availableEpgChannels.filter(epg =>
    epg.name.toLowerCase().includes(search) ||
    epg.id.toLowerCase().includes(search)
  );

  // Limit to 100
  const toRender = filtered.slice(0, 100);

  if (toRender.length === 0) {
    list.innerHTML = `<li class="list-group-item text-center text-muted">${t('noResults', {search: escapeHtml(search)})}</li>`;
    return;
  }

  toRender.forEach(epg => {
    const li = document.createElement('li');
    li.className = 'list-group-item list-group-item-action';
    li.style.cursor = 'pointer';
    const safeName = escapeHtml(epg.name);
    const safeId = escapeHtml(epg.id);
    const safeSource = epg.source_type ? `<span class="badge bg-secondary ms-2">${escapeHtml(epg.source_type)}</span>` : '';

    li.innerHTML = `
      <div class="d-flex justify-content-between align-items-center">
        <div>
          <strong>${safeName}</strong> ${safeSource} <br>
          <small class="text-muted">${safeId}</small>
        </div>
        ${epg.logo ? `<img loading="lazy" src="${escapeHtml(getProxiedUrl(epg.logo))}" alt="${safeName}" height="30" data-on-error="hide">` : ''}
      </div>
    `;

    makeAccessible(li, () => selectEpgMapping(epg.id));
    list.appendChild(li);
  });
}

async function selectEpgMapping(epgId) {
  if (!currentMappingChannelId) return;

  try {
    await fetchJSON('/api/mapping/manual', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        provider_channel_id: currentMappingChannelId,
        epg_channel_id: epgId
      })
    });

    bootstrap.Modal.getInstance(document.getElementById('epg-select-modal')).hide();
    loadEpgMappingChannels();

  } catch (e) {
    alert(t('errorPrefix') + ' ' + e.message);
  }
}

async function handleUnmap(channelId) {
  try {
    await fetchJSON(`/api/mapping/${channelId}`, {method: 'DELETE'});
    loadEpgMappingChannels();
  } catch (e) {
    alert(t('errorPrefix') + ' ' + e.message);
  }
}

// Authentication Functions
function showLoginModal() {
  document.getElementById('change-password-success').classList.add('d-none');
  document.getElementById('login-error').classList.add('d-none');
  document.getElementById('login-otp-group').classList.add('d-none');
  const modal = document.getElementById('login-modal');
  if (modal) {
    const bsModal = bootstrap.Modal.getOrCreateInstance(modal);
    bsModal.show();
  }
}

function hideLoginModal() {
  const modal = document.getElementById('login-modal');
  if (modal) {
    const bsModal = bootstrap.Modal.getInstance(modal);
    if (bsModal) bsModal.hide();
  }
}

async function checkAuthentication() {
  const token = getToken();
  const requestGeneration = sessionGeneration;
  
  if (!token || isTokenExpired()) {
    showLoginModal();
    return false;
  }
  
  try {
    const res = await fetchJSON('/api/verify-token');
    currentUser = res.user;
    
    // Apply role-based UI
    if (currentUser.force_password_change) {
        showChangePasswordModal();
        // Do NOT show main UI
        return true;
    }

    applyPermissions();

    // Show the main UI if token is valid
    document.getElementById('main-navbar').classList.remove('d-none');
    document.getElementById('main-content').classList.remove('d-none');
    
    loadUsers();
    loadProviders();
    loadEpgSources();

    if (globalStatsInterval) clearInterval(globalStatsInterval);
    globalStatsInterval = setInterval(updateDashboardCounters, 15000);
    updateDashboardCounters();

    return true;
  } catch {
    if (requestGeneration !== sessionGeneration || getToken() !== token) return false;
    removeToken();
    showLoginModal();
    return false;
  }
}

function applyPermissions({preserveUserState = false} = {}) {
    stopMaintenancePolling();
    if (currentUser?.is_admin) void refreshMaintenanceJobs();
    window.aiUI?.syncActor();
    if (!currentUser) return;
    const isAdmin = currentUser.is_admin;
    document.getElementById('my-devices').hidden = isAdmin;
    if (!isAdmin) clearAdminSensitiveState();
    const userSection = document.getElementById('user-section');
    if (userSection) userSection.classList.toggle('d-none', !isAdmin);

    const providerSection = document.getElementById('provider-section');
    const canViewProviders = isAdmin || Number(currentUser.provider_access) === 1;
    const shouldPreserveCategoryMapping = preserveUserState && !isAdmin && epgMappingMode === 'provider';
    if (!canViewProviders) {
        clearSessionSensitiveState({preserveUserState});
        if (shouldPreserveCategoryMapping) {
            epgMappingMode = 'category';
            const epgModal = document.getElementById('epg-select-modal');
            const epgModalInstance = epgModal && bootstrap.Modal.getInstance(epgModal);
            if (epgModalInstance) epgModalInstance.hide();
            renderEpgMappingControls();
        }
    }
    if (providerSection) providerSection.classList.toggle('d-none', !canViewProviders);

    // Hide EPG "Only used" checkbox for non-admins
    const onlyUsedContainer = document.getElementById('only-used-container');
    if (onlyUsedContainer) {
        if (isAdmin) onlyUsedContainer.classList.remove('d-none');
        else onlyUsedContainer.classList.add('d-none');
    }

    const allProvidersContainer = document.getElementById('all-providers-container');
    if (allProvidersContainer) {
        if (isAdmin) allProvidersContainer.classList.remove('d-none');
        else allProvidersContainer.classList.add('d-none');
    }

    // Hide Add User form
    const userForm = document.getElementById('user-form');
    if (userForm) {
        userForm.style.display = isAdmin ? 'flex' : 'none';
    }

    // Hide Navigation Items
    const idsToHide = ['nav-statistics', 'nav-security', 'nav-import-export'];
    idsToHide.forEach(id => {
        const el = document.getElementById(id);
        if (el) el.parentElement.style.display = isAdmin ? 'block' : 'none';
    });

    // Hide Stats Bar
    const statsBar = document.getElementById('dashboard-stats-bar');
    if (statsBar) {
        statsBar.style.display = isAdmin ? 'flex' : 'none';
    }

    // Hide EPG Sources Card
    const epgCard = document.getElementById('epg-sources-card');
    if (epgCard) {
        epgCard.style.display = isAdmin ? 'block' : 'none';
    }
    void resumeEpgMappingJob();
}

async function handleLogin(event) {
  event.preventDefault();
  const requestGeneration = sessionGeneration;
  
  const username = document.getElementById('login-username').value;
  const password = document.getElementById('login-password').value;
  const otpCode = document.getElementById('login-otp').value;
  const loginBtn = document.getElementById('login-btn');
  const errorDiv = document.getElementById('login-error');
  const otpGroup = document.getElementById('login-otp-group');
  document.getElementById('change-password-success').classList.add('d-none');
  
  if (!username || !password) {
    errorDiv.textContent = t('missing_credentials');
    errorDiv.classList.remove('d-none');
    return;
  }
  
  setLoadingState(loginBtn, true, 'logging_in');
  errorDiv.classList.add('d-none');
  
  try {
    const body = { username, password };
    if (otpCode) body.otp_code = otpCode;

    const response = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    
    const data = await response.json();
    if (requestGeneration !== sessionGeneration) return;

    if (response.status === 401 && data.require_otp) {
        // Show OTP field
        otpGroup.classList.remove('d-none');
        document.getElementById('login-otp').focus();
        // Hide error if any previous
        errorDiv.classList.add('d-none');
        // Allow retry
        throw new Error('otp_required'); // Custom error to stop flow but keep UI open
    }

    if (!response.ok) {
      throw new Error(data.error || 'login_failed');
    }
    
    clearSessionSensitiveState();
    setToken(data.token);
    currentUser = data.user;
    
    hideLoginModal();

    if (currentUser.force_password_change) {
        showChangePasswordModal();
        return;
    }

    applyPermissions();
    
    // Show the main UI after successful login
    document.getElementById('main-navbar').classList.remove('d-none');
    document.getElementById('main-content').classList.remove('d-none');
    
    loadUsers();
    loadProviders();
    loadEpgSources();
    
    if (globalStatsInterval) clearInterval(globalStatsInterval);
    globalStatsInterval = setInterval(updateDashboardCounters, 15000);
    updateDashboardCounters();

    // Clear form
    document.getElementById('login-username').value = '';
    document.getElementById('login-password').value = '';
    document.getElementById('login-otp').value = '';
    otpGroup.classList.add('d-none');
    
  } catch (error) {
    if (error.message === 'otp_required') {
       // Just stop, UI is updated
    } else {
       errorDiv.textContent = t(error.message) || t('login_failed');
       errorDiv.classList.remove('d-none');
    }
  } finally {
    setLoadingState(loginBtn, false);
  }
}

async function showMyDevices() {
  const list = document.getElementById('player-devices');
  const state = document.createElement('li');
  state.className = 'list-group-item';
  state.textContent = t('loading');
  list.replaceChildren(state);
  bootstrap.Modal.getOrCreateInstance(document.getElementById('devices-modal')).show();
  if (!window.isSecureContext) {
    state.textContent = t('https_required');
    return;
  }
  const session = getToken();
  try {
    const devices = await fetchJSON('/api/player/devices');
    if (!state.isConnected) return;
    state.textContent = t('noPlayerDevices');
    state.hidden = devices.length > 0;
    for (const device of devices) {
      const row = document.createElement('li');
      row.className = 'list-group-item d-flex flex-wrap gap-2 justify-content-between align-items-center';
      const info = document.createElement('div');
      info.className = 'text-break';
      info.textContent = device.label;
      for (const [key, time] of [['lastUsed', device.last_used], ['expires', device.expires_at]]) {
        const detail = document.createElement('small');
        detail.className = 'd-block';
        detail.textContent = t(key) + ' · ' + new Date(time * 1000).toLocaleString(currentLang);
        info.append(detail);
      }
      const revoke = document.createElement('button');
      revoke.className = 'btn btn-outline-secondary revoke-device py-2';
      revoke.textContent = t('revokeDevice');
      revoke.setAttribute('aria-label', revoke.textContent + ' ' + device.label);
      revoke.onclick = async () => {
        if (getToken() !== session || !confirm(t('confirmRevoke') + ' ' + device.label)) return;
        revoke.disabled = true;
        try {
          await fetchJSON('/api/player/revoke', {
            method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({id: device.id})
          });
          row.remove();
          state.hidden = list.children.length > 1;
        } catch {
          revoke.disabled = false;
          if (row.isConnected) showToast(t('revokeFailed'), 'danger');
        }
      };
      row.append(info, revoke);
      list.append(row);
    }
  } catch {
    state.textContent = t('loadingError');
  }
}

// === OTP Functions ===
async function showOtpModal() {
    const otpModal = document.getElementById('otp-modal');
    const modal = bootstrap.Modal.getOrCreateInstance(otpModal);
    const qr = document.getElementById('otp-qr-code');
    const request = new AbortController();
    otpModal.addEventListener('hidden.bs.modal', () => {
        request.abort();
        qr.removeAttribute('src');
        qr.classList.add('d-none');
        delete otpModal.dataset.secret;
        document.getElementById('otp-secret-text').textContent = '';
        document.getElementById('otp-verify-input').value = '';
    }, {once: true});
    document.getElementById('otp-setup-step-1').classList.add('d-none');
    document.getElementById('otp-status-active').classList.add('d-none');

    if (currentUser && currentUser.otp_enabled) {
        document.getElementById('otp-status-active').classList.remove('d-none');
        modal.show();
    } else {
        document.getElementById('otp-setup-step-1').classList.remove('d-none');
        modal.show();
        // Generate new secret
        try {
            const res = await fetchJSON('/api/auth/otp/generate', { method: 'POST', signal: request.signal });
            if (request.signal.aborted || !currentUser) return;
            qr.src = res.qrCodeUrl;
            qr.classList.remove('d-none');
            document.getElementById('otp-secret-text').textContent = `Secret: ${res.secret}`;
            otpModal.dataset.secret = res.secret;
        } catch(e) {
            if (!request.signal.aborted) alert(t('errorPrefix') + ' ' + e.message);
        }
    }
}

document.getElementById('otp-verify-form').addEventListener('submit', verifyAndEnableOtp);
async function verifyAndEnableOtp(event) {
    event.preventDefault();
    const token = document.getElementById('otp-verify-input').value;
    const secret = document.getElementById('otp-modal').dataset.secret;

    if (!token || !secret) return;

    try {
        await fetchJSON('/api/auth/otp/verify', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({ token, secret })
        });

        alert(t('2fa_enabled_success') || '2FA Enabled Successfully');
        currentUser.otp_enabled = true;

        // Hide modal
        bootstrap.Modal.getInstance(document.getElementById('otp-modal')).hide();
    } catch(e) {
        alert(t('errorPrefix') + ' ' + e.message);
    }
}

async function disableOtp() {
    if (!confirm(t('confirm_disable_2fa') || 'Disable 2FA?')) return;

    try {
        await fetchJSON('/api/auth/otp/disable', { method: 'POST' });
        currentUser.otp_enabled = false;
        // Hide modal
        bootstrap.Modal.getInstance(document.getElementById('otp-modal')).hide();
        alert(t('2fa_disabled_success') || '2FA Disabled');
    } catch(e) {
        alert(t('errorPrefix') + ' ' + e.message);
    }
}

async function handleLogout() {
  const token = getToken();
  if (token) {
    try {
      const response = await fetch('/api/ai/codex/session/end', {
        method: 'POST',
        headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
        body: '{}',
        signal: AbortSignal.timeout(10000)
      });
      if (!response.ok) {
        const error = response.status === 403 ? (await response.json()).error : null;
        if (!isAuthenticationFailure(response.status, error)) throw new Error();
      }
    } catch {
      if (getToken() === token) showToast(t('error'), 'danger');
      return;
    }
    // A response for the old session must not sign out a newer login.
    if (getToken() !== token) return;
  }
  clearSessionSensitiveState();
  currentUser = null;
  removeToken();
  selectedUser = null;
  selectedUserId = null;
  selectedCategoryId = null;
  
  const emptyState = document.getElementById('user-details-empty');
  if (emptyState) emptyState.classList.remove('d-none');

  const contentState = document.getElementById('user-details-content');
  if (contentState) contentState.classList.add('d-none');

  if (globalStatsInterval) {
      clearInterval(globalStatsInterval);
      globalStatsInterval = null;
  }

  // Hide the main UI when logging out
  document.getElementById('main-navbar').classList.add('d-none');
  document.getElementById('main-content').classList.add('d-none');
  
  showLoginModal();
}

// Change Password Functions
function showChangePasswordModal() {
  const modal = document.getElementById('change-password-modal');
  if (modal) {
    // Clear form
    document.getElementById('old-password').value = '';
    document.getElementById('new-password').value = '';
    document.getElementById('confirm-password').value = '';
    document.getElementById('change-password-error').classList.add('d-none');
    const mandatory = !!currentUser?.force_password_change;
    document.getElementById('mandatory-password-notice').classList.toggle('d-none', !mandatory);
    if (mandatory) {
      const generation = sessionGeneration;
      modal.addEventListener('hidden.bs.modal', () => {
        // A successful change already ended this session.
        if (generation !== sessionGeneration) return;
        clearSessionSensitiveState();
        currentUser = null;
        removeToken();
        showLoginModal();
      }, {once: true});
    }
    
    const bsModal = bootstrap.Modal.getOrCreateInstance(modal);
    bsModal.show();
  }
}

async function handleChangePassword(event) {
  event.preventDefault();
  const requestGeneration = sessionGeneration;
  
  const oldPassword = document.getElementById('old-password').value;
  const newPassword = document.getElementById('new-password').value;
  const confirmPassword = document.getElementById('confirm-password').value;
  const changePasswordBtn = document.getElementById('change-password-btn');
  const errorDiv = document.getElementById('change-password-error');
  errorDiv.classList.add('d-none');
  
  // Validate passwords match
  if (newPassword !== confirmPassword) {
    errorDiv.textContent = t('passwords_dont_match');
    errorDiv.classList.remove('d-none');
    return;
  }
  
  // Validate password length
  if (newPassword.length < 8) {
    errorDiv.textContent = t('password_too_short');
    errorDiv.classList.remove('d-none');
    return;
  }
  
  setLoadingState(changePasswordBtn, true, 'changing_password');
  
  try {
    const response = await fetch('/api/change-password', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${getToken()}`
      },
      body: JSON.stringify({
        oldPassword,
        newPassword,
        confirmPassword
      })
    });
    
    const data = await response.json();
    if (requestGeneration !== sessionGeneration || !currentUser) return;
    
    if (!response.ok) {
      throw new Error(data.error || 'change_password_failed');
    }
    
    // Changing the password invalidates this token, including on first login.
    clearSessionSensitiveState();
    currentUser = null;
    removeToken();
    showLoginModal();
    document.getElementById('change-password-success').classList.remove('d-none');
  } catch (error) {
    errorDiv.textContent = t(error.message) || t('change_password_failed');
    errorDiv.classList.remove('d-none');
  } finally {
    setLoadingState(changePasswordBtn, false);
  }
}

function updateChanBulkDeleteBtn() {
    const count = globalSelectedChannels.size;
    const visible = document.querySelectorAll('.user-chan-check');
    let checked = 0;
    for (const checkbox of visible) {
        checkbox.checked = globalSelectedChannels.has(Number(checkbox.value));
        if (checkbox.checked) checked++;
    }
    const all = document.getElementById('chan-select-all-toggle');
    all.checked = checked > 0 && checked === visible.length;
    all.indeterminate = checked > 0 && checked < visible.length;
    const btn = document.getElementById('chan-bulk-delete-btn');
    const shareBtn = document.getElementById('chan-bulk-share-btn');

    if (btn) {
        if (count > 0) btn.classList.remove('d-none');
        else btn.classList.add('d-none');
        btn.textContent = `${t('deleteSelected')} (${count})`;
    }

    if (shareBtn) {
        shareBtn.textContent = editingShareToken ? t('updateShare') : t('share');
    }
}

function updateCatBulkDeleteBtn() {
    const count = document.querySelectorAll('.user-cat-check:checked').length;
    const btn = document.getElementById('cat-bulk-delete-btn');
    if (btn) {
        if (count > 0) btn.classList.remove('d-none');
        else btn.classList.add('d-none');
        btn.textContent = `${t('deleteSelected')} (${count})`;
    }
}

function showToast(message, type = 'primary') {
    const container = document.getElementById('toast-container');
    if (!container) return;

    // Map types to icons
    const icons = {
        success: '<i class="bi bi-check-circle" aria-hidden="true"></i>',
        danger: '<i class="bi bi-exclamation-triangle-fill me-2" aria-hidden="true"></i>',
        warning: '<i class="bi bi-exclamation-triangle-fill me-2" aria-hidden="true"></i>',
        info: '<i class="bi bi-info-circle-fill me-2" aria-hidden="true"></i>',
        primary: '<i class="bi bi-info-circle-fill me-2" aria-hidden="true"></i>'
    };
    const icon = icons[type] || '';

    const el = document.createElement('div');
    // Amber warnings need dark text for readable contrast.
    const textClass = type === 'warning' ? 'text-dark' : 'text-white';
    el.className = `toast align-items-center ${textClass} bg-${type} border-0 shadow-lg`;
    el.setAttribute('role', 'alert');
    el.setAttribute('aria-live', 'assertive');
    el.setAttribute('aria-atomic', 'true');

    el.innerHTML = `
        <div class="d-flex">
            <div class="toast-body d-flex align-items-center gap-2">
                ${icon ? `<span class="fs-5">${icon}</span>` : ''}
                <div>${escapeHtml(message)}</div>
            </div>
            <button type="button" class="btn-close ${type === 'warning' ? '' : 'btn-close-white'} me-2 m-auto" data-bs-dismiss="toast" aria-label="${escapeHtml(t('close') || 'Close')}" title="${escapeHtml(t('close') || 'Close')}"></button>
        </div>
    `;

    container.appendChild(el);
    const toast = new bootstrap.Toast(el, { delay: 5000 });
    toast.show();

    el.addEventListener('hidden.bs.toast', () => {
        el.remove();
    });
}

// === Share Logic ===
function openShareModal() {
    // If not editing, ensure there is a selection
    if (!editingShareToken && globalSelectedChannels.size === 0) {
        alert(t('noSelection'));
        return;
    }

    const modal = bootstrap.Modal.getOrCreateInstance(document.getElementById('share-modal'));
    const editing = !!editingShareToken;
    if (!editing) document.getElementById('share-form').reset();
    document.getElementById('share-modalLabel').textContent = t(editing ? 'updateShare' : 'createShareLink');
    document.getElementById('cancel-share-edit-btn').classList.toggle('d-none', !editing);
    document.getElementById('change-share-channels-btn').classList.toggle('d-none', !editing);
    document.getElementById('share-result').classList.add('d-none');
    document.getElementById('share-channel-count').value = globalSelectedChannels.size;
    const submit = document.getElementById('create-share-btn');
    submit.textContent = t(editing ? 'updateShare' : 'createLink');
    submit.classList.remove('d-none');
    modal.show();
}

document.getElementById('change-share-channels-btn').onclick = () => {
    bootstrap.Modal.getInstance(document.getElementById('share-modal')).hide();
    bootstrap.Tab.getOrCreateInstance(document.getElementById('tab-channels-btn')).show();
    document.getElementById('show-assigned').checked = true;
    const target = selectedCategoryId ? document.getElementById('assigned-channels')
        : document.querySelector('#category-list .editor-item-name') || document.getElementById('cat-filter-live');
    target.scrollIntoView({block: 'center'});
    (target.querySelector('.user-chan-check') || target).focus({preventScroll: true});
};

document.getElementById('cancel-share-edit-btn').onclick = cancelEditShare;
document.getElementById('banner-cancel-edit-btn').onclick = cancelEditShare;
document.getElementById('share-form').addEventListener('submit', createShare);

async function createShare(event) {
    event.preventDefault();
    const selected = Array.from(globalSelectedChannels);
    const user = selectedUser;
    const token = editingShareToken;
    const name = document.getElementById('share-name').value.trim();
    const start = document.getElementById('share-start-time').value;
    const end = document.getElementById('share-end-time').value;
    const btn = document.getElementById('create-share-btn');

    if (btn.disabled || btn.classList.contains('d-none')) return;
    if (!selected.length) return alert(t('noSelection'));
    if (!name) {
        alert(t('shareNameRequired') || 'Name is required');
        return;
    }

    setLoadingState(btn, true, editingShareToken ? 'saving' : 'creating');

    try {
        // Fix timezone: Send ISO string (UTC) to backend
        let startTime = start ? new Date(start).toISOString() : null;
        let endTime = end ? new Date(end).toISOString() : null;

        const body = {
            channels: selected,
            name: name,
            start_time: startTime,
            end_time: endTime
        };
        if (selectedUserId) body.user_id = selectedUserId;

        let res;
        if (editingShareToken) {
             res = await fetchJSON(`/api/shares/${editingShareToken}`, {
                method: 'PUT',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify(body)
            });

            if (user !== selectedUser || token !== editingShareToken) return;
            const stillOpen = document.getElementById('share-modal').classList.contains('show');
            cancelEditShare();
            if (stillOpen) showSharesList();

        } else {
             res = await fetchJSON('/api/shares', {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify(body)
            });

            if (user !== selectedUser || token !== editingShareToken) return;
            document.getElementById('share-link-output').value = res.short_link || res.link;
            document.getElementById('share-result').classList.remove('d-none');
            btn.classList.add('d-none');

            globalSelectedChannels.clear();
            updateChanBulkDeleteBtn();
            document.querySelector('#share-result button').focus();
        }

    } catch(e) {
        alert(t('errorPrefix') + ' ' + e.message);
    } finally {
        setLoadingState(btn, false);
    }
}

async function showSharesList() {
    const modal = bootstrap.Modal.getOrCreateInstance(document.getElementById('shares-list-modal'));
    modal.show();
    loadSharesList();
}

async function loadSharesList() {
    const requestGeneration = sessionGeneration;
    const userId = selectedUserId;
    const tbody = document.getElementById('shares-list-tbody');
    tbody.innerHTML = `<tr><td colspan="5" class="text-center text-muted">${t('loading')}</td></tr>`;

    try {
        let url = '/api/shares';
        if (selectedUserId) url += `?user_id=${selectedUserId}`;

        const shares = await fetchJSON(url);
        if (requestGeneration !== sessionGeneration || userId !== selectedUserId || !currentUser) return;
        tbody.innerHTML = '';

        if (shares.length === 0) {
            tbody.innerHTML = `<tr><td colspan="5" class="text-center text-muted">${t('noShares')}</td></tr>`;
            return;
        }

        shares.forEach(s => {
            const tr = document.createElement('tr');
            const startStr = s.start_time ? new Date(s.start_time * 1000).toLocaleString() : t('epgNow');
            const endStr = s.end_time ? new Date(s.end_time * 1000).toLocaleString() : t('never');

            tr.innerHTML = `
                <td data-label="${escapeHtml(t('name'))}">${escapeHtml(s.name || '-')}</td>
                <td data-label="${escapeHtml(t('channels'))}">${escapeHtml(String(s.channel_count))}</td>
                <td data-label="${escapeHtml(t('validity'))}">${escapeHtml(startStr)} → ${escapeHtml(endStr)}</td>
                <td>
                    <div class="input-group input-group-sm">
                       <input class="form-control" aria-label="${t('link')}" value="${escapeHtml(s.short_link || s.link)}" readonly>
                       <button class="btn btn-outline-secondary" data-copy-text="${escapeHtml(s.short_link || s.link)}" title="${t('copyToClipboardAction')}" aria-label="${t('copyToClipboardAction')}"><i class="bi bi-clipboard" aria-hidden="true"></i></button>
                    </div>
                </td>
                <td>
                    <button class="btn btn-sm btn-outline-secondary me-1" data-action="action-edit-share" data-share='${escapeHtml(JSON.stringify(s))}' title="${t('updateShare')}" aria-label="${t('updateShare')}"><i class="bi bi-pencil" aria-hidden="true"></i></button>
                    <button class="btn btn-sm btn-outline-danger" data-action="action-delete-share" data-token="${escapeHtml(s.token)}" title="${t('deleteAction')}" aria-label="${t('deleteAction')}"><i class="bi bi-trash" aria-hidden="true"></i></button>
                </td>
            `;
            tbody.appendChild(tr);
        });

    } catch(e) {
        if (requestGeneration !== sessionGeneration || userId !== selectedUserId) return;
        tbody.innerHTML = `<tr><td colspan="5" class="text-center text-danger">${escapeHtml(e.message)}</td></tr>`;
    }
}

window.editShare = function(s) {
    editingShareToken = s.token;
    globalSelectedChannels.clear();
    try {
        const channels = JSON.parse(s.channels || '[]');
        channels.forEach(id => globalSelectedChannels.add(Number(id)));
    } catch(e) {}

    // Fill form
    document.getElementById('share-name').value = s.name || '';

    // Date inputs expect "YYYY-MM-DDTHH:mm"
    if (s.start_time) {
        const d = new Date(s.start_time * 1000);
        d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
        document.getElementById('share-start-time').value = d.toISOString().slice(0, 16);
    } else {
        document.getElementById('share-start-time').value = '';
    }

    if (s.end_time) {
        const d = new Date(s.end_time * 1000);
        d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
        document.getElementById('share-end-time').value = d.toISOString().slice(0, 16);
    } else {
        document.getElementById('share-end-time').value = '';
    }

    // Hide list modal
    const listModal = bootstrap.Modal.getInstance(document.getElementById('shares-list-modal'));
    if (listModal) listModal.hide();

    // Show Banner
    const banner = document.getElementById('editing-share-banner');
    if (banner) {
        banner.classList.remove('d-none');
        const nameSpan = document.getElementById('editing-share-name-display');
        if (nameSpan) nameSpan.textContent = s.name || 'Untitled';
    }

    updateChanBulkDeleteBtn();
    openShareModal();
};

function resetShareSelection() {
    editingShareToken = null;
    globalSelectedChannels.clear();
    document.getElementById('editing-share-banner').classList.add('d-none');
    document.getElementById('editing-share-name-display').textContent = '';
    document.getElementById('share-form').reset();
    document.getElementById('shares-list-tbody').replaceChildren();
    updateChanBulkDeleteBtn();
}

function cancelEditShare() {
    bootstrap.Modal.getInstance(document.getElementById('share-modal'))?.hide();
    resetShareSelection();
}

window.deleteShare = async function(token) {
    if (!confirm(t('confirmDeleteShare'))) return;
    try {
        const user = selectedUser;
        await fetchJSON(`/api/shares/${token}`, {method: 'DELETE'});
        if (user !== selectedUser) return;
        if (token === editingShareToken) resetShareSelection();
        document.getElementById('shares-list-modal').focus({preventScroll: true});
        loadSharesList();
    } catch(e) {
        alert(e.message);
    }
};

async function loadUserBackups() {
    const requestGeneration = sessionGeneration;
    if (!selectedUserId) return;
    const tbody = document.getElementById('backups-tbody');
    if (!tbody) return;
    const userId = selectedUserId;
    tbody.replaceChildren();

    try {
        const backups = await fetchJSON(`/api/users/${userId}/backups`);
        if (requestGeneration !== sessionGeneration || userId !== selectedUserId || !currentUser) return;
        tbody.innerHTML = '';

        if (backups.length === 0) {
            tbody.innerHTML = `<tr><td colspan="5" class="text-center text-muted" data-i18n="noBackupsFound">${t('noBackupsFound')}</td></tr>`;
        } else {
            backups.forEach(backup => {
                const tr = document.createElement('tr');
                const dateStr = new Date(backup.timestamp).toLocaleString();

                tr.innerHTML = `
                    <td data-label="${escapeHtml(t('name'))}">${escapeHtml(backup.name)}</td>
                    <td data-label="${escapeHtml(t('date'))}">${dateStr}</td>
                    <td data-label="${escapeHtml(t('categories'))}">${backup.category_count}</td>
                    <td data-label="${escapeHtml(t('channels'))}">${backup.channel_count}</td>
                    <td class="text-end">
                        <button class="btn btn-sm btn-outline-success ms-1 btn-restore-backup" data-id="${backup.id}" data-name="${escapeHtml(backup.name)}" data-i18n-title="restore"><i class="bi bi-arrow-counterclockwise" aria-hidden="true"></i> ${t('restore')}</button>
                        <button class="btn btn-sm btn-outline-danger ms-1 btn-delete-backup" data-id="${backup.id}" data-name="${escapeHtml(backup.name)}" data-i18n-title="delete"><i class="bi bi-trash" aria-hidden="true"></i> ${t('delete')}</button>
                    </td>
                `;
                tbody.appendChild(tr);
            });
        }

        const btnCreate = document.getElementById('btn-create-backup');
        const alertLimit = document.getElementById('backup-limit-info');
        if (btnCreate) {
            if (backups.length >= 5) {
                btnCreate.disabled = true;
                if (alertLimit) alertLimit.classList.remove('d-none');
            } else {
                btnCreate.disabled = false;
                if (alertLimit) alertLimit.classList.add('d-none');
            }
        }

        translatePage();

        document.querySelectorAll('.btn-restore-backup').forEach(btn => {
            btn.onclick = () => restoreUserBackup(btn.dataset.id, btn.dataset.name);
        });

        document.querySelectorAll('.btn-delete-backup').forEach(btn => {
            btn.onclick = () => deleteUserBackup(btn.dataset.id, btn.dataset.name);
        });

    } catch (e) {
        if (requestGeneration !== sessionGeneration || userId !== selectedUserId) return;
        tbody.innerHTML = `<tr><td colspan="5" class="text-center text-danger">${t('errorPrefix')} ${escapeHtml(e.message)}</td></tr>`;
        showToast(t('errorPrefix') + ' ' + e.message, 'danger');
    }
}

async function createUserBackup() {
    if (!selectedUserId) return;

    const name = prompt(t('enterBackupName') || "Enter a name for the backup:");
    if (!name || !name.trim()) return;

    const btn = document.getElementById('btn-create-backup');
    try {
        setLoadingState(btn, true, t('loading'));
        await fetchJSON(`/api/users/${selectedUserId}/backups`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({ name: name.trim() })
        });
        showToast(t('backupCreated') || "Backup created successfully.", 'success');
        loadUserBackups();
    } catch (e) {
        showToast(t('errorPrefix') + ' ' + e.message, 'danger');
    } finally {
        setLoadingState(btn, false, t('createBackup'));
    }
}

async function restoreUserBackup(backupId, backupName) {
    if (!selectedUserId) return;

    if (!confirm((t('confirmRestoreBackup') || "Are you sure you want to restore backup '{name}'? This will overwrite your current categories and channels.").replace('{name}', backupName))) return;

    try {
        await fetchJSON(`/api/users/${selectedUserId}/backups/${backupId}/restore`, { method: 'POST' });
        showToast(t('backupRestored') || "Backup restored successfully.", 'success');
        loadUserCategories();
        globalSelectedChannels.clear();
        updateSelectedCount();
    } catch (e) {
        showToast(t('errorPrefix') + ' ' + e.message, 'danger');
    }
}

async function deleteUserBackup(backupId, backupName) {
    if (!selectedUserId) return;

    if (!confirm((t('confirmDeleteBackup') || "Are you sure you want to delete backup '{name}'?").replace('{name}', backupName))) return;

    try {
        await fetchJSON(`/api/users/${selectedUserId}/backups/${backupId}`, { method: 'DELETE' });
        showToast(t('backupDeleted') || "Backup deleted successfully.", 'success');
        loadUserBackups();
    } catch (e) {
        showToast(t('errorPrefix') + ' ' + e.message, 'danger');
    }
}
