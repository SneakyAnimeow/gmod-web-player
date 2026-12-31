/* ==========================================================================
   GMod Spotify Radio — Public Web Player & GMod TV Screen
   Zero dependencies, ES module. Works inside GMod Chromium DHTML/CEF offline.
   ========================================================================== */

const $ = (id) => document.getElementById(id);

const els = {
  audio: $('audio'),
  ambientArt: $('ambientArt'),
  stationName: $('stationName'),
  syncIndicator: $('syncIndicator'),
  topCopyBtn: $('topCopyBtn'),
  topCopyLabel: $('topCopyLabel'),
  artWrap: $('artWrap'),
  albumArt: $('albumArt'),
  statusPill: $('statusPill'),
  statusText: $('statusText'),
  trackTitle: $('trackTitle'),
  trackArtists: $('trackArtists'),
  trackAlbum: $('trackAlbum'),
  progressBar: $('progressBar'),
  progressFill: $('progressFill'),
  currentTime: $('currentTime'),
  durationTime: $('durationTime'),
  canvas: $('visualizerCanvas'),
  playToggle: $('playToggle'),
  playLabel: $('playLabel'),
  muteBtn: $('muteBtn'),
  volumeSlider: $('volumeSlider'),
  listenerText: $('listenerText'),
  bitrateBadge: $('bitrateBadge'),
  copyPlsBtn: $('copyPlsBtn'),
  copyPlsLabel: $('copyPlsLabel'),
  linksBtn: $('linksBtn'),
  audioGate: $('audioGate'),
  toast: $('toast'),
  modal: $('gmodModal'),
  modalClose: $('modalClose'),
  modalPls: $('modalPls'),
  modalM3u: $('modalM3u'),
  modalTv: $('modalTv'),
  modalWeb: $('modalWeb'),
};

const audio = els.audio;

/* --------------------------------------------------------------------------
   Small utilities
   -------------------------------------------------------------------------- */

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function cleanText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function setText(element, value) {
  if (element && element.textContent !== value) {
    element.textContent = value;
  }
}

function readStored(key) {
  try {
    return window.localStorage.getItem(key);
  } catch (err) {
    return null;
  }
}

function writeStored(key, value) {
  try {
    window.localStorage.setItem(key, value);
  } catch (err) {
    /* storage can be unavailable in hardened webviews */
  }
}

function escapeCssUrl(value) {
  return String(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/[\r\n]/g, '');
}

function formatTime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0:00';
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/* --------------------------------------------------------------------------
   Mode (TV kiosk)
   -------------------------------------------------------------------------- */

const query = new URLSearchParams(window.location.search);
const tvParam = query.get('tv');
const tvMode = tvParam === '1' || tvParam === 'true';
if (tvMode) {
  document.body.classList.add('tv-mode');
}

/* --------------------------------------------------------------------------
   Shared state
   -------------------------------------------------------------------------- */

const STORAGE_VOLUME = 'gmodRadio.volume';
const STORAGE_MUTED = 'gmodRadio.muted';
const BAR_COUNT = 32;

let latestState = null;
let hasReceivedState = false;
let mode = 'waiting';

let level = { rmsDb: -90, peak: 0, hasSignal: false, source: 'silence' };
let lastLevelAt = 0;

function buildFallbackUrls(originOverride) {
  let origin = originOverride;
  if (origin === undefined) {
    origin = window.location.origin;
    if (!origin || origin === 'null') {
      origin = `${window.location.protocol}//${window.location.host}`;
    }
  }
  origin = String(origin || '').replace(/\/+$/, '');
  return {
    origin,
    pls: `${origin}/stream.pls`,
    m3u: `${origin}/stream.m3u`,
    mp3: `${origin}/stream.mp3`,
    webpage: `${origin}/`,
    tvWebpage: `${origin}/?tv=1`,
  };
}

function normalizeUrls(raw) {
  const fallback = buildFallbackUrls();
  const source = raw && typeof raw === 'object' ? raw : {};
  const origin = cleanText(source.origin) || fallback.origin;
  const fromOrigin = buildFallbackUrls(origin);
  return {
    origin,
    pls: cleanText(source.pls) || fromOrigin.pls,
    m3u: cleanText(source.m3u) || fromOrigin.m3u,
    mp3: cleanText(source.mp3) || fromOrigin.mp3,
    webpage: cleanText(source.webpage) || fromOrigin.webpage,
    tvWebpage: cleanText(source.tvWebpage) || fromOrigin.tvWebpage,
  };
}

let urls = normalizeUrls(null);

function renderUrls() {
  setText(els.modalPls, urls.pls);
  setText(els.modalM3u, urls.m3u);
  setText(els.modalTv, urls.tvWebpage);
  setText(els.modalWeb, urls.webpage);
}

function applyLevel(raw) {
  if (!raw || typeof raw !== 'object') return;
  const rms = Number(raw.rmsDb);
  const peak = Number(raw.peak);
  level = {
    rmsDb: Number.isFinite(rms) ? clamp(rms, -120, 6) : -90,
    peak: Number.isFinite(peak) ? clamp(peak, 0, 1) : 0,
    hasSignal: Boolean(raw.hasSignal),
    source: typeof raw.source === 'string' ? raw.source : 'silence',
  };
  lastLevelAt = Date.now();
}

/* --------------------------------------------------------------------------
   Toast
   -------------------------------------------------------------------------- */

let toastTimer = null;

function showToast(message) {
  if (!els.toast) return;
  els.toast.textContent = message;
  els.toast.classList.add('is-visible');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastTimer = null;
    els.toast.classList.remove('is-visible');
  }, 2200);
}

/* --------------------------------------------------------------------------
   Audio element playback, reconnect & autoplay unlock
   -------------------------------------------------------------------------- */

let desiredPlaying = true;
let userStopped = false;
let isConnecting = true;
let audioRetryAttempt = 0;
let playToken = 0;
let reconnectTimer = null;
let stallTimer = null;
let lastProgressAt = Date.now();

function clearReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function clearStallTimer() {
  if (stallTimer) {
    clearTimeout(stallTimer);
    stallTimer = null;
  }
}

function syncTransport() {
  let stateName;
  let label;
  let ariaLabel;

  if (!desiredPlaying || userStopped) {
    stateName = 'stopped';
    label = 'Play Live';
    ariaLabel = 'Start live audio';
  } else if (isConnecting) {
    stateName = 'connecting';
    label = 'Connecting…';
    ariaLabel = 'Connecting to live audio';
  } else if (audio.paused || audio.ended) {
    stateName = 'stopped';
    label = 'Play Live';
    ariaLabel = 'Play live audio';
  } else {
    stateName = 'playing';
    label = 'Stop';
    ariaLabel = 'Stop playback';
  }

  els.playToggle.dataset.state = stateName;
  setText(els.playLabel, label);
  els.playToggle.setAttribute('aria-label', ariaLabel);
  els.playToggle.title = ariaLabel;
}

function showGate() {
  if (!els.audioGate) return;
  els.audioGate.hidden = false;
}

function hideGate() {
  if (!els.audioGate) return;
  els.audioGate.hidden = true;
}

function handlePlaybackStarted() {
  audioRetryAttempt = 0;
  isConnecting = false;
  lastProgressAt = Date.now();
  clearReconnectTimer();
  clearStallTimer();
  hideGate();
  syncTransport();
  ensureAudioGraph();
}

function handlePlayRejection(err, token) {
  if (token !== playToken) return;
  const name = err && err.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    isConnecting = false;
    syncTransport();
    showGate();
    return;
  }
  if (desiredPlaying && !userStopped) {
    scheduleAudioReconnect();
  }
}

function scheduleAudioReconnect() {
  if (!desiredPlaying || userStopped) return;
  if (!els.audioGate.hidden) return;
  if (reconnectTimer) return;

  const delay = Math.min(700 * Math.pow(2, Math.min(audioRetryAttempt, 5)), 12000);
  audioRetryAttempt++;
  isConnecting = true;
  syncTransport();

  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (!desiredPlaying || userStopped) return;
    startStream({ manual: false, resetBackoff: false });
  }, delay);
}

function startStream(options) {
  const opts = options || {};
  const manual = Boolean(opts.manual);
  const resetBackoff = Boolean(opts.resetBackoff);

  clearReconnectTimer();
  clearStallTimer();

  desiredPlaying = true;
  userStopped = false;
  if (manual || resetBackoff) audioRetryAttempt = 0;

  isConnecting = true;
  lastProgressAt = Date.now();
  hideGate();
  syncTransport();

  const token = ++playToken;
  const streamUrl = `/stream.mp3?t=${Date.now()}`;

  try {
    audio.src = streamUrl;
    audio.load();
  } catch (err) {
    /* ignore and let play()/error handlers recover */
  }

  let playPromise;
  try {
    playPromise = audio.play();
  } catch (err) {
    handlePlayRejection(err, token);
    return;
  }

  if (playPromise && typeof playPromise.then === 'function') {
    playPromise
      .then(() => {
        if (token !== playToken) return;
        if (!audio.paused) handlePlaybackStarted();
      })
      .catch((err) => handlePlayRejection(err, token));
  }
}

function attemptAutoplay() {
  if (!desiredPlaying || userStopped) return;
  if (!audio.getAttribute('src')) audio.setAttribute('src', '/stream.mp3');

  const token = ++playToken;
  isConnecting = true;
  lastProgressAt = Date.now();
  syncTransport();

  let playPromise;
  try {
    playPromise = audio.play();
  } catch (err) {
    handlePlayRejection(err, token);
    return;
  }

  if (playPromise && typeof playPromise.then === 'function') {
    playPromise
      .then(() => {
        if (token !== playToken) return;
        if (!audio.paused) handlePlaybackStarted();
      })
      .catch((err) => handlePlayRejection(err, token));
  }
}

function stopPlayback() {
  playToken++;
  clearReconnectTimer();
  clearStallTimer();

  desiredPlaying = false;
  userStopped = true;
  isConnecting = false;
  hideGate();

  try {
    audio.pause();
  } catch (err) {
    /* ignore */
  }
  try {
    audio.removeAttribute('src');
    audio.load();
  } catch (err) {
    /* ignore */
  }

  syncTransport();
  showToast('Playback stopped');
}

function togglePlayback() {
  const active = desiredPlaying && !userStopped && (!audio.paused || isConnecting);
  if (active) {
    stopPlayback();
    return;
  }
  ensureAudioGraph();
  startStream({ manual: true, resetBackoff: true });
  showToast('Reconnecting to live stream…');
}

function handleUserGesture() {
  if (!els.modal.hidden) return;
  ensureAudioGraph();
  if (!desiredPlaying || userStopped) return;
  if (!audio.paused && !audio.ended) return;
  if (isConnecting) return;
  startStream({ manual: false, resetBackoff: true });
}

function isInteractiveTarget(target) {
  if (!target || typeof target.closest !== 'function') return false;
  return Boolean(target.closest('button, a, input, select, textarea, [role="button"]'));
}

function setupAudio() {
  let storedVolume = parseFloat(readStored(STORAGE_VOLUME));
  if (!Number.isFinite(storedVolume)) storedVolume = 0.85;
  storedVolume = clamp(storedVolume, 0, 1);
  const storedMuted = readStored(STORAGE_MUTED) === 'true';

  audio.volume = storedVolume;
  audio.muted = storedMuted;
  syncVolumeUi();

  audio.addEventListener('playing', handlePlaybackStarted);

  audio.addEventListener('timeupdate', () => {
    lastProgressAt = Date.now();
  });

  audio.addEventListener('pause', () => {
    syncTransport();
  });

  audio.addEventListener('waiting', () => {
    lastProgressAt = Date.now();
  });

  audio.addEventListener('stalled', () => {
    if (!desiredPlaying || userStopped) return;
    if (!els.audioGate.hidden) return;
    if (stallTimer) return;
    stallTimer = setTimeout(() => {
      stallTimer = null;
      if (!desiredPlaying || userStopped) return;
      if (!els.audioGate.hidden) return;
      if (audio.paused || Date.now() - lastProgressAt > 3500) {
        scheduleAudioReconnect();
      }
    }, 3600);
  });

  audio.addEventListener('error', () => {
    if (!desiredPlaying || userStopped) return;
    if (!audio.getAttribute('src')) return;
    if (!els.audioGate.hidden) return;
    scheduleAudioReconnect();
  });

  audio.addEventListener('ended', () => {
    if (!desiredPlaying || userStopped) return;
    if (!els.audioGate.hidden) return;
    scheduleAudioReconnect();
  });

  attemptAutoplay();
}

/* --------------------------------------------------------------------------
   Volume & mute (local HTML5 audio, persisted)
   -------------------------------------------------------------------------- */

function syncVolumeUi() {
  const volume = clamp(Number(audio.volume) || 0, 0, 1);
  const percent = Math.round(volume * 1000) / 10;
  els.volumeSlider.value = String(volume);
  els.volumeSlider.style.setProperty('--fill', `${percent}%`);

  const silent = audio.muted || volume === 0;
  els.muteBtn.dataset.muted = silent ? 'true' : 'false';
  els.muteBtn.setAttribute('aria-label', silent ? 'Unmute' : 'Mute');
  els.muteBtn.title = silent ? 'Unmute' : 'Mute';
}

function toggleMute() {
  if (audio.muted) {
    audio.muted = false;
    if (audio.volume < 0.01) audio.volume = 0.5;
  } else if (audio.volume < 0.01) {
    audio.volume = 0.5;
  } else {
    audio.muted = true;
  }
  writeStored(STORAGE_MUTED, String(audio.muted));
  writeStored(STORAGE_VOLUME, String(audio.volume));
  syncVolumeUi();
}

function setupVolumeControls() {
  els.muteBtn.addEventListener('click', toggleMute);

  els.volumeSlider.addEventListener('input', () => {
    let next = parseFloat(els.volumeSlider.value);
    if (!Number.isFinite(next)) next = 0;
    next = clamp(next, 0, 1);
    audio.volume = next;
    if (audio.muted && next > 0) audio.muted = false;
    writeStored(STORAGE_VOLUME, String(audio.volume));
    writeStored(STORAGE_MUTED, String(audio.muted));
    syncVolumeUi();
  });
}

/* --------------------------------------------------------------------------
   Web Audio analyser (with safe suspended/unavailable fallback)
   -------------------------------------------------------------------------- */

let audioCtx = null;
let analyser = null;
let freqData = null;
let pendingCtx = null;
let audioGraphState = 'idle'; // idle | pending | ready | unavailable

function activateAudioGraph(ctx) {
  if (audioGraphState !== 'pending' || pendingCtx !== ctx) return;
  if (ctx.state !== 'running') return;

  let sourceNode = null;
  try {
    sourceNode = ctx.createMediaElementSource(audio);
    const an = ctx.createAnalyser();
    an.fftSize = 256;
    an.smoothingTimeConstant = 0.82;
    an.minDecibels = -85;
    an.maxDecibels = -10;
    sourceNode.connect(an);
    an.connect(ctx.destination);

    analyser = an;
    freqData = new Uint8Array(an.frequencyBinCount);
    audioCtx = ctx;
    pendingCtx = null;
    audioGraphState = 'ready';
  } catch (err) {
    analyser = null;
    freqData = null;
    if (sourceNode) {
      // Never leave the media element routed into a dead context.
      try {
        sourceNode.connect(ctx.destination);
        audioCtx = ctx;
        pendingCtx = null;
        audioGraphState = 'unavailable';
      } catch (connectErr) {
        audioGraphState = 'unavailable';
      }
    } else {
      pendingCtx = null;
      audioGraphState = 'unavailable';
      try {
        ctx.close();
      } catch (closeErr) {
        /* ignore */
      }
    }
  }
}

function ensureAudioGraph() {
  if (audioGraphState === 'ready' && audioCtx) {
    if (audioCtx.state === 'suspended') {
      try {
        const res = audioCtx.resume();
        if (res && typeof res.catch === 'function') res.catch(() => {});
      } catch (err) {
        /* ignore */
      }
    }
    return;
  }
  if (audioGraphState === 'unavailable') return;

  if (audioGraphState === 'pending' && pendingCtx) {
    const ctx = pendingCtx;
    if (ctx.state === 'running') {
      activateAudioGraph(ctx);
      return;
    }
    try {
      const res = ctx.resume();
      if (res && typeof res.then === 'function') {
        res
          .then(() => {
            if (pendingCtx === ctx && ctx.state === 'running') activateAudioGraph(ctx);
          })
          .catch(() => {});
      }
    } catch (err) {
      /* wait for a later user gesture */
    }
    return;
  }

  if (audioGraphState !== 'idle') return;

  const AudioContextCtor = window.AudioContext || window.webkitAudioContext;
  if (typeof AudioContextCtor !== 'function') {
    audioGraphState = 'unavailable';
    return;
  }

  let ctx;
  try {
    ctx = new AudioContextCtor();
  } catch (err) {
    audioGraphState = 'unavailable';
    return;
  }

  pendingCtx = ctx;
  audioGraphState = 'pending';

  if (ctx.state === 'running') {
    activateAudioGraph(ctx);
    return;
  }

  try {
    ctx.onstatechange = () => {
      if (pendingCtx === ctx && ctx.state === 'running') activateAudioGraph(ctx);
    };
  } catch (err) {
    /* ignore */
  }

  try {
    const res = ctx.resume();
    if (res && typeof res.then === 'function') {
      res
        .then(() => {
          if (pendingCtx === ctx && ctx.state === 'running') activateAudioGraph(ctx);
        })
        .catch(() => {});
    }
  } catch (err) {
    /* resume will be retried on the next user gesture */
  }
}

/* --------------------------------------------------------------------------
   Visualizer canvas (32 bars; real analyser or SSE level fallback)
   -------------------------------------------------------------------------- */

let ctx2d = null;
try {
  ctx2d = els.canvas ? els.canvas.getContext('2d') : null;
} catch (err) {
  ctx2d = null;
}

const barValues = new Float32Array(BAR_COUNT);
const barTargets = new Float32Array(BAR_COUNT);
let canvasW = 0;
let canvasH = 0;
let canvasDpr = 1;
let energySmooth = 0;

function resizeCanvas() {
  if (!els.canvas) return;
  const rect = els.canvas.getBoundingClientRect();
  const cssW = Math.max(1, Math.round(rect.width));
  const cssH = Math.max(1, Math.round(rect.height));
  const dpr = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
  if (cssW === canvasW && cssH === canvasH && dpr === canvasDpr) return;
  canvasW = cssW;
  canvasH = cssH;
  canvasDpr = dpr;
  els.canvas.width = Math.round(cssW * dpr);
  els.canvas.height = Math.round(cssH * dpr);
}

function readAnalyserBars() {
  if (!analyser || !freqData || !audioCtx || audioCtx.state !== 'running') return false;
  if (audio.paused || audio.muted || audio.volume <= 0.001) return false;

  try {
    analyser.getByteFrequencyData(freqData);
  } catch (err) {
    return false;
  }

  const binCount = freqData.length;
  const maxIndex = Math.max(8, Math.floor(binCount * 0.72));
  let maxValue = 0;

  for (let i = 0; i < BAR_COUNT; i++) {
    const t0 = Math.pow(i / BAR_COUNT, 1.65);
    const t1 = Math.pow((i + 1) / BAR_COUNT, 1.65);
    let start = Math.floor(t0 * maxIndex);
    let end = Math.floor(t1 * maxIndex);
    if (start < 0) start = 0;
    if (start >= binCount) start = binCount - 1;
    if (end <= start) end = start + 1;
    if (end > binCount) end = binCount;

    let sum = 0;
    let peak = 0;
    for (let j = start; j < end; j++) {
      const value = freqData[j];
      sum += value;
      if (value > peak) peak = value;
    }

    const avg = sum / (end - start);
    const mixed = avg * 0.65 + peak * 0.35;
    const normalized = clamp(mixed / 255, 0, 1);
    if (normalized > maxValue) maxValue = normalized;
    barTargets[i] = Math.pow(normalized, 1.12) * 1.08;
  }

  // An analyser producing nothing while the server has signal means Web Audio
  // is effectively blocked or silent here — seamlessly use the SSE level.
  if (maxValue < 0.004) return false;
  return true;
}

function computeFallbackBars(nowSec) {
  const lv = level || {};
  let signalActive = Boolean(lv.hasSignal);

  if (latestState) {
    const pb = latestState.playback || {};
    const browserActive = Boolean(
      latestState.browserIngest && latestState.browserIngest.active,
    );
    const browserSource = lv.source === 'browser';
    const liveOrTest =
      Boolean(latestState.testToneEnabled) ||
      browserActive ||
      browserSource ||
      Boolean(pb.connected && pb.active && !pb.paused && !pb.stopped);
    if (!liveOrTest) signalActive = false;
  }

  if (!signalActive) {
    energySmooth += (0 - energySmooth) * 0.08;
  }

  const rmsDbRaw = Number(lv.rmsDb);
  const rmsDb = Number.isFinite(rmsDbRaw) ? rmsDbRaw : -60;
  const peak = clamp(Number(lv.peak) || 0, 0, 1);
  const rmsLin = clamp(Math.pow(10, rmsDb / 20), 0, 1);
  const rmsNorm = clamp((rmsDb + 50) / 44, 0, 1);

  let energy = 0;
  if (signalActive) {
    energy = clamp(peak * 0.6 + rmsNorm * 0.55 + rmsLin * 0.15, 0, 1);
    energy = Math.max(energy, 0.14);
  }
  energySmooth += (energy - energySmooth) * (energy > energySmooth ? 0.4 : 0.08);
  if (energySmooth < 0.0005) energySmooth = 0;

  const isTest = mode === 'test';

  for (let i = 0; i < BAR_COUNT; i++) {
    const x = i / (BAR_COUNT - 1);
    const arch = 0.55 + 0.45 * Math.sin(Math.PI * x);
    let target;

    if (isTest) {
      const toneA = 0.5 + 0.5 * Math.sin(nowSec * 5.0 + i * 0.5);
      const toneB = 0.5 + 0.5 * Math.sin(nowSec * 2.4 - i * 0.8);
      target = energySmooth * (0.45 + 0.35 * toneA + 0.2 * toneB);
    } else {
      const waveA = 0.5 + 0.5 * Math.sin(nowSec * 4.4 + i * 0.68 + Math.sin(nowSec * 1.3 + i * 0.19) * 1.6);
      const waveB = 0.5 + 0.5 * Math.sin(nowSec * 7.1 - i * 1.07 + 1.4);
      const beat = Math.pow(0.5 + 0.5 * Math.sin(nowSec * 8.6 + i * 0.22), 3);
      const body = arch * (0.34 + 0.38 * waveA + 0.28 * waveB);
      target = energySmooth * body * (0.72 + 0.28 * beat + 0.3 * peak);
    }

    target *= 1.25;
    const idle = 0.035 + 0.015 * Math.sin(nowSec * 1.1 + i * 0.6);
    barTargets[i] = clamp(target, idle, 1);
  }
}

function roundedRectPath(context, x, y, w, h, r) {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  context.beginPath();
  context.moveTo(x + radius, y);
  context.lineTo(x + w - radius, y);
  context.quadraticCurveTo(x + w, y, x + w, y + radius);
  context.lineTo(x + w, y + h - radius);
  context.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  context.lineTo(x + radius, y + h);
  context.quadraticCurveTo(x, y + h, x, y + h - radius);
  context.lineTo(x, y + radius);
  context.quadraticCurveTo(x, y, x + radius, y);
  context.closePath();
}

function drawFrame(now) {
  window.requestAnimationFrame(drawFrame);

  if (!ctx2d) return;
  if (canvasW <= 0 || canvasH <= 0) resizeCanvas();
  if (canvasW <= 0 || canvasH <= 0) return;

  const nowSec = now / 1000;

  let realBars = false;
  if (mode === 'live' || mode === 'test') {
    realBars = readAnalyserBars();
  }
  if (!realBars) computeFallbackBars(nowSec);

  ctx2d.setTransform(canvasDpr, 0, 0, canvasDpr, 0, 0);
  ctx2d.clearRect(0, 0, canvasW, canvasH);

  const w = canvasW;
  const h = canvasH;
  const gap = clamp(w * 0.006, 2, 5);
  const barW = Math.max(2, (w - gap * (BAR_COUNT - 1)) / BAR_COUNT);
  const maxH = Math.max(4, h - 2);

  let topColor = 'rgba(148, 163, 184, 0.78)';
  let bottomColor = 'rgba(100, 116, 139, 0.24)';
  if (mode === 'live') {
    topColor = '#38e97d';
    bottomColor = 'rgba(29, 185, 84, 0.34)';
  } else if (mode === 'test') {
    topColor = '#fcd34d';
    bottomColor = 'rgba(245, 158, 11, 0.36)';
  }

  const gradient = ctx2d.createLinearGradient(0, 0, 0, h);
  gradient.addColorStop(0, topColor);
  gradient.addColorStop(1, bottomColor);
  ctx2d.fillStyle = gradient;

  for (let i = 0; i < BAR_COUNT; i++) {
    const target = clamp(barTargets[i], 0, 1);
    const speed = target > barValues[i] ? 0.34 : 0.12;
    barValues[i] += (target - barValues[i]) * speed;

    const barH = Math.max(2, clamp(barValues[i], 0, 1) * maxH);
    const x = i * (barW + gap);
    const y = h - barH;
    const radius = Math.min(barW / 2, 4, barH / 2);
    roundedRectPath(ctx2d, x, y, barW, barH, radius);
    ctx2d.fill();
  }
}

function setupVisualizer() {
  resizeCanvas();
  if (typeof ResizeObserver === 'function') {
    try {
      const observer = new ResizeObserver(() => resizeCanvas());
      observer.observe(els.canvas);
    } catch (err) {
      /* ignore */
    }
  }
  window.addEventListener('resize', resizeCanvas);
  window.requestAnimationFrame(drawFrame);
}

/* --------------------------------------------------------------------------
   Progress bar interpolation (250ms)
   -------------------------------------------------------------------------- */

function updateProgress() {
  const s = latestState;
  const pb = s && s.playback && typeof s.playback === 'object' ? s.playback : null;
  const track = pb && pb.track && typeof pb.track === 'object' ? pb.track : null;
  const testTone = Boolean(s && s.testToneEnabled);
  const browserActive = Boolean(
    s &&
      !testTone &&
      s.browserIngest &&
      typeof s.browserIngest === 'object' &&
      s.browserIngest.active,
  );

  let position = 0;
  let duration = 0;

  if (s && !testTone && !browserActive && pb && track && !pb.stopped) {
    duration = Math.max(0, Number(track.durationMs) || 0);
    const base = Math.max(0, Number(track.positionMs) || 0);
    position = base;

    if (!pb.paused) {
      const updatedAt = Number(track.updatedAt) || Number(s.timestamp) || 0;
      if (updatedAt > 0) {
        position = base + Math.max(0, Date.now() - updatedAt);
      }
    }
    if (duration > 0) position = clamp(position, 0, duration);
  }

  const percent = duration > 0 ? clamp((position / duration) * 100, 0, 100) : 0;
  els.progressFill.style.width = `${percent.toFixed(2)}%`;
  els.progressBar.setAttribute('aria-valuenow', String(Math.round(percent)));
  if (browserActive) {
    setText(els.currentTime, 'LIVE');
    setText(els.durationTime, '');
  } else {
    setText(els.currentTime, formatTime(position));
    setText(els.durationTime, formatTime(duration));
  }
}

/* --------------------------------------------------------------------------
   Artwork & ambient backdrop
   -------------------------------------------------------------------------- */

let desiredArtUrl = null;
let failedArtUrl = null;

function setArtwork(url) {
  const raw = url || null;
  if (!raw) failedArtUrl = null;
  const target = raw && raw !== failedArtUrl ? raw : null;
  if (target === desiredArtUrl) return;

  desiredArtUrl = target;

  if (!target) {
    els.albumArt.hidden = true;
    els.albumArt.removeAttribute('src');
    els.albumArt.dataset.url = '';
    els.artWrap.classList.remove('has-cover');
    els.ambientArt.style.backgroundImage = '';
    return;
  }

  els.albumArt.hidden = true;
  els.albumArt.dataset.url = target;
  els.artWrap.classList.remove('has-cover');
  els.ambientArt.style.backgroundImage = '';
  els.albumArt.src = target;
}

function setupArtwork() {
  els.albumArt.addEventListener('load', () => {
    const target = desiredArtUrl;
    if (!target || els.albumArt.dataset.url !== target) return;
    if (!els.albumArt.naturalWidth) return;
    els.albumArt.hidden = false;
    els.artWrap.classList.add('has-cover');
    els.ambientArt.style.backgroundImage = `url("${escapeCssUrl(target)}")`;
  });

  els.albumArt.addEventListener('error', () => {
    const target = desiredArtUrl;
    if (!target || els.albumArt.dataset.url !== target) return;
    failedArtUrl = target;
    desiredArtUrl = null;
    els.albumArt.hidden = true;
    els.albumArt.dataset.url = '';
    els.artWrap.classList.remove('has-cover');
    els.ambientArt.style.backgroundImage = '';
  });
}

/* --------------------------------------------------------------------------
   Rendering public state
   -------------------------------------------------------------------------- */

function updateDocumentTitle(station, title, currentMode) {
  if (currentMode === 'live' || currentMode === 'paused') {
    document.title = title && title !== station ? `${title} • ${station}` : `${station} • Live`;
  } else if (currentMode === 'test') {
    document.title = `Test Tone • ${station}`;
  } else {
    document.title = `${station} — Live Spotify Radio`;
  }
}

function renderState() {
  const s = latestState;
  if (!s) return;

  const pb = s.playback && typeof s.playback === 'object' ? s.playback : {};
  const track = pb.track && typeof pb.track === 'object' ? pb.track : null;
  const testTone = Boolean(s.testToneEnabled);
  const browserIngest =
    s.browserIngest && typeof s.browserIngest === 'object' ? s.browserIngest : null;
  const browserActive = Boolean(browserIngest && browserIngest.active) && !testTone;
  const daemonReady = s.daemonState === 'ready';
  const deviceName = cleanText(pb.deviceName) || cleanText(s.deviceName) || 'Spotify Device';
  const station = cleanText(s.stationName) || 'GMod Spotify Radio';

  let nextMode;
  let statusLabel;
  if (testTone) {
    nextMode = 'test';
    statusLabel = 'TEST TONE ACTIVE';
  } else if (browserActive) {
    nextMode = 'live';
    statusLabel = 'LIVE FROM BROWSER';
  } else if (!daemonReady) {
    nextMode = 'waiting';
    statusLabel = 'WAITING FOR SPOTIFY SETUP';
  } else if (pb.paused && !pb.stopped) {
    nextMode = 'paused';
    statusLabel = 'PAUSED';
  } else if (pb.connected && pb.active && !pb.paused && !pb.stopped) {
    nextMode = 'live';
    statusLabel = 'LIVE ON SPOTIFY';
  } else {
    nextMode = 'standby';
    statusLabel = `STANDBY — SELECT "${deviceName}" IN SPOTIFY`;
  }

  mode = nextMode;
  document.body.dataset.mode = nextMode;
  els.statusPill.dataset.status = nextMode;
  els.artWrap.dataset.mode = nextMode;
  setText(els.statusText, statusLabel);
  setText(els.stationName, station);

  let title;
  let artists;
  let album;
  let artUrl = null;

  if (testTone) {
    title = 'Test Tone';
    artists = 'Station Calibration Signal';
    album = 'Live encoder reference tone';
  } else if (browserActive && browserIngest) {
    const ingestTitle = cleanText(browserIngest.title);
    const ingestLabel = cleanText(browserIngest.label);
    const ingestArtist = cleanText(browserIngest.artist);
    const ingestAlbum = cleanText(browserIngest.album);
    title = ingestTitle || ingestLabel || 'Browser Audio Broadcast';
    artists = ingestArtist || 'Live Audio Bridge';
    album = ingestAlbum || station;
    const cover = typeof browserIngest.coverUrl === 'string' ? browserIngest.coverUrl.trim() : '';
    if (cover) artUrl = cover;
  } else if (track && !pb.stopped) {
    title = cleanText(track.name) || 'Unknown track';
    const names = Array.isArray(track.artistNames)
      ? track.artistNames.map((name) => cleanText(name)).filter(Boolean)
      : [];
    artists = names.length > 0 ? names.join(', ') : 'Unknown artist';
    album = cleanText(track.albumName) || 'Unknown album';
    const cover = typeof track.albumCoverUrl === 'string' ? track.albumCoverUrl.trim() : '';
    if (cover) artUrl = cover;
  } else {
    title = station;
    artists = 'Spotify Connect Radio';
    album = daemonReady
      ? `Select "${deviceName}" in Spotify to start playing`
      : 'Waiting for Spotify setup';
  }

  setText(els.trackTitle, title);
  setText(els.trackArtists, artists);
  setText(els.trackAlbum, album);
  els.trackTitle.title = title;
  els.trackArtists.title = artists;
  els.trackAlbum.title = album;

  const rawListeners = Number(s.listenerCount);
  const listenerCount = Number.isFinite(rawListeners) ? Math.max(0, Math.floor(rawListeners)) : 0;
  setText(els.listenerText, `${listenerCount} listening`);

  const rawBitrate = Number(s.mp3Bitrate);
  const bitrate = Number.isFinite(rawBitrate) ? Math.round(rawBitrate) : 192;
  setText(els.bitrateBadge, `${bitrate} kbps MP3`);

  setArtwork(artUrl);
  updateDocumentTitle(station, title, nextMode);
  updateProgress();
}

function applyPayload(payload) {
  if (!payload || typeof payload !== 'object') return;

  if (payload.urls && typeof payload.urls === 'object') {
    urls = normalizeUrls(payload.urls);
    renderUrls();
  }

  if (payload.state && typeof payload.state === 'object') {
    hasReceivedState = true;
    latestState = payload.state;
    if (initialFetchTimer) {
      clearTimeout(initialFetchTimer);
      initialFetchTimer = null;
    }
    if (payload.state.audioLevel && typeof payload.state.audioLevel === 'object') {
      if (Date.now() - lastLevelAt > 1200) applyLevel(payload.state.audioLevel);
    }
    renderState();
  }
}

/* --------------------------------------------------------------------------
   SSE stream & initial state fetch with exponential reconnect
   -------------------------------------------------------------------------- */

let sse = null;
let sseRetry = 0;
let sseRetryTimer = null;
let initialFetchTimer = null;

function setSyncIssue(visible) {
  if (els.syncIndicator) els.syncIndicator.hidden = !visible;
}

function scheduleSseReconnect() {
  if (sseRetryTimer) return;
  const delay = Math.min(1000 * Math.pow(2, Math.min(sseRetry, 4)), 15000);
  sseRetry++;
  sseRetryTimer = setTimeout(() => {
    sseRetryTimer = null;
    connectEvents();
  }, delay);
}

function connectEvents() {
  if (sseRetryTimer) {
    clearTimeout(sseRetryTimer);
    sseRetryTimer = null;
  }
  if (sse) {
    try {
      sse.close();
    } catch (err) {
      /* ignore */
    }
    sse = null;
  }

  if (typeof window.EventSource !== 'function') {
    setSyncIssue(true);
    return;
  }

  let es;
  try {
    es = new EventSource('/api/public/events');
  } catch (err) {
    setSyncIssue(true);
    scheduleSseReconnect();
    return;
  }
  sse = es;

  es.onopen = () => {
    if (sse !== es) return;
    sseRetry = 0;
    setSyncIssue(false);
  };

  es.addEventListener('state', (event) => {
    if (sse !== es) return;
    try {
      const payload = JSON.parse(event.data);
      setSyncIssue(false);
      applyPayload(payload);
    } catch (err) {
      /* ignore malformed event */
    }
  });

  es.addEventListener('level', (event) => {
    if (sse !== es) return;
    try {
      applyLevel(JSON.parse(event.data));
    } catch (err) {
      /* ignore malformed event */
    }
  });

  es.onerror = () => {
    if (sse !== es) return;
    try {
      es.close();
    } catch (err) {
      /* ignore */
    }
    sse = null;
    setSyncIssue(true);
    scheduleSseReconnect();
  };
}

async function fetchInitialState() {
  if (initialFetchTimer) {
    clearTimeout(initialFetchTimer);
    initialFetchTimer = null;
  }
  try {
    const response = await fetch('/api/public/state', {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    applyPayload(data);
  } catch (err) {
    if (!hasReceivedState) {
      initialFetchTimer = setTimeout(fetchInitialState, 4000);
    }
  }
}

/* --------------------------------------------------------------------------
   Copy buttons, links modal & keyboard shortcuts
   -------------------------------------------------------------------------- */

const copyTimers = new WeakMap();

async function copyText(text) {
  if (!text) return false;

  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch (err) {
    /* fall through to execCommand below */
  }

  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.left = '-1000px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.focus();
    area.select();
    area.setSelectionRange(0, area.value.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch (err) {
    return false;
  }
}

async function handleCopyClick(button, labelEl, text) {
  const original = button.dataset.label || (labelEl ? labelEl.textContent : button.textContent);
  button.dataset.label = original;

  const ok = await copyText(text || '');
  if (!ok) {
    showToast('Could not copy — select the URL manually');
    return;
  }

  const previousTimer = copyTimers.get(button);
  if (previousTimer) clearTimeout(previousTimer);

  button.classList.add('is-copied');
  if (labelEl) {
    labelEl.textContent = 'Copied!';
  } else {
    button.textContent = 'Copied!';
  }
  showToast('Copied to clipboard');

  const timer = setTimeout(() => {
    button.classList.remove('is-copied');
    if (labelEl) {
      labelEl.textContent = original;
    } else {
      button.textContent = original;
    }
    copyTimers.delete(button);
  }, 1600);
  copyTimers.set(button, timer);
}

let lastFocusedBeforeModal = null;

function openModal() {
  if (!els.modal || !els.modal.hidden) return;
  lastFocusedBeforeModal = document.activeElement;
  els.modal.hidden = false;
  document.body.classList.add('modal-open');
  els.linksBtn.setAttribute('aria-expanded', 'true');
  setTimeout(() => {
    try {
      els.modalClose.focus();
    } catch (err) {
      /* ignore */
    }
  }, 0);
}

function closeModal() {
  if (!els.modal || els.modal.hidden) return;
  els.modal.hidden = true;
  document.body.classList.remove('modal-open');
  els.linksBtn.setAttribute('aria-expanded', 'false');
  if (lastFocusedBeforeModal && typeof lastFocusedBeforeModal.focus === 'function') {
    try {
      lastFocusedBeforeModal.focus();
    } catch (err) {
      /* ignore */
    }
  }
  lastFocusedBeforeModal = null;
}

function setupControls() {
  setupVolumeControls();

  els.playToggle.addEventListener('click', togglePlayback);

  els.copyPlsBtn.addEventListener('click', () => {
    handleCopyClick(els.copyPlsBtn, els.copyPlsLabel, urls.pls);
  });

  els.topCopyBtn.addEventListener('click', () => {
    handleCopyClick(els.topCopyBtn, els.topCopyLabel, urls.pls);
  });

  document.querySelectorAll('[data-copy-target]').forEach((button) => {
    button.addEventListener('click', () => {
      const targetId = button.getAttribute('data-copy-target');
      const target = targetId ? document.getElementById(targetId) : null;
      handleCopyClick(button, null, target ? target.textContent : '');
    });
  });

  els.linksBtn.addEventListener('click', openModal);
  els.modalClose.addEventListener('click', closeModal);

  els.modal.addEventListener('click', (event) => {
    const target = event.target;
    if (!target) return;
    if (target === els.modal) {
      closeModal();
      return;
    }
    if (typeof target.closest === 'function' && target.closest('[data-close-modal]')) {
      closeModal();
    }
  });

  els.audioGate.addEventListener('click', () => {
    ensureAudioGraph();
    startStream({ manual: false, resetBackoff: true });
  });

  document.addEventListener(
    'pointerdown',
    (event) => {
      if (isInteractiveTarget(event.target)) return;
      handleUserGesture();
    },
    true,
  );

  document.addEventListener(
    'click',
    (event) => {
      if (isInteractiveTarget(event.target)) return;
      handleUserGesture();
    },
    true,
  );

  document.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape' && els.modal && !els.modal.hidden) {
        closeModal();
        return;
      }
      const key = event.key;
      if (key === 'Shift' || key === 'Control' || key === 'Alt' || key === 'Meta' || key === 'CapsLock' || key === 'Tab') {
        return;
      }
      if (isInteractiveTarget(event.target) || isInteractiveTarget(document.activeElement)) return;
      handleUserGesture();
    },
    true,
  );
}

/* --------------------------------------------------------------------------
   Visibility recovery
   -------------------------------------------------------------------------- */

function setupVisibilityRecovery() {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;

    if (typeof window.EventSource === 'function' && (!sse || sse.readyState === 2) && !sseRetryTimer) {
      sseRetry = 0;
      connectEvents();
    }
  });
}

/* --------------------------------------------------------------------------
   Init
   -------------------------------------------------------------------------- */

function init() {
  renderUrls();
  setupArtwork();
  setupControls();
  setupAudio();
  setupVisualizer();
  setupVisibilityRecovery();

  fetchInitialState();
  connectEvents();

  updateProgress();
  setInterval(updateProgress, 250);
}

init();
