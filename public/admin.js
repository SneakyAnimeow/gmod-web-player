/* ==========================================================================
   GMod Spotify Bridge — Admin Dashboard Controller
   Zero dependencies, ES module, talks to /api/admin/* and /api/admin/events
   ========================================================================== */

const $ = (id) => document.getElementById(id);

const MAX_LOGS = 500;
const PREVIEW_FALLBACK_ORIGIN = window.location.origin;
const DAEMON_STATUS_META = {
  ready: { label: 'Ready', cls: 'status-ready' },
  waiting_auth: { label: 'Waiting for Pairing', cls: 'status-waiting' },
  starting: { label: 'Starting', cls: 'status-starting' },
  missing_binary: { label: 'Missing Binary', cls: 'status-error' },
  error: { label: 'Error', cls: 'status-error' },
  stopped: { label: 'Stopped', cls: 'status-neutral' },
};

const INGEST_WS_PATH = '/api/admin/ingest';
const INGEST_TARGET_RATE = 44100;
const INGEST_CHUNK_FRAMES = 1764; // ~40ms at 44.1 kHz
const INGEST_CHUNK_BYTES = INGEST_CHUNK_FRAMES * 4; // 7056 bytes: stereo s16le
const INGEST_MAX_BUFFERED = 256 * 1024;
const INGEST_WORKLET_CODE = `
class PcmIngestProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / ${INGEST_TARGET_RATE};
    this.phase = 0;
    this.prevL = 0;
    this.prevR = 0;
    this.chunk = new ArrayBuffer(${INGEST_CHUNK_BYTES});
    this.view = new Int16Array(this.chunk);
    this.pos = 0;
  }

  pushSample(l, r) {
    if (l > 1) l = 1;
    else if (l < -1) l = -1;
    if (r > 1) r = 1;
    else if (r < -1) r = -1;
    this.view[this.pos++] = Math.round(l * 32767);
    this.view[this.pos++] = Math.round(r * 32767);
    if (this.pos >= this.view.length) {
      const out = this.chunk.slice(0);
      this.port.postMessage(out, [out]);
      this.pos = 0;
    }
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const left = input[0];
    if (!left || left.length === 0) return true;
    const right = input[1] || left;
    const frames = left.length;
    const limit = frames - 1;
    while (this.phase < limit) {
      const i0 = Math.floor(this.phase);
      const frac = this.phase - i0;
      let l0;
      let r0;
      let l1;
      let r1;
      if (i0 < 0) {
        l0 = this.prevL;
        r0 = this.prevR;
        l1 = left[0];
        r1 = right[0];
      } else {
        l0 = left[i0];
        r0 = right[i0];
        l1 = left[i0 + 1];
        r1 = right[i0 + 1];
      }
      this.pushSample(l0 + (l1 - l0) * frac, r0 + (r1 - r0) * frac);
      this.phase += this.step;
    }
    this.phase -= frames;
    this.prevL = left[frames - 1];
    this.prevR = right[frames - 1];
    return true;
  }
}

registerProcessor('pcm-ingest-processor', PcmIngestProcessor);
`;

/* --------------------------------------------------------------------------
   Runtime state
   -------------------------------------------------------------------------- */

let authEnabled = false;
let authenticated = false;
let currentState = null;
let currentUrls = null;
let urlValues = { pls: '', m3u: '', webpage: '', mp3: '' };
let eventSource = null;
let authCheckTimer = null;
let secondTimer = null;
let rafId = null;
let settingsBaseline = null;
let settingsDirty = false;
let settingsSaving = false;
let editVersion = 0;

let logs = [];
let logFilter = 'all';

let currentListeners = [];
let deviceAuthVisible = false;
let deviceAuthCode = '';
let deviceAuthExpiresAt = NaN;

let currentRepeatMode = 'off';
let playerDurationMs = 0;
let seeking = false;
let seekRatio = 0;
let seekOptimistic = null;
let volumeHoldUntil = 0;
let volumeTimer = null;
let gainHoldUntil = 0;
let gainTimer = null;

let currentTestToneOn = false;
let previewOn = false;

let ingestWs = null;
let ingestStream = null;
let ingestAudioTrack = null;
let ingestAudioCtx = null;
let ingestSourceNode = null;
let ingestWorkletNode = null;
let ingestWorkletUrl = null;
let ingestFallbackNode = null;
let ingestZeroGain = null;
let ingestKeepaliveTimer = null;
let ingestAudioSendReady = false;
let ingestLocalActive = false;
let ingestStarting = false;
let ingestLocalStartedAt = 0;
let ingestLocalBytesSent = 0;
let ingestLocalLabel = '';

let diagBaseUptime = 0;
let diagBaseAt = Date.now();

let levelTarget = { db: -60, peakDb: -60, source: 'silence', hasSignal: false };
let levelDisplay = { db: -60, peak: -60 };
let lastVuText = '';
let lastVuLevel = -1;
let lastVuPeak = -1;
let lastProgressFill = -1;
let lastProgressAria = -1;

const pendingButtons = new WeakSet();
const copyResetTimers = new WeakMap();

/* --------------------------------------------------------------------------
   Tiny helpers
   -------------------------------------------------------------------------- */

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

function formatTime(ms) {
  if (!Number.isFinite(ms) || ms < 0) ms = 0;
  const total = Math.floor(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatDurationLong(ms) {
  if (!Number.isFinite(ms) || ms < 0) ms = 0;
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatUptime(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const d = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0.0 MB';
  const mb = n / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  return `${mb.toFixed(1)} MB`;
}

function formatCountdown(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatClock(timestamp) {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '--:--:--';
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}:${String(date.getSeconds()).padStart(2, '0')}`;
}

function maskAddress(raw) {
  if (!raw) return 'unknown';
  let addr = String(raw).trim();
  addr = addr.replace(/^::ffff:/i, '');
  const v4 = addr.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})/);
  if (v4) return `${v4[1]}.${v4[2]}.x.x`;
  if (addr === '::1') return '::1';
  if (addr.includes(':')) {
    const parts = addr.split(':').filter(Boolean);
    if (parts.length >= 2) return `${parts[0]}:${parts[1]}::x`;
    return '::x';
  }
  return 'hidden';
}

function connectedAtMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return Date.now();
  return n < 1e12 ? n * 1000 : n;
}

function safeUrl(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return null;
}

function setText(id, text) {
  const node = $(id);
  if (node) node.textContent = text;
}

function setRangeFill(input, pct) {
  if (!input) return;
  input.style.setProperty('--fill', `${clamp(pct, 0, 100).toFixed(1)}%`);
}

function makeEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/* --------------------------------------------------------------------------
   API helper + toasts
   -------------------------------------------------------------------------- */

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function api(path, options = {}) {
  const { method = 'GET', body, skipAuthHandling = false } = options;
  const init = {
    method,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { Accept: 'application/json' },
  };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  let res;
  try {
    res = await fetch(path, init);
  } catch (err) {
    throw new ApiError('Cannot reach the server. Check that the bridge is running.', 0);
  }

  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }

  if (res.status === 401) {
    if (!skipAuthHandling) handleUnauthorized();
    throw new ApiError('Session expired. Please sign in again.', 401);
  }

  if (!res.ok) {
    let message = res.statusText || `Request failed (${res.status})`;
    if (data && typeof data === 'object') {
      if (typeof data.error === 'string' && data.error.trim()) message = data.error.trim();
      else if (typeof data.message === 'string' && data.message.trim()) message = data.message.trim();
    } else if (typeof data === 'string' && data.trim()) {
      message = data.trim().slice(0, 240);
    }
    throw new ApiError(message, res.status);
  }

  return data;
}

function toast(message, type = 'info', duration = 3800) {
  const container = $('toast-container');
  if (!container) return;
  while (container.children.length >= 4) {
    container.removeChild(container.firstElementChild);
  }
  const node = makeEl('div', `toast toast-${type}`);
  node.setAttribute('role', type === 'error' ? 'alert' : 'status');
  const icon = makeEl('span', 'toast-icon', type === 'success' ? '✓' : type === 'error' ? '!' : 'i');
  icon.setAttribute('aria-hidden', 'true');
  const msg = makeEl('span', 'toast-msg', String(message));
  node.append(icon, msg);
  container.appendChild(node);

  let removed = false;
  const remove = () => {
    if (removed) return;
    removed = true;
    node.classList.add('leaving');
    window.setTimeout(() => node.remove(), 230);
  };
  const timer = window.setTimeout(remove, duration);
  node.addEventListener('click', () => {
    window.clearTimeout(timer);
    remove();
  });
}

/* --------------------------------------------------------------------------
   Boot + auth gate
   -------------------------------------------------------------------------- */

async function boot() {
  setupEventListeners();
  try {
    const status = await api('/api/admin/auth-status', { skipAuthHandling: true });
    authEnabled = !!(status && status.authEnabled);
    authenticated = !!(status && status.authenticated);
    $('loading-screen').classList.add('hidden');
    if (authEnabled && !authenticated) {
      showAuthGate();
      showLoginError('');
    } else {
      await enterDashboard();
    }
  } catch (err) {
    $('loading-screen').classList.add('hidden');
    authEnabled = true;
    authenticated = false;
    showAuthGate();
    showLoginError(err && err.message ? err.message : 'Unable to reach the server.');
  }
}

function showLoginError(message) {
  const errNode = $('login-error');
  if (!errNode) return;
  if (message) {
    errNode.textContent = message;
    errNode.classList.remove('hidden');
  } else {
    errNode.textContent = '';
    errNode.classList.add('hidden');
  }
}

function showAuthGate() {
  closeSSE();
  stopSecondTimer();
  stopLoop();
  stopPreview();
  stopLocalIngest('');
  currentState = null;
  currentUrls = null;
  settingsDirty = false;
  settingsSaving = false;
  editVersion++;
  const dirtyBadge = $('settings-dirty-badge');
  if (dirtyBadge) dirtyBadge.classList.add('hidden');
  $('app').classList.add('hidden');
  $('auth-gate').classList.remove('hidden');
  const pwd = $('login-password');
  if (pwd) {
    pwd.value = '';
    window.setTimeout(() => {
      try { pwd.focus(); } catch { /* ignore */ }
    }, 30);
  }
}

function handleUnauthorized() {
  if (!authEnabled || !authenticated) return;
  authenticated = false;
  showAuthGate();
  showLoginError('Your session expired. Please sign in again.');
}

async function enterDashboard() {
  $('auth-gate').classList.add('hidden');
  $('app').classList.remove('hidden');
  updatePreviewUI();

  const logoutBtn = $('logout-btn');
  logoutBtn.classList.toggle('hidden', !authEnabled);

  const tip = $('security-tip');
  let tipDismissed = false;
  try { tipDismissed = sessionStorage.getItem('gmod-admin-tip-dismissed') === '1'; } catch { /* ignore */ }
  tip.classList.toggle('hidden', authEnabled || tipDismissed);

  try {
    await loadState();
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) return;
    toast(err && err.message ? err.message : 'Failed to load dashboard state.', 'error');
  }
  connectSSE();
  startSecondTimer();
  startLoop();
  updatePreviewUI();
}

/* --------------------------------------------------------------------------
   State loading + SSE
   -------------------------------------------------------------------------- */

async function loadState() {
  const data = await api('/api/admin/state');
  if (!data || !data.state) return;
  if (Array.isArray(data.logs)) {
    logs = data.logs.slice(-MAX_LOGS);
    renderLogs(true);
  }
  applyStateSnapshot(data.state, data.urls);
}

function applyStateSnapshot(state, urls) {
  if (!state || typeof state !== 'object') return;
  currentState = state;
  if (urls && typeof urls === 'object') {
    currentUrls = urls;
    renderUrls(urls);
  }
  renderHeader(state);
  renderListeners(Array.isArray(state.listeners) ? state.listeners : []);
  renderSpotify(state);
  syncSettings(state.settings || {});
  renderNowPlaying(state.playback || null, state);
  renderMixer(state);
  renderIngest(state);
  renderDiagnostics(state.diagnostics || {});
  if (state.audioLevel) setLevelTarget(state.audioLevel);
}

function connectSSE() {
  closeSSE();
  if (typeof EventSource === 'undefined') return;
  try {
    eventSource = new EventSource('/api/admin/events');
  } catch {
    return;
  }
  eventSource.addEventListener('state', (event) => {
    try {
      const payload = JSON.parse(event.data);
      if (payload && payload.state) applyStateSnapshot(payload.state, payload.urls);
    } catch { /* ignore malformed event */ }
  });
  eventSource.addEventListener('level', (event) => {
    try {
      setLevelTarget(JSON.parse(event.data));
    } catch { /* ignore malformed event */ }
  });
  eventSource.addEventListener('log', (event) => {
    try {
      appendLog(JSON.parse(event.data));
    } catch { /* ignore malformed event */ }
  });
  eventSource.onerror = () => {
    scheduleAuthRecheck();
  };
}

function closeSSE() {
  if (eventSource) {
    try { eventSource.close(); } catch { /* ignore */ }
    eventSource = null;
  }
  if (authCheckTimer) {
    window.clearTimeout(authCheckTimer);
    authCheckTimer = null;
  }
}

function scheduleAuthRecheck() {
  if (authCheckTimer || !authEnabled) return;
  authCheckTimer = window.setTimeout(async () => {
    authCheckTimer = null;
    if (!authEnabled || !authenticated) return;
    try {
      const status = await api('/api/admin/auth-status', { skipAuthHandling: true });
      if (status && !status.authenticated) handleUnauthorized();
    } catch { /* server temporarily unreachable — EventSource will retry */ }
  }, 1500);
}

/* --------------------------------------------------------------------------
   Header
   -------------------------------------------------------------------------- */

function renderHeader(state) {
  const meta = DAEMON_STATUS_META[state.daemonState] || { label: 'Unknown', cls: 'status-neutral' };
  const badge = $('daemon-badge');
  badge.className = `status-badge ${meta.cls}`;
  setText('daemon-badge-text', meta.label);

  const count = Number.isFinite(Number(state.listenerCount))
    ? Number(state.listenerCount)
    : (Array.isArray(state.listeners) ? state.listeners.length : 0);
  setText('listener-pill-text', `${count} listener${count === 1 ? '' : 's'}`);
  setText('listeners-card-count', `${count} listening`);
  setText('listeners-sub', `${count} connected`);
}

/* --------------------------------------------------------------------------
   Card 1: URLs + listeners
   -------------------------------------------------------------------------- */

function renderUrls(urls) {
  if (!urls || typeof urls !== 'object') return;
  const origin = typeof urls.origin === 'string' && urls.origin ? urls.origin : PREVIEW_FALLBACK_ORIGIN;
  urlValues = {
    pls: urls.pls || `${origin}/stream.pls`,
    m3u: urls.m3u || `${origin}/stream.m3u`,
    webpage: urls.tvWebpage || (urls.webpage ? `${urls.webpage}${urls.webpage.includes('?') ? '&' : '?'}tv=1` : `${origin}/?tv=1`),
    mp3: urls.mp3 || `${origin}/stream.mp3`,
  };
  const map = { 'url-pls': urlValues.pls, 'url-m3u': urlValues.m3u, 'url-webpage': urlValues.webpage, 'url-mp3': urlValues.mp3 };
  for (const [id, value] of Object.entries(map)) {
    const node = $(id);
    if (node) node.textContent = value;
  }
}

async function copyText(text) {
  if (!text) return false;
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch { /* fall through to execCommand */ }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

async function handleCopyButton(button) {
  const key = button.dataset.copy;
  const value = urlValues[key];
  if (!value) {
    toast('URL is not available yet', 'error');
    return;
  }
  const ok = await copyText(value);
  if (!ok) {
    toast('Could not copy — select the URL and copy it manually', 'error');
    return;
  }
  const existing = copyResetTimers.get(button);
  if (existing) window.clearTimeout(existing);
  if (!button.dataset.originalLabel) button.dataset.originalLabel = button.textContent;
  button.textContent = 'Copied!';
  button.classList.add('copied');
  const timer = window.setTimeout(() => {
    button.textContent = button.dataset.originalLabel || 'Copy';
    button.classList.remove('copied');
    copyResetTimers.delete(button);
  }, 1500);
  copyResetTimers.set(button, timer);
  toast('Copied to clipboard', 'success', 2000);
}

function renderListeners(listeners) {
  currentListeners = Array.isArray(listeners) ? listeners : [];
  const list = $('listeners-list');
  const empty = $('listeners-empty');
  list.replaceChildren();
  if (currentListeners.length === 0) {
    empty.classList.remove('hidden');
    return;
  }
  empty.classList.add('hidden');
  const fragment = document.createDocumentFragment();
  for (const listener of currentListeners) {
    const row = makeEl('div', 'listener');

    const avatar = makeEl('div', 'listener-avatar');
    avatar.setAttribute('aria-hidden', 'true');
    avatar.innerHTML = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 18v-6a9 9 0 0 1 18 0v6"></path><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"></path></svg>';

    const main = makeEl('div', 'listener-main');
    const top = makeEl('div', 'listener-top');
    top.appendChild(makeEl('span', 'listener-ip', maskAddress(listener.remoteAddress)));
    if (listener.icyMeta) {
      top.appendChild(makeEl('span', 'badge badge-accent', 'ICY METADATA'));
    } else {
      top.appendChild(makeEl('span', 'badge badge-neutral', 'NO ICY'));
    }
    const ua = makeEl('span', 'listener-ua', listener.userAgent || 'Unknown client');
    ua.title = listener.userAgent || 'Unknown client';
    main.append(top, ua);

    const side = makeEl('div', 'listener-side');
    const connectedAt = connectedAtMs(listener.connectedAt);
    const duration = makeEl('span', 'listener-duration', formatDurationLong(Date.now() - connectedAt));
    duration.dataset.connectedAt = String(connectedAt);
    side.appendChild(duration);

    row.append(avatar, main, side);
    fragment.appendChild(row);
  }
  list.appendChild(fragment);
}

function updateListenerDurations() {
  const now = Date.now();
  const nodes = $('listeners-list').querySelectorAll('.listener-duration');
  for (const node of nodes) {
    const at = Number(node.dataset.connectedAt);
    if (Number.isFinite(at)) node.textContent = formatDurationLong(now - at);
  }
}

/* --------------------------------------------------------------------------
   Card 2: Spotify pairing + settings
   -------------------------------------------------------------------------- */

function renderSpotify(state) {
  const playback = state.playback || {};
  const settings = state.settings || {};
  const diagnostics = state.diagnostics || {};
  const backend = settings.spotifyBackend === 'soloist' ? 'soloist' : 'librespot';

  const username = playback.username || '';
  const hasCreds = !!state.hasStoredCredentials;
  setText('spotify-username', username || (hasCreds ? 'Linked (no active playback)' : 'Not connected'));
  setText('spotify-device-name', state.deviceName || settings.deviceName || playback.deviceName || '—');

  const credsBadge = $('spotify-creds-badge');
  credsBadge.textContent = hasCreds ? 'Credentials stored' : 'Not linked';
  credsBadge.className = `badge ${hasCreds ? 'badge-accent' : 'badge-neutral'}`;

  // Device pairing callout (go-librespot only)
  const deviceAuth = state.deviceAuth;
  const showDeviceAuth = backend === 'librespot' && !!(deviceAuth && settings.authMode === 'device_auth');
  deviceAuthVisible = showDeviceAuth;
  $('device-auth-box').classList.toggle('hidden', !showDeviceAuth);
  if (showDeviceAuth) {
    deviceAuthCode = typeof deviceAuth.code === 'string' ? deviceAuth.code : '';
    setText('device-auth-code', deviceAuthCode || '--------');
    const link = $('device-auth-link');
    const url = safeUrl(deviceAuth.url);
    if (url) {
      link.href = url;
      link.classList.remove('hidden');
    } else {
      link.classList.add('hidden');
    }
    const expiresRaw = deviceAuth.expiresAt;
    const parsed = typeof expiresRaw === 'number' ? expiresRaw : Date.parse(String(expiresRaw || ''));
    deviceAuthExpiresAt = Number.isFinite(parsed) ? parsed : NaN;
    updateDeviceAuthCountdown();
  } else {
    deviceAuthExpiresAt = NaN;
  }

  // Interactive OAuth callout (go-librespot only)
  const interactiveAuth = state.interactiveAuth;
  const showInteractive = backend === 'librespot' && !!interactiveAuth;
  $('interactive-auth-box').classList.toggle('hidden', !showInteractive);
  if (showInteractive) {
    const link = $('interactive-auth-link');
    const url = safeUrl(interactiveAuth.url);
    if (url) {
      link.href = url;
      link.classList.remove('hidden');
    } else {
      link.classList.add('hidden');
    }
    const input = $('interactive-callback-input');
    const port = interactiveAuth.callbackPort;
    input.placeholder = port
      ? `http://127.0.0.1:${port}/login?code=…`
      : 'http://127.0.0.1:…/login?code=…';
  }

  // Zeroconf hint
  const showZeroconf =
    backend === 'librespot' &&
    settings.authMode === 'zeroconf' &&
    !showDeviceAuth &&
    !showInteractive;
  $('zeroconf-hint').classList.toggle('hidden', !showZeroconf);
  if (showZeroconf) {
    setText('zeroconf-device-name', state.deviceName || settings.deviceName || 'GMod Bridge');
  }

  // Daemon error callout
  let daemonErrorText = '';
  if (typeof state.daemonError === 'string' && state.daemonError.trim()) {
    daemonErrorText = state.daemonError.trim();
  } else if (state.daemonState === 'missing_binary') {
    if (backend === 'soloist') {
      daemonErrorText = (diagnostics.soloist && diagnostics.soloist.error)
        || 'Spotify Soloist binary is missing or not executable. Place the official soloist binary at ./bin/soloist (or set SOLOIST_PATH), then restart the Spotify daemon.';
    } else {
      daemonErrorText = (diagnostics.librespot && diagnostics.librespot.error)
        || 'go-librespot binary is missing or not executable. Install it or set LIBRESPOT_PATH, then restart the daemon.';
    }
  }
  const errorBox = $('daemon-error-box');
  errorBox.classList.toggle('hidden', !daemonErrorText);
  if (daemonErrorText) setText('daemon-error-text', daemonErrorText);

  updateAesKeyTip();
}

function getSelectedBackend() {
  const select = $('setting-spotify-backend');
  if (select && (select.value === 'soloist' || select.value === 'librespot')) return select.value;
  const settings = currentState && currentState.settings;
  return settings && settings.spotifyBackend === 'soloist' ? 'soloist' : 'librespot';
}

function hasAesKeyError() {
  const texts = [];
  if (currentState) {
    if (typeof currentState.daemonError === 'string') texts.push(currentState.daemonError);
    const lib = currentState.diagnostics && currentState.diagnostics.librespot;
    if (lib && typeof lib.error === 'string') texts.push(lib.error);
  }
  for (let i = logs.length - 1; i >= 0 && i >= logs.length - 80; i--) {
    const entry = logs[i];
    if (!entry || typeof entry.message !== 'string') continue;
    if (entry.source === 'librespot' || entry.source === 'app' || entry.source === 'audio') {
      texts.push(entry.message);
    }
  }
  return texts.some((text) => /failed retrieving aes key|aes key[^\n]{0,80}code\s*1/i.test(text));
}

function updateAesKeyTip() {
  const tip = $('aes-key-tip');
  if (!tip) return;
  const show = getSelectedBackend() === 'librespot' && hasAesKeyError();
  tip.classList.toggle('hidden', !show);
}

function updateDeviceAuthCountdown() {
  if (!deviceAuthVisible) return;
  const box = $('device-auth-box');
  const wrap = box.querySelector('.pairing-expiry');
  const strong = $('device-auth-countdown');
  if (!wrap || !strong) return;

  if (!Number.isFinite(deviceAuthExpiresAt)) {
    strong.textContent = '--:--';
    wrap.classList.remove('expired');
    return;
  }
  const remaining = deviceAuthExpiresAt - Date.now();
  if (remaining <= 0) {
    strong.textContent = 'Expired';
    wrap.classList.add('expired');
  } else {
    strong.textContent = formatCountdown(remaining);
    wrap.classList.remove('expired');
  }
}

function setSelectValue(select, value) {
  if (!select || value === undefined || value === null) return;
  const str = String(value);
  const exists = Array.from(select.options).some((opt) => opt.value === str);
  if (!exists) {
    const opt = document.createElement('option');
    opt.value = str;
    opt.textContent = str.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    select.appendChild(opt);
  }
  select.value = str;
}

function updateInitialVolumeLabel() {
  const input = $('initial-volume');
  const label = $('initial-volume-value');
  const pct = clamp(Number(input.value) || 0, 0, 100);
  if (label) label.textContent = `${Math.round(pct)}%`;
  setRangeFill(input, pct);
}

function updateSecretFieldHints(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return;
  const hint = $('token-stored-hint');
  if (hint) {
    hint.textContent = snapshot.hasSpotifyAccessToken
      ? 'A Spotify access token is already stored. Leave this blank to keep it.'
      : 'No access token stored yet. Paste one to authenticate.';
  }
  const tokenInput = $('spotify-token-access-token');
  if (tokenInput) {
    tokenInput.placeholder = snapshot.hasSpotifyAccessToken
      ? '•••••••••••• (stored — leave blank to keep)'
      : 'Paste Spotify access token';
  }
  const soloistInput = $('setting-soloist-api-key');
  if (soloistInput) {
    soloistInput.placeholder = snapshot.hasSoloistApiKey
      ? 'Saved (leave blank to keep)'
      : 'Paste Soloist developer API key';
  }
}

function populateSettingsForm(snapshot) {
  if (!snapshot) return;
  $('station-name').value = snapshot.stationName || '';
  $('device-name').value = snapshot.deviceName || '';
  setSelectValue($('setting-spotify-backend'), snapshot.spotifyBackend === 'soloist' ? 'soloist' : 'librespot');
  $('setting-soloist-audio-device').value = snapshot.soloistAudioDevice || 'gmod_radio_sink';
  $('setting-soloist-api-key').value = '';
  setSelectValue($('device-type'), snapshot.deviceType || 'speaker');
  setSelectValue($('auth-mode'), snapshot.authMode || 'device_auth');
  $('zeroconf-enabled').checked = !!snapshot.zeroconfEnabled;
  $('zeroconf-persist').checked = !!snapshot.zeroconfPersistCredentials;
  $('interactive-callback-port').value = snapshot.interactiveCallbackPort ?? '';
  $('spotify-token-username').value = snapshot.spotifyTokenUsername || '';
  $('spotify-token-access-token').value = '';
  setSelectValue($('spotify-bitrate'), snapshot.spotifyBitrate ?? 160);
  setSelectValue($('mp3-bitrate'), snapshot.mp3Bitrate ?? 192);
  $('normalisation-enabled').checked = !!snapshot.normalisationEnabled;
  const rawVolume = Number(snapshot.initialVolume);
  const volume = Number.isFinite(rawVolume) ? clamp(rawVolume, 0, 100) : 80;
  $('initial-volume').value = String(volume);
  updateInitialVolumeLabel();
  $('crossfade-ms').value = snapshot.crossfadeDurationMs ?? 0;
  $('firewall-ports').checked = !!snapshot.preferFirewallFriendlyPorts;
  updateBackendFields();
}

function syncSettings(settingsSnapshot) {
  if (!settingsSnapshot || typeof settingsSnapshot !== 'object') return;
  settingsBaseline = { ...settingsSnapshot };

  updateSecretFieldHints(settingsSnapshot);

  const formFocused = isSettingsFormFocused();
  if (!settingsDirty && !formFocused) {
    populateSettingsForm(settingsBaseline);
  } else {
    updateBackendFields();
  }
}

function isSettingsFormFocused() {
  const form = $('settings-form');
  const active = document.activeElement;
  return !!(form && active && form.contains(active) && active.matches('input, select, textarea'));
}

function updateAuthFields() {
  const librespot = getSelectedBackend() === 'librespot';
  const mode = $('auth-mode').value;
  $('zeroconf-fields').classList.toggle('hidden', !librespot || mode !== 'zeroconf');
  $('interactive-fields').classList.toggle('hidden', !librespot || mode !== 'interactive');
  $('token-fields').classList.toggle('hidden', !librespot || mode !== 'spotify_token');
}

function updateBackendFields() {
  const backend = getSelectedBackend();
  const form = $('settings-form');
  if (form) form.dataset.backend = backend;
  const soloistPanel = $('soloist-fields');
  if (soloistPanel) soloistPanel.classList.toggle('hidden', backend !== 'soloist');
  updateAuthFields();
  updateAesKeyTip();
}

function setSettingsDirty(dirty) {
  settingsDirty = dirty;
  $('settings-dirty-badge').classList.toggle('hidden', !dirty);
}

function setButtonBusy(button, busy, busyLabel) {
  if (!button) return;
  if (busy) {
    pendingButtons.add(button);
    if (!button.dataset.originalLabel) button.dataset.originalLabel = button.textContent;
    button.disabled = true;
    if (busyLabel) button.textContent = busyLabel;
  } else {
    pendingButtons.delete(button);
    button.disabled = false;
    if (button.dataset.originalLabel) {
      button.textContent = button.dataset.originalLabel;
      delete button.dataset.originalLabel;
    }
  }
}

function onSettingsEdit(event) {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  if (target.id === 'auth-mode') updateAuthFields();
  if (target.id === 'setting-spotify-backend') updateBackendFields();
  if (target.id === 'initial-volume') updateInitialVolumeLabel();
  if (!settingsDirty) setSettingsDirty(true);
  editVersion++;
}

function serializeSettingsForm() {
  const stationName = $('station-name').value.trim();
  const deviceName = $('device-name').value.trim();
  if (!stationName) {
    toast('Station Name cannot be empty', 'error');
    $('station-name').focus();
    return null;
  }
  if (!deviceName) {
    toast('Spotify Connect Device Name cannot be empty', 'error');
    $('device-name').focus();
    return null;
  }

  const authMode = $('auth-mode').value;
  const portRaw = $('interactive-callback-port').value.trim();
  let callbackPort = Number(portRaw);
  if (authMode === 'interactive') {
    if (!Number.isInteger(callbackPort) || callbackPort < 1 || callbackPort > 65535) {
      toast('Interactive OAuth callback port must be between 1 and 65535', 'error');
      $('interactive-callback-port').focus();
      return null;
    }
  } else if (!Number.isInteger(callbackPort) || callbackPort < 1 || callbackPort > 65535) {
    callbackPort = Number(settingsBaseline && settingsBaseline.interactiveCallbackPort) || 8888;
  }

  const crossfadeRaw = $('crossfade-ms').value.trim();
  const crossfadeDurationMs = crossfadeRaw === '' ? 0 : Number(crossfadeRaw);
  if (!Number.isFinite(crossfadeDurationMs) || crossfadeDurationMs < 0 || crossfadeDurationMs > 30000) {
    toast('Crossfade must be between 0 and 30000 ms', 'error');
    $('crossfade-ms').focus();
    return null;
  }

  const spotifyBitrate = Number($('spotify-bitrate').value);
  if (![96, 160, 320].includes(spotifyBitrate)) {
    toast('Invalid Spotify audio bitrate', 'error');
    return null;
  }
  const mp3Bitrate = Number($('mp3-bitrate').value);
  if (![128, 192, 256, 320].includes(mp3Bitrate)) {
    toast('Invalid broadcast MP3 bitrate', 'error');
    return null;
  }

  const initialVolume = clamp(Math.round(Number($('initial-volume').value) || 0), 0, 100);
  const deviceType = $('device-type').value;
  const spotifyBackend = $('setting-spotify-backend').value === 'soloist' ? 'soloist' : 'librespot';
  const soloistAudioDevice = $('setting-soloist-audio-device').value.trim() || 'gmod_radio_sink';
  const payload = {
    stationName,
    deviceName,
    deviceType,
    spotifyBackend,
    soloistAudioDevice,
    authMode,
    zeroconfEnabled: $('zeroconf-enabled').checked,
    zeroconfPersistCredentials: $('zeroconf-persist').checked,
    interactiveCallbackPort: callbackPort,
    spotifyTokenUsername: $('spotify-token-username').value.trim(),
    spotifyBitrate,
    mp3Bitrate,
    normalisationEnabled: $('normalisation-enabled').checked,
    initialVolume,
    crossfadeDurationMs: Math.round(crossfadeDurationMs),
    preferFirewallFriendlyPorts: $('firewall-ports').checked,
  };
  const accessToken = $('spotify-token-access-token').value.trim();
  if (accessToken) payload.spotifyTokenAccessToken = accessToken;
  const soloistApiKey = $('setting-soloist-api-key').value.trim();
  if (soloistApiKey) payload.soloistApiKey = soloistApiKey;
  return payload;
}

async function handleSaveSettings(event) {
  event.preventDefault();
  if (settingsSaving) return;
  const payload = serializeSettingsForm();
  if (!payload) return;

  const versionAtSave = editVersion;
  const tokenInput = $('spotify-token-access-token');
  const soloistKeyInput = $('setting-soloist-api-key');
  settingsSaving = true;
  const saveBtn = $('save-settings-btn');
  setButtonBusy(saveBtn, true, 'Saving…');
  try {
    await api('/api/admin/settings', { method: 'PATCH', body: payload });
    if (editVersion === versionAtSave) {
      if (tokenInput) tokenInput.value = '';
      if (soloistKeyInput) soloistKeyInput.value = '';
      settingsDirty = false;
      setSettingsDirty(false);
    }
    toast('Settings saved & applied', 'success');
    try {
      await loadState();
    } catch { /* SSE will refresh the state shortly */ }
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 401)) {
      toast(err && err.message ? err.message : 'Failed to save settings', 'error');
    }
  } finally {
    settingsSaving = false;
    setButtonBusy(saveBtn, false);
  }
}

function handleResetSettings() {
  if (!settingsBaseline) {
    toast('Nothing to reset yet', 'info');
    return;
  }
  editVersion++;
  settingsDirty = false;
  setSettingsDirty(false);
  populateSettingsForm(settingsBaseline);
  updateSecretFieldHints(settingsBaseline);
  toast('Unsaved changes discarded', 'info', 2200);
}

async function handleRestartDaemon() {
  const button = $('restart-daemon-btn');
  if (pendingButtons.has(button)) return;
  setButtonBusy(button, true, 'Restarting…');
  try {
    await api('/api/admin/spotify/restart', { method: 'POST' });
    toast('Spotify daemon restarting…', 'info');
    window.setTimeout(() => {
      loadState().catch(() => { /* SSE will refresh when ready */ });
    }, 1500);
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 401)) {
      toast(err && err.message ? err.message : 'Failed to restart Spotify daemon', 'error');
    }
  } finally {
    setButtonBusy(button, false);
  }
}

async function handleResetCredentials() {
  const button = $('reset-credentials-btn');
  if (pendingButtons.has(button)) return;
  const confirmed = await confirmDialog({
    title: 'Unlink / re-pair Spotify account?',
    message: 'This clears the stored Spotify credentials and restarts the daemon. You will need to pair or log in again before music can play.',
    confirmLabel: 'Unlink Account',
    cancelLabel: 'Cancel',
    danger: true,
  });
  if (!confirmed) return;
  setButtonBusy(button, true, 'Unlinking…');
  try {
    await api('/api/admin/spotify/reset-credentials', { method: 'POST' });
    toast('Spotify account unlinked — pair again to continue', 'success');
    window.setTimeout(() => {
      loadState().catch(() => { /* SSE will refresh */ });
    }, 800);
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 401)) {
      toast(err && err.message ? err.message : 'Failed to unlink Spotify account', 'error');
    }
  } finally {
    setButtonBusy(button, false);
  }
}

async function handleCompleteInteractive() {
  const button = $('interactive-complete-btn');
  const input = $('interactive-callback-input');
  if (pendingButtons.has(button)) return;
  const value = input.value.trim();
  if (!value) {
    toast('Paste the redirected callback URL first', 'error');
    input.focus();
    return;
  }
  if (!/^https?:\/\//i.test(value)) {
    toast('Callback URL must start with http:// or https://', 'error');
    input.focus();
    return;
  }
  setButtonBusy(button, true, 'Completing…');
  try {
    await api('/api/admin/spotify/interactive-callback', { method: 'POST', body: { callbackUrl: value } });
    input.value = '';
    toast('Spotify login completed', 'success');
    try {
      await loadState();
    } catch { /* SSE will refresh the state shortly */ }
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 401)) {
      toast(err && err.message ? err.message : 'Could not complete Spotify login', 'error');
    }
  } finally {
    setButtonBusy(button, false);
  }
}

/* --------------------------------------------------------------------------
   Card 3: Now Playing
   -------------------------------------------------------------------------- */

function renderNowPlaying(playback, state) {
  const track = (playback && playback.track) || null;
  const cover = $('now-playing-cover');
  const placeholder = $('now-playing-cover-placeholder');

  const coverUrl = safeUrl(track && track.albumCoverUrl) || (track && typeof track.albumCoverUrl === 'string' && track.albumCoverUrl.startsWith('data:image/') ? track.albumCoverUrl : null);
  if (track && coverUrl) {
    if (cover.getAttribute('src') !== coverUrl) {
      cover.src = coverUrl;
      cover.classList.remove('hidden');
      placeholder.classList.add('hidden');
    }
  } else {
    if (cover.hasAttribute('src')) cover.removeAttribute('src');
    cover.classList.add('hidden');
    placeholder.classList.remove('hidden');
  }

  setText('now-playing-title', (track && track.name) || 'Nothing playing');
  const artists = track && Array.isArray(track.artistNames) && track.artistNames.length
    ? track.artistNames.join(', ')
    : '';
  setText('now-playing-artists', artists || 'Connect Spotify and start a track');
  setText('now-playing-album', (track && track.albumName) || '—');

  // Playback state pill
  const pill = $('playback-state-pill');
  let pillLabel = 'Idle';
  let pillCls = 'badge badge-neutral';
  const connected = !!(playback && playback.connected);
  const isPlaying = !!(playback && playback.connected && playback.active && !playback.paused && !playback.stopped && !playback.buffering);
  if (!playback || !connected) {
    pillLabel = 'No Device';
    pillCls = 'badge badge-neutral';
  } else if (playback.buffering) {
    pillLabel = 'Buffering';
    pillCls = 'badge badge-blue';
  } else if (playback.stopped) {
    pillLabel = 'Stopped';
    pillCls = 'badge badge-neutral';
  } else if (playback.paused) {
    pillLabel = 'Paused';
    pillCls = 'badge badge-amber';
  } else if (playback.active) {
    pillLabel = 'Playing';
    pillCls = 'badge badge-accent';
  } else {
    pillLabel = 'Connected';
    pillCls = 'badge badge-neutral';
  }
  pill.textContent = pillLabel;
  pill.className = pillCls;

  // Transport buttons state
  const canControl = connected;
  $('btn-shuffle').disabled = !canControl;
  $('btn-prev').disabled = !canControl;
  $('btn-playpause').disabled = !canControl;
  $('btn-next').disabled = !canControl;
  $('btn-repeat').disabled = !canControl;
  $('volume-slider').disabled = !canControl;

  $('icon-play').classList.toggle('hidden', isPlaying);
  $('icon-pause').classList.toggle('hidden', !isPlaying);
  const pp = $('btn-playpause');
  pp.title = isPlaying ? 'Pause' : 'Play';
  pp.setAttribute('aria-label', isPlaying ? 'Pause' : 'Play');

  const shuffle = !!(playback && (playback.shuffleContext || playback.shuffle));
  const shuffleBtn = $('btn-shuffle');
  shuffleBtn.classList.toggle('active', shuffle);
  shuffleBtn.setAttribute('aria-pressed', shuffle ? 'true' : 'false');

  if (playback && playback.repeatTrack) currentRepeatMode = 'track';
  else if (playback && playback.repeatContext) currentRepeatMode = 'context';
  else currentRepeatMode = 'off';
  const repeatBtn = $('btn-repeat');
  const repeatLabel = currentRepeatMode === 'track' ? 'One' : currentRepeatMode === 'context' ? 'All' : 'Off';
  setText('repeat-mode-label', repeatLabel);
  repeatBtn.classList.toggle('active', currentRepeatMode !== 'off');
  repeatBtn.setAttribute('aria-pressed', currentRepeatMode !== 'off' ? 'true' : 'false');
  repeatBtn.title = `Repeat: ${currentRepeatMode === 'track' ? 'track' : currentRepeatMode === 'context' ? 'context' : 'off'}`;

  // Volume sync (respect user dragging / debounce window)
  const volumeSlider = $('volume-slider');
  const volumeValue = $('volume-value');
  const volume = playback && Number.isFinite(Number(playback.volume)) ? clamp(Number(playback.volume), 0, 100) : 0;
  if ((Date.now() > volumeHoldUntil && document.activeElement !== volumeSlider) || !canControl) {
    volumeSlider.value = String(Math.round(volume));
    volumeValue.textContent = `${Math.round(volume)}%`;
    setRangeFill(volumeSlider, volume);
  }

  // Duration + seek bar
  const durationMs = track && Number.isFinite(Number(track.durationMs)) && Number(track.durationMs) > 0
    ? Number(track.durationMs)
    : 0;
  playerDurationMs = durationMs;
  const seekBar = $('seek-bar');
  const canSeek = connected && durationMs > 0;
  seekBar.classList.toggle('disabled', !canSeek);
  seekBar.setAttribute('aria-valuemax', String(Math.round(durationMs)));
  setText('seek-duration', formatTime(durationMs));
  if (!canSeek) {
    lastProgressFill = -1;
    setSeekVisual(0, 0);
  } else if (!seeking) {
    lastProgressFill = -1;
  }
}

function setSeekVisual(ratio, positionMs) {
  const pct = clamp(ratio, 0, 1) * 100;
  if (Math.abs(pct - lastProgressFill) > 0.03) {
    lastProgressFill = pct;
    $('seek-fill').style.width = `${pct.toFixed(3)}%`;
    $('seek-thumb').style.left = `${pct.toFixed(3)}%`;
  }
  setText('seek-current', formatTime(positionMs));
}

function getTrackPositionMs(playback) {
  if (!playback || !playback.track) return 0;
  const track = playback.track;
  const duration = Number.isFinite(Number(track.durationMs)) ? Number(track.durationMs) : 0;
  let pos = Number.isFinite(Number(track.positionMs)) ? Number(track.positionMs) : 0;
  const isPlaying = !!(playback.active && !playback.paused && !playback.stopped && !playback.buffering);
  const updatedAt = Number(track.updatedAt);
  if (isPlaying && Number.isFinite(updatedAt) && updatedAt > 0) {
    const elapsed = Date.now() - updatedAt;
    if (elapsed > 0) pos += elapsed;
  }
  if (seekOptimistic) {
    const age = Date.now() - seekOptimistic.at;
    if (age > 2500) {
      seekOptimistic = null;
    } else {
      pos = seekOptimistic.positionMs + (isPlaying ? age : 0);
    }
  }
  return clamp(pos, 0, duration > 0 ? duration : pos);
}

function updateProgressUI() {
  if (!currentState) return;
  const playback = currentState.playback;
  const track = playback && playback.track;
  if (!playerDurationMs || !playback || !playback.connected) return;

  if (seeking) {
    const pos = seekRatio * playerDurationMs;
    setSeekVisual(seekRatio, pos);
    return;
  }
  if (!track) return;
  const pos = getTrackPositionMs(playback);
  const ratio = playerDurationMs > 0 ? clamp(pos / playerDurationMs, 0, 1) : 0;
  setSeekVisual(ratio, pos);
  const ariaNow = Math.round(pos / 1000) * 1000;
  if (ariaNow !== lastProgressAria) {
    lastProgressAria = ariaNow;
    $('seek-bar').setAttribute('aria-valuenow', String(Math.round(pos)));
  }
}

function seekRatioFromEvent(event) {
  const bar = $('seek-bar');
  const rect = bar.getBoundingClientRect();
  if (rect.width <= 0) return seekRatio;
  return clamp((event.clientX - rect.left) / rect.width, 0, 1);
}

function handleSeekStart(event) {
  const playback = currentState && currentState.playback;
  if (!playback || !playback.connected || !playerDurationMs) return;
  if (event.button !== undefined && event.button !== 0) return;
  seeking = true;
  $('seek-bar').classList.add('dragging');
  seekRatio = seekRatioFromEvent(event);
  try { $('seek-bar').setPointerCapture(event.pointerId); } catch { /* ignore */ }
  event.preventDefault();
}

function handleSeekMove(event) {
  if (!seeking) return;
  seekRatio = seekRatioFromEvent(event);
}

async function handleSeekEnd(event) {
  if (!seeking) return;
  if (event.type === 'pointercancel') {
    seeking = false;
    $('seek-bar').classList.remove('dragging');
    return;
  }
  seekRatio = seekRatioFromEvent(event);
  seeking = false;
  $('seek-bar').classList.remove('dragging');
  try { $('seek-bar').releasePointerCapture(event.pointerId); } catch { /* ignore */ }
  if (!playerDurationMs) return;
  const positionMs = Math.round(clamp(seekRatio, 0, 1) * playerDurationMs);
  await commitSeek(positionMs);
}

async function commitSeek(positionMs) {
  const target = Math.round(clamp(positionMs, 0, playerDurationMs || positionMs));
  try {
    await api('/api/admin/player/seek', { method: 'POST', body: { positionMs: target } });
    seekOptimistic = { positionMs: target, at: Date.now() };
  } catch (err) {
    seekOptimistic = null;
    if (!(err instanceof ApiError && err.status === 401)) {
      toast(err && err.message ? err.message : 'Failed to seek', 'error');
    }
  }
}

async function playerCommand(path, body, successMessage) {
  try {
    const res = await api(path, { method: 'POST', body });
    if (successMessage) toast(successMessage, 'success', 2200);
    return res !== undefined ? res : true;
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 401)) {
      toast(err && err.message ? err.message : 'Playback command failed', 'error');
    }
    loadState().catch(() => { /* ignore */ });
    return null;
  }
}

async function handleTransport(action) {
  const playback = currentState && currentState.playback;
  if (!playback || !playback.connected) return;
  if (action === 'playpause') {
    await playerCommand('/api/admin/player/playpause');
  } else if (action === 'next') {
    await playerCommand('/api/admin/player/next');
  } else if (action === 'prev') {
    await playerCommand('/api/admin/player/prev');
  } else if (action === 'shuffle') {
    const enabled = !(playback.shuffleContext || playback.shuffle);
    playback.shuffleContext = enabled;
    renderNowPlaying(playback, currentState);
    const res = await playerCommand('/api/admin/player/shuffle', { enabled });
    if (res === null && currentState) renderNowPlaying(currentState.playback, currentState);
    else if (currentState) renderNowPlaying(currentState.playback, currentState);
  } else if (action === 'repeat') {
    const next = currentRepeatMode === 'off' ? 'context' : currentRepeatMode === 'context' ? 'track' : 'off';
    const prev = currentRepeatMode;
    currentRepeatMode = next;
    if (currentState && currentState.playback) {
      currentState.playback.repeatContext = next === 'context';
      currentState.playback.repeatTrack = next === 'track';
      renderNowPlaying(currentState.playback, currentState);
    }
    const res = await playerCommand('/api/admin/player/repeat', { mode: next });
    if (res === null && currentState && currentState.playback) {
      currentState.playback.repeatContext = prev === 'context';
      currentState.playback.repeatTrack = prev === 'track';
      renderNowPlaying(currentState.playback, currentState);
    } else if (currentState) {
      renderNowPlaying(currentState.playback, currentState);
    }
  }
}

function handleVolumeInput() {
  const slider = $('volume-slider');
  const value = clamp(Number(slider.value) || 0, 0, 100);
  setText('volume-value', `${Math.round(value)}%`);
  setRangeFill(slider, value);
  volumeHoldUntil = Date.now() + 1500;
  if (volumeTimer) window.clearTimeout(volumeTimer);
  volumeTimer = window.setTimeout(async () => {
    volumeTimer = null;
    try {
      await api('/api/admin/player/volume', { method: 'POST', body: { volume: value } });
      volumeHoldUntil = Date.now() + 700;
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        toast(err && err.message ? err.message : 'Failed to set volume', 'error');
      }
      loadState().catch(() => { /* ignore */ });
    }
  }, 160);
}

async function handlePlayUri() {
  const button = $('play-uri-btn');
  const input = $('play-uri-input');
  if (pendingButtons.has(button)) return;
  const uri = input.value.trim();
  if (!uri) {
    toast('Paste a Spotify link or URI first', 'error');
    input.focus();
    return;
  }
  const looksValid = /^spotify:/i.test(uri) || /^https?:\/\/(open\.)?spotify\.com\//i.test(uri);
  if (!looksValid) {
    toast('Enter a Spotify link (open.spotify.com/…) or spotify: URI', 'error');
    input.focus();
    return;
  }
  setButtonBusy(button, true, 'Playing…');
  try {
    await api('/api/admin/player/play', { method: 'POST', body: { uri } });
    input.value = '';
    toast('Playback requested', 'success', 2500);
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 401)) {
      toast(err && err.message ? err.message : 'Could not start playback', 'error');
    }
  } finally {
    setButtonBusy(button, false);
  }
}

/* --------------------------------------------------------------------------
   Card 4: Audio mixer + VU meter
   -------------------------------------------------------------------------- */

function setLevelTarget(level) {
  if (!level || typeof level !== 'object') return;
  const rawDb = Number(level.rmsDb);
  const db = Number.isFinite(rawDb) ? clamp(rawDb, -60, 0) : -60;
  const rawPeak = Number(level.peak);
  const peak = Number.isFinite(rawPeak) ? clamp(rawPeak, 0, 1) : 0;
  const peakDb = peak > 0.000001 ? clamp(20 * Math.log10(peak), -60, 0) : -60;
  const source = ['spotify', 'browser', 'test_tone', 'silence'].includes(level.source) ? level.source : 'silence';
  levelTarget = { db, peakDb, source, hasSignal: !!level.hasSignal };
  renderVuSource(source);
}

function renderVuSource(source) {
  const badge = $('vu-source');
  if (!badge) return;
  const map = {
    spotify: { label: 'SPOTIFY', cls: 'badge badge-accent' },
    browser: { label: 'BROWSER', cls: 'badge badge-cyan' },
    test_tone: { label: 'TEST TONE', cls: 'badge badge-blue' },
    silence: { label: 'SILENCE', cls: 'badge badge-neutral' },
  };
  const meta = map[source] || map.silence;
  badge.textContent = meta.label;
  badge.className = meta.cls;
}

function animateLevel() {
  levelDisplay.db += (levelTarget.db - levelDisplay.db) * 0.18;
  const peakRate = levelTarget.peakDb > levelDisplay.peak ? 0.5 : 0.055;
  levelDisplay.peak += (levelTarget.peakDb - levelDisplay.peak) * peakRate;

  const dbPct = clamp(((levelDisplay.db + 60) / 60) * 100, 0, 100);
  const peakPct = clamp(((levelDisplay.peak + 60) / 60) * 100, 0, 100);

  if (Math.abs(dbPct - lastVuLevel) > 0.05) {
    lastVuLevel = dbPct;
    $('vu-bar').style.setProperty('--level', `${dbPct.toFixed(2)}%`);
  }
  if (Math.abs(peakPct - lastVuPeak) > 0.05) {
    lastVuPeak = peakPct;
    $('vu-peak').style.left = `${peakPct.toFixed(2)}%`;
  }
  const dbText = `${levelDisplay.db.toFixed(1)} dB`;
  if (dbText !== lastVuText) {
    lastVuText = dbText;
    setText('vu-db', dbText);
  }
}

function renderMixer(state) {
  const diag = state.diagnostics || {};
  const toneOn = typeof state.testToneEnabled === 'boolean' ? state.testToneEnabled : !!diag.testToneEnabled;
  currentTestToneOn = toneOn;
  const toneBtn = $('test-tone-btn');
  toneBtn.setAttribute('aria-pressed', toneOn ? 'true' : 'false');
  setText('test-tone-btn-label', toneOn ? 'Stop Test Audio Tone' : 'Enable Test Audio Tone');

  const muted = !!state.muted;
  const muteBtn = $('mute-btn');
  muteBtn.setAttribute('aria-pressed', muted ? 'true' : 'false');
  setText('mute-btn-label', muted ? 'Unmute Stream' : 'Mute Stream');

  const settings = state.settings || {};
  const gainSlider = $('gain-slider');
  const rawGain = Number(settings.masterGain ?? 1);
  const gainPct = Number.isFinite(rawGain) ? clamp(Math.round(rawGain * 100), 0, 200) : 100;
  if (Date.now() > gainHoldUntil && document.activeElement !== gainSlider) {
    gainSlider.value = String(gainPct);
    setText('gain-value', `${gainPct}%`);
    setRangeFill(gainSlider, gainPct / 2);
  }
}

async function handleTestTone() {
  const button = $('test-tone-btn');
  if (pendingButtons.has(button)) return;
  const target = !currentTestToneOn;
  button.disabled = true;
  try {
    const res = await api('/api/admin/audio/test-tone', { method: 'POST', body: { enabled: target } });
    const enabled = res && typeof res.enabled === 'boolean' ? res.enabled : target;
    currentTestToneOn = enabled;
    if (currentState) {
      currentState.testToneEnabled = enabled;
      if (currentState.diagnostics) currentState.diagnostics.testToneEnabled = enabled;
      renderMixer(currentState);
    }
    toast(enabled ? 'Test audio tone enabled' : 'Test audio tone stopped', 'success', 2400);
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 401)) {
      toast(err && err.message ? err.message : 'Failed to toggle test tone', 'error');
    }
  } finally {
    button.disabled = false;
  }
}

async function handleMute() {
  const button = $('mute-btn');
  if (pendingButtons.has(button)) return;
  const currentMuted = currentState ? !!currentState.muted : false;
  const target = !currentMuted;
  button.disabled = true;
  try {
    const res = await api('/api/admin/audio/mute', { method: 'POST', body: { muted: target } });
    let muted = target;
    if (res && typeof res.muted === 'boolean') muted = res.muted;
    else if (res && res.state && typeof res.state.muted === 'boolean') muted = res.state.muted;
    if (currentState) {
      currentState.muted = muted;
      if (currentState.settings) currentState.settings.muted = muted;
      renderMixer(currentState);
    }
    toast(muted ? 'Stream muted' : 'Stream unmuted', muted ? 'info' : 'success', 2400);
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 401)) {
      toast(err && err.message ? err.message : 'Failed to change mute state', 'error');
    }
  } finally {
    button.disabled = false;
  }
}

function handleGainInput() {
  const slider = $('gain-slider');
  const pct = clamp(Number(slider.value) || 0, 0, 200);
  setText('gain-value', `${Math.round(pct)}%`);
  setRangeFill(slider, pct / 2);
  gainHoldUntil = Date.now() + 1600;
  if (gainTimer) window.clearTimeout(gainTimer);
  gainTimer = window.setTimeout(async () => {
    gainTimer = null;
    try {
      await api('/api/admin/audio/gain', { method: 'POST', body: { gain: pct / 100 } });
      gainHoldUntil = Date.now() + 700;
    } catch (err) {
      if (!(err instanceof ApiError && err.status === 401)) {
        toast(err && err.message ? err.message : 'Failed to set output gain', 'error');
      }
      loadState().catch(() => { /* ignore */ });
    }
  }, 180);
}

function updatePreviewUI() {
  const button = $('preview-toggle-btn');
  const audio = $('local-preview-audio');
  if (button) {
    button.setAttribute('aria-pressed', previewOn ? 'true' : 'false');
    button.classList.toggle('btn-danger', previewOn);
    button.classList.toggle('btn-secondary', !previewOn);
    setText('preview-toggle-label', previewOn ? 'Stop Listening' : 'Listen Locally');
  }
  if (audio) audio.classList.toggle('hidden', !previewOn);
}

function togglePreview() {
  const audio = $('local-preview-audio');
  if (!audio) return;
  if (previewOn) {
    stopPreview();
    return;
  }
  const origin = (currentUrls && typeof currentUrls.origin === 'string' && currentUrls.origin) || PREVIEW_FALLBACK_ORIGIN;
  const streamUrl = currentUrls && currentUrls.mp3 ? currentUrls.mp3 : `${origin}/stream.mp3`;
  previewOn = true;
  audio.src = `${streamUrl}${streamUrl.includes('?') ? '&' : '?'}t=${Date.now()}`;
  updatePreviewUI();
  try { audio.load(); } catch { /* ignore */ }
  const playPromise = audio.play();
  if (playPromise && typeof playPromise.catch === 'function') {
    playPromise.catch(() => {
      if (!previewOn) return;
      toast('Autoplay was blocked — press play on the audio player', 'info', 3200);
    });
  }
}

function stopPreview() {
  const audio = $('local-preview-audio');
  previewOn = false;
  if (audio) {
    try { audio.pause(); } catch { /* ignore */ }
    audio.removeAttribute('src');
    try { audio.load(); } catch { /* ignore */ }
  }
  updatePreviewUI();
}

/* --------------------------------------------------------------------------
   Card 0: Browser Audio Bridge (tab capture -> PCM s16le over WebSocket)
   -------------------------------------------------------------------------- */

function createFallbackPcmNode(ctx, sendPcm) {
  const processor = ctx.createScriptProcessor(2048, 2, 2);
  const step = ctx.sampleRate / INGEST_TARGET_RATE;
  let phase = 0;
  let prevL = 0;
  let prevR = 0;
  const out = new ArrayBuffer(INGEST_CHUNK_BYTES);
  const view = new Int16Array(out);
  let pos = 0;

  const pushSample = (l, r) => {
    if (l > 1) l = 1;
    else if (l < -1) l = -1;
    if (r > 1) r = 1;
    else if (r < -1) r = -1;
    view[pos++] = Math.round(l * 32767);
    view[pos++] = Math.round(r * 32767);
    if (pos >= view.length) {
      sendPcm(out.slice(0));
      pos = 0;
    }
  };

  processor.onaudioprocess = (event) => {
    const output = event.outputBuffer;
    if (output) {
      for (let ch = 0; ch < output.numberOfChannels; ch++) {
        try { output.getChannelData(ch).fill(0); } catch { /* ignore */ }
      }
    }
    const input = event.inputBuffer;
    if (!input || input.numberOfChannels === 0) return;
    const left = input.getChannelData(0);
    if (!left || left.length === 0) return;
    const right = input.numberOfChannels > 1 ? input.getChannelData(1) : left;
    const frames = left.length;
    const limit = frames - 1;
    while (phase < limit) {
      const i0 = Math.floor(phase);
      const frac = phase - i0;
      let l0;
      let r0;
      let l1;
      let r1;
      if (i0 < 0) {
        l0 = prevL;
        r0 = prevR;
        l1 = left[0];
        r1 = right[0];
      } else {
        l0 = left[i0];
        r0 = right[i0];
        l1 = left[i0 + 1];
        r1 = right[i0 + 1];
      }
      pushSample(l0 + (l1 - l0) * frac, r0 + (r1 - r0) * frac);
      phase += step;
    }
    phase -= frames;
    prevL = left[frames - 1];
    prevR = right[frames - 1];
  };

  return processor;
}

async function createIngestWorkletNode(ctx, sendPcm) {
  if (
    !ctx.audioWorklet ||
    typeof ctx.audioWorklet.addModule !== 'function' ||
    typeof AudioWorkletNode !== 'function'
  ) {
    throw new Error('AudioWorklet unavailable');
  }
  const blob = new Blob([INGEST_WORKLET_CODE], { type: 'application/javascript' });
  const url = URL.createObjectURL(blob);
  try {
    await ctx.audioWorklet.addModule(url);
    const node = new AudioWorkletNode(ctx, 'pcm-ingest-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
      channelCount: 2,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
    });
    node.port.onmessage = (event) => {
      if (event.data instanceof ArrayBuffer) sendPcm(event.data);
    };
    return { node, url };
  } catch (err) {
    try { URL.revokeObjectURL(url); } catch { /* ignore */ }
    throw err;
  }
}

function stopIngestKeepalive() {
  if (ingestKeepaliveTimer) {
    window.clearInterval(ingestKeepaliveTimer);
    ingestKeepaliveTimer = null;
  }
}

function startIngestKeepalive(ws) {
  stopIngestKeepalive();
  ingestKeepaliveTimer = window.setInterval(() => {
    if (ingestWs !== ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
    } catch { /* ignore */ }
  }, 20000);
}

function cleanupLocalIngest() {
  stopIngestKeepalive();
  ingestAudioSendReady = false;

  if (ingestAudioTrack) {
    try { ingestAudioTrack.onended = null; } catch { /* ignore */ }
    ingestAudioTrack = null;
  }

  const ws = ingestWs;
  ingestWs = null;
  if (ws) {
    ws.onopen = null;
    ws.onclose = null;
    ws.onerror = null;
    ws.onmessage = null;
    try { ws.close(1000, 'Broadcast stopped'); } catch { /* ignore */ }
  }

  const workletNode = ingestWorkletNode;
  ingestWorkletNode = null;
  if (workletNode) {
    try { workletNode.port.onmessage = null; } catch { /* ignore */ }
    try { workletNode.disconnect(); } catch { /* ignore */ }
  }

  const fallbackNode = ingestFallbackNode;
  ingestFallbackNode = null;
  if (fallbackNode) {
    try { fallbackNode.onaudioprocess = null; } catch { /* ignore */ }
    try { fallbackNode.disconnect(); } catch { /* ignore */ }
  }

  const sourceNode = ingestSourceNode;
  ingestSourceNode = null;
  if (sourceNode) {
    try { sourceNode.disconnect(); } catch { /* ignore */ }
  }

  const zeroGain = ingestZeroGain;
  ingestZeroGain = null;
  if (zeroGain) {
    try { zeroGain.disconnect(); } catch { /* ignore */ }
  }

  if (ingestWorkletUrl) {
    try { URL.revokeObjectURL(ingestWorkletUrl); } catch { /* ignore */ }
    ingestWorkletUrl = null;
  }

  const ctx = ingestAudioCtx;
  ingestAudioCtx = null;
  if (ctx) {
    try {
      const closing = ctx.close();
      if (closing && typeof closing.catch === 'function') closing.catch(() => {});
    } catch { /* ignore */ }
  }

  const stream = ingestStream;
  ingestStream = null;
  if (stream) {
    try { stream.getTracks().forEach((track) => track.stop()); } catch { /* ignore */ }
  }

  ingestLocalActive = false;
  ingestStarting = false;
  ingestLocalStartedAt = 0;
  ingestLocalBytesSent = 0;
}

function markServerIngestInactive() {
  if (currentState && currentState.browserIngest && currentState.browserIngest.active) {
    currentState.browserIngest.active = false;
    currentState.browserIngest.connectedAt = null;
  }
  if (currentState && currentState.diagnostics) {
    currentState.diagnostics.browserIngestActive = false;
  }
}

function stopLocalIngest(message) {
  const hadSession = ingestLocalActive || ingestStarting || Boolean(ingestWs);
  const hadLocalServerSession = ingestLocalActive || Boolean(ingestWs);
  cleanupLocalIngest();
  if (hadLocalServerSession) markServerIngestInactive();
  if (hadSession && message) toast(message, 'info', 2800);
  renderIngest(currentState);
}

function handleIngestSocketClosed(ws, event) {
  if (ingestWs !== ws) return;
  const wasActive = ingestLocalActive;
  const reason = event && typeof event.reason === 'string' ? event.reason : '';
  const code = event && typeof event.code === 'number' ? event.code : 0;
  const replaced = code === 4000 || /replaced/i.test(reason);
  cleanupLocalIngest();
  if (wasActive && !replaced) markServerIngestInactive();
  if (wasActive) {
    if (code === 4000 || /replaced/i.test(reason)) {
      toast('Another browser session took over the broadcast', 'info', 3600);
    } else if (/stopped by admin/i.test(reason)) {
      toast('Browser broadcast stopped by admin', 'info', 3200);
    } else if (code === 1000) {
      toast('Browser broadcast stopped', 'info', 2800);
    } else {
      toast('Browser broadcast connection closed', 'error', 3400);
    }
  }
  renderIngest(currentState);
}

function updateIngestTimer() {
  const state = currentState || {};
  const serverIngest = state.browserIngest && typeof state.browserIngest === 'object'
    ? state.browserIngest
    : {};
  const serverActive = Boolean(serverIngest.active);

  let elapsed = 0;
  let bytes = 0;
  if (ingestLocalActive) {
    elapsed = ingestLocalStartedAt > 0 ? Math.max(0, Date.now() - ingestLocalStartedAt) : 0;
    bytes = ingestLocalBytesSent || 0;
  } else if (serverActive) {
    const startedAt = connectedAtMs(serverIngest.connectedAt);
    elapsed = Math.max(0, Date.now() - startedAt);
    bytes = Math.max(0, Number(serverIngest.bytesReceived) || 0);
  }
  setText('ingest-elapsed', formatDurationLong(elapsed));
  setText('ingest-bytes', formatBytes(bytes));
}

function renderIngest(state) {
  const s = state && typeof state === 'object' ? state : {};
  const bi = s.browserIngest && typeof s.browserIngest === 'object' ? s.browserIngest : {};
  const serverActive = Boolean(bi.active);
  const localActive = ingestLocalActive;
  const active = localActive || serverActive;

  const badge = $('ingest-status-badge');
  if (badge) {
    badge.textContent = active ? '● BROADCASTING LIVE' : 'IDLE';
    badge.className = `badge ${active ? 'badge-accent ingest-live-badge' : 'badge-neutral'}`;
  }

  const note = $('ingest-session-note');
  if (note) {
    if (localActive) note.textContent = 'This browser is broadcasting';
    else if (serverActive) note.textContent = 'Another browser session is broadcasting';
    else note.textContent = 'No active browser broadcast';
  }

  const toggleBtn = $('ingest-toggle-btn');
  if (toggleBtn) {
    toggleBtn.textContent = ingestStarting
      ? 'Starting…'
      : localActive
        ? 'Stop Broadcast'
        : 'Broadcast Browser Tab';
    toggleBtn.disabled = ingestStarting;
    toggleBtn.classList.toggle('btn-primary', !localActive);
    toggleBtn.classList.toggle('btn-danger', localActive);
    toggleBtn.setAttribute('aria-pressed', localActive ? 'true' : 'false');
  }

  const forceBtn = $('ingest-force-stop-btn');
  if (forceBtn) {
    const showForce = serverActive && !localActive && !ingestStarting;
    forceBtn.classList.toggle('hidden', !showForce);
  }

  const sourceLabel = $('ingest-source-label');
  if (sourceLabel) {
    let labelText = 'No tab captured';
    if (localActive) {
      labelText = `Capturing: ${ingestLocalLabel || bi.label || 'Browser Tab Audio'}`;
    } else if (serverActive) {
      labelText = `Server source: ${bi.label || 'Browser Tab Audio'}`;
    }
    sourceLabel.textContent = labelText;
  }

  const titleInput = $('ingest-meta-title');
  const artistInput = $('ingest-meta-artist');
  const metaBtn = $('ingest-meta-btn');
  const metaEnabled = Boolean(localActive && ingestWs && ingestWs.readyState === WebSocket.OPEN);
  if (titleInput && artistInput && metaBtn) {
    titleInput.disabled = !metaEnabled;
    artistInput.disabled = !metaEnabled;
    metaBtn.disabled = !metaEnabled;
    if (!localActive && serverActive) {
      if (document.activeElement !== titleInput) titleInput.value = bi.title || '';
      if (document.activeElement !== artistInput) artistInput.value = bi.artist || '';
    }
  }

  updateIngestTimer();
}

async function startIngest() {
  if (ingestStarting || ingestLocalActive || ingestWs) return;

  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
    const host = location.hostname;
    const localHost = host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
    const secure = location.protocol === 'https:' || localHost || window.isSecureContext === true;
    toast(
      secure
        ? 'Tab audio capture is not supported in this browser — use Chrome or Edge.'
        : 'Tab audio capture needs HTTPS (or localhost). Open this admin panel over HTTPS in Chrome or Edge.',
      'error',
      5200,
    );
    return;
  }

  ingestStarting = true;
  renderIngest(currentState);

  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 2,
        sampleRate: INGEST_TARGET_RATE,
      },
    });
  } catch (err) {
    ingestStarting = false;
    renderIngest(currentState);
    const name = err && err.name;
    if (name === 'NotAllowedError' || name === 'AbortError') {
      toast('Tab capture cancelled', 'info', 2600);
    } else {
      toast(
        `Could not start tab capture: ${err && err.message ? err.message : 'permission denied'}`,
        'error',
        4400,
      );
    }
    return;
  }

  const audioTracks = stream.getAudioTracks ? stream.getAudioTracks() : [];
  if (!audioTracks || audioTracks.length === 0) {
    try { stream.getTracks().forEach((track) => track.stop()); } catch { /* ignore */ }
    ingestStarting = false;
    renderIngest(currentState);
    toast("No audio track shared — pick a browser tab and check 'Share tab audio'.", 'error', 5200);
    return;
  }

  // Stop every video track right away so zero video CPU / bandwidth is used.
  try { stream.getVideoTracks().forEach((track) => track.stop()); } catch { /* ignore */ }

  ingestStream = stream;
  const audioTrack = audioTracks[0];
  ingestAudioTrack = audioTrack;
  const capturedLabel = (audioTrack.label || '').trim() || 'Browser Tab Audio';
  ingestLocalLabel = capturedLabel;

  const titleInput = $('ingest-meta-title');
  const artistInput = $('ingest-meta-artist');
  if (titleInput && !titleInput.value.trim()) titleInput.value = capturedLabel;

  audioTrack.onended = () => {
    if (ingestAudioTrack !== audioTrack) return;
    stopLocalIngest('Tab audio sharing ended — broadcast stopped');
  };

  try {
    const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
    if (typeof AudioContextCtor !== 'function') {
      throw new Error('Web Audio is not available in this browser.');
    }
    let ctx;
    try {
      ctx = new AudioContextCtor({ sampleRate: INGEST_TARGET_RATE });
    } catch {
      ctx = new AudioContextCtor();
    }
    ingestAudioCtx = ctx;
    if (ctx.state === 'suspended') {
      try { await ctx.resume(); } catch { /* ignore */ }
    }

    const zeroGain = ctx.createGain();
    zeroGain.gain.value = 0;
    zeroGain.connect(ctx.destination);
    ingestZeroGain = zeroGain;

    const sourceNode = ctx.createMediaStreamSource(new MediaStream([audioTrack]));
    ingestSourceNode = sourceNode;

    const wsUrl = `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}${INGEST_WS_PATH}`;
    let ws;
    try {
      ws = new WebSocket(wsUrl);
    } catch {
      throw new Error('Could not open the ingest WebSocket.');
    }
    ws.binaryType = 'arraybuffer';
    ingestWs = ws;

    const sendPcm = (buffer) => {
      if (ingestWs !== ws || !ingestAudioSendReady) return;
      if (ws.readyState !== WebSocket.OPEN) return;
      if (ws.bufferedAmount > INGEST_MAX_BUFFERED) return;
      try {
        ws.send(buffer);
        ingestLocalBytesSent += buffer.byteLength;
      } catch { /* ignore */ }
    };

    let workletReady = false;
    try {
      const worklet = await createIngestWorkletNode(ctx, sendPcm);
      ingestWorkletNode = worklet.node;
      ingestWorkletUrl = worklet.url;
      sourceNode.connect(worklet.node);
      worklet.node.connect(zeroGain);
      workletReady = true;
    } catch {
      workletReady = false;
    }
    if (!workletReady) {
      const fallbackNode = createFallbackPcmNode(ctx, sendPcm);
      ingestFallbackNode = fallbackNode;
      sourceNode.connect(fallbackNode);
      fallbackNode.connect(zeroGain);
    }

    await new Promise((resolve, reject) => {
      let settled = false;
      ws.onopen = () => {
        if (ingestWs !== ws) {
          if (!settled) {
            settled = true;
            reject(new Error('Broadcast was cancelled.'));
          }
          return;
        }
        try {
          const title = titleInput ? titleInput.value.trim() : '';
          const artist = artistInput ? artistInput.value.trim() : '';
          ws.send(JSON.stringify({ type: 'meta', label: capturedLabel, title, artist }));
        } catch { /* ignore */ }
        ingestLocalActive = true;
        ingestStarting = false;
        ingestLocalStartedAt = Date.now();
        ingestLocalBytesSent = 0;
        ingestAudioSendReady = true;
        startIngestKeepalive(ws);
        if (!settled) {
          settled = true;
          resolve();
        }
        renderIngest(currentState);
        toast('Broadcasting browser tab audio', 'success', 2800);
      };
      ws.onerror = () => {
        if (!settled) {
          settled = true;
          reject(new Error('Could not connect to the ingest WebSocket.'));
        }
      };
      ws.onclose = (event) => {
        if (!settled) {
          settled = true;
          reject(new Error('Ingest connection closed before broadcasting started.'));
          return;
        }
        handleIngestSocketClosed(ws, event);
      };
    });
  } catch (err) {
    cleanupLocalIngest();
    ingestStarting = false;
    renderIngest(currentState);
    toast(err && err.message ? err.message : 'Could not start the browser broadcast.', 'error', 4600);
  }
}

function handleIngestToggle() {
  if (ingestStarting) return;
  if (ingestLocalActive || ingestWs) {
    stopLocalIngest('Browser broadcast stopped');
    return;
  }
  startIngest();
}

function handleIngestMetaUpdate() {
  const ws = ingestWs;
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    toast('Start a browser broadcast in this browser to update the display', 'error', 3000);
    return;
  }
  const titleInput = $('ingest-meta-title');
  const artistInput = $('ingest-meta-artist');
  const title = titleInput ? titleInput.value.trim() : '';
  const artist = artistInput ? artistInput.value.trim() : '';
  try {
    ws.send(JSON.stringify({ type: 'meta', title, artist }));
    toast('Display metadata updated', 'success', 2200);
  } catch {
    toast('Could not send display update', 'error', 3000);
  }
}

async function handleIngestForceStop() {
  const button = $('ingest-force-stop-btn');
  if (pendingButtons.has(button)) return;
  setButtonBusy(button, true, 'Stopping…');
  try {
    await api('/api/admin/ingest/stop', { method: 'POST' });
    markServerIngestInactive();
    toast('Remote browser broadcast stopped', 'success', 2600);
    try {
      await loadState();
    } catch { /* SSE will refresh shortly */ }
  } catch (err) {
    if (!(err instanceof ApiError && err.status === 401)) {
      toast(err && err.message ? err.message : 'Failed to stop remote broadcast', 'error');
    }
  } finally {
    setButtonBusy(button, false);
    renderIngest(currentState);
  }
}

/* --------------------------------------------------------------------------
   Card 5: Diagnostics + live logs
   -------------------------------------------------------------------------- */

function applyStatusClass(node, tone) {
  if (!node) return;
  node.className = `diag-status${tone ? ` ${tone}` : ''}`;
}

function renderDiagnostics(diag) {
  if (!diag || typeof diag !== 'object') return;

  const ffmpeg = diag.ffmpeg || {};
  if (ffmpeg.available) {
    setText('diag-ffmpeg-status', ffmpeg.version || 'Available');
    applyStatusClass($('diag-ffmpeg-status'), 'ok');
    setText('diag-ffmpeg-detail', ffmpeg.path || 'FFmpeg ready');
  } else {
    setText('diag-ffmpeg-status', 'Missing');
    applyStatusClass($('diag-ffmpeg-status'), 'bad');
    setText('diag-ffmpeg-detail', ffmpeg.error || ffmpeg.path || 'FFmpeg not found');
  }

  const librespot = diag.librespot || {};
  if (librespot.available) {
    setText('diag-librespot-status', librespot.version || 'Available');
    applyStatusClass($('diag-librespot-status'), 'ok');
    setText('diag-librespot-detail', librespot.path || 'go-librespot ready');
  } else {
    setText('diag-librespot-status', 'Missing');
    applyStatusClass($('diag-librespot-status'), 'bad');
    setText('diag-librespot-detail', librespot.error || librespot.path || 'go-librespot not found');
  }

  const soloist = diag.soloist || {};
  if (soloist.available) {
    setText('diag-soloist-status', soloist.version || 'Available');
    applyStatusClass($('diag-soloist-status'), 'ok');
    setText('diag-soloist-detail', soloist.path || 'Spotify Soloist ready');
  } else {
    setText('diag-soloist-status', 'Missing');
    applyStatusClass($('diag-soloist-status'), 'bad');
    setText('diag-soloist-detail', soloist.error || soloist.path || 'Place the official soloist binary at ./bin/soloist');
  }

  const activeBackend = diag.activeBackend === 'soloist' ? 'soloist' : 'librespot';
  if (activeBackend === 'soloist') {
    setText('diag-backend-status', 'Spotify Soloist');
    applyStatusClass($('diag-backend-status'), 'ok');
    setText('diag-backend-detail', 'Official Spotify engine (headless)');
  } else {
    setText('diag-backend-status', 'go-librespot');
    applyStatusClass($('diag-backend-status'), 'ok');
    setText('diag-backend-detail', 'Built-in Spotify Connect daemon');
  }

  const ingestActive = Boolean(diag.browserIngestActive);
  if (ingestActive) {
    setText('diag-ingest-status', 'Broadcasting');
    applyStatusClass($('diag-ingest-status'), 'ok');
    const ingest = (currentState && currentState.browserIngest) || {};
    const labelText = typeof ingest.label === 'string' && ingest.label.trim() ? ingest.label.trim() : 'Browser tab audio';
    setText('diag-ingest-detail', `${labelText} · ${formatBytes(ingest.bytesReceived || 0)} received`);
  } else {
    setText('diag-ingest-status', 'Idle');
    applyStatusClass($('diag-ingest-status'), '');
    setText('diag-ingest-detail', 'No browser tab feeding the stream');
  }

  if (diag.encoderRunning) {
    setText('diag-encoder-status', 'Running');
    applyStatusClass($('diag-encoder-status'), 'ok');
  } else {
    setText('diag-encoder-status', 'Stopped');
    applyStatusClass($('diag-encoder-status'), 'bad');
  }
  const restarts = Number(diag.encoderRestarts) || 0;
  setText('diag-encoder-detail', `Restarts: ${restarts} · ${formatBytes(diag.bytesEncoded)} encoded`);

  if (diag.fifoReady) {
    setText('diag-fifo-status', 'Ready');
    applyStatusClass($('diag-fifo-status'), 'ok');
  } else {
    setText('diag-fifo-status', 'Not Ready');
    applyStatusClass($('diag-fifo-status'), 'warn');
  }
  setText('diag-fifo-detail', diag.fifoPath || '—');

  diagBaseUptime = Number.isFinite(Number(diag.uptimeSeconds)) ? Number(diag.uptimeSeconds) : 0;
  diagBaseAt = Date.now();
  setText('diag-uptime', formatUptime(diagBaseUptime));
  applyStatusClass($('diag-uptime'), '');
  setText('diag-uptime-detail', `${formatBytes(diag.bytesEncoded)} broadcast · FIFO ${diag.fifoReady ? 'live' : 'idle'}`);
}

function logSourceLabel(source) {
  const map = {
    app: 'APP',
    librespot: 'SPOTIFY',
    soloist: 'SOLOIST',
    ingest: 'INGEST',
    ffmpeg: 'FFMPEG',
    audio: 'AUDIO',
  };
  return map[source] || String(source || 'LOG').toUpperCase();
}

function logMatchesFilter(entry) {
  if (logFilter === 'all') return true;
  const source = entry.source || 'app';
  if (logFilter === 'spotify') return source === 'librespot';
  if (logFilter === 'soloist') return source === 'soloist';
  if (logFilter === 'ingest') return source === 'ingest';
  if (logFilter === 'ffmpeg') return source === 'ffmpeg';
  if (logFilter === 'app') return !['librespot', 'soloist', 'ingest', 'ffmpeg'].includes(source);
  return true;
}

function createLogLine(entry) {
  const level = ['info', 'warn', 'error'].includes(entry.level) ? entry.level : 'info';
  const allowedSources = ['app', 'librespot', 'soloist', 'ingest', 'ffmpeg', 'audio'];
  const source = allowedSources.includes(entry.source) ? entry.source : 'app';
  const line = makeEl('div', `log-line lvl-${level}`);
  const time = makeEl('span', 'log-time', formatClock(entry.timestamp));
  const src = makeEl('span', `log-source src-${source}`, logSourceLabel(source));
  const msg = makeEl('span', 'log-msg', entry.message ?? '');
  line.append(time, src, msg);
  return line;
}

function renderLogs(forceScroll) {
  const consoleNode = $('log-console');
  if (!consoleNode) return;
  const filtered = logs.filter(logMatchesFilter);
  consoleNode.replaceChildren();
  if (filtered.length === 0) {
    consoleNode.appendChild(makeEl('div', 'log-empty', 'No log entries for this filter yet.'));
    return;
  }
  const fragment = document.createDocumentFragment();
  for (const entry of filtered) fragment.appendChild(createLogLine(entry));
  consoleNode.appendChild(fragment);
  if (forceScroll) consoleNode.scrollTop = consoleNode.scrollHeight;
}

function appendLog(entry) {
  if (!entry || typeof entry !== 'object') return;
  logs.push(entry);
  if (logs.length > MAX_LOGS) logs.splice(0, logs.length - MAX_LOGS);
  if (typeof entry.message === 'string' && /aes key|code\s*1/i.test(entry.message)) {
    updateAesKeyTip();
  }

  const consoleNode = $('log-console');
  if (!consoleNode) return;
  if (!logMatchesFilter(entry)) return;

  const atBottom = consoleNode.scrollHeight - consoleNode.scrollTop - consoleNode.clientHeight < 40;
  const empty = consoleNode.querySelector('.log-empty');
  if (empty) empty.remove();
  consoleNode.appendChild(createLogLine(entry));
  while (consoleNode.children.length > MAX_LOGS) consoleNode.removeChild(consoleNode.firstElementChild);
  if (atBottom) consoleNode.scrollTop = consoleNode.scrollHeight;
}

function setLogFilter(filter) {
  if (!['all', 'spotify', 'soloist', 'ingest', 'ffmpeg', 'app'].includes(filter)) return;
  logFilter = filter;
  const buttons = $('log-filters').querySelectorAll('.filter-pill');
  for (const btn of buttons) {
    const active = btn.dataset.logFilter === filter;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
  renderLogs(true);
}

/* --------------------------------------------------------------------------
   Timers + animation loop
   -------------------------------------------------------------------------- */

function startSecondTimer() {
  stopSecondTimer();
  secondTimer = window.setInterval(() => {
    updateDeviceAuthCountdown();
    updateListenerDurations();
    updateIngestTimer();
    if (currentState && currentState.diagnostics) {
      const elapsed = (Date.now() - diagBaseAt) / 1000;
      setText('diag-uptime', formatUptime(diagBaseUptime + Math.max(0, elapsed)));
    }
  }, 1000);
}

function stopSecondTimer() {
  if (secondTimer) {
    window.clearInterval(secondTimer);
    secondTimer = null;
  }
}

function startLoop() {
  if (rafId !== null) return;
  const tick = () => {
    rafId = window.requestAnimationFrame(tick);
    if (document.hidden) return;
    animateLevel();
    updateProgressUI();
  };
  rafId = window.requestAnimationFrame(tick);
}

function stopLoop() {
  if (rafId !== null) {
    window.cancelAnimationFrame(rafId);
    rafId = null;
  }
}

/* --------------------------------------------------------------------------
   Confirmation dialog
   -------------------------------------------------------------------------- */

function confirmDialog({ title, message, confirmLabel = 'Confirm', cancelLabel = 'Cancel', danger = true }) {
  return new Promise((resolve) => {
    const dialog = $('confirm-dialog');
    if (!dialog || typeof dialog.showModal !== 'function') {
      resolve(window.confirm(`${title}\n\n${message}`));
      return;
    }
    $('confirm-title').textContent = title;
    $('confirm-message').textContent = message;
    $('confirm-ok').textContent = confirmLabel;
    $('confirm-cancel').textContent = cancelLabel;
    $('confirm-ok').className = `btn ${danger ? 'btn-danger' : 'btn-primary'}`;
    dialog.returnValue = '';
    const onClose = () => {
      dialog.removeEventListener('close', onClose);
      resolve(dialog.returnValue === 'confirm');
    };
    dialog.addEventListener('close', onClose);
    dialog.showModal();
  });
}

/* --------------------------------------------------------------------------
   Event listeners
   -------------------------------------------------------------------------- */

function setupEventListeners() {
  // Login form
  $('login-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const pwdInput = $('login-password');
    const submit = $('login-submit');
    const password = pwdInput.value;
    if (!password) {
      showLoginError('Enter the admin password.');
      pwdInput.focus();
      return;
    }
    showLoginError('');
    submit.disabled = true;
    submit.textContent = 'Signing in…';
    try {
      await api('/api/admin/login', { method: 'POST', body: { password }, skipAuthHandling: true });
      authEnabled = true;
      authenticated = true;
      pwdInput.value = '';
      await enterDashboard();
    } catch (err) {
      showLoginError(err && err.status === 401 ? 'Incorrect password. Try again.' : (err && err.message) || 'Sign in failed.');
    } finally {
      submit.disabled = false;
      submit.textContent = 'Sign In';
    }
  });

  $('login-password').addEventListener('input', () => showLoginError(''));

  // Header
  $('logout-btn').addEventListener('click', async () => {
    const button = $('logout-btn');
    if (pendingButtons.has(button)) return;
    setButtonBusy(button, true, 'Signing out…');
    try {
      await api('/api/admin/logout', { method: 'POST', skipAuthHandling: true });
    } catch { /* clear local session either way */ }
    authenticated = false;
    pendingButtons.delete(button);
    button.disabled = false;
    button.textContent = 'Sign Out';
    delete button.dataset.originalLabel;
    showAuthGate();
    showLoginError('');
  });

  $('dismiss-security-tip').addEventListener('click', () => {
    $('security-tip').classList.add('hidden');
    try { sessionStorage.setItem('gmod-admin-tip-dismissed', '1'); } catch { /* ignore */ }
  });

  // Copy URL buttons
  for (const button of document.querySelectorAll('[data-copy]')) {
    button.addEventListener('click', () => handleCopyButton(button));
  }

  // Spotify pairing actions
  $('copy-device-code-btn').addEventListener('click', async () => {
    if (!deviceAuthCode) {
      toast('No pairing code available', 'error');
      return;
    }
    const ok = await copyText(deviceAuthCode);
    if (ok) {
      toast('Pairing code copied', 'success', 2200);
      const button = $('copy-device-code-btn');
      const old = button.dataset.originalLabel || button.textContent;
      button.dataset.originalLabel = old;
      button.textContent = 'Copied!';
      window.setTimeout(() => {
        if (button.dataset.originalLabel === old) {
          button.textContent = old;
          delete button.dataset.originalLabel;
        }
      }, 1400);
    } else {
      toast('Could not copy — select the code manually', 'error');
    }
  });

  $('interactive-complete-btn').addEventListener('click', handleCompleteInteractive);
  $('interactive-callback-input').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      handleCompleteInteractive();
    }
  });

  // Settings form
  const form = $('settings-form');
  form.addEventListener('input', onSettingsEdit);
  form.addEventListener('change', onSettingsEdit);
  form.addEventListener('submit', handleSaveSettings);
  form.addEventListener('focusout', () => {
    window.setTimeout(() => {
      if (!settingsDirty && settingsBaseline && !isSettingsFormFocused()) {
        populateSettingsForm(settingsBaseline);
      }
    }, 0);
  });
  form.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && event.target instanceof HTMLInputElement && event.target.type !== 'checkbox' && event.target.type !== 'range') {
      event.preventDefault();
      if (typeof form.requestSubmit === 'function') form.requestSubmit();
      else handleSaveSettings(event);
    }
  });

  $('reset-settings-btn').addEventListener('click', handleResetSettings);
  $('restart-daemon-btn').addEventListener('click', handleRestartDaemon);
  $('reset-credentials-btn').addEventListener('click', handleResetCredentials);

  // Now Playing
  const seekBar = $('seek-bar');
  seekBar.addEventListener('pointerdown', handleSeekStart);
  seekBar.addEventListener('pointermove', handleSeekMove);
  seekBar.addEventListener('pointerup', handleSeekEnd);
  seekBar.addEventListener('pointercancel', handleSeekEnd);
  seekBar.addEventListener('keydown', (event) => {
    if (!currentState || !currentState.playback || !currentState.playback.connected || !playerDurationMs) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const current = getTrackPositionMs(currentState.playback);
    const delta = event.key === 'ArrowRight' ? 5000 : -5000;
    const target = clamp(current + delta, 0, playerDurationMs);
    seekOptimistic = { positionMs: target, at: Date.now() };
    commitSeek(target);
  });

  $('btn-shuffle').addEventListener('click', () => handleTransport('shuffle'));
  $('btn-prev').addEventListener('click', () => handleTransport('prev'));
  $('btn-playpause').addEventListener('click', () => handleTransport('playpause'));
  $('btn-next').addEventListener('click', () => handleTransport('next'));
  $('btn-repeat').addEventListener('click', () => handleTransport('repeat'));

  $('volume-slider').addEventListener('input', handleVolumeInput);

  $('play-uri-btn').addEventListener('click', handlePlayUri);
  $('play-uri-input').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault();
      handlePlayUri();
    }
  });

  // Mixer
  $('test-tone-btn').addEventListener('click', handleTestTone);
  $('mute-btn').addEventListener('click', handleMute);
  $('gain-slider').addEventListener('input', handleGainInput);
  $('preview-toggle-btn').addEventListener('click', togglePreview);
  const previewAudio = $('local-preview-audio');
  previewAudio.addEventListener('pause', () => {
    if (!previewOn) return;
    previewOn = false;
    previewAudio.removeAttribute('src');
    try { previewAudio.load(); } catch { /* ignore */ }
    updatePreviewUI();
  });
  previewAudio.addEventListener('ended', () => {
    if (!previewOn) return;
    previewOn = false;
    updatePreviewUI();
  });
  previewAudio.addEventListener('error', () => {
    if (!previewOn) return;
    previewOn = false;
    updatePreviewUI();
    toast('Local preview could not connect to the MP3 stream', 'error');
  });

  // Track cover image failure fallback
  $('now-playing-cover').addEventListener('error', () => {
    $('now-playing-cover').classList.add('hidden');
    $('now-playing-cover-placeholder').classList.remove('hidden');
  });

  // Browser Audio Bridge
  $('ingest-toggle-btn').addEventListener('click', handleIngestToggle);
  $('ingest-force-stop-btn').addEventListener('click', handleIngestForceStop);
  $('ingest-meta-btn').addEventListener('click', handleIngestMetaUpdate);
  for (const inputId of ['ingest-meta-title', 'ingest-meta-artist']) {
    $(inputId).addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        handleIngestMetaUpdate();
      }
    });
  }

  // Log filters
  for (const btn of $('log-filters').querySelectorAll('.filter-pill')) {
    btn.addEventListener('click', () => setLogFilter(btn.dataset.logFilter));
  }

  // Global cleanup (keep connections alive if restored from bfcache)
  window.addEventListener('pagehide', (event) => {
    if (event.persisted) return;
    closeSSE();
    stopPreview();
    stopLocalIngest('');
  });
}

/* --------------------------------------------------------------------------
   Go
   -------------------------------------------------------------------------- */

boot().catch((err) => {
  const loading = $('loading-screen');
  if (loading) loading.classList.add('hidden');
  const gate = $('auth-gate');
  if (gate) gate.classList.remove('hidden');
  showLoginError(err && err.message ? err.message : 'Failed to start admin console.');
});
