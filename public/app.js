'use strict';

const POSITIONS_KEY = 'streamly.positions.v1';
const POLL_MS = 30000;

const state = {
  library: null,
  videos: new Map(),
  channels: [],
  signature: '',
  lastFetch: null,
  route: { name: 'home', key: null, channel: 'all' },
  more: { query: '', channel: 'all' },
  positions: readPositions(),
  player: createPlayerState(),
  refreshInFlight: false,
  toastTimer: null,
  searchTimer: null
};

const el = {
  homeView: document.getElementById('homeView'),
  watchView: document.getElementById('watchView'),
  moreView: document.getElementById('moreView'),
  hero: document.getElementById('hero'),
  continueSection: document.getElementById('continueSection'),
  continueList: document.getElementById('continueList'),
  channelRows: document.getElementById('channelRows'),
  backBtn: document.getElementById('backBtn'),
  watchTitle: document.getElementById('watchTitle'),
  watchMeta: document.getElementById('watchMeta'),
  resumeBar: document.getElementById('resumeBar'),
  resumeText: document.getElementById('resumeText'),
  restartBtn: document.getElementById('restartBtn'),
  watchNote: document.getElementById('watchNote'),
  upNextList: document.getElementById('upNextList'),
  upNextChannel: document.getElementById('upNextChannel'),
  watchLayout: document.getElementById('watchLayout'),
  watchUnavailable: document.getElementById('watchUnavailable'),
  unavailableText: document.getElementById('unavailableText'),
  unavailableBack: document.getElementById('unavailableBack'),
  moreGrid: document.getElementById('moreGrid'),
  moreEmpty: document.getElementById('moreEmpty'),
  searchInput: document.getElementById('searchInput'),
  channelFilters: document.getElementById('channelFilters'),
  moreUpdated: document.getElementById('moreUpdated'),
  moreRefreshBtn: document.getElementById('moreRefreshBtn'),
  refreshBtn: document.getElementById('refreshBtn'),
  serverBtn: document.getElementById('serverBtn'),
  searchBtn: document.getElementById('searchBtn'),
  toast: document.getElementById('toast'),
  modalBackdrop: document.getElementById('modalBackdrop'),
  serverModal: document.getElementById('serverModal'),
  closeModal: document.getElementById('closeModal'),
  serverContent: document.getElementById('serverContent'),
  appLoading: document.getElementById('appLoading'),
  video: document.getElementById('video'),
  playerWrap: document.getElementById('playerWrap'),
  controls: document.getElementById('controls'),
  spinner: document.getElementById('spinner'),
  spinnerText: document.getElementById('spinnerText'),
  errorBox: document.getElementById('errorBox'),
  errorTitle: document.getElementById('errorTitle'),
  errorText: document.getElementById('errorText'),
  retryBtn: document.getElementById('retryBtn'),
  errorMp4Btn: document.getElementById('errorMp4Btn'),
  playBtn: document.getElementById('playBtn'),
  playUse: document.getElementById('playUse'),
  muteBtn: document.getElementById('muteBtn'),
  muteUse: document.getElementById('muteUse'),
  skipBackBtn: document.getElementById('skipBackBtn'),
  skipFwdBtn: document.getElementById('skipFwdBtn'),
  seek: document.getElementById('seek'),
  currentTime: document.getElementById('currentTime'),
  duration: document.getElementById('duration'),
  qualitySelect: document.getElementById('qualitySelect'),
  speedSelect: document.getElementById('speedSelect'),
  mp4Btn: document.getElementById('mp4Btn'),
  upNextBtn: document.getElementById('upNextBtn'),
  fullscreenBtn: document.getElementById('fullscreenBtn'),
  fullscreenUse: document.getElementById('fullscreenUse'),
  bigPlay: document.getElementById('bigPlay')
};

const videoEl = el.video;
let upNextKey = null;

function readPositions() {
  try {
    return JSON.parse(localStorage.getItem(POSITIONS_KEY) || '{}');
  } catch {
    return {};
  }
}

function writePositions() {
  try {
    localStorage.setItem(POSITIONS_KEY, JSON.stringify(state.positions));
  } catch {
    
  }
}

function createPlayerState() {
  return {
    hls: null,
    mode: null,
    currentVideo: null,
    ready: false,
    seeking: false,
    hasPlayed: false,
    mp4Tried: false,
    retries: 0,
    idleTimer: null,
    saveTimer: null,
    levels: [],
    resumeApplied: false
  };
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[ch]));
}

function formatClock(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

function formatDate(timestamp) {
  if (!timestamp) return '';
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  const diff = Date.now() - date.getTime();
  if (diff < 60000) return 'Just now';
  if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)}h ago`;
  if (diff < 86400000 * 7) return `${Math.floor(diff / 86400000)}d ago`;
  return date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    year: date.getFullYear() === new Date().getFullYear() ? undefined : 'numeric'
  });
}

function formatRelative(date) {
  if (!date) return '';
  const diff = Date.now() - date.getTime();
  if (diff < 60000) return 'just now';
  if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
  if (diff < 86400000) return `${Math.floor(diff / 3600000)}h ago`;
  return date.toLocaleDateString();
}

function byPublishedDesc(a, b) {
  return (b.publishedAt || 0) - (a.publishedAt || 0);
}

function hashHue(name) {
  let hash = 0;
  for (const ch of String(name || 'x')) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return hash % 360;
}

function channelStyle(name) {
  const hue = hashHue(name);
  return `background:hsla(${hue},55%,60%,.16);color:hsl(${hue},80%,78%)`;
}

function channelInitials(name) {
  const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  return parts.slice(0, 2).map((part) => part[0].toUpperCase()).join('');
}

function getPosition(key) {
  const pos = state.positions[key];
  if (!pos || !Number.isFinite(pos.time) || pos.time < 5) return null;
  if (pos.duration && pos.time > pos.duration - 10) return null;
  return pos;
}

function savePosition(key, time, duration, force = false) {
  if (!Number.isFinite(time) || time < 5) return;
  if (duration && time > duration - 8) {
    clearPosition(key);
    return;
  }
  const prev = state.positions[key];
  if (!force && prev && Math.abs(prev.time - time) < 3 && Math.abs((prev.duration || 0) - (duration || 0)) < 5) return;
  state.positions[key] = {
    time: Math.floor(time),
    duration: Math.floor(duration || 0),
    updatedAt: Date.now()
  };
  writePositions();
}

function clearPosition(key) {
  if (state.positions[key]) {
    delete state.positions[key];
    writePositions();
  }
}

function saveCurrentPosition() {
  const p = state.player;
  if (!p.currentVideo || !p.currentVideo.key) return;
  savePosition(p.currentVideo.key, videoEl.currentTime, Number.isFinite(videoEl.duration) ? videoEl.duration : 0);
}

function signatureOf(library) {
  return library.videos
    .map((v) => `${v.key}:${v.resolved ? 1 : 0}:${v.hasVideo === false ? 0 : 1}:${v.publishedAt || 0}:${v.title}`)
    .join(';');
}

async function apiLibrary() {
  const res = await fetch('/api/library', { cache: 'no-store' });
  if (!res.ok) throw new Error('Library request failed');
  return res.json();
}

async function apiRefresh() {
  const res = await fetch('/api/refresh', { method: 'POST', cache: 'no-store' });
  if (!res.ok) throw new Error('Refresh failed');
  return res.json();
}

async function apiResolve(key) {
  const res = await fetch(`/api/video/${encodeURIComponent(key)}`, { cache: 'no-store' });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error('Resolve failed');
  return res.json();
}

function setLibrary(library) {
  state.library = library;
  state.videos = new Map(library.videos.map((video) => [video.key, video]));
  state.channels = library.channels || [];
  state.signature = signatureOf(library);
}

function upsertVideo(video) {
  if (!video) return;
  state.videos.set(video.key, video);
  const index = state.library ? state.library.videos.findIndex((v) => v.key === video.key) : -1;
  if (index >= 0 && state.library) state.library.videos[index] = video;
}

function showToast(message, duration = 2600) {
  el.toast.textContent = message;
  el.toast.classList.add('show');
  if (state.toastTimer) clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    el.toast.classList.remove('show');
    state.toastTimer = null;
  }, duration);
}

function showSpinner(text) {
  el.spinnerText.textContent = text || 'Loading';
  el.spinner.classList.remove('hidden');
}

function hideSpinner() {
  el.spinner.classList.add('hidden');
}

function showError(title, message, canMp4 = false) {
  el.errorTitle.textContent = title || "Can't play this video";
  el.errorText.textContent = message || '';
  el.errorMp4Btn.classList.toggle('hidden', !canMp4);
  el.spinner.classList.add('hidden');
  el.errorBox.classList.remove('hidden');
  updatePlayIcon();
}

function clearError() {
  el.errorBox.classList.add('hidden');
}

function showBigPlay() {
  el.bigPlay.classList.remove('hidden');
}

function hideBigPlay() {
  el.bigPlay.classList.add('hidden');
}

function showBigPlayIfNeeded() {
  const p = state.player;
  if (!p.currentVideo || !p.ready) return;
  if (videoEl.paused && !p.hasPlayed) showBigPlay();
  else if (videoEl.ended) showBigPlay();
  else hideBigPlay();
}

function updatePlayIcon() {
  const playing = state.player.ready && !videoEl.paused && !videoEl.ended;
  el.playUse.setAttribute('href', playing ? '#i-pause' : '#i-play');
  el.playBtn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
}

function updateMuteIcon() {
  el.muteUse.setAttribute('href', video.muted ? '#i-mute' : '#i-volume');
  el.muteBtn.setAttribute('aria-label', video.muted ? 'Unmute' : 'Mute');
}

function updateControlsState() {
  const p = state.player;
  const duration = Number.isFinite(videoEl.duration) ? videoEl.duration : 0;
  const time = videoEl.currentTime || 0;
  el.currentTime.textContent = formatClock(time);
  el.duration.textContent = duration ? formatClock(duration) : '0:00';
  if (!p.seeking && duration > 0) {
    const ratio = Math.min(1, Math.max(0, time / duration));
    el.seek.value = String(Math.round(ratio * 1000));
    el.seek.style.setProperty('--progress', `${ratio * 100}%`);
  }
  el.seek.disabled = !p.ready;
}

function showControls() {
  el.playerWrap.classList.remove('idle');
  clearIdleTimer();
}

function clearIdleTimer() {
  if (state.player.idleTimer) {
    clearTimeout(state.player.idleTimer);
    state.player.idleTimer = null;
  }
}

function startIdleTimer() {
  clearIdleTimer();
  if (!state.player.ready || videoEl.paused) return;
  if (el.controls.matches(':focus-within')) return;
  state.player.idleTimer = setTimeout(() => {
    if (!videoEl.paused && !el.controls.matches(':focus-within')) {
      el.playerWrap.classList.add('idle');
    }
  }, 2600);
}

function populateQuality(levels) {
  const select = el.qualitySelect;
  select.innerHTML = '';
  select.add(new Option('Auto', '-1'));
  const seen = new Set();
  (levels || [])
    .map((level, index) => ({ level, index }))
    .sort((a, b) => (b.level.height || 0) - (a.level.height || 0) || (b.level.bitrate || 0) - (a.level.bitrate || 0))
    .forEach(({ level, index }) => {
      const label = level.height
        ? `${level.height}p`
        : level.bitrate
          ? `${Math.round(level.bitrate / 1000)} kbps`
          : `Level ${index + 1}`;
      if (seen.has(label)) return;
      seen.add(label);
      select.add(new Option(label, String(index)));
    });
  select.disabled = (levels || []).length <= 1;
  if (select.disabled) select.value = '-1';
}

function startHls(video) {
  const p = state.player;
  p.mode = 'hls';
  p.retries = 0;
  p.mp4Tried = false;
  el.mp4Btn.classList.toggle('hidden', !video.mp4);
  el.qualitySelect.innerHTML = '';
  el.qualitySelect.disabled = true;
  el.errorBox.classList.add('hidden');
  showSpinner('Loading stream');
  el.playUse.setAttribute('href', '#i-play');

  if (!(window.Hls && Hls.isSupported())) {
    if (video.mp4) startMp4(video);
    else showError("This browser can't play HLS", 'Try a browser with HLS support or use the MP4 fallback if available.', Boolean(video.mp4));
    return;
  }

  const saved = getPosition(video.key);
  const hls = new Hls({
    maxBufferLength: 30,
    backBufferLength: 60,
    autoStartLoad: false,
    startPosition: 0,
    debug: false
  });
  p.hls = hls;
  hls.attachMedia(videoEl);

  hls.on(Hls.Events.MEDIA_ATTACHED, () => {
    if (p.hls !== hls) return;
    hls.loadSource(video.hls);
  });

  hls.on(Hls.Events.MANIFEST_PARSED, () => {
    if (p.hls !== hls) return;
    populateQuality(hls.levels);
    p.ready = true;
    p.resumeApplied = true;
    hideSpinner();
    hls.startLoad(saved && saved.time > 1 ? saved.time : 0);
    const promise = videoEl.play();
    if (promise) promise.catch(() => showBigPlayIfNeeded());
  });

  hls.on(Hls.Events.ERROR, (_event, data) => handleHlsError(hls, data));
}

function startMp4(video) {
  const p = state.player;
  p.mode = 'mp4';
  p.ready = false;
  p.resumeApplied = false;
  el.mp4Btn.classList.add('hidden');
  el.qualitySelect.innerHTML = '';
  el.qualitySelect.disabled = true;
  el.errorBox.classList.add('hidden');
  showSpinner('Opening MP4');

  const saved = getPosition(video.key);
  videoEl.src = video.mp4;
  videoEl.load();

  videoEl.onloadedmetadata = () => {
    if (p.currentVideo?.key !== video.key) return;
    if (saved && saved.time > 1) {
      const target = Math.min(saved.time, Math.max(0, (videoEl.duration || 0) - 1));
      try {
        videoEl.currentTime = target;
        p.resumeApplied = true;
      } catch {
        p.resumeApplied = false;
      }
    }
    p.ready = true;
    hideSpinner();
    updateControlsState();
    const promise = videoEl.play();
    if (promise) promise.catch(() => showBigPlayIfNeeded());
  };

  videoEl.onerror = () => {
    if (p.currentVideo?.key !== video.key) return;
    hideSpinner();
    showError("Couldn't open the MP4 fallback", 'The direct stream may be temporarily unavailable. Try retrying.', false);
  };
}

function destroyHls() {
  const p = state.player;
  if (p.hls) {
    try {
      p.hls.destroy();
    } catch {
      
    }
    p.hls = null;
  }
}

function destroyPlayer() {
  const p = state.player;
  destroyHls();
  clearInterval(p.saveTimer);
  p.saveTimer = null;
  clearIdleTimer();
  p.mode = null;
  p.ready = false;
  p.currentVideo = null;
  p.seeking = false;
  p.hasPlayed = false;
  p.mp4Tried = false;
  p.retries = 0;
  p.levels = [];
  p.resumeApplied = false;
  videoEl.pause();
  videoEl.removeAttribute('src');
  videoEl.onloadedmetadata = null;
  videoEl.onerror = null;
  try {
    videoEl.load();
  } catch {
    
  }
  el.seek.disabled = true;
  el.seek.value = '0';
  el.seek.style.setProperty('--progress', '0%');
  el.currentTime.textContent = '0:00';
  el.duration.textContent = '0:00';
  el.qualitySelect.innerHTML = '';
  el.qualitySelect.disabled = true;
  el.playUse.setAttribute('href', '#i-play');
  el.muteUse.setAttribute('href', '#i-volume');
  el.mp4Btn.classList.add('hidden');
  el.bigPlay.classList.add('hidden');
  el.errorBox.classList.add('hidden');
  el.spinner.classList.add('hidden');
  el.playerWrap.classList.remove('idle');
}

function setupPlayer(video) {
  destroyPlayer();
  const p = state.player;
  p.currentVideo = video;
  el.resumeBar.classList.toggle('hidden', !getPosition(video.key));
  if (getPosition(video.key)) {
    const pos = getPosition(video.key);
    el.resumeText.innerHTML = `Resume at <strong>${formatClock(pos.time)}</strong>`;
  }
  renderUpNext(video);
  if (video.hls) startHls(video);
  else if (video.mp4) startMp4(video);
  else showWatchUnavailable("This post doesn't contain a playable video.");
}

async function prepareAndPlay(video) {
  if (!video) {
    showWatchUnavailable("This video isn't available.");
    return;
  }
  if (video.hasVideo === false) {
    showWatchUnavailable("This post doesn't contain a playable video.");
    return;
  }
  if (!video.resolved) {
    showSpinner('Preparing video');
    let fresh = null;
    try {
      fresh = await apiResolve(video.key);
    } catch {
      hideSpinner();
      showError('Could not prepare this video', 'Check the connection and try again.');
      return;
    }
    if (fresh) {
      upsertVideo(fresh);
      updateWatchMeta(fresh);
      renderUpNext(fresh);
      video = fresh;
    }
  }
  if (!video.available) {
    hideSpinner();
    showWatchUnavailable("This post doesn't contain a playable video.");
    return;
  }
  hideSpinner();
  setupPlayer(video);
}

function retryPlayback() {
  const p = state.player;
  if (!p.currentVideo) return;
  clearError();
  setupPlayer(p.currentVideo);
}

function tryMp4Fallback() {
  const p = state.player;
  const video = p.currentVideo;
  if (!video || !video.mp4) return;
  destroyHls();
  el.errorBox.classList.add('hidden');
  startMp4(video);
}

function handleHlsError(hls, data) {
  const p = state.player;
  if (p.hls !== hls) return;
  if (!data.fatal) {
    if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
      try {
        hls.retry();
      } catch {
        
      }
    } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
      try {
        hls.recoverMediaError();
      } catch {
        
      }
    }
    return;
  }

  p.retries += 1;
  const video = p.currentVideo;
  if (video && video.mp4 && !p.mp4Tried && p.retries <= 2) {
    p.mp4Tried = true;
    try {
      hls.destroy();
    } catch {
      
    }
    p.hls = null;
    startMp4(video);
    return;
  }
  if (video && video.mp4) {
    showError("Can't play the HLS stream", 'The stream may be temporarily unavailable. Try the MP4 fallback.', true);
  } else {
    showError("Can't play this video", 'The stream may be temporarily unavailable. Check your connection and retry.', false);
  }
}

function onSeekInput() {
  const p = state.player;
  if (!p.currentVideo || !p.ready) return;
  p.seeking = true;
  const duration = Number.isFinite(videoEl.duration) ? videoEl.duration : 0;
  if (duration <= 0) return;
  const time = (Number(el.seek.value) / 1000) * duration;
  el.currentTime.textContent = formatClock(time);
  el.seek.style.setProperty('--progress', `${Number(el.seek.value) / 10}%`);
  try {
    videoEl.currentTime = time;
  } catch {
    
  }
}

function onSeekChange() {
  state.player.seeking = false;
  saveCurrentPosition();
}

function onLoadedMetadata() {
  const p = state.player;
  if (!p.currentVideo) return;
  updateControlsState();
  if (p.mode === 'hls' && !p.resumeApplied) {
    const saved = getPosition(p.currentVideo.key);
    if (saved && saved.time > 1) {
      try {
        videoEl.currentTime = Math.min(saved.time, Math.max(0, (videoEl.duration || 0) - 1));
        p.resumeApplied = true;
      } catch {
        
      }
    }
  }
}

function onPlay() {
  const p = state.player;
  p.hasPlayed = true;
  hideBigPlay();
  updatePlayIcon();
  showControls();
  startIdleTimer();
  clearInterval(p.saveTimer);
  p.saveTimer = setInterval(() => {
    if (videoEl.paused) return;
    saveCurrentPosition();
  }, 2000);
}

function onPause() {
  const p = state.player;
  updatePlayIcon();
  showControls();
  clearIdleTimer();
  saveCurrentPosition();
  clearInterval(p.saveTimer);
  p.saveTimer = null;
}

function onEnded() {
  const p = state.player;
  updatePlayIcon();
  showControls();
  clearIdleTimer();
  clearInterval(p.saveTimer);
  p.saveTimer = null;
  if (p.currentVideo) clearPosition(p.currentVideo.key);
  showBigPlay();
}

function onVideoError() {
  const p = state.player;
  if (!p.currentVideo || !p.ready) return;
  if (p.mode === 'mp4') {
    showError("Couldn't open the video", 'The direct stream may be temporarily unavailable. Try retrying.', Boolean(p.currentVideo.hls));
  }
}

function togglePlay() {
  const p = state.player;
  if (!p.currentVideo) return;
  if (!p.ready) {
    prepareAndPlay(p.currentVideo);
    return;
  }
  if (videoEl.paused || videoEl.ended) {
    const promise = videoEl.play();
    if (promise) promise.catch(() => showBigPlayIfNeeded());
  } else {
    videoEl.pause();
  }
}

function toggleMute() {
  video.muted = !video.muted;
  updateMuteIcon();
}

function toggleFullscreen() {
  if (window.StreamlyApp && typeof window.StreamlyApp.setFullscreen === 'function') {
    const active = document.body.classList.contains('native-fullscreen');
    const next = !active;
    document.body.classList.toggle('native-fullscreen', next);
    el.fullscreenUse.setAttribute('href', next ? '#i-minimize' : '#i-fullscreen');
    window.StreamlyApp.setFullscreen(next);
    return;
  }
  if (document.fullscreenElement) {
    document.exitFullscreen?.();
  } else {
    el.playerWrap.requestFullscreen?.().catch(() => showToast('Fullscreen is not available in this browser.'));
  }
}

function restartFromStart() {
  const p = state.player;
  if (!p.currentVideo) return;
  clearPosition(p.currentVideo.key);
  el.resumeBar.classList.add('hidden');
  setupPlayer(p.currentVideo);
}

function onQualityChange() {
  const p = state.player;
  if (!p.hls) return;
  p.hls.currentLevel = Number(el.qualitySelect.value);
}

function onSpeedChange() {
  videoEl.playbackRate = Number(el.speedSelect.value);
}

function skipBy(seconds) {
  const p = state.player;
  if (!p.currentVideo || !p.ready) return;
  const duration = Number.isFinite(videoEl.duration) ? videoEl.duration : 0;
  if (duration <= 0) return;
  const target = Math.min(duration, Math.max(0, videoEl.currentTime + seconds));
  try {
    videoEl.currentTime = target;
  } catch {
    return;
  }
  savePosition(p.currentVideo.key, target, duration);
  p.seeking = false;
  updateControlsState();
  showControls();
  startIdleTimer();
}

function onKeyDown(event) {
  const tag = document.activeElement ? document.activeElement.tagName : '';
  if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
  if (event.code === 'Space' || event.key === 'k') {
    event.preventDefault();
    togglePlay();
  } else if (event.key === 'ArrowRight') {
    event.preventDefault();
    skipBy(10);
  } else if (event.key === 'ArrowLeft') {
    event.preventDefault();
    skipBy(-10);
  } else if (event.key === 'KeyF') {
    toggleFullscreen();
  } else if (event.key === 'KeyM') {
    toggleMute();
  } else if (event.key === 'Escape') {
    closeModal();
  }
}

function renderCard(video) {
  const position = getPosition(video.key);
  const progress = position && position.duration ? Math.min(100, (position.time / position.duration) * 100) : 0;
  const isNew = video.publishedAt && Date.now() - video.publishedAt < 7 * 86400000;
  const pending = !video.resolved && video.hasVideo !== false;
  return `<a class="card" href="#/watch/${encodeURIComponent(video.key)}">
    <div class="card-thumb">
      <img src="/thumb/${encodeURIComponent(video.key)}" alt="" loading="lazy" decoding="async">
      <span class="card-play" aria-hidden="true"><svg class="icon"><use href="#i-play"/></svg></span>
      ${progress > 0 ? `<div class="card-progress" style="width:${progress}%"><span></span></div>` : ''}
      ${isNew ? '<span class="card-new">New</span>' : ''}
      ${pending ? '<span class="card-new" style="background:#2b2b33;color:#d6d6de">Pending</span>' : ''}
    </div>
    <div class="card-body">
      <div class="card-channel">${escapeHtml(video.channelName || '')}</div>
      <h3 class="card-title">${escapeHtml(video.title || 'Untitled')}</h3>
      <div class="card-meta"><span>${formatDate(video.publishedAt)}</span>${position ? '<span class="sep">·</span><span>Resume</span>' : ''}</div>
    </div>
  </a>`;
}

function heroHTML(video) {
  return `<a class="hero-card" href="#/watch/${encodeURIComponent(video.key)}">
    <img src="/thumb/${encodeURIComponent(video.key)}" alt="">
    <div class="hero-content">
      <span class="hero-kicker"><span class="dot"></span> Latest from ${escapeHtml(video.channelName || '')}</span>
      <h2 class="hero-title">${escapeHtml(video.title || 'Untitled')}</h2>
      <div class="hero-meta">
        <span>${formatDate(video.publishedAt)}</span>
        <span class="sep">·</span>
        <span>${escapeHtml(video.channelName || '')}</span>
        <span class="sep">·</span>
        <span>${video.resolved ? 'Stream ready' : 'Tap to prepare'}</span>
      </div>
      <div class="hero-actions">
        <span class="btn primary"><svg class="icon"><use href="#i-play"/></svg> Play</span>
      </div>
    </div>
  </a>`;
}

function renderHero() {
  const videos = state.library.videos.filter((v) => v.hasVideo !== false).sort(byPublishedDesc);
  if (!videos.length) {
    el.hero.innerHTML = `<div class="empty-state">
      <div class="empty-icon"><svg class="icon"><use href="#i-warn"/></svg></div>
      <h2>No videos yet</h2>
      <p class="muted">The creators are being checked. New videos will appear here automatically.</p>
      <button class="btn primary" type="button" data-refresh>Refresh now</button>
    </div>`;
    return;
  }
  el.hero.innerHTML = heroHTML(videos[0]);
}

function continueItems() {
  return Object.entries(state.positions)
    .map(([key, position]) => ({ video: state.videos.get(key), position }))
    .filter((entry) => entry.video && entry.video.hasVideo !== false)
    .sort((a, b) => (b.position.updatedAt || 0) - (a.position.updatedAt || 0))
    .slice(0, 12)
    .map((entry) => entry.video);
}

function renderContinue() {
  const items = continueItems();
  if (!items.length) {
    el.continueSection.classList.add('hidden');
    el.continueList.innerHTML = '';
    return;
  }
  el.continueSection.classList.remove('hidden');
  el.continueList.innerHTML = items.map((video) => renderCard(video)).join('');
}

function renderChannelRows() {
  const available = state.library.videos.filter((v) => v.hasVideo !== false);
  if (!available.length) {
    el.channelRows.innerHTML = `<div class="empty-state">
      <h2>No videos yet</h2>
      <p class="muted">The creators are being checked. New videos will appear automatically.</p>
      <button class="btn primary" type="button" data-refresh>Refresh now</button>
    </div>`;
    return;
  }
  el.channelRows.innerHTML = state.channels.map((channel) => {
    const list = available
      .filter((video) => video.channelId === channel.id)
      .sort(byPublishedDesc)
      .slice(0, 12);
    if (!list.length) return '';
    const count = available.filter((video) => video.channelId === channel.id).length;
    return `<section class="channel-section">
      <div class="channel-head">
        <span class="channel-badge" style="${channelStyle(channel.name)}">${escapeHtml(channelInitials(channel.name))}</span>
        <div class="channel-title">
          <strong>${escapeHtml(channel.name)}</strong>
          <span class="count">${count} video${count === 1 ? '' : 's'}</span>
        </div>
        <a class="btn ghost small" href="#/more?channel=${encodeURIComponent(channel.id)}">View all</a>
      </div>
      <div class="card-row">${list.map((video) => renderCard(video)).join('')}</div>
    </section>`;
  }).join('');
}

function renderHome() {
  renderHero();
  renderContinue();
  renderChannelRows();
}

function currentFilteredVideos() {
  let items = state.library.videos.filter((v) => v.hasVideo !== false);
  if (state.more.channel !== 'all') {
    items = items.filter((video) => video.channelId === state.more.channel);
  }
  const query = state.more.query.trim().toLowerCase();
  if (query) {
    items = items.filter((video) =>
      `${video.title} ${video.channelName || ''} ${video.fileName || ''}`.toLowerCase().includes(query)
    );
  }
  return items.sort(byPublishedDesc);
}

function renderMoreChips() {
  const counts = new Map();
  for (const video of state.library.videos) {
    if (video.hasVideo === false) continue;
    counts.set(video.channelId, (counts.get(video.channelId) || 0) + 1);
  }
  const total = [...counts.values()].reduce((sum, count) => sum + count, 0);
  const chips = [{ id: 'all', name: 'All', count: total }, ...state.channels.map((channel) => ({
    id: channel.id,
    name: channel.name,
    count: counts.get(channel.id) || 0
  }))];
  el.channelFilters.innerHTML = chips
    .map((chip) => `<button class="chip ${state.more.channel === chip.id ? 'active' : ''}" type="button" data-channel="${escapeHtml(chip.id)}">
      ${escapeHtml(chip.name)}<span class="count">${chip.count}</span>
    </button>`)
    .join('');
}

function renderMoreGrid() {
  const items = currentFilteredVideos();
  el.moreGrid.innerHTML = items.map((video) => renderCard(video)).join('');
  el.moreGrid.classList.toggle('hidden', items.length === 0);
  el.moreEmpty.classList.toggle('hidden', items.length > 0);
  el.moreUpdated.textContent = `${items.length} video${items.length === 1 ? '' : 's'} · updated ${formatRelative(state.lastFetch)}`;
}

function renderMore() {
  renderMoreChips();
  renderMoreGrid();
}

function renderUpNext(current) {
  const sameChannel = state.library.videos
    .filter((video) => video.hasVideo !== false && video.channelId === current.channelId && video.key !== current.key)
    .sort(byPublishedDesc)
    .slice(0, 10);
  const list = sameChannel.length
    ? sameChannel
    : state.library.videos
        .filter((video) => video.hasVideo !== false && video.key !== current.key)
        .sort(byPublishedDesc)
        .slice(0, 10);
  el.upNextChannel.textContent = current.channelName || '';
  if (!list.length) {
    upNextKey = null;
    el.upNextBtn.classList.add('hidden');
    el.upNextList.innerHTML = '<p class="muted">No other videos yet.</p>';
    return;
  }
  upNextKey = list[0].key;
  el.upNextBtn.classList.remove('hidden');
  el.upNextList.innerHTML = list
    .map((video) => `<a class="up-next-card" href="#/watch/${encodeURIComponent(video.key)}">
      <img src="/thumb/${encodeURIComponent(video.key)}" alt="" loading="lazy" decoding="async">
      <div>
        <div class="up-next-title">${escapeHtml(video.title || 'Untitled')}</div>
        <div class="up-next-channel">${escapeHtml(video.channelName || '')} · ${formatDate(video.publishedAt)}</div>
      </div>
    </a>`)
    .join('');
}

function updateWatchMeta(video) {
  if (!video) return;
  el.watchTitle.textContent = video.title || 'Untitled';
  const status = video.resolved ? '' : '<span class="dot"></span><span>Preparing…</span>';
  el.watchMeta.innerHTML = `<span class="channel-name">${escapeHtml(video.channelName || '')}</span><span class="dot"></span><span>${formatDate(video.publishedAt)}</span>${status}`;
}

function showWatchUnavailable(message) {
  upNextKey = null;
  el.upNextBtn.classList.add('hidden');
  el.watchLayout.classList.add('hidden');
  el.watchUnavailable.classList.remove('hidden');
  el.unavailableText.textContent = message || "This post doesn't contain a playable video.";
}

function hideWatchUnavailable() {
  el.watchUnavailable.classList.add('hidden');
  el.watchLayout.classList.remove('hidden');
}

async function prepareAndRenderWatch(key) {
  const video = state.videos.get(key);
  if (!video) {
    showWatchUnavailable("This video isn't available.");
    return;
  }
  updateWatchMeta(video);
  if (video.hasVideo === false) {
    showWatchUnavailable("This post doesn't contain a playable video.");
    return;
  }
  if (!video.resolved) {
    hideWatchUnavailable();
    await prepareAndPlay(video);
    return;
  }
  hideWatchUnavailable();
  setupPlayer(video);
}

function renderWatch(key) {
  const video = state.videos.get(key);
  if (!video) {
    showWatchUnavailable("This video isn't available.");
    return;
  }
  updateWatchMeta(video);
  if (video.hasVideo === false) {
    showWatchUnavailable("This post doesn't contain a playable video.");
    return;
  }
  hideWatchUnavailable();
  if (state.player.currentVideo?.key === key) {
    updateWatchMeta(video);
    renderUpNext(video);
    return;
  }
  prepareAndRenderWatch(key);
}

function syncWatchFromLibrary() {
  const current = state.player.currentVideo;
  if (!current) return;
  const fresh = state.videos.get(current.key);
  if (!fresh) return;
  updateWatchMeta(fresh);
  renderUpNext(fresh);
  if (fresh.hasVideo === false) {
    showToast('This video is no longer available.');
  }
}

function applyLibrary(library, { manual = false } = {}) {
  const previousAvailable = state.library
    ? state.library.videos.filter((v) => v.hasVideo !== false).length
    : 0;
  const changed = !state.library || signatureOf(library) !== state.signature;
  setLibrary(library);
  state.lastFetch = new Date();
  const available = library.videos.filter((v) => v.hasVideo !== false).length;
  if (state.route.name === 'watch') syncWatchFromLibrary();
  else if (changed || manual) renderCurrent();
  else if (state.route.name === 'more') updateMoreUpdated();
  if (manual) {
    showToast(available > previousAvailable ? 'Library refreshed with new videos' : 'Library refreshed');
  } else if (available > previousAvailable) {
    showToast('New videos added', 3000);
  }
  return changed;
}

function renderCurrent() {
  if (state.route.name === 'home') renderHome();
  else if (state.route.name === 'more') {
    state.more.channel = state.route.channel;
    renderMoreChips();
    renderMoreGrid();
  } else if (state.route.name === 'watch') {
    syncWatchFromLibrary();
  }
}

function updateMoreUpdated() {
  if (state.route.name !== 'more') return;
  const count = currentFilteredVideos().length;
  el.moreUpdated.textContent = `${count} video${count === 1 ? '' : 's'} · updated ${formatRelative(state.lastFetch)}`;
}

function parseHash() {
  const raw = window.location.hash.replace(/^#/, '') || '/';
  const [path, query] = raw.split('?');
  const params = new URLSearchParams(query || '');
  if (path.startsWith('/watch/')) {
    return { name: 'watch', key: decodeURIComponent(path.slice('/watch/'.length)) };
  }
  if (path === '/more') {
    return { name: 'more', channel: params.get('channel') || 'all' };
  }
  return { name: 'home' };
}

function render() {
  if (state.route.name === 'home') {
    el.homeView.classList.remove('hidden');
    el.watchView.classList.add('hidden');
    el.moreView.classList.add('hidden');
    renderHome();
    window.scrollTo({ top: 0, behavior: 'auto' });
  } else if (state.route.name === 'watch') {
    el.homeView.classList.add('hidden');
    el.watchView.classList.remove('hidden');
    el.moreView.classList.add('hidden');
    renderWatch(state.route.key);
    window.scrollTo({ top: 0, behavior: 'auto' });
  } else {
    el.homeView.classList.add('hidden');
    el.watchView.classList.add('hidden');
    el.moreView.classList.remove('hidden');
    state.more.channel = state.route.channel;
    renderMore();
    window.scrollTo({ top: 0, behavior: 'auto' });
  }
}

function navigate() {
  state.route = parseHash();
  if (state.route.name === 'more') state.more.channel = state.route.channel;
  render();
}

function goMore() {
  if (state.route.name === 'more') {
    setTimeout(() => el.searchInput.focus(), 0);
  } else {
    window.location.hash = '#/more';
  }
}

async function refreshLibrary(manual = true) {
  if (state.refreshInFlight) return;
  state.refreshInFlight = true;
  el.refreshBtn.disabled = true;
  el.refreshBtn.classList.add('spinning');
  try {
    const library = await apiRefresh();
    applyLibrary(library, { manual });
  } catch {
    showToast('Could not refresh the library.');
  } finally {
    state.refreshInFlight = false;
    el.refreshBtn.disabled = false;
    el.refreshBtn.classList.remove('spinning');
  }
}

async function pollLibrary() {
  if (state.refreshInFlight) return;
  try {
    const library = await apiLibrary();
    applyLibrary(library, { manual: false });
  } catch {
    
  }
}

function showFatal(message) {
  el.appLoading.innerHTML = `<div class="app-error">
    <h1>Can't load the library</h1>
    <p class="muted">${escapeHtml(message)}</p>
    <button class="btn primary" type="button" onclick="location.reload()">Retry</button>
  </div>`;
}

async function init() {
  bindEvents();
  window.addEventListener('hashchange', navigate);
  state.route = parseHash();
  if (state.route.name === 'more') state.more.channel = state.route.channel;
  try {
    const library = await apiLibrary();
    setLibrary(library);
    state.lastFetch = new Date();
    el.appLoading.classList.add('hidden');
    render();
    if (state.route.name === 'watch' && !state.videos.has(state.route.key)) {
      try {
        const fresh = await apiResolve(state.route.key);
        if (fresh) upsertVideo(fresh);
        renderWatch(state.route.key);
      } catch {
        showWatchUnavailable("This video isn't available.");
      }
    }
    setInterval(pollLibrary, POLL_MS);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') pollLibrary();
    });
    window.addEventListener('beforeunload', saveCurrentPosition);
  } catch (err) {
    showFatal('The library server could not be reached. Make sure it is still running.');
  }
}

function openServerModal() {
  el.serverModal.classList.remove('hidden');
  el.modalBackdrop.classList.remove('hidden');
  document.body.classList.add('no-scroll');
  el.serverContent.innerHTML = '<p class="muted">Loading server info…</p>';
  Promise.all([fetch('/api/status', { cache: 'no-store' }).then((r) => r.json()), fetch('/api/library', { cache: 'no-store' }).then((r) => r.json())])
    .then(([status, library]) => {
      const available = status.videos.filter((video) => video.available).length;
      const lastChecked = status.channels
        .map((channel) => channel.lastChecked ? new Date(channel.lastChecked).getTime() : 0)
        .sort((a, b) => b - a)[0];
      el.serverContent.innerHTML = `
        <div class="server-url">
          <svg class="icon"><use href="#i-check"/></svg>
          <span id="serverUrlText">${escapeHtml(location.origin)}</span>
          <button class="btn small ghost" id="copyUrl" type="button">Copy</button>
        </div>
        ${status.primaryLanUrl && status.primaryLanUrl !== location.origin ? `<div class="server-url" style="margin-top:8px">
          <svg class="icon"><use href="#i-server"/></svg>
          <span>${escapeHtml(status.primaryLanUrl)}</span>
          <button class="btn small ghost" id="copyLanUrl" type="button">Copy</button>
        </div>` : ''}
        <div class="server-stats">
          <div class="stat"><strong>${available}</strong><span>playable</span></div>
          <div class="stat"><strong>${status.channels.length}</strong><span>creators</span></div>
          <div class="stat"><strong>${status.onlineClients}</strong><span>clients</span></div>
          <div class="stat"><strong>${status.activeStreams}</strong><span>streams</span></div>
          <div class="stat"><strong>${Math.round(status.uptimeSec / 60)}m</strong><span>uptime</span></div>
          <div class="stat"><strong>${status.totals.errors}</strong><span>errors</span></div>
        </div>
        <div class="server-channels">
          ${status.channels.map((channel) => `<div class="server-channel">
            <span class="badge">${escapeHtml(channelInitials(channel.name))}</span>
            <span class="grow">
              <div>${escapeHtml(channel.name)}</div>
              <div class="muted">${channel.videoCount} playable · ${formatRelative(channel.lastChecked ? new Date(channel.lastChecked) : null)}</div>
            </span>
            <a class="btn small ghost" href="#/more?channel=${encodeURIComponent(channel.id)}">Open</a>
          </div>`).join('')}
        </div>
        <div class="modal-actions">
          <button class="btn primary" id="modalRefresh" type="button">Refresh library</button>
          <button class="btn ghost" id="modalClose" type="button">Close</button>
        </div>
        <p class="hint">Last creator check: ${lastChecked ? formatRelative(new Date(lastChecked)) : 'not yet'}. Keep the server running on its device; other devices on the same Wi-Fi can open this page. If this browser is on another device, use the LAN URL shown above.</p>
      `;
      const copy = async (text, button) => {
        try {
          await navigator.clipboard.writeText(text);
          showToast('Copied to clipboard');
        } catch {
          showToast('Copy failed');
        }
      };
      const copyUrl = document.getElementById('copyUrl');
      if (copyUrl) copyUrl.addEventListener('click', () => copy(location.origin, copyUrl));
      const copyLanUrl = document.getElementById('copyLanUrl');
      if (copyLanUrl) copyLanUrl.addEventListener('click', () => copy(status.primaryLanUrl, copyLanUrl));
      const modalRefresh = document.getElementById('modalRefresh');
      if (modalRefresh) {
        modalRefresh.addEventListener('click', async () => {
          modalRefresh.disabled = true;
          await refreshLibrary(true);
          openServerModal();
        });
      }
      const modalClose = document.getElementById('modalClose');
      if (modalClose) modalClose.addEventListener('click', closeModal);
      el.serverContent.querySelectorAll('a[href^="#/more"]').forEach((link) => link.addEventListener('click', closeModal));
    })
    .catch(() => {
      el.serverContent.innerHTML = '<p class="muted">Could not load server information.</p>';
    });
}

function closeModal() {
  el.serverModal.classList.add('hidden');
  el.modalBackdrop.classList.add('hidden');
  document.body.classList.remove('no-scroll');
}

function bindEvents() {
  el.refreshBtn.addEventListener('click', () => refreshLibrary(true));
  el.serverBtn.addEventListener('click', openServerModal);
  el.searchBtn.addEventListener('click', goMore);
  el.closeModal.addEventListener('click', closeModal);
  el.modalBackdrop.addEventListener('click', closeModal);
  el.backBtn.addEventListener('click', () => {
    window.location.hash = '#/';
  });
  el.unavailableBack.addEventListener('click', () => {
    window.location.hash = '#/';
  });
  el.playBtn.addEventListener('click', togglePlay);
  el.muteBtn.addEventListener('click', toggleMute);
  el.skipBackBtn.addEventListener('click', () => skipBy(-10));
  el.skipFwdBtn.addEventListener('click', () => skipBy(10));
  el.seek.addEventListener('input', onSeekInput);
  el.seek.addEventListener('change', onSeekChange);
  el.qualitySelect.addEventListener('change', onQualityChange);
  el.speedSelect.addEventListener('change', onSpeedChange);
  el.mp4Btn.addEventListener('click', tryMp4Fallback);
  el.upNextBtn.addEventListener('click', () => {
    if (upNextKey) window.location.hash = `#/watch/${encodeURIComponent(upNextKey)}`;
  });
  el.fullscreenBtn.addEventListener('click', toggleFullscreen);
  el.retryBtn.addEventListener('click', retryPlayback);
  el.errorMp4Btn.addEventListener('click', tryMp4Fallback);
  el.bigPlay.addEventListener('click', () => {
    const promise = videoEl.play();
    if (promise) promise.catch(() => showBigPlayIfNeeded());
  });
  el.restartBtn.addEventListener('click', restartFromStart);
  el.moreRefreshBtn.addEventListener('click', () => refreshLibrary(true));
  el.hero.addEventListener('click', (event) => {
    if (event.target.closest('[data-refresh]')) refreshLibrary(true);
  });

  el.searchInput.addEventListener('input', () => {
    state.more.query = el.searchInput.value;
    clearTimeout(state.searchTimer);
    state.searchTimer = setTimeout(() => {
      renderMoreGrid();
      updateMoreUpdated();
    }, 140);
  });

  el.channelFilters.addEventListener('click', (event) => {
    const button = event.target.closest('[data-channel]');
    if (!button) return;
    state.more.channel = button.dataset.channel;
    window.history.replaceState(null, '', `#/more?channel=${encodeURIComponent(state.more.channel)}`);
    renderMoreChips();
    renderMoreGrid();
  });

  el.playerWrap.addEventListener('mousemove', showControls);
  el.playerWrap.addEventListener('touchstart', showControls, { passive: true });
  el.playerWrap.addEventListener('pointerdown', showControls);
  el.video.addEventListener('timeupdate', updateControlsState);
  el.video.addEventListener('seeked', () => {
    const p = state.player;
    p.seeking = false;
    if (p.currentVideo) {
      savePosition(p.currentVideo.key, videoEl.currentTime, Number.isFinite(videoEl.duration) ? videoEl.duration : 0);
    }
    updateControlsState();
  });
  el.video.addEventListener('loadedmetadata', onLoadedMetadata);
  el.video.addEventListener('play', onPlay);
  el.video.addEventListener('pause', onPause);
  el.video.addEventListener('ended', onEnded);
  el.video.addEventListener('error', onVideoError);
  el.video.addEventListener('click', () => {
    if (state.player.ready) togglePlay();
  });
  document.addEventListener('keydown', onKeyDown);
  document.addEventListener('fullscreenchange', () => {
    const active = Boolean(document.fullscreenElement);
    el.fullscreenUse.setAttribute('href', active ? '#i-minimize' : '#i-fullscreen');
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') saveCurrentPosition();
  });
}

init();