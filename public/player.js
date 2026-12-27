(function() {
  'use strict';

  // ─── Credentials ───
  const urlParams = new URLSearchParams(window.location.search);
  const username = urlParams.get('username');
  const password = urlParams.get('password');
  const token = urlParams.get('token') || (username && password ? null : 'device');

  // ─── State ───
  let currentType = 'live';
  let allChannels = [];
  const loadedCatalogTypes = new Set();
  const catalogRequests = new Map();
  let catalogViewGeneration = 0;
  let seriesDetailGeneration = 0;
  let epgStarted = false;
  let catalogLimit = 0;
  let catalogFilter = '';
  let currentChannels = [];
  // Keep the displayed window and the window used for live titles.
  let epgSchedule = null;
  let liveSchedule = null;
  const timelineRows = [];
  let pendingEpg = null;
  let activeStream = null;
  let playbackGeneration = 0;
  let castSession = null;
  let hls = null;
  let flvPlayer = null;
  let dashPlayer = null;
  let conversion = null;
  let pendingStop = null;
  let isRetrying = false;
  let autoRetryBlocked = false;
  let retryCount = 0;
  let serverTrackControlsActive = false;
  const MAX_RETRIES = 3;
  const MANUAL_TRANSCODE_KEY = 'transcode_enabled';
  const AUTO_TRANSCODE_KEY = 'player_auto_transcode_streams';
  const programTimeFormatter = new Intl.DateTimeFormat([], { hour: '2-digit', minute: '2-digit' });

  const video = document.getElementById('video');

  // ─── Timeline Config ───
  const PIXELS_PER_MINUTE = 4;
  const ROW_HEIGHT = 48;
  const TIMELINE_HOURS = 36;
  const CATCHUP_PAST_HOURS = 12;
  let timelineStart = getNowTimelineStart();

  function getNowTimelineStart() {
    var start = Math.floor(Date.now() / 1000) - CATCHUP_PAST_HOURS * 3600;
    return start - (start % 1800);
  }

  // ─── Utility: Accessibility Helper ───
  function makeAccessible(element, clickHandler) {
    element.tabIndex = 0;
    element.role = 'button';
    element.onclick = clickHandler;
    element.onkeydown = function(e) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        clickHandler(e);
      }
    };
  }

  // ─── DOM Elements ───
  const catSelect = document.getElementById('category-select');
  const searchInput = document.getElementById('search-input');
  const searchInputClear = document.getElementById('search-input-clear');
  const sidebarEl = document.getElementById('channel-sidebar');
  const guideToggle = document.getElementById('guide-toggle');
  const epgGridEl = document.getElementById('epg-grid');
  const epgRowsEl = document.getElementById('epg-rows');
  const timeHeaderEl = document.getElementById('time-header');
  const loadingEl = document.getElementById('loading-overlay');
  const currentTimeIndicator = document.getElementById('current-time-indicator');
  const timelineView = document.getElementById('timeline-view');
  const listView = document.getElementById('list-view');
  const nowPlayingChannel = document.getElementById('now-playing-channel');
  const nowPlayingProgram = document.getElementById('now-playing-program');
  const playerStatus = document.getElementById('player-status');
  const compatibilityMode = document.getElementById('compatibility-mode');
  const compatibilityProfile = document.getElementById('compatibility-profile');
  const compatibilityInfo = document.getElementById('compatibility-info');
  const playButton = document.getElementById('playback-play');
  const stopButton = document.getElementById('playback-stop');
  const retryButton = document.getElementById('playback-retry');
  const audioTrackSelect = document.getElementById('audio-track-select');
  const subtitleTrackSelect = document.getElementById('subtitle-track-select');
  const mpdInfoPanel = document.getElementById('mpd-info-panel');
  const mpdInfoToggle = document.getElementById('mpd-info-toggle');
  const mpdInfoContent = document.getElementById('mpd-info-content');
  const tooltip = document.getElementById('program-tooltip');
  let mpdInfoToken = 0;
  let serverSubtitleTrackEl = null;

  // ─── Platform Detection ───
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isSafari = /^((?!chrome|android).)*safari/i.test(navigator.userAgent);
  const isFirefox = /Firefox\/|FxiOS\//.test(navigator.userAgent);
  const isMobile = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
  const hasNativeHLS = video.canPlayType('application/vnd.apple.mpegurl') !== '';
  const hasMSE = typeof MediaSource !== 'undefined';

  console.log('Platform: iOS=' + isIOS + ', Safari=' + isSafari + ', Mobile=' + isMobile + ', NativeHLS=' + hasNativeHLS + ', MSE=' + hasMSE);

  // ─── i18n ───
  function translatePage() {
    document.querySelectorAll('[data-i18n]').forEach(function(el) {
      el.textContent = t(el.getAttribute('data-i18n'));
    });
    document.querySelectorAll('[data-i18n-placeholder]').forEach(function(el) {
      el.placeholder = t(el.getAttribute('data-i18n-placeholder'));
    });
    document.querySelectorAll('[data-i18n-label]').forEach(function(el) {
      el.setAttribute('aria-label', t(el.getAttribute('data-i18n-label')));
    });
    document.querySelectorAll('[data-i18n-title]').forEach(function(el) {
      el.title = t(el.getAttribute('data-i18n-title'));
    });
    document.title = t('playerTitle');
  }
  translatePage();
  document.documentElement.lang = currentLang;

  // ─── Auth Helper ───
  function getAuthParams() {
    if (token) return 'token=' + encodeURIComponent(token);
    return 'username=' + encodeURIComponent(username) + '&password=' + encodeURIComponent(password);
  }

// ─── Utility: XSS Protection ───
function escapeHtml(unsafe) {
  if (typeof unsafe !== "string") return "";
  return unsafe
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

  function getProxiedUrl(url) {
    if (typeof url !== 'string' || !url.trim()) return '';
    url = url.trim();
    if (/^data:image\/(?:png|gif|jpe?g|webp|avif|bmp|x-icon);base64,[a-z0-9+/=\s]+$/i.test(url)) return url;
    try {
      const parsed = new URL(url, window.location.href);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
      if (parsed.origin === window.location.origin) return url;
      if (!token && !(username && password)) return '';
      return '/api/proxy/image?url=' + encodeURIComponent(parsed.href) + '&' + getAuthParams();
    } catch { return ''; }
  }

  // ─── Cast Integration ───
  window['__onGCastApiAvailable'] = function(isAvailable) {
    if (isAvailable && token !== 'device') {
      cast.framework.CastContext.getInstance().setOptions({
        receiverApplicationId: chrome.cast.media.DEFAULT_MEDIA_RECEIVER_APP_ID,
        autoJoinPolicy: chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED
      });

      cast.framework.CastContext.getInstance().addEventListener(
        cast.framework.CastContextEventType.SESSION_STATE_CHANGED,
        function(event) {
          switch (event.sessionState) {
            case cast.framework.SessionState.SESSION_STARTED:
            case cast.framework.SessionState.SESSION_RESUMED:
              castSession = event.session;
              if (activeStream) loadRemoteMedia(activeStream);
              break;
            case cast.framework.SessionState.SESSION_ENDED:
              castSession = null;
              if (activeStream) playStream(activeStream); // Resume local
              break;
          }
        }
      );
    }
  };

  function loadRemoteMedia(stream) {
    if (!castSession) return;
    destroyAllPlayers();
    transcodeSwitch.checked = false;
    transcodeSwitch.disabled = true;
    setPlayerStatus(t('casting'), 'info');
    document.getElementById('player-container').classList.add('show-info'); // Show info bar

    var url = stream.url;
    if (token && !url.includes('token=')) {
      url += (url.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(token);
    }
    var fullUrl = new URL(url, window.location.href).href;

    var contentType = 'application/x-mpegurl';
    if (isMpdStream(stream, fullUrl)) contentType = 'application/dash+xml';
    else if (getMediaExtension(fullUrl) === 'mp4') contentType = 'video/mp4';

    var mediaInfo = new chrome.cast.media.MediaInfo(fullUrl, contentType);
    mediaInfo.metadata = new chrome.cast.media.GenericMediaMetadata();
    mediaInfo.metadata.title = stream.name;
    if (nowPlayingProgram && nowPlayingProgram.textContent) {
      mediaInfo.metadata.subtitle = nowPlayingProgram.textContent;
    }
    if (stream.logo) {
      mediaInfo.metadata.images = [{url: new URL(stream.logo, window.location.href).href}];
    }

    var request = new chrome.cast.media.LoadRequest(mediaInfo);
    request.autoplay = true;

    castSession.loadMedia(request).then(
      function() { console.log('Cast load success'); },
      function(e) { console.error('Cast load error', e); }
    );
  }

  // ─── Clock ───
  function updateClock() {
    document.getElementById('clock').textContent = new Date().toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }
  updateClock();
  setInterval(function() {
    updateClock();
    if (currentType === 'live') {
      var now = Math.floor(Date.now() / 1000);
      updateCurrentTimeLine();
      refreshTimelinePrograms(now);
      updateNowPlayingInfo(now);
    }
  }, 30000);

  // ─── Toast Notification ───
  function showToast(message, type, duration) {
    type = type || 'info';
    duration = duration || 4000;
    var existing = document.querySelector('.player-toast');
    if (existing) existing.remove();
    var toast = document.createElement('div');
    toast.className = 'player-toast alert alert-' + type + ' mb-0';
    toast.textContent = message;
    document.getElementById('player-container').appendChild(toast);
    setTimeout(function() { toast.remove(); }, duration);
  }

  // ─── Status Badge ───
  function setPlayerStatus(text, color) {
    if (!text) { playerStatus.innerHTML = ''; return; }
    playerStatus.innerHTML = '<span class="badge bg-' + color + '">' + text + '</span>';
  }

  function clearMpdInfoContent() {
    if (!mpdInfoContent) return;
    while (mpdInfoContent.firstChild) mpdInfoContent.removeChild(mpdInfoContent.firstChild);
  }

  function setMpdInfoExpanded(expanded) {
    if (!mpdInfoToggle || !mpdInfoContent) return;
    mpdInfoToggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    mpdInfoContent.classList.toggle('d-none', !expanded);
  }

  function showMpdInfoLoading() {
    mpdInfoToken += 1;
    if (!mpdInfoPanel || !mpdInfoContent) return mpdInfoToken;
    mpdInfoPanel.classList.remove('d-none');
    setMpdInfoExpanded(true);
    clearMpdInfoContent();
    var status = document.createElement('div');
    status.className = 'mpd-info-status';
    status.textContent = t('mpdInfoLoading');
    mpdInfoContent.appendChild(status);
    return mpdInfoToken;
  }

  function showMpdInfoStatus(key) {
    if (!mpdInfoPanel || !mpdInfoContent) return;
    mpdInfoPanel.classList.remove('d-none');
    clearMpdInfoContent();
    var status = document.createElement('div');
    status.className = 'mpd-info-status';
    status.textContent = t(key);
    mpdInfoContent.appendChild(status);
  }

  function hideMpdInfo() {
    mpdInfoToken += 1;
    if (!mpdInfoPanel) return;
    mpdInfoPanel.classList.add('d-none');
    clearMpdInfoContent();
  }

  function appendMpdMetric(parent, labelKey, value) {
    if (!value && value !== 0) return;
    var label = document.createElement('div');
    label.className = 'mpd-info-label';
    label.textContent = t(labelKey);

    var val = document.createElement('div');
    val.className = 'mpd-info-value';
    val.textContent = String(value);

    parent.appendChild(label);
    parent.appendChild(val);
  }

  function appendMpdTrackSection(parent, titleKey, tracks, fields) {
    if (!tracks || tracks.length === 0) return;
    var section = document.createElement('div');
    section.className = 'mpd-info-section';

    var title = document.createElement('div');
    title.className = 'mpd-info-section-title';
    title.textContent = t(titleKey);
    section.appendChild(title);

    tracks.forEach(function(track) {
      var parts = fields.map(function(field) {
        return track[field] || '';
      }).filter(Boolean);
      if (parts.length === 0) return;
      var line = document.createElement('div');
      line.className = 'mpd-info-track';
      line.textContent = parts.join(' | ');
      section.appendChild(line);
    });

    parent.appendChild(section);
  }

  function renderMpdInfo(info) {
    if (!mpdInfoPanel || !mpdInfoContent) return;
    mpdInfoPanel.classList.remove('d-none');
    clearMpdInfoContent();

    var title = document.createElement('div');
    title.className = 'mpd-info-title';
    title.textContent = t('mpdInfoManifest');
    mpdInfoContent.appendChild(title);

    var grid = document.createElement('div');
    grid.className = 'mpd-info-grid';
    appendMpdMetric(grid, 'mpdInfoType', info.type);
    appendMpdMetric(grid, 'mpdInfoDuration', info.duration);
    appendMpdMetric(grid, 'mpdInfoBuffer', info.minBufferTime);
    appendMpdMetric(grid, 'mpdInfoPeriods', info.periods);
    appendMpdMetric(grid, 'mpdInfoAdaptationSets', info.adaptationSets);
    appendMpdMetric(grid, 'mpdInfoRepresentations', info.representations);
    mpdInfoContent.appendChild(grid);

    appendMpdTrackSection(mpdInfoContent, 'mpdInfoVideo', info.video, ['resolution', 'codec', 'bandwidth']);
    appendMpdTrackSection(mpdInfoContent, 'mpdInfoAudio', info.audio, ['language', 'codec', 'bandwidth']);
  }

  if (mpdInfoToggle) {
    mpdInfoToggle.addEventListener('click', function() {
      if (!mpdInfoContent) return;
      setMpdInfoExpanded(mpdInfoContent.classList.contains('d-none'));
    });
  }

  function trackListToArray(list) {
    var tracks = [];
    if (!list || typeof list.length !== 'number') return tracks;
    for (var i = 0; i < list.length; i++) tracks.push(list[i]);
    return tracks;
  }

  function getTrackLanguage(track) {
    return track && (track.lang || track.language || (track.attrs && track.attrs.LANGUAGE) || '');
  }

  function getTrackLabel(track, index, fallbackKey) {
    var language = getTrackLanguage(track);
    var roles = track && track.roles && track.roles.length ? track.roles.join(', ') : '';
    var label = track && (track.label || track.name || language || roles || track.id || track.index);
    label = label || (t(fallbackKey) + ' ' + (index + 1));
    if (track && track.default) label += ' (' + t('defaultTrack') + ')';
    return String(label);
  }

  function setTrackOptions(select, tracks, selectedIndex, includeOff, labelKey) {
    if (!select) return;
    select.innerHTML = '';
    select.onchange = null;

    if (includeOff) {
      var off = document.createElement('option');
      off.value = '-1';
      off.textContent = t('subtitlesOff');
      select.appendChild(off);
    }

    tracks.forEach(function(track, index) {
      var option = document.createElement('option');
      option.value = String(index);
      option.textContent = getTrackLabel(track, index, labelKey);
      select.appendChild(option);
    });

    var visible = includeOff ? tracks.length > 0 : tracks.length > 1;
    select.classList.toggle('d-none', !visible);
    select.value = String(selectedIndex >= 0 ? selectedIndex : (includeOff ? -1 : 0));
  }

  function clearServerSubtitleTrack() {
    if (serverSubtitleTrackEl && serverSubtitleTrackEl.parentNode) {
      serverSubtitleTrackEl.parentNode.removeChild(serverSubtitleTrackEl);
    }
    serverSubtitleTrackEl = null;
  }

  function resetTrackControls() {
    serverTrackControlsActive = false;
    clearServerSubtitleTrack();
    setTrackOptions(audioTrackSelect, [], -1, false, 'audioTrack');
    setTrackOptions(subtitleTrackSelect, [], -1, true, 'subtitleTrack');
  }

  function updateHlsTrackControls() {
    if (!hls || conversion) return;
    var audioTracks = hls.audioTracks || [];
    var audioIndex = typeof hls.audioTrack === 'number' ? hls.audioTrack : 0;
    setTrackOptions(audioTrackSelect, audioTracks, audioIndex, false, 'audioTrack');
    if (audioTrackSelect && audioTracks.length > 1) {
      audioTrackSelect.onchange = function() {
        hls.audioTrack = Number(audioTrackSelect.value);
      };
    }

    var subtitleTracks = hls.subtitleTracks || [];
    var subtitleIndex = typeof hls.subtitleTrack === 'number' ? hls.subtitleTrack : -1;
    setTrackOptions(subtitleTrackSelect, subtitleTracks, subtitleIndex, true, 'subtitleTrack');
    if (subtitleTrackSelect && subtitleTracks.length > 0) {
      subtitleTrackSelect.onchange = function() {
        var selected = Number(subtitleTrackSelect.value);
        hls.subtitleDisplay = selected >= 0;
        hls.subtitleTrack = selected;
      };
    }
  }

  function findDashTrackIndex(tracks, currentTrack) {
    if (!currentTrack) return tracks.length ? 0 : -1;
    var match = tracks.indexOf(currentTrack);
    if (match >= 0) return match;
    for (var key of ['id', 'index', 'lang']) {
      if (currentTrack[key] == null || currentTrack[key] === '') continue;
      match = tracks.findIndex(function(track) { return track[key] === currentTrack[key]; });
      if (match >= 0) return match;
    }
    return tracks.length ? 0 : -1;
  }

  function updateDashTrackControls() {
    if (!dashPlayer || typeof dashPlayer.getTracksFor !== 'function') return;
    var audioTracks = dashPlayer.getTracksFor('audio') || [];
    var currentAudio = typeof dashPlayer.getCurrentTrackFor === 'function' ? dashPlayer.getCurrentTrackFor('audio') : null;
    setTrackOptions(audioTrackSelect, audioTracks, findDashTrackIndex(audioTracks, currentAudio), false, 'audioTrack');
    if (audioTrackSelect && audioTracks.length > 1) {
      audioTrackSelect.onchange = function() {
        var selected = audioTracks[Number(audioTrackSelect.value)];
        if (selected && dashPlayer.setCurrentTrack) dashPlayer.setCurrentTrack(selected);
      };
    }

    var textTracks = dashPlayer.getTracksFor('text') || [];
    var textIndex = typeof dashPlayer.getCurrentTextTrackIndex === 'function' ? Number(dashPlayer.getCurrentTextTrackIndex()) : -1;
    if (!Number.isFinite(textIndex)) textIndex = -1;
    setTrackOptions(subtitleTrackSelect, textTracks, textIndex, true, 'subtitleTrack');
    if (subtitleTrackSelect && textTracks.length > 0) {
      subtitleTrackSelect.onchange = function() {
        if (dashPlayer.setTextTrack) dashPlayer.setTextTrack(Number(subtitleTrackSelect.value));
      };
    }
  }

  function updateNativeTrackControls() {
    if (serverTrackControlsActive) return;
    var audioTracks = trackListToArray(video.audioTracks);
    var audioIndex = audioTracks.findIndex(function(track) { return track.enabled; });
    setTrackOptions(audioTrackSelect, audioTracks, audioIndex, false, 'audioTrack');
    if (audioTrackSelect && audioTracks.length > 1) {
      audioTrackSelect.onchange = function() {
        var selected = Number(audioTrackSelect.value);
        audioTracks.forEach(function(track, index) { track.enabled = index === selected; });
      };
    }

    var textTracks = trackListToArray(video.textTracks).filter(function(track) {
      return track.kind !== 'metadata';
    });
    var textIndex = textTracks.findIndex(function(track) { return track.mode === 'showing'; });
    setTrackOptions(subtitleTrackSelect, textTracks, textIndex, true, 'subtitleTrack');
    if (subtitleTrackSelect && textTracks.length > 0) {
      subtitleTrackSelect.onchange = function() {
        var selected = Number(subtitleTrackSelect.value);
        textTracks.forEach(function(track, index) {
          track.mode = index === selected ? 'showing' : 'disabled';
        });
      };
    }
  }

  function bindNativeTrackEvents(handler) {
    [video.audioTracks, video.textTracks].forEach(function(list) {
      if (!list) return;
      try {
        list.onaddtrack = handler;
        list.onremovetrack = handler;
        list.onchange = handler;
      } catch (e) {
        // ignore readonly track list event handlers
      }
    });
  }

  function selectedServerTrackIndex(tracks, selectedTrack) {
    var selected = Number(selectedTrack);
    if (!Number.isInteger(selected)) return -1;
    return tracks.findIndex(function(track) { return Number(track.index) === selected; });
  }

  function loadServerSubtitleTrack(url, track) {
    clearServerSubtitleTrack();
    if (!track) return;
    var subtitleUrl = withQueryParam(url, 'subtitle_track', track.index);
    subtitleUrl = withQueryParam(subtitleUrl, 'subtitle_format', 'vtt');
    var el = document.createElement('track');
    el.kind = 'subtitles';
    el.label = getTrackLabel(track, 0, 'subtitleTrack');
    el.srclang = getTrackLanguage(track) || 'und';
    el.src = subtitleUrl;
    el.default = true;
    el.onload = function() {
      if (el.track) el.track.mode = 'showing';
    };
    video.appendChild(el);
    serverSubtitleTrackEl = el;
    if (el.track) el.track.mode = 'showing';
  }

  async function loadServerTrackControls(stream, url) {
    if (!stream || (stream.type !== 'movie' && stream.type !== 'series')) return;
    if (isMpdStream(stream, url) || getMediaExtension(url) === 'm3u8') return;
    var generation = playbackGeneration;
    try {
      var res = await fetch(withQueryParam(url, 'tracks', 'true'));
      if (!res.ok || generation !== playbackGeneration) return;
      var serverTracks = await res.json();
      if (generation !== playbackGeneration) return;
      var audioTracks = serverTracks.audio || [];
      var subtitleTracks = serverTracks.subtitles || [];
      // For on-demand video, only try an automatic restart near the beginning
      // when the existing track probe found a potentially incompatible codec.
      if (!transcodeSwitch.checked && stream.selected_audio_track === undefined &&
          audioTracks.some(function(track) { return isUnsupportedAudioCodec(track.codec); })) {
        watchAudioPlayback(stream.type, true);
      }
      serverTrackControlsActive = audioTracks.length > 1 || subtitleTracks.length > 0;

      setTrackOptions(audioTrackSelect, audioTracks, selectedServerTrackIndex(audioTracks, stream.selected_audio_track), false, 'audioTrack');
      if (audioTrackSelect && audioTracks.length > 1) {
        audioTrackSelect.onchange = function() {
          var track = audioTracks[Number(audioTrackSelect.value)];
          if (!track) return;
          stream.selected_audio_track = track.index;
          playStream(stream);
        };
      }

      var subtitleIndex = selectedServerTrackIndex(subtitleTracks, stream.selected_subtitle_track);
      setTrackOptions(subtitleTrackSelect, subtitleTracks, subtitleIndex, true, 'subtitleTrack');
      if (subtitleIndex >= 0) loadServerSubtitleTrack(url, subtitleTracks[subtitleIndex]);
      if (subtitleTrackSelect && subtitleTracks.length > 0) {
        subtitleTrackSelect.onchange = function() {
          var selected = Number(subtitleTrackSelect.value);
          if (selected < 0) {
            delete stream.selected_subtitle_track;
            clearServerSubtitleTrack();
          } else if (subtitleTracks[selected]) {
            stream.selected_subtitle_track = subtitleTracks[selected].index;
            loadServerSubtitleTrack(url, subtitleTracks[selected]);
          }
        };
      }
    } catch (e) {
      console.warn('Track probe failed:', e.message);
    }
  }

  async function loadCatalog(type) {
    if (loadedCatalogTypes.has(type)) return;
    if (!catalogRequests.has(type)) {
      var url = '/api/player/channels.json?' + getAuthParams() + '&type=' + encodeURIComponent(type);
      if (type === 'series') url += '&series=summary';
      var request = fetch(url).then(async function(res) {
        if (token === 'device' && res.status === 401) window.location.replace('/player-login.html');
        if (!res.ok) throw new Error(t('channelsFetchError') + ': ' + res.status);
        if (res.headers?.get('X-Player-Compatibility') === 'off') {
          compatibilityMode.hidden = true;
          compatibilityProfile.hidden = true;
          compatibilityMode.value = 'off';
          document.querySelector('label[for="compatibility-mode"]').hidden = true;
        }
        var channels = await res.json();
        allChannels = allChannels.filter(function(ch) { return ch.type !== type; }).concat(channels);
        loadedCatalogTypes.add(type);
        if (type === 'live') {
          var maxCatchupDays = 0;
          channels.forEach(function(ch) {
            var days = ch.tv_archive ? parseInt(ch.tv_archive_duration, 10) : 0;
            if (days > maxCatchupDays) maxCatchupDays = days;
          });
          window.maxCatchupHours = Math.max(24, maxCatchupDays * 24);
        }
      }).finally(function() { catalogRequests.delete(type); });
      catalogRequests.set(type, request);
    }
    await catalogRequests.get(type);
  }

  async function showCatalog(type) {
    var generation = ++catalogViewGeneration;
    seriesDetailGeneration++;
    currentType = type;
    catSelect.value = '';
    searchInput.value = '';
    updateClearBtnVisibility();
    var pendingCatalog = !loadedCatalogTypes.has(type);
    catSelect.disabled = pendingCatalog;
    searchInput.disabled = pendingCatalog;
    if (pendingCatalog) {
      updateCategories();
      renderView();
      if (type !== 'live') listView.innerHTML = '<div class="text-center p-4" role="status">' + t('loadingChannels') + '</div>';
    }
    loadingEl.style.display = 'flex';
    loadingEl.classList.remove('d-none');
    var loadingTextSpan = loadingEl.querySelector('span');
    if (loadingTextSpan) loadingTextSpan.textContent = t('loadingChannels') || 'Loading Channels...';
    try {
      await loadCatalog(type);
      if (generation !== catalogViewGeneration || currentType !== type) return;
      updateCategories();
      renderView();
      if (type === 'live' && !epgStarted) {
        epgStarted = true;
        loadEpgSchedule().then(function(loaded) {
          epgStarted = loaded;
          if (loaded && currentType === 'live') {
            renderView();
            updateNowPlayingInfo();
          }
        });
      }
    } catch (e) {
      if (generation !== catalogViewGeneration || currentType !== type) return;
      renderView();
      console.error('Init error:', e);
      showToast(t('errorLoadingData') + ': ' + escapeHtml(e.message), 'danger', 10000);
    } finally {
      if (generation === catalogViewGeneration && currentType === type) {
        catSelect.disabled = false;
        searchInput.disabled = false;
        loadingEl.style.display = 'none';
        loadingEl.classList.add('d-none');
      }
    }
  }

  // ─── Init ───
  async function init() {
    await showCatalog(currentType);
    if (currentType === 'live') {
      requestAnimationFrame(function() {
        var now = Math.floor(Date.now() / 1000);
        var offset = ((now - timelineStart) / 60) * PIXELS_PER_MINUTE;
        epgGridEl.scrollLeft = Math.max(0, offset - (epgGridEl.clientWidth / 3));
        updateCurrentTimeLine();
      });
    }
  }

  async function fetchEpgWindow(windowStart, signal) {
    var start = windowStart - 3600;
    var end = windowStart + (TIMELINE_HOURS * 3600) + 3600;
    var res = await fetch('/api/epg/schedule?start=' + start + '&end=' + end + '&' + getAuthParams(), { signal });
    if (!res.ok) throw new Error('EPG Fetch Error: ' + res.status);
    return res.json();
  }

  async function loadEpgSchedule() {
    try {
      var initial = await fetchEpgWindow(epgSchedule ? getNowTimelineStart() : timelineStart);
      // Navigation may have finished while the initial request was pending.
      if (!liveSchedule) liveSchedule = initial;
      if (!epgSchedule) epgSchedule = initial;
      return true;
    } catch (e) {
      console.warn('EPG fetch failed:', e.message);
      return false;
    }
  }

  // ─── Categories ───
  function updateCategories() {
    var groups = new Set();
    allChannels.forEach(function(c) {
      if (c.type === currentType && c.group) groups.add(c.group);
    });
    catSelect.innerHTML = '<option value="">' + t('allCategories') + '</option>';
    Array.from(groups).forEach(function(c) {
      var opt = document.createElement('option');
      opt.value = c;
      opt.textContent = c;
      catSelect.appendChild(opt);
    });
  }

  // ─── View Switching ───
  function renderView() {
    if (currentType === 'live') {
      timelineView.style.display = 'flex';
      listView.style.display = 'none';
      renderTimeline();
    } else {
      timelineView.style.display = 'none';
      listView.style.display = 'block';
      renderList();
    }
  }

  function getCatalogRenderLimit(pageSize) {
    var filter = JSON.stringify([currentType, catSelect.value, searchInput.value.toLowerCase()]);
    if (filter !== catalogFilter) {
      catalogFilter = filter;
      catalogLimit = pageSize;
    }
    return catalogLimit;
  }

  function appendCatalogContinuation(container, shown, total, pageSize) {
    if (shown >= total) return;
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn btn-outline-light w-100';
    button.style.height = ROW_HEIGHT + 'px';
    button.textContent = t('loadMore') + ' (' + shown + '/' + total + ')';
    button.onclick = function() {
      catalogLimit += pageSize;
      renderView();
      container.children[shown]?.focus();
    };
    container.appendChild(button);
  }

  // ─── VOD/Series List Renderer ───
  function renderList() {
    seriesDetailGeneration++;
    var catId = catSelect.value;
    var search = searchInput.value.toLowerCase();

    var filtered = allChannels.filter(function(s) {
      if (s.type !== currentType) return false;
      return (!catId || s.group === catId) && (!search || s.name.toLowerCase().includes(search));
    });

    listView.innerHTML = '';
    if (filtered.length === 0) {
      listView.innerHTML = '<div class="text-muted p-3">' + t('noResults', { search: escapeHtml(search) }) + '</div>';
      return;
    }

    var frag = document.createDocumentFragment();
    var renderLimit = getCatalogRenderLimit(150);
    filtered.slice(0, renderLimit).forEach(function(s, index) {
      var a = document.createElement('a');
      a.className = 'list-group-item list-group-item-action vod-item bg-dark text-light';

      var div = document.createElement('div');
      div.className = 'd-flex align-items-center';

      if (s.logo) {
        var img = document.createElement('img');
        img.loading = 'lazy';
        img.src = getProxiedUrl(s.logo);
        img.alt = s.name || '';
        img.style.cssText = 'width:40px;height:40px;object-fit:contain;margin-right:10px;border-radius:4px;background:#1a1a24;';
        img.onerror = function() { img.style.display = 'none'; };
        div.appendChild(img);
      }

      var info = document.createElement('div');
      info.style.overflow = 'hidden';
      var name = document.createElement('div');
      name.className = 'fw-bold text-truncate';
      name.textContent = s.name;
      info.appendChild(name);
      if (s.plot) {
        var plot = document.createElement('div');
        plot.className = 'small text-light opacity-75 text-truncate';
        plot.textContent = s.plot;
        info.appendChild(plot);
      }

      var meta = document.createElement('div');
      meta.className = 'small text-light opacity-50 mt-1';
      meta.style.fontSize = '0.75rem';
      var metaParts = [];
      if (s.rating) metaParts.push(t('catalogRating') + ' ' + s.rating);
      if (s.duration) metaParts.push(t('duration') + ' ' + s.duration + ' min');
      if (s.genre) metaParts.push(s.genre);
      if (s.releaseDate) metaParts.push(s.releaseDate);
      if (metaParts.length > 0) {
          meta.textContent = metaParts.join(' • ');
          info.appendChild(meta);
      }

      if (s.cast) {
         var cast = document.createElement('div');
         cast.className = 'small text-light opacity-50 text-truncate';
         cast.style.fontSize = '0.7rem';
         cast.textContent = t('castLabel') + ': ' + s.cast;
         info.appendChild(cast);
      }

      div.appendChild(info);
      a.appendChild(div);

      makeAccessible(a, (function(stream, el) {
        return function(e) {
          e.preventDefault();
          if (currentType === 'series') {
            renderSeriesEpisodes(stream, index);
            return;
          }
          document.querySelectorAll('.vod-item').forEach(function(e) { e.classList.remove('active'); });
          el.classList.add('active');
          playStream(stream);
        };
      })(s, a));
      frag.appendChild(a);
    });
    listView.appendChild(frag);
    appendCatalogContinuation(listView, renderLimit, filtered.length, 150);
  }

  // ─── Series Episodes Renderer ───
  async function renderSeriesEpisodes(series, index) {
    var generation = ++seriesDetailGeneration;
    var scrollTop = listView.scrollTop;
    listView.innerHTML = '';
    var backBtn = document.createElement('button');
    backBtn.className = 'btn btn-outline-secondary btn-sm m-3';
    backBtn.textContent = '← ' + t('backToSeries');
    backBtn.onclick = function() {
      renderList();
      listView.scrollTop = scrollTop;
      listView.children[index]?.focus();
    };
    listView.appendChild(backBtn);
    backBtn.focus();
    var header = document.createElement('div');
    header.className = 'text-center p-4';
    header.setAttribute('role', 'status');
    header.textContent = t('loading');
    listView.appendChild(header);

    try {
      var seriesId = series.series_id || series.url.split('/').slice(-1)[0].split('.')[0];
      var url = '/player_api.php?action=get_series_info&series_id=' + encodeURIComponent(seriesId) + '&' + getAuthParams();
      var res = await fetch(url);
      if (!res.ok) throw new Error(t('seriesInfoFetchError') + ': ' + res.status);
      var data = await res.json();
      if (generation !== seriesDetailGeneration || currentType !== 'series') return;

      header.textContent = '';
      header.className = 'p-3 border-bottom border-secondary d-flex align-items-start text-light';

      var cover = getProxiedUrl(data.info?.cover || series.logo);
      if (cover) {
        var img = document.createElement('img');
        img.src = cover;
        img.alt = data.info?.name || series.name || '';
        img.style.cssText = 'width:80px;height:120px;object-fit:cover;margin-right:15px;border-radius:4px;background:#1a1a24;';
        img.onerror = function() { img.remove(); };
        header.appendChild(img);
      }

      var infoDiv = document.createElement('div');
      var title = document.createElement('h5');
      title.textContent = data.info && data.info.name ? data.info.name : series.name;
      infoDiv.appendChild(title);

      if (data.info && data.info.plot) {
        var plot = document.createElement('p');
        plot.className = 'small text-light opacity-75 mb-1';
        plot.textContent = data.info.plot;
        infoDiv.appendChild(plot);
      }

      if (data.info && data.info.cast) {
        var cast = document.createElement('div');
        cast.className = 'small text-light opacity-50';
        cast.style.fontSize = '0.75rem';
        cast.textContent = t('castLabel') + ': ' + data.info.cast;
        infoDiv.appendChild(cast);
      }
      header.appendChild(infoDiv);

      if (!data.episodes || Object.keys(data.episodes).length === 0) {
        var noEp = document.createElement('div');
        noEp.className = 'p-4 text-center text-muted';
        noEp.textContent = t('noEpisodesFound') || 'No episodes found';
        listView.appendChild(noEp);
        return;
      }

      var frag = document.createDocumentFragment();

      // Seasons loop
      for (var seasonKey in data.episodes) {
        var seasonHeader = document.createElement('div');
        seasonHeader.className = 'bg-secondary text-light p-2 fw-bold mt-2';
        seasonHeader.textContent = (t('season') || 'Season') + ' ' + seasonKey;
        frag.appendChild(seasonHeader);

        var episodes = data.episodes[seasonKey];
        episodes.forEach(function(ep) {
          var a = document.createElement('a');
          a.className = 'list-group-item list-group-item-action vod-item bg-dark text-light ps-4';

          var titleDiv = document.createElement('div');
          titleDiv.className = 'fw-bold';
          titleDiv.textContent = ep.title || ((t('episode') || 'Episode') + ' ' + ep.episode_num);
          a.appendChild(titleDiv);

          if (ep.info && ep.info.plot) {
            var plotDiv = document.createElement('div');
            plotDiv.className = 'small text-light opacity-75';
            plotDiv.textContent = ep.info.plot;
            a.appendChild(plotDiv);
          }

          makeAccessible(a, (function(episode, el) {
             return function(e) {
               e.preventDefault();
               document.querySelectorAll('.vod-item').forEach(function(e) { e.classList.remove('active'); });
               el.classList.add('active');

               // Construct stream object for player
               var epExt = episode.container_extension || 'mp4';
               var prefix = series.url ? series.url.slice(0, series.url.lastIndexOf('/') + 1)
                 : token ? '/series/token/auth/' : '/series/' + encodeURIComponent(username) + '/' + encodeURIComponent(password) + '/';
               var epUrl = prefix + encodeURIComponent(episode.id) + '.' + epExt;
               if (token) epUrl += '?token=' + encodeURIComponent(token);

               var epStream = {
                 name: ep.title || series.name + ' S' + seasonKey + 'E' + ep.episode_num,
                 url: epUrl,
                 type: 'series'
               };

               playStream(epStream);
             };
          })(ep, a));

          frag.appendChild(a);
        });
      }

      listView.appendChild(frag);

    } catch (e) {
      if (generation !== seriesDetailGeneration || currentType !== 'series') return;
      console.error('Render series error', e);
      header.className = 'alert alert-danger m-3';
      header.setAttribute('role', 'alert');
      header.textContent = t('errorLoadingData') + ': ' + e.message;
    }
  }

  // ─── EPG Timeline Renderer ───
  function canReplay(channel, program, now) {
    var days = Number(channel.tv_archive_duration);
    return Number(channel.tv_archive) === 1 && Number.isSafeInteger(days) && days > 0 &&
      Number.isSafeInteger(program.start) && Number.isSafeInteger(program.stop) &&
      program.start >= now - days * 86400 && program.start < program.stop && program.stop <= now;
  }

  function getReplayStream(channel, program, now) {
    if (!canReplay(channel, program, now)) return null;
    var url;
    try { url = new URL(channel.url, window.location.origin); } catch { return null; }
    var match = url.pathname.match(/^\/live\/(?:mpd\/)?([^/]+\/[^/]+)\/(\d+)(?:\.(?:ts|m3u8)|\/manifest\.mpd)$/i);
    if (!match) return null;
    var minutes = Math.min(1440, Math.max(1, Math.ceil((program.stop - program.start) / 60)));
    url.pathname = '/timeshift/' + match[1] + '/' + minutes + '/epoch-' + program.start + '/' + match[2] + '.m3u8';
    return Object.assign({}, channel, { url: url.href, container_extension: 'm3u8', archiveProgram: program });
  }

  // Keep the loaded page, scroll position and keyboard focus across programme changes.
  function refreshTimelinePrograms(now) {
    for (const { channel, label, bars } of timelineRows) {
      const title = getCurrentProgram(channel.epg_id, now)?.title || '';
      if (label.textContent !== title) label.textContent = title;
      for (const { bar, program } of bars) {
        let className = 'program-bar';
        if (program.stop <= now) className += canReplay(channel, program, now) ? ' catchup' : ' past';
        else if (program.start <= now) className += ' current';
        if (bar.className !== className) bar.className = className;
      }
    }
  }

  function renderTimeline() {
    var catId = catSelect.value;
    var search = searchInput.value.toLowerCase();

    currentChannels = allChannels.filter(function(s) {
      if (s.type !== 'live') return false;
      return (!catId || s.group === catId) && (!search || s.name.toLowerCase().includes(search));
    });

    timelineRows.length = 0;
    sidebarEl.innerHTML = '';
    epgRowsEl.innerHTML = '';
    timeHeaderEl.innerHTML = '';

    var headerWidth = TIMELINE_HOURS * 60 * PIXELS_PER_MINUTE;
    timeHeaderEl.style.width = headerWidth + 'px';

// Time markers (every 30 min)
    for (var i = 0; i < TIMELINE_HOURS * 2; i++) {
      var tSec = timelineStart + (i * 1800);
      var date = new Date(tSec * 1000);
      var marker = document.createElement('div');
      marker.className = 'time-marker';
      marker.style.left = (i * 30 * PIXELS_PER_MINUTE) + 'px';
      if (i % 2 === 0) {
        var timeStr = programTimeFormatter.format(date);
        if (i === 0 || (date.getHours() === 0 && date.getMinutes() === 0)) {
           var dateStr = date.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
           marker.textContent = dateStr + ', ' + timeStr;
        } else {
           marker.textContent = timeStr;
        }
      }
      timeHeaderEl.appendChild(marker);
    }

    var fragSidebar = document.createDocumentFragment();
    var fragRows = document.createDocumentFragment();
    var renderLimit = getCatalogRenderLimit(200);

    currentChannels.slice(0, renderLimit).forEach(function(ch) {
      // Sidebar channel entry
      var rowDiv = document.createElement('div');
      rowDiv.className = 'channel-row';
      if (activeStream && activeStream.epg_id === ch.epg_id && activeStream.name === ch.name) {
        rowDiv.classList.add('active');
      }

      if (ch.logo) {
        var img = document.createElement('img');
        img.loading = 'lazy';
        img.src = getProxiedUrl(ch.logo);
        img.alt = ch.name || '';
        img.onerror = function() { this.style.display = 'none'; };
        rowDiv.appendChild(img);
      }

      var nameContainer = document.createElement('div');
      nameContainer.style.cssText = 'min-width:0;flex:1;';
      var nameSpan = document.createElement('div');
      nameSpan.className = 'channel-name';
      nameSpan.textContent = ch.name;
      nameContainer.appendChild(nameSpan);

      // Show current program under channel name
      var programs = epgSchedule?.[ch.epg_id] || [];
      var epgNow = document.createElement('div');
      epgNow.className = 'channel-epg-now';
      nameContainer.appendChild(epgNow);

      if (ch.tv_archive) {
        var catchupBadge = document.createElement('span');
        catchupBadge.className = 'catchup-badge';
        catchupBadge.textContent = 'CU';
        catchupBadge.title = t('catchupSupported') || 'Catchup supported';
        nameContainer.appendChild(catchupBadge);
      }

      rowDiv.appendChild(nameContainer);

      makeAccessible(rowDiv, (function(channel, row) {
        return function() {
          document.querySelectorAll('.channel-row').forEach(function(el) { el.classList.remove('active'); });
          row.classList.add('active');
          playStream(channel);
        };
      })(ch, rowDiv));

      fragSidebar.appendChild(rowDiv);

      // EPG Row
      var epgRow = document.createElement('div');
      epgRow.className = 'epg-row';
      epgRow.style.width = headerWidth + 'px';
      const bars = [];
      timelineRows.push({ channel: ch, label: epgNow, bars });

      programs.forEach(function(prog) {
        var progStart = Math.max(prog.start, timelineStart);
        var progEnd = Math.min(prog.stop, timelineStart + TIMELINE_HOURS * 3600);
        if (progEnd <= timelineStart || progStart >= timelineStart + TIMELINE_HOURS * 3600) return;

        var startOffset = progStart - timelineStart;
        var duration = progEnd - progStart;
        var left = (startOffset / 60) * PIXELS_PER_MINUTE;
        var width = (duration / 60) * PIXELS_PER_MINUTE;

        if (width < 2) return;

        var bar = document.createElement('div');
        bars.push({ bar, program: prog });

        bar.style.left = left + 'px';
        bar.style.width = Math.max(2, width - 2) + 'px';

        var timeStr = programTimeFormatter.format(new Date(prog.start * 1000));
        var timeSpan = document.createElement('span');
        timeSpan.className = 'program-time';
        timeSpan.textContent = timeStr;

        var titleSpan = document.createElement('span');
        titleSpan.className = 'program-title';
        titleSpan.textContent = prog.title;

        bar.appendChild(timeSpan);
        bar.appendChild(titleSpan);

        // Tooltip on hover
        bar.addEventListener('mouseenter', (function(program, channel) {
          return function(e) {
            var ttTitle = tooltip.querySelector('.tt-title');
            var ttTime = tooltip.querySelector('.tt-time');
            var ttDesc = tooltip.querySelector('.tt-desc');
            var ttCatchup = tooltip.querySelector('.tt-catchup');
            ttTitle.textContent = program.title;
            var startDate = new Date(program.start * 1000);
            var stopDate = new Date(program.stop * 1000);
            var dateStr = startDate.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
            ttTime.textContent = dateStr + ', ' + programTimeFormatter.format(startDate) + ' \u2013 ' + programTimeFormatter.format(stopDate);
            ttDesc.textContent = program.desc || '';
            if (ttCatchup) {
              var nowSec = Math.floor(Date.now() / 1000);
              if (program.stop <= nowSec) {
                ttCatchup.textContent = t(canReplay(channel, program, nowSec) ? 'catchupAvailable' : 'catchupUnavailable');
                ttCatchup.style.display = 'block';
              } else {
                ttCatchup.textContent = '';
                ttCatchup.style.display = 'none';
              }
            }
            tooltip.style.display = 'block';
            tooltip.setAttribute('aria-hidden', 'false');
            positionTooltip(e);
          };
        })(prog, ch));
        bar.addEventListener('mousemove', positionTooltip);
        bar.addEventListener('mouseleave', function() {
          tooltip.style.display = 'none';
          tooltip.setAttribute('aria-hidden', 'true');
        });

        // Click to play from EPG
        makeAccessible(bar, (function(channel, program) {
          return function(e) {
            e.stopPropagation();
            var nowSec = Math.floor(Date.now() / 1000);

            var targetChannel = program.stop <= nowSec ? getReplayStream(channel, program, nowSec) : channel;
            if (!targetChannel) {
              showToast(t('catchupUnavailable'), 'warning');
              return;
            }

            document.querySelectorAll('.channel-row').forEach(function(el) { el.classList.remove('active'); });
            var sidebarRows = sidebarEl.querySelectorAll('.channel-row');
            var idx = currentChannels.indexOf(channel);
            if (idx >= 0 && sidebarRows[idx]) sidebarRows[idx].classList.add('active');
            playStream(targetChannel);
          };
        })(ch, prog));

        epgRow.appendChild(bar);
      });

      // Programmes in the prefetch buffer can leave the displayed row empty.
      if (bars.length === 0) {
        epgRow.style.cursor = 'pointer';
        makeAccessible(epgRow, (function(channel) {
          return function() {
            document.querySelectorAll('.channel-row').forEach(function(el) { el.classList.remove('active'); });
            var sidebarRows = sidebarEl.querySelectorAll('.channel-row');
            var idx = currentChannels.indexOf(channel);
            if (idx >= 0 && sidebarRows[idx]) sidebarRows[idx].classList.add('active');
            playStream(channel);
          };
        })(ch));
      }

      fragRows.appendChild(epgRow);
    });

    refreshTimelinePrograms(Math.floor(Date.now() / 1000));
    sidebarEl.appendChild(fragSidebar);
    epgRowsEl.appendChild(fragRows);
    appendCatalogContinuation(sidebarEl, renderLimit, currentChannels.length, 200);
    if (renderLimit < currentChannels.length) {
      var continuationRow = document.createElement('div');
      continuationRow.style.height = ROW_HEIGHT + 'px';
      epgRowsEl.appendChild(continuationRow);
    }

    // Sync sidebar scroll with EPG grid (two-way)
    epgGridEl.onscroll = function() {
      if (sidebarEl.scrollTop !== epgGridEl.scrollTop) sidebarEl.scrollTop = epgGridEl.scrollTop;
    };

    sidebarEl.onscroll = function() {
      if (epgGridEl.scrollTop !== sidebarEl.scrollTop) epgGridEl.scrollTop = sidebarEl.scrollTop;
    };

    updateCurrentTimeLine();
  }

  function positionTooltip(e) {
    var x = e.clientX + 12;
    var y = e.clientY + 12;
    if (x + 320 > window.innerWidth) x = e.clientX - 330;
    if (y + 150 > window.innerHeight) y = e.clientY - 160;
    tooltip.style.left = Math.max(0, x) + 'px';
    tooltip.style.top = Math.max(0, y) + 'px';
  }

  // ─── Current Time Line ───
  function updateCurrentTimeLine() {
    var now = Math.floor(Date.now() / 1000);
    var offset = now - timelineStart;
    currentTimeIndicator.hidden = offset < 0 || offset >= TIMELINE_HOURS * 3600;
    if (!currentTimeIndicator.hidden) {
      var left = (offset / 60) * PIXELS_PER_MINUTE;
      currentTimeIndicator.style.left = left + 'px';
      var contentHeight = Math.max(
        epgRowsEl.offsetHeight + timeHeaderEl.offsetHeight,
        epgGridEl.clientHeight
      );
      currentTimeIndicator.style.height = contentHeight + 'px';
    }
  }

  // ─── Now Playing Info ───
  function getCurrentProgram(epgId, now) {
    var programs = liveSchedule?.[epgId];
    if (!Array.isArray(programs)) return null;
    return programs.find(function(program) { return program.start <= now && now < program.stop; });
  }

  function updateNowPlayingInfo(now) {
    if (!activeStream) return;
    var currentProg = activeStream.archiveProgram || getCurrentProgram(activeStream.epg_id, now ?? Math.floor(Date.now() / 1000));
    if (currentProg) {
      var startDate = new Date(currentProg.start * 1000);
      var stopDate = new Date(currentProg.stop * 1000);
      var dateStr = startDate.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
      var startTime = startDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      var endTime = stopDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      nowPlayingProgram.textContent = dateStr + ', ' + startTime + ' \u2013 ' + endTime + '  ' + currentProg.title;
    } else {
      nowPlayingProgram.textContent = '';
    }
  }

  // ─── Player Logic ───
  var transcodeSwitch = document.getElementById('transcode-switch');
  var manualTranscodeEnabled = false;
  try { manualTranscodeEnabled = localStorage.getItem(MANUAL_TRANSCODE_KEY) === 'true'; } catch { /* session only */ }
  var autoTranscodeStreams = loadAutoTranscodeStreams();
  // Drop older keys that contained full playback paths, including credentials.
  saveAutoTranscodeStreams();
  transcodeSwitch.checked = manualTranscodeEnabled;

  function stopPlayback() {
    destroyAllPlayers();
    activeStream = null;
    stopButton.disabled = true;
    retryButton.hidden = true;
    nowPlayingChannel.textContent = nowPlayingProgram.textContent = '';
    document.querySelectorAll('.channel-row.active, .vod-item.active').forEach(row => row.classList.remove('active'));
    transcodeSwitch.disabled = false;
    transcodeSwitch.checked = manualTranscodeEnabled;
    hideMpdInfo();
    setPlayerStatus('');
  }

  async function playMedia(player = video) {
    const generation = playbackGeneration;
    playButton.hidden = true;
    try { await player.play(); }
    catch (error) {
      if (generation !== playbackGeneration || video.error || conversion?.playing) return;
      if (error?.name === 'NotSupportedError') {
        if (conversion) conversionError('compatibilityFailed');
      } else if (video.paused) {
        playButton.hidden = false;
      }
    }
  }

  playButton.onclick = () => playMedia();
  video.addEventListener('playing', () => { if (!video.paused) playButton.hidden = true; });
  stopButton.onclick = stopPlayback;
  retryButton.onclick = function() { if (activeStream) playStream(activeStream); };
  window.addEventListener('pagehide', function() { if (conversion || pendingStop) stopPlayback(); });

  if (token === 'device') {
    document.getElementById('cast-button').hidden = true;
    let deviceUserId;
    async function checkSession() {
      try {
        const response = await fetch('/api/player/session', { cache: 'no-store' });
        if (response.status === 401 || response.status === 403) {
          stopPlayback();
          window.location.replace('/player-login.html');
          return false;
        }
        if (!response.ok) return false;
        const {id} = await response.json();
        if (!Number.isSafeInteger(id)) return false;
        if (deviceUserId === undefined) {
          deviceUserId = id;
          init();
        } else if (deviceUserId !== id) {
          // A login in another tab replaced the cookie. Drop the entire previous catalog.
          stopPlayback();
          window.location.reload();
          return false;
        }
        return true;
      } catch { return false; }
    }
    const logout = document.getElementById('player-logout');
    logout.hidden = false;
    logout.onclick = async function() {
      stopPlayback();
      try {
        if (!await checkSession()) return showToast(t('playerLogoutFailed'), 'danger');
        const response = await fetch('/api/player/logout', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
        });
        if (response.ok || response.status === 401) return window.location.replace('/player-login.html');
      } catch { /* Keep logout available on network errors. */ }
      showToast(t('playerLogoutFailed'), 'danger');
    };
    checkSession();
    setInterval(checkSession, 15000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) checkSession(); });
    window.addEventListener('pageshow', event => { if (event.persisted) checkSession(); });
  }

  compatibilityMode.onchange = function() {
    compatibilityProfile.hidden = compatibilityMode.value === 'off';
    if (activeStream && compatibleLiveId(activeStream)) playStream(activeStream);
  };
  compatibilityProfile.onchange = function() {
    if (conversion) startConversion(activeStream);
  };

  function compatibleLiveId(stream) {
    if (castSession || stream.type !== 'live' || stream.drm || stream.archiveProgram ||
        isMpdStream(stream, stream.url) || ['mp3', 'aac'].includes(stream.container_extension)) return 0;
    const match = getMediaPath(stream.url).match(/^\/live\/[^/]+\/[^/]+\/(\d+)\.(?:ts|m3u8)$/i);
    return match ? Number(match[1]) : 0;
  }

  function autoVideo(stream) {
    return compatibilityMode.value === 'auto' && !autoRetryBlocked && !conversion && compatibleLiveId(stream);
  }

  function stopConversion(session) {
    if (!session.request) return;
    // Aborting a pending start cannot confirm its server slot was freed before the next start.
    pendingStop = session;
    session.stopping = session.request.then(({id}) => {
      if (!id) return;
      return fetch('/player/compatibility/' + id + '/stop', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', keepalive: true,
        signal: AbortSignal.timeout?.(5000)
      });
    }).catch(() => {}).finally(() => { if (pendingStop === session) pendingStop = null; });
  }

  function conversionError(key) {
    destroyAllPlayers();
    retryButton.hidden = false;
    setPlayerStatus(t('error'), 'danger');
    showToast(t(key), 'danger', 8000);
  }

  async function startConversion(stream) {
    destroyAllPlayers(true);
    retryButton.hidden = true;
    transcodeSwitch.disabled = true;
    transcodeSwitch.checked = false;
    const native = hasNativeHLS && (isIOS || isSafari || !window.Hls?.isSupported());
    if (!native && (!window.Hls?.isSupported() ||
        !MediaSource.isTypeSupported('video/mp4; codecs="avc1.4d4028,mp4a.40.2"'))) {
      return conversionError('compatibilityUnavailable');
    }

    setPlayerStatus(t('compatibilityStarting'), 'primary');
    const session = { controller: new AbortController() };
    conversion = session;
    let requestTimeout;
    try {
      if (pendingStop) await pendingStop.stopping;
      if (conversion !== session) return;
      requestTimeout = setTimeout(() => session.controller.abort(), 30000);
      session.request = fetch('/api/player/compatibility', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        signal: session.controller.signal,
        body: JSON.stringify({
          channelId: compatibleLiveId(stream), profile: compatibilityProfile.value,
          audioTrack: stream.compatibilityAudio, ...(token ? { token } : { username, password })
        })
      }).then(response => response.ok ? response.json() : {status: response.status});
      const result = await session.request;
      if (conversion !== session) return;
      if (result.status) {
        const status = result.status;
        if ([401, 403, 404].includes(status)) return conversionError('compatibilityDenied');
        if ([400, 409, 415].includes(status)) return conversionError('compatibilityUnsupported');
        if (status === 429) return conversionError('compatibilityBusy');
        return conversionError(status === 502 || status === 504 ? 'playbackNetworkError' : 'compatibilityFailed');
      }
      if (native) initNativePlayer(result.manifest, 'live', true);
      else initHlsPlayer(result.manifest, 'live', true);
      if (result.audioTracks?.length > 1) {
        serverTrackControlsActive = true;
        setTrackOptions(audioTrackSelect, result.audioTracks, stream.compatibilityAudio || 0, false, 'audioTrack');
        audioTrackSelect.onchange = function() {
          if (conversion !== session) return;
          stream.compatibilityAudio = Number(audioTrackSelect.value);
          startConversion(stream);
        };
      }
      session.timeout = setTimeout(function() {
        if (conversion === session && !session.playing) conversionError('compatibilityTimeout');
      }, 20000);
      video.ontimeupdate = function update() {
        if (conversion !== session || !video.videoWidth || video.paused || !video.played.length) return;
        if (!session.playing) {
          const range = video.played.length - 1;
          if (video.played.end(range) - video.played.start(range) < 0.1) return;
          // A loaded track and advancing audio clock alone do not prove video playback.
          if (video.requestVideoFrameCallback && !session.presented) {
            if (session.frameId == null) session.frameId = video.requestVideoFrameCallback(function() {
              session.presented = true;
              update();
            });
            return;
          }
          if (!session.presented) {
            const quality = video.getVideoPlaybackQuality?.();
            if (!(quality?.totalVideoFrames > quality?.droppedVideoFrames)) return;
          }
          clearTimeout(session.timeout);
          session.playing = true;
          setPlayerStatus('HLS · H.264 + AAC', 'success');
        }
        const edge = video.seekable.length ? video.seekable.end(video.seekable.length - 1) : NaN;
        const delay = Math.round(Math.max(0, edge - video.currentTime));
        compatibilityInfo.textContent = video.videoWidth + ' × ' + video.videoHeight +
          (Number.isFinite(delay) ? ' · ' + t('compatibilityDelay', { seconds: delay }) : '');
      };
    } catch {
      if (conversion === session) conversionError('compatibilityFailed');
    } finally {
      clearTimeout(requestTimeout);
    }
  }

  transcodeSwitch.addEventListener('change', function() {
    manualTranscodeEnabled = transcodeSwitch.checked;
    try { localStorage.setItem(MANUAL_TRANSCODE_KEY, manualTranscodeEnabled); } catch { /* session only */ }
    if (!manualTranscodeEnabled && activeStream) {
      forgetAutoTranscode(activeStream);
      delete activeStream.selected_audio_track;
    }
    if (activeStream) playStream(activeStream, !manualTranscodeEnabled);
  });

  function loadAutoTranscodeStreams() {
    try {
      var raw = localStorage.getItem(AUTO_TRANSCODE_KEY);
      if (!raw) return {};
      var parsed = JSON.parse(raw);
      return recentAudioFixes(parsed);
    } catch (e) {
      return {};
    }
  }

  function recentAudioFixes(entries) {
    var now = Date.now();
    return Object.fromEntries(Object.entries(entries || {}).filter(function(entry) {
      return /^(live|movie|series|timeshift):[0-9]+$/.test(entry[0]) &&
        Number.isFinite(entry[1]) && entry[1] <= now && now - entry[1] < 7 * 86400000;
    }).sort(function(a, b) { return b[1] - a[1]; }).slice(0, 100));
  }

  function saveAutoTranscodeStreams() {
    autoTranscodeStreams = recentAudioFixes(autoTranscodeStreams);
    try {
      localStorage.setItem(AUTO_TRANSCODE_KEY, JSON.stringify(autoTranscodeStreams));
    } catch (e) {
      // ignore storage quota/private mode failures
    }
  }

  function getStreamTranscodeKey(stream) {
    if (!stream || !stream.url) return '';
    var match = getMediaPath(stream.url).match(/^\/(live|movie|series|timeshift)\/.+\/(\d+)\.[a-z0-9]+$/i);
    return match ? match[1].toLowerCase() + ':' + match[2] : '';
  }

  function shouldTranscodeStream(stream) {
    var key = getStreamTranscodeKey(stream);
    return manualTranscodeEnabled || !!(key && autoTranscodeStreams[key]);
  }

  function withQueryParam(url, key, value) {
    if (url.indexOf('?' + key + '=') !== -1 || url.indexOf('&' + key + '=') !== -1) return url;
    return url + (url.includes('?') ? '&' : '?') + key + '=' + encodeURIComponent(value);
  }

  function buildTranscodeUrl(url) {
    var targetUrl = url;
    var extension = getMediaExtension(targetUrl);
    if (extension === 'ts' && /^\/(live|timeshift)\//.test(getMediaPath(targetUrl))) {
      targetUrl = targetUrl.replace(/\.ts($|[?#])/i, '.mp4$1');
    } else if (/^\/(live|timeshift)\//.test(getMediaPath(targetUrl)) && extension === 'm3u8') {
      targetUrl = targetUrl.replace(/\.m3u8($|[?#])/i, '.mp4$1');
    }
    return withQueryParam(withQueryParam(targetUrl, 'transcode', 'true'), 'audio_stereo', 'true');
  }

  function buildMpegtsTranscodeUrl(url) {
    var targetUrl = url;
    if (/^\/(live|timeshift)\//.test(getMediaPath(targetUrl)) && getMediaExtension(targetUrl) === 'm3u8') {
      targetUrl = targetUrl.replace(/\.m3u8($|[?#])/i, '.ts$1');
    }
    return withQueryParam(withQueryParam(targetUrl, 'transcode', 'true'), 'audio_stereo', 'true');
  }

  function shouldUseMpegtsTranscode(url, streamType) {
    return streamType === 'live' &&
      /^\/(live|timeshift)\//.test(getMediaPath(url)) &&
      isFirefox &&
      !isIOS &&
      typeof mpegts !== 'undefined' &&
      mpegts.isSupported();
  }

  function initTranscodedPlayer(url, streamType) {
    if (shouldUseMpegtsTranscode(url, streamType)) {
      var transcodedUrl = buildMpegtsTranscodeUrl(url);
      initMpegtsPlayer(transcodedUrl, streamType);
      return;
    }
    initNativePlayer(buildTranscodeUrl(url), streamType);
  }

  function rememberAutoTranscode(stream) {
    var key = getStreamTranscodeKey(stream);
    if (!key) return;
    autoTranscodeStreams[key] = Date.now();
    saveAutoTranscodeStreams();
  }

  function forgetAutoTranscode(stream) {
    var key = getStreamTranscodeKey(stream);
    if (!key || !autoTranscodeStreams[key]) return;
    delete autoTranscodeStreams[key];
    saveAutoTranscodeStreams();
  }

  function isUnsupportedAudioCodec(audioCodec) {
    if (!audioCodec) return false;
    var codecLower = String(audioCodec).toLowerCase().replace(/[_\s]+/g, '-');
    if (/^(ac-3|ec-3|dtsc|dtse|dtsh|dtsl)$/.test(codecLower) &&
        typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported('audio/mp4; codecs="' + codecLower + '"')) {
      return false;
    }
    var unsupportedAudio = [
      'ac-3',
      'ac3',
      'ec-3',
      'eac3',
      'eac-3',
      'dts',
      'dtsc',
      'dtse',
      'dtsh',
      'dtsl',
      'mp1',
      'mp2',
      'mpa',
      'mpga',
      'mpeg-1-layer-ii',
      'mpeg-layer-2',
      'mp4a.40.34'
    ];
    return unsupportedAudio.some(function(c) { return codecLower.includes(c); });
  }

  function getMediaPath(url) {
    try { return new URL(url, window.location.href).pathname; }
    catch (e) { return ''; }
  }

  function getMediaExtension(url) {
    var match = getMediaPath(url).match(/\.([a-z0-9]+)$/i);
    return match ? match[1].toLowerCase() : '';
  }

  function isMpdStream(stream, url) {
    var ext = String((stream && (stream.container_extension || stream.mime_type)) || '').trim().toLowerCase();
    return ext === 'mpd' || ext === 'dash' || ext === 'application/dash+xml' ||
      getMediaExtension(url) === 'mpd';
  }

  function getPlaybackUrl(stream) {
    var url = stream.url;
    if (token) url = withQueryParam(url, 'token', token);
    if (stream.selected_audio_track !== undefined) {
      url = withQueryParam(url, 'audio_track', stream.selected_audio_track);
      url = withQueryParam(url, 'audio_stereo', 'true');
    }
    return url;
  }

  function playStream(stream, skipAutomatic) {
    activeStream = stream;
    if (conversion || pendingStop) {
      destroyAllPlayers(true);
      if (pendingStop) {
        const generation = playbackGeneration;
        pendingStop.stopping.then(function() {
          if (generation === playbackGeneration) playStream(stream, skipAutomatic);
        });
        return;
      }
    }
    stopButton.disabled = false;
    retryButton.hidden = true;
    autoRetryBlocked = !!skipAutomatic;
    retryCount = 0;
    isRetrying = false;

    // Update now-playing
    nowPlayingChannel.textContent = stream.name;
    updateNowPlayingInfo();
    document.getElementById('player-container').classList.add('show-info');
    setTimeout(function() { document.getElementById('player-container').classList.remove('show-info'); }, 3000);
    hideMpdInfo();

    if (castSession) {
      stopButton.disabled = true;
      loadRemoteMedia(stream);
      return;
    }

    var url = getPlaybackUrl(stream);

    transcodeSwitch.disabled = isMpdStream(stream, url) || !!stream.drm;
    var wantTranscode = !transcodeSwitch.disabled && !autoRetryBlocked && shouldTranscodeStream(stream);
    transcodeSwitch.checked = wantTranscode || stream.selected_audio_track !== undefined;
    var streamType = stream.type || 'live';
    var extension = getMediaExtension(url);

    // Store DRM info
    if (stream.drm) {
      video.dataset.drm = JSON.stringify(stream.drm);
    } else {
      delete video.dataset.drm;
    }

    // ─── Playback Strategy ───
    if (compatibilityMode.value === 'force' && compatibleLiveId(stream)) {
      startConversion(stream);
      return;
    }
    if (isMpdStream(stream, url)) {
      initDashPlayer(url);
    } else if (stream.selected_audio_track !== undefined) {
      // Explicit VOD track selection already returns fragmented MP4 from FFmpeg.
      initNativePlayer(url, streamType);
    } else if (wantTranscode) {
      initTranscodedPlayer(url, streamType);
    } else if (extension === 'm3u8' || (isIOS && extension === 'ts')) {
      const playlist = extension === 'ts' ? url.replace(/\.ts($|[?#])/i, '.m3u8$1') : url;
      // Native iOS HLS can stall when a playlist refresh renews the same segment's proxy URL.
      const useHls = !isIOS || (streamType === 'live' && !stream.drm && !stream.archiveProgram);
      if (useHls && typeof Hls !== 'undefined' && Hls.isSupported()) initHlsPlayer(playlist, streamType);
      else initNativePlayer(playlist, streamType);
    } else if (extension === 'ts') {
      if (typeof mpegts !== 'undefined' && mpegts.isSupported()) {
        if (autoVideo(stream)) {
          const hevc = MediaSource.isTypeSupported('video/mp4; codecs="hvc1.1.6.L93.B0"');
          url = withQueryParam(url, 'browser_video', hevc ? 'hevc' : 'avc');
        }
        initMpegtsPlayer(url, streamType);
      } else if (hasNativeHLS) {
        var hlsUrl4 = url.replace(/\.ts($|[?#])/i, '.m3u8$1');
        initNativePlayer(hlsUrl4, streamType);
      } else {
        initNativePlayer(url, streamType);
      }
    } else {
      initNativePlayer(url, streamType);
    }
    watchAudioPlayback(streamType);
    loadServerTrackControls(stream, url);
  }

  // ─── Destroy All Players ───
  function destroyAllPlayers(replacing = false) {
    playbackGeneration++;
    playButton.hidden = true;
    if (conversion) {
      clearTimeout(conversion.timeout);
      if (conversion.frameId != null) video.cancelVideoFrameCallback?.(conversion.frameId);
      stopConversion(conversion);
      conversion = null;
      compatibilityInfo.textContent = '';
    }
    if (!replacing) pendingStop?.controller.abort();
    video.ontimeupdate = null;
    video.onerror = null;
    bindNativeTrackEvents(null);
    resetTrackControls();
    if (flvPlayer) {
      try {
        flvPlayer.pause();
        flvPlayer.unload();
        flvPlayer.detachMediaElement();
        flvPlayer.destroy();
      } catch (e) { /* ignore */ }
      flvPlayer = null;
    }
    if (hls) {
      try { hls.destroy(); } catch (e) { /* ignore */ }
      hls = null;
      // Hls.js disables AirPlay while using ManagedMediaSource.
      video.disableRemotePlayback = false;
    }
    if (dashPlayer) {
      try { dashPlayer.destroy(); } catch (e) { /* ignore */ }
      dashPlayer = null;
    }
    video.removeAttribute('src');
    video.onloadedmetadata = null;
    try { video.load(); } catch(e) { /* ignore */ }
  }

  // ─── HLS.js Player ───
  function initHlsPlayer(url, type, converted) {
    if (!converted) destroyAllPlayers();
    var generation = playbackGeneration;
    if (!converted) setPlayerStatus('HLS', 'primary');

    hls = new Hls({
      enableWorker: true,
      lowLatencyMode: false,
      maxBufferLength: type === 'live' ? 30 : 60,
      maxMaxBufferLength: type === 'live' ? 60 : 120,
      startFragPrefetch: true,
      testBandwidth: true,
      progressive: true,
      fragLoadingMaxRetry: 3,
      manifestLoadingMaxRetry: 3,
      levelLoadingMaxRetry: 3
    });

    hls.loadSource(url);
    hls.attachMedia(video);

    hls.on(Hls.Events.MANIFEST_PARSED, function() {
      if (generation !== playbackGeneration) return;
      console.log('HLS manifest parsed');
      updateHlsTrackControls();
      playMedia();
    });
    hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, updateHlsTrackControls);
    hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, updateHlsTrackControls);
    hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, updateHlsTrackControls);
    hls.on(Hls.Events.SUBTITLE_TRACK_SWITCH, updateHlsTrackControls);

    hls.on(Hls.Events.ERROR, function(event, data) {
      if (generation !== playbackGeneration) return;
      console.warn('HLS error:', data.type, data.details, data.fatal);

      if (data.fatal) {
        if (converted) {
          conversionError(data.type === Hls.ErrorTypes.NETWORK_ERROR ? 'playbackNetworkError' : 'compatibilityFailed');
          return;
        }
        // Hls.js cannot recover until the initial playlist supplies a playable level.
        if (!hls.levels.length) {
          if (activeStream.archiveProgram && data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR && data.response?.code === 404) {
            showToast(t('catchupUnavailable'), 'danger', 6000);
            setPlayerStatus(t('error'), 'danger');
          } else {
            handlePlaybackFailure(type, data.type === Hls.ErrorTypes.NETWORK_ERROR);
          }
          return;
        }
        switch (data.type) {
          case Hls.ErrorTypes.NETWORK_ERROR:
            if (retryCount < MAX_RETRIES) {
              retryCount++;
              console.log('HLS network error, retry ' + retryCount + '/' + MAX_RETRIES);
              hls.startLoad();
            } else {
              handlePlaybackFailure(type, true);
            }
            break;
          case Hls.ErrorTypes.MEDIA_ERROR:
            if (retryCount < 2) {
              retryCount++;
              console.log('HLS media error, attempting recovery');
              hls.recoverMediaError();
            } else if (autoVideo(activeStream) && video.error?.code === MediaError.MEDIA_ERR_DECODE) {
              startConversion(activeStream);
            } else if (!transcodeSwitch.checked && !isRetrying) {
              enableTranscodeAndRetry(type);
            } else {
              handlePlaybackFailure(type);
            }
            break;
          default:
            handlePlaybackFailure(type);
        }
      }
    });
  }

  // ─── mpegts.js Player ───
  function initMpegtsPlayer(url, type) {
    destroyAllPlayers();
    isRetrying = false;
    retryCount = 0;
    setPlayerStatus('MPEG-TS', 'warning');

    if (typeof mpegts === 'undefined' || !mpegts.isSupported()) {
      console.warn('mpegts.js not supported, falling back to native');
      initNativePlayer(url, type);
      return;
    }

    var isLive = (type === 'live');
    flvPlayer = mpegts.createPlayer({
      type: 'mpegts',
      url: new URL(url, window.location.href).href,
      isLive: isLive,
      cors: true
    }, {
      enableWorker: true,
      liveBufferLatencyChasing: isLive,
      liveBufferLatencyMaxLatency: 20,
      liveBufferLatencyMinRemain: 3
    });

    var generation = playbackGeneration;
    var errorHandled = false;

    if (flvPlayer.on && mpegts.Events.MEDIA_INFO) {
      flvPlayer.on(mpegts.Events.MEDIA_INFO, function(mediaInfo) {
        if (generation !== playbackGeneration || errorHandled) return;
        var audioCodec = mediaInfo && mediaInfo.audioCodec;
        if (audioCodec) {
          if (isUnsupportedAudioCodec(audioCodec)) {
            console.warn('Unsupported audio codec: ' + audioCodec);
            errorHandled = true;
            if (transcodeSwitch.checked) {
              handlePlaybackFailure(type);
            } else {
              enableTranscodeAndRetry(type);
            }
          }
        }
      });
    }

    flvPlayer.on(mpegts.Events.ERROR, function(errorType, errorDetail, info) {
      if (generation !== playbackGeneration || errorHandled) return;
      console.warn('mpegts error:', errorType, errorDetail);
      errorHandled = true;
      if (autoVideo(activeStream)) {
        if (info?.code === 415 || errorDetail === mpegts.ErrorDetails.MEDIA_CODEC_UNSUPPORTED ||
            video.error?.code === MediaError.MEDIA_ERR_DECODE) return startConversion(activeStream);
        return handlePlaybackFailure(type, errorType === mpegts.ErrorTypes.NETWORK_ERROR);
      }
      if (errorType === mpegts.ErrorTypes.MEDIA_ERROR && !transcodeSwitch.checked) {
        enableTranscodeAndRetry(type);
      } else {
        handlePlaybackFailure(type, errorType === mpegts.ErrorTypes.NETWORK_ERROR);
      }
    });

    flvPlayer.attachMediaElement(video);
    if (autoVideo(activeStream)) video.onerror = function() {
      if (generation !== playbackGeneration || errorHandled || video.error?.code !== MediaError.MEDIA_ERR_DECODE) return;
      errorHandled = true;
      startConversion(activeStream);
    };
    flvPlayer.load();
    if (generation !== playbackGeneration) return;
    playMedia(flvPlayer);
  }

  // ─── DASH Player ───
  function initDashPlayer(url) {
    destroyAllPlayers();
    setPlayerStatus('DASH', 'info');

    if (typeof dashjs === 'undefined') {
      console.error('dash.js not loaded');
      initNativePlayer(url, 'live');
      return;
    }

    dashPlayer = dashjs.MediaPlayer().create();
    var infoToken = showMpdInfoLoading();
    var manifestEvent = (dashjs.MediaPlayer && dashjs.MediaPlayer.events && dashjs.MediaPlayer.events.MANIFEST_LOADED) || 'manifestLoaded';
    if (manifestEvent && typeof dashPlayer.on === 'function') {
      dashPlayer.on(manifestEvent, function(event) {
        if (infoToken !== mpdInfoToken) return;
        try {
          var helper = window.IPTVPlayerMpdInfo;
          if (!helper || typeof helper.fromDashManifest !== 'function') {
            showMpdInfoStatus('mpdInfoUnavailable');
            return;
          }
          var manifest = event && (event.data || event.manifest || event);
          renderMpdInfo(helper.fromDashManifest(manifest));
          updateDashTrackControls();
        } catch (e) {
          console.warn('MPD info parse failed:', e.message);
          showMpdInfoStatus('mpdInfoUnavailable');
        }
      });
    } else {
      showMpdInfoStatus('mpdInfoUnavailable');
    }
    var dashEvents = (dashjs.MediaPlayer && dashjs.MediaPlayer.events) || {};
    function bindDashTrackEvent(name, fallback) {
      var eventName = dashEvents[name] || fallback;
      if (eventName && typeof dashPlayer.on === 'function') dashPlayer.on(eventName, updateDashTrackControls);
    }
    bindDashTrackEvent('STREAM_INITIALIZED', 'streamInitialized');
    bindDashTrackEvent('TEXT_TRACKS_ADDED', 'textTracksAdded');
    bindDashTrackEvent('TRACK_CHANGE_RENDERED', 'trackChangeRendered');
    dashPlayer.initialize(video, url, true);

    if (video.dataset.drm) {
      try {
        var drm = JSON.parse(video.dataset.drm);
        var protData = {};

        if (drm.license_type && drm.license_key) {
          var keySystem = drm.license_type;
          if (keySystem === 'clearkey') keySystem = 'org.w3.clearkey';
          if (keySystem === 'widevine') keySystem = 'com.widevine.alpha';
          if (keySystem === 'playready') keySystem = 'com.microsoft.playready';

          var licenseUrl = drm.license_key;
          var headers = {};

          if (licenseUrl.includes('|')) {
            var parts = licenseUrl.split('|');
            licenseUrl = parts[0];
            for (var i = 1; i < parts.length; i++) {
              var hParts = parts[i].split('=');
              if (hParts[0] && hParts[1]) headers[hParts[0]] = hParts[1];
            }
          }

          if (keySystem === 'org.w3.clearkey' && !licenseUrl.startsWith('http')) {
            var ckParts = licenseUrl.split(':');
            if (ckParts.length === 2) {
              var ck = {};
              ck[ckParts[0]] = ckParts[1];
              protData[keySystem] = { clearkeys: ck };
            }
          } else {
            protData[keySystem] = { serverURL: licenseUrl, httpRequestHeaders: headers };
          }

          dashPlayer.setProtectionData(protData);
        }
      } catch (e) {
        console.error('DRM Setup Error:', e);
      }
    }
  }

  // ─── Native Player ───
  function initNativePlayer(url, type, converted) {
    if (!converted) {
      destroyAllPlayers();
      setPlayerStatus(getMediaExtension(url) === 'm3u8' ? t('nativeHlsPlayback') : t('nativePlayback'), 'success');
    }
    const generation = playbackGeneration;

    video.src = url;
    video.onloadedmetadata = updateNativeTrackControls;
    bindNativeTrackEvents(updateNativeTrackControls);
    video.load();
    playMedia();

    video.onerror = function() {
      if (generation !== playbackGeneration) return;
      var err = video.error;
      if (!err || err.code === MediaError.MEDIA_ERR_ABORTED) return;
      console.error('Native playback error:', err.code);
      if (converted) return conversionError('compatibilityFailed');
      if (autoVideo(activeStream)) {
        if (err.code === MediaError.MEDIA_ERR_DECODE) return startConversion(activeStream);
        return handlePlaybackFailure(type, true);
      }
      if (err.code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED || err.code === MediaError.MEDIA_ERR_DECODE) {
        if (!transcodeSwitch.checked && !isRetrying) {
          enableTranscodeAndRetry(type);
        } else {
          handlePlaybackFailure(type);
        }
      } else {
        handlePlaybackFailure(type, true);
      }
    };
  }

  // ─── Auto-Transcode & Retry ───
  // Some TS demuxers discard E-AC-3 without reporting a codec or an error.
  // Count played media, not wall time, so buffering, pausing and seeking do
  // not trigger recovery. Never infer failure from silence or volume alone.
  function watchAudioPlayback(type, suspectVodAudio) {
    if (transcodeSwitch.disabled || autoRetryBlocked || manualTranscodeEnabled || activeStream.selected_audio_track !== undefined) return;
    if (type !== 'live' && !transcodeSwitch.checked && !suspectVodAudio) return;
    video.ontimeupdate = function() {
      var decoded = video.webkitAudioDecodedByteCount;
      if (decoded > 0) {
        video.ontimeupdate = null;
        if (transcodeSwitch.checked) rememberAutoTranscode(activeStream);
        return;
      }
      if (suspectVodAudio && video.currentTime > 10) {
        video.ontimeupdate = null;
        return;
      }
      var noAudio = decoded === 0 || (decoded === undefined && video.mozHasAudio === false);
      if (!noAudio || !video.videoWidth || video.muted || video.volume === 0) return;
      var seconds = 0;
      for (var i = 0; i < video.played.length; i++) seconds += video.played.end(i) - video.played.start(i);
      if (seconds < 5) return;
      video.ontimeupdate = null;
      if (transcodeSwitch.checked) handlePlaybackFailure(type);
      else enableTranscodeAndRetry(type);
    };
  }

  function enableTranscodeAndRetry(type) {
    if (isRetrying) return;
    if (autoRetryBlocked || transcodeSwitch.disabled || activeStream.selected_audio_track !== undefined) {
      handlePlaybackFailure(type);
      return;
    }
    isRetrying = true;

    if (!transcodeSwitch.checked) {
      console.log('Auto-enabling audio transcode for current stream...');
      showToast(t('unsupportedCodec'), 'info');
      transcodeSwitch.checked = true;
    }

    destroyAllPlayers();
    var generation = playbackGeneration;
    setTimeout(function() {
      if (!activeStream || generation !== playbackGeneration) return;
      var url = getPlaybackUrl(activeStream);
      initTranscodedPlayer(url, type);
      watchAudioPlayback(type);
      loadServerTrackControls(activeStream, url);
    }, 500);
  }

  // ─── Final Failure Handler ───
  function handlePlaybackFailure(type, network) {
    if (transcodeSwitch.checked && !manualTranscodeEnabled && !autoRetryBlocked && activeStream.selected_audio_track === undefined &&
        !(network && autoVideo(activeStream))) {
      forgetAutoTranscode(activeStream);
      showToast(t('audioFixFailed'), 'warning', 6000);
      playStream(activeStream, true);
      return;
    }
    video.ontimeupdate = null;
    retryButton.hidden = false;
    showToast(t(network ? 'playbackNetworkError' : 'playbackErrorCodec'), 'danger', 6000);
    setPlayerStatus(t('error'), 'danger');
  }

  // ─── EPG Navigation ───
  async function navigateEpg(offsetHours) {
    if (currentType !== 'live' || catSelect.disabled) return;
    var start = offsetHours === 0 ? getNowTimelineStart() : (pendingEpg?.start ?? timelineStart) + offsetHours * 3600;
    var maxPast = Math.floor(Date.now() / 1000) - window.maxCatchupHours * 3600;
    if (start < maxPast) {
      start = maxPast;
      showToast(t('epgMaxPastReached') || 'Maximum CatchUp history reached', 'info', 3000);
    }
    start -= start % 1800;

    pendingEpg?.controller.abort();
    var controller = new AbortController();
    pendingEpg = { start, controller };
    var catalogGeneration = catalogViewGeneration;
    loadingEl.style.display = 'flex';
    loadingEl.classList.remove('d-none');
    var loadingTextSpan = loadingEl.querySelector('span');
    if (loadingTextSpan) loadingTextSpan.textContent = t('loadingEpg') || 'Loading EPG...';

    try {
      var schedule = await fetchEpgWindow(start, controller.signal);
      if (controller.signal.aborted) return;
      timelineStart = start;
      epgSchedule = schedule;
      var now = Math.floor(Date.now() / 1000);
      if (start <= now && now < start + TIMELINE_HOURS * 3600) liveSchedule = schedule;
    } catch (e) {
      if (!controller.signal.aborted && currentType === 'live') {
        console.warn('EPG navigation fetch failed:', e.message);
        showToast(t('errorLoadingData'), 'danger');
      }
      return;
    } finally {
      if (!controller.signal.aborted) {
        pendingEpg = null;
        if (catalogGeneration === catalogViewGeneration) {
          loadingEl.style.display = 'none';
          loadingEl.classList.add('d-none');
        }
      }
    }

    if (currentType !== 'live') return;
    renderTimeline();
    updateNowPlayingInfo();
    if (offsetHours === 0) {
      var offset = ((now - timelineStart) / 60) * PIXELS_PER_MINUTE;
      epgGridEl.scrollLeft = Math.max(0, offset - (epgGridEl.clientWidth / 3));
    }
  }

  document.getElementById('epg-prev-day').addEventListener('click', function() { navigateEpg(-24); });
  document.getElementById('epg-prev').addEventListener('click', function() { navigateEpg(-6); });
  document.getElementById('epg-now').addEventListener('click', function() { navigateEpg(0); });
  document.getElementById('epg-next').addEventListener('click', function() { navigateEpg(6); });
  document.getElementById('epg-next-day').addEventListener('click', function() { navigateEpg(24); });

  // ─── Event Listeners ───

  // Tab switching
  const playerTabs = document.querySelectorAll('#player-tabs .nav-link');
  playerTabs.forEach(function(link, index) {
    link.addEventListener('keydown', function(e) {
      let next;
      switch (e.key) {
        case 'ArrowLeft': next = (index + playerTabs.length - 1) % playerTabs.length; break;
        case 'ArrowRight': next = (index + 1) % playerTabs.length; break;
        case 'Home': next = 0; break;
        case 'End': next = playerTabs.length - 1; break;
        default: return;
      }
      e.preventDefault();
      playerTabs[next].focus();
      playerTabs[next].click();
    });
    link.addEventListener('click', function(e) {
      e.preventDefault();
      playerTabs.forEach(function(l) {
        l.tabIndex = -1;
        l.classList.remove('active');
        l.setAttribute('aria-selected', 'false');
      });
      e.currentTarget.tabIndex = 0;
      e.currentTarget.classList.add('active');
      e.currentTarget.setAttribute('aria-selected', 'true');
      void showCatalog(e.currentTarget.dataset.type);
    });
  });

  // Category filter
  catSelect.addEventListener('change', function() {
    if (currentType === 'live') renderTimeline();
    else renderList();
  });

  // Search
  function updateClearBtnVisibility() {
    if (searchInputClear) {
      if (searchInput.value) {
        searchInputClear.classList.remove('d-none');
      } else {
        searchInputClear.classList.add('d-none');
      }
    }
  }

  if (searchInputClear) {
    searchInputClear.addEventListener('click', function() {
      searchInput.value = '';
      updateClearBtnVisibility();
      searchInput.focus();
      searchInput.dispatchEvent(new Event('input'));
    });
  }

  searchInput.addEventListener('keydown', function(event) {
    if (event.key === 'Enter' && !event.isComposing) searchInput.blur();
  });
  searchInput.addEventListener('input', debounce(function() {
    updateClearBtnVisibility();
    if (currentType === 'live') renderTimeline();
    else renderList();
  }, 400));

  function showGuide(open) {
    document.body.classList.toggle('guide-open', open);
    guideToggle.setAttribute('aria-expanded', String(open));
    guideToggle.textContent = t(open ? 'playerChannels' : 'playerGuide');
    if (open) {
      updateCurrentTimeLine();
      epgGridEl.scrollTop = sidebarEl.scrollTop;
      epgGridEl.scrollLeft = Math.max(0, currentTimeIndicator.offsetLeft - epgGridEl.clientWidth / 3);
    }
  }
  guideToggle.onclick = () => showGuide(!document.body.classList.contains('guide-open'));
  document.getElementById('player-tabs').addEventListener('click', function() {
    guideToggle.hidden = currentType !== 'live';
    if (guideToggle.hidden) showGuide(false);
  });

  // Debounce utility
  function debounce(func, wait) {
    var timeout;
    return function() {
      var context = this, args = arguments;
      clearTimeout(timeout);
      timeout = setTimeout(function() { func.apply(context, args); }, wait);
    };
  }

  // ─── Start ───
  if (token !== 'device') init();

})();
