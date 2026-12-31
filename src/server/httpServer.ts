import fs from 'node:fs/promises';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import type { AdminAuth } from '../auth.js';
import type { Mp3Encoder } from '../audio/encoder.js';
import type { PcmPacer } from '../audio/pcmPacer.js';
import type { StreamHub } from '../audio/streamHub.js';
import type { SettingsStore } from '../config.js';
import type { LibrespotManager } from '../spotify/librespotManager.js';
import type {
  AdminStateSnapshot,
  AppSettings,
  BinaryStatus,
  EnvConfig,
  LogEntry,
  PublicStateSnapshot,
} from '../types.js';
import {
  buildGmodUrls,
  formatNowPlayingTitle,
  generateM3uPlaylist,
  generatePlsPlaylist,
  resolvePublicOrigin,
  sanitizeHeaderValue,
} from './playlists.js';
import type { SseHub } from './sseHub.js';

export interface AppServerDeps {
  env: EnvConfig;
  settingsStore: SettingsStore;
  auth: AdminAuth;
  pacer: PcmPacer;
  encoder: Mp3Encoder;
  streamHub: StreamHub;
  librespot: LibrespotManager;
  sseHub: SseHub;
  publicDir: string;
  startedAt: number;
  getFfmpegStatus: () => BinaryStatus;
  getLogs: () => LogEntry[];
  addLog: (source: LogEntry['source'], level: LogEntry['level'], message: string) => void;
  broadcastState: () => void;
}

export class HttpError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'HttpError';
    this.statusCode = statusCode;
  }
}

function uptimeSeconds(deps: AppServerDeps): number {
  return Math.max(0, Math.floor((Date.now() - deps.startedAt) / 1000));
}

export function buildPublicSnapshot(deps: AppServerDeps): PublicStateSnapshot {
  const settings = deps.settingsStore.get();
  return {
    stationName: settings.stationName,
    deviceName: settings.deviceName,
    daemonState: deps.librespot.getDaemonState(),
    playback: deps.librespot.getPlaybackState(),
    audioLevel: deps.pacer.getLastLevel(),
    listenerCount: deps.streamHub.getListenerCount(),
    mp3Bitrate: settings.mp3Bitrate,
    testToneEnabled: deps.pacer.isTestToneEnabled(),
    muted: settings.muted,
    hasStoredCredentials: deps.librespot.hasStoredCredentials(),
    timestamp: Date.now(),
  };
}

export function buildAdminSnapshot(deps: AppServerDeps): AdminStateSnapshot {
  const settings = deps.settingsStore.get();
  const publicSnapshot = buildPublicSnapshot(deps);
  return {
    ...publicSnapshot,
    settings: deps.settingsStore.toPublicSafeSettings(),
    deviceAuth: deps.librespot.getDeviceAuth(),
    interactiveAuth: deps.librespot.getInteractiveAuth(),
    daemonError: deps.librespot.getLastError(),
    listeners: deps.streamHub.getListeners(),
    diagnostics: {
      ffmpeg: deps.getFfmpegStatus(),
      librespot: deps.librespot.getBinaryStatus(),
      encoderRunning: deps.encoder.isRunning(),
      encoderRestarts: deps.encoder.getRestartCount(),
      fifoPath: deps.env.fifoPath,
      fifoReady: deps.pacer.isFifoReady(),
      uptimeSeconds: uptimeSeconds(deps),
      bytesEncoded: deps.encoder.getBytesEncoded(),
      testToneEnabled: deps.pacer.isTestToneEnabled(),
    },
    authEnabled: deps.auth.isEnabled(),
  };
}

export async function readJsonBody<T>(req: IncomingMessage, maxBytes = 65536): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const contentLengthHeader = req.headers['content-length'];
    if (contentLengthHeader !== undefined) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        req.resume();
        reject(new HttpError(413, 'Request body too large'));
        return;
      }
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        req.resume();
        reject(new HttpError(413, 'Request body too large'));
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (raw.length === 0) {
        resolve({} as T);
        return;
      }
      try {
        resolve(JSON.parse(raw) as T);
      } catch {
        reject(new HttpError(400, 'Invalid JSON body'));
      }
    });

    req.on('error', (err: Error) => {
      fail(new HttpError(400, `Failed to read request body: ${err.message}`));
    });

    req.on('aborted', () => {
      fail(new HttpError(400, 'Request aborted'));
    });
  });
}

function sendText(res: ServerResponse, statusCode: number, text: string): void {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(text, 'utf8');
  if (!res.headersSent) {
    res.writeHead(statusCode, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': String(body.length),
      'Cache-Control': 'no-store',
    });
  }
  res.end(body);
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  if (!res.headersSent) {
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(body.length),
      'Cache-Control': 'no-store',
      ...extraHeaders,
    });
  }
  res.end(body);
}

export async function serveStaticFile(
  res: ServerResponse,
  publicDir: string,
  relName: string,
  contentType: string,
): Promise<void> {
  const baseDir = path.resolve(publicDir);

  if (relName.includes('\0') || path.isAbsolute(relName)) {
    sendText(res, 403, 'Forbidden');
    return;
  }

  const normalizedRel = relName.replace(/\\/g, '/');
  const target = path.resolve(baseDir, normalizedRel);
  if (target !== baseDir && !target.startsWith(baseDir + path.sep)) {
    sendText(res, 403, 'Forbidden');
    return;
  }

  try {
    const info = await fs.stat(target);
    if (!info.isFile()) {
      sendText(res, 404, 'Not Found');
      return;
    }
    const content = await fs.readFile(target);
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(200, {
      'Content-Type': contentType,
      'Content-Length': String(content.length),
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(content);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      sendText(res, 404, 'Not Found');
      return;
    }
    sendText(res, 500, 'Internal Server Error');
  }
}

function requireObject(value: unknown, label = 'Request body'): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, `${label} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

async function callLibrespot<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (err) {
    if (err instanceof HttpError) throw err;
    const message = errorMessage(err);
    if (/^Invalid\b/i.test(message) || /must not be empty/i.test(message)) {
      throw new HttpError(400, message);
    }
    throw new HttpError(502, message);
  }
}

async function callInteractiveCallback(
  deps: AppServerDeps,
  callbackUrl: string,
): Promise<void> {
  try {
    await deps.librespot.submitInteractiveCallback(callbackUrl);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    const message = errorMessage(err);
    if (
      message.startsWith('Failed to deliver interactive login callback') ||
      message.startsWith('go-librespot interactive login callback failed')
    ) {
      throw new HttpError(502, message);
    }
    throw new HttpError(400, message);
  }
}

function updateStreamTitle(deps: AppServerDeps, settings: AppSettings): void {
  const title = formatNowPlayingTitle(settings.stationName, deps.librespot.getPlaybackState());
  deps.streamHub.setStreamTitle(title);
}

async function routeRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AppServerDeps,
): Promise<void> {
  const method = String(req.method || 'GET').toUpperCase();
  let pathname = '/';
  try {
    const host = req.headers.host || 'localhost';
    const url = new URL(req.url || '/', `http://${host}`);
    pathname = url.pathname;
  } catch {
    sendJson(res, 400, { error: 'Invalid request URL' });
    return;
  }

  // -------------------------------------------------------------------------
  // Public UI & static assets
  // -------------------------------------------------------------------------
  if (method === 'GET') {
    if (pathname === '/' || pathname === '/player') {
      await serveStaticFile(res, deps.publicDir, 'index.html', 'text/html; charset=utf-8');
      return;
    }
    if (pathname === '/admin') {
      await serveStaticFile(res, deps.publicDir, 'admin.html', 'text/html; charset=utf-8');
      return;
    }
    if (pathname === '/player.css') {
      await serveStaticFile(res, deps.publicDir, 'player.css', 'text/css; charset=utf-8');
      return;
    }
    if (pathname === '/player.js') {
      await serveStaticFile(res, deps.publicDir, 'player.js', 'text/javascript; charset=utf-8');
      return;
    }
    if (pathname === '/admin.css') {
      await serveStaticFile(res, deps.publicDir, 'admin.css', 'text/css; charset=utf-8');
      return;
    }
    if (pathname === '/admin.js') {
      await serveStaticFile(res, deps.publicDir, 'admin.js', 'text/javascript; charset=utf-8');
      return;
    }
  }

  // -------------------------------------------------------------------------
  // GMod Media Player Redux native stream & playlist endpoints
  // -------------------------------------------------------------------------
  if (
    (method === 'GET' || method === 'HEAD') &&
    (pathname === '/stream.pls' || pathname === '/stream.m3u')
  ) {
    const settings = deps.settingsStore.get();
    const origin = resolvePublicOrigin(req, deps.env);
    const urls = buildGmodUrls(origin);
    const title = formatNowPlayingTitle(settings.stationName, deps.librespot.getPlaybackState());
    const isPls = pathname === '/stream.pls';
    const body = isPls
      ? generatePlsPlaylist(urls.mp3, title)
      : generateM3uPlaylist(urls.mp3, title);
    const payload = Buffer.from(body, 'utf8');

    res.writeHead(200, {
      'Content-Type': isPls
        ? 'audio/x-scpls; charset=utf-8'
        : 'audio/x-mpegurl; charset=utf-8',
      'Content-Length': String(payload.length),
      'Cache-Control': 'no-cache, no-store',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(method === 'HEAD' ? undefined : payload);
    return;
  }

  if (method === 'HEAD' && pathname === '/stream.mp3') {
    const settings = deps.settingsStore.get();
    const icyName =
      sanitizeHeaderValue(settings.stationName || 'GMod Web Player', 128) || 'GMod Web Player';
    res.useChunkedEncodingByDefault = false;
    res.shouldKeepAlive = false;
    res.writeHead(200, {
      'Content-Type': 'audio/mpeg',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      Pragma: 'no-cache',
      Expires: '0',
      Connection: 'close',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*',
      'Accept-Ranges': 'none',
      'icy-name': icyName,
      'icy-br': String(settings.mp3Bitrate),
      'icy-genre': 'Spotify Connect',
      'icy-pub': '0',
    });
    res.end();
    return;
  }

  if (method === 'GET' && pathname === '/stream.mp3') {
    deps.streamHub.handleStreamRequest(req, res);
    return;
  }

  if (method === 'GET' && pathname === '/health') {
    sendJson(res, 200, {
      ok: true,
      uptimeSeconds: uptimeSeconds(deps),
      encoderRunning: deps.encoder.isRunning(),
      daemonState: deps.librespot.getDaemonState(),
      listenerCount: deps.streamHub.getListenerCount(),
    });
    return;
  }

  // -------------------------------------------------------------------------
  // Public JSON & SSE API
  // -------------------------------------------------------------------------
  if (method === 'GET' && pathname === '/api/public/state') {
    const urls = buildGmodUrls(resolvePublicOrigin(req, deps.env));
    sendJson(res, 200, { state: buildPublicSnapshot(deps), urls });
    return;
  }

  if (method === 'GET' && pathname === '/api/public/events') {
    const urls = buildGmodUrls(resolvePublicOrigin(req, deps.env));
    deps.sseHub.addClient(req, res, 'public', {
      state: buildPublicSnapshot(deps),
      urls,
    });
    return;
  }

  // -------------------------------------------------------------------------
  // Admin auth endpoints
  // -------------------------------------------------------------------------
  if (method === 'GET' && pathname === '/api/admin/auth-status') {
    sendJson(res, 200, {
      authEnabled: deps.auth.isEnabled(),
      authenticated: deps.auth.isAuthorized(req),
    });
    return;
  }

  if (method === 'POST' && pathname === '/api/admin/login') {
    const raw = await readJsonBody<unknown>(req);
    if (!deps.auth.isEnabled()) {
      sendJson(res, 200, { ok: true });
      return;
    }
    const body = requireObject(raw);
    if (typeof body.password !== 'string') {
      throw new HttpError(400, 'password must be a string');
    }
    if (deps.auth.verifyPassword(body.password)) {
      const origin = resolvePublicOrigin(req, deps.env);
      const isSecure = origin.startsWith('https://');
      sendJson(
        res,
        200,
        { ok: true },
        { 'Set-Cookie': deps.auth.createSessionCookie(isSecure) },
      );
      return;
    }
    sendJson(res, 401, { error: 'Invalid password' });
    return;
  }

  if (method === 'POST' && pathname === '/api/admin/logout') {
    sendJson(res, 200, { ok: true }, { 'Set-Cookie': deps.auth.clearSessionCookie() });
    return;
  }

  // -------------------------------------------------------------------------
  // Protected admin endpoints
  // -------------------------------------------------------------------------
  if (pathname.startsWith('/api/admin/')) {
    if (!deps.auth.isAuthorized(req)) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }
  }

  if (method === 'GET' && pathname === '/api/admin/state') {
    const urls = buildGmodUrls(resolvePublicOrigin(req, deps.env));
    sendJson(res, 200, {
      state: buildAdminSnapshot(deps),
      urls,
      logs: deps.getLogs(),
    });
    return;
  }

  if (method === 'GET' && pathname === '/api/admin/events') {
    const urls = buildGmodUrls(resolvePublicOrigin(req, deps.env));
    deps.sseHub.addClient(req, res, 'admin', {
      state: buildAdminSnapshot(deps),
      urls,
      logs: deps.getLogs(),
    });
    return;
  }

  if (method === 'PATCH' && pathname === '/api/admin/settings') {
    const raw = await readJsonBody<unknown>(req);
    const body = requireObject(raw);
    const patch: Partial<AppSettings> = {};
    const allowedKeys: ReadonlyArray<keyof AppSettings> = [
      'stationName',
      'deviceName',
      'deviceType',
      'authMode',
      'zeroconfEnabled',
      'zeroconfPersistCredentials',
      'interactiveCallbackPort',
      'spotifyTokenUsername',
      'spotifyTokenAccessToken',
      'spotifyBitrate',
      'mp3Bitrate',
      'normalisationEnabled',
      'initialVolume',
      'crossfadeDurationMs',
      'preferFirewallFriendlyPorts',
      'masterGain',
      'muted',
    ];
    for (const key of allowedKeys) {
      if (Object.prototype.hasOwnProperty.call(body, key)) {
        (patch as Record<string, unknown>)[key] = body[key];
      }
    }

    if (body.clearSpotifyToken === true) {
      patch.spotifyTokenAccessToken = '';
    } else if (
      typeof patch.spotifyTokenAccessToken === 'string' &&
      patch.spotifyTokenAccessToken.trim().length > 0
    ) {
      patch.spotifyTokenAccessToken = patch.spotifyTokenAccessToken.trim();
    } else {
      delete patch.spotifyTokenAccessToken;
    }

    const updated = deps.settingsStore.update(patch);
    deps.pacer.setMasterGain(updated.masterGain);
    deps.pacer.setMuted(updated.muted);
    deps.streamHub.setStationName(updated.stationName);
    deps.streamHub.setMp3Bitrate(updated.mp3Bitrate);
    updateStreamTitle(deps, updated);
    await deps.encoder.setBitrate(updated.mp3Bitrate);
    await callLibrespot(() => deps.librespot.applySettings(updated));
    deps.broadcastState();
    sendJson(res, 200, { ok: true, state: buildAdminSnapshot(deps) });
    return;
  }

  if (method === 'POST' && pathname === '/api/admin/audio/test-tone') {
    const body = requireObject(await readJsonBody<unknown>(req));
    deps.pacer.setTestTone(Boolean(body.enabled));
    deps.broadcastState();
    sendJson(res, 200, { ok: true, testToneEnabled: deps.pacer.isTestToneEnabled() });
    return;
  }

  if (method === 'POST' && pathname === '/api/admin/audio/mute') {
    const body = requireObject(await readJsonBody<unknown>(req));
    const updated = deps.settingsStore.update({ muted: Boolean(body.muted) });
    deps.pacer.setMuted(updated.muted);
    deps.broadcastState();
    sendJson(res, 200, { ok: true, muted: updated.muted });
    return;
  }

  if (method === 'POST' && pathname === '/api/admin/audio/gain') {
    const body = requireObject(await readJsonBody<unknown>(req));
    const gain = toFiniteNumber(body.gain);
    if (gain === null) {
      throw new HttpError(400, 'gain must be a finite number');
    }
    const updated = deps.settingsStore.update({ masterGain: gain });
    deps.pacer.setMasterGain(updated.masterGain);
    deps.broadcastState();
    sendJson(res, 200, { ok: true, masterGain: updated.masterGain });
    return;
  }

  if (method === 'POST' && pathname === '/api/admin/spotify/restart') {
    await callLibrespot(() => deps.librespot.restart());
    deps.broadcastState();
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === 'POST' && pathname === '/api/admin/spotify/reset-credentials') {
    await callLibrespot(() => deps.librespot.resetCredentials());
    deps.broadcastState();
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === 'POST' && pathname === '/api/admin/spotify/interactive-callback') {
    const body = requireObject(await readJsonBody<unknown>(req));
    if (typeof body.callbackUrl !== 'string' || body.callbackUrl.trim().length === 0) {
      throw new HttpError(400, 'callbackUrl must be a non-empty string');
    }
    await callInteractiveCallback(deps, body.callbackUrl.trim());
    deps.broadcastState();
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === 'POST' && pathname === '/api/admin/player/play') {
    const body = requireObject(await readJsonBody<unknown>(req));
    if (typeof body.uri !== 'string' || body.uri.trim().length === 0) {
      throw new HttpError(400, 'uri must be a non-empty string');
    }
    let skipToUri: string | undefined;
    if (body.skipToUri !== undefined && body.skipToUri !== null) {
      if (typeof body.skipToUri !== 'string') {
        throw new HttpError(400, 'skipToUri must be a string');
      }
      skipToUri = body.skipToUri;
    }
    const uri = body.uri;
    await callLibrespot(() => deps.librespot.getClient().playUri(uri, skipToUri));
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === 'POST' && pathname === '/api/admin/player/playpause') {
    await callLibrespot(() => deps.librespot.getClient().playPause());
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === 'POST' && pathname === '/api/admin/player/pause') {
    await callLibrespot(() => deps.librespot.getClient().pause());
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === 'POST' && pathname === '/api/admin/player/resume') {
    await callLibrespot(() => deps.librespot.getClient().resume());
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === 'POST' && pathname === '/api/admin/player/next') {
    await callLibrespot(() => deps.librespot.getClient().next());
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === 'POST' && pathname === '/api/admin/player/prev') {
    await callLibrespot(() => deps.librespot.getClient().prev());
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === 'POST' && pathname === '/api/admin/player/seek') {
    const body = requireObject(await readJsonBody<unknown>(req));
    const positionMs = toFiniteNumber(body.positionMs);
    if (positionMs === null) {
      throw new HttpError(400, 'positionMs must be a finite number');
    }
    await callLibrespot(() => deps.librespot.getClient().seek(positionMs));
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === 'POST' && pathname === '/api/admin/player/volume') {
    const body = requireObject(await readJsonBody<unknown>(req));
    const volume = toFiniteNumber(body.volume);
    if (volume === null) {
      throw new HttpError(400, 'volume must be a finite number');
    }
    await callLibrespot(() => deps.librespot.getClient().setVolume(volume));
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === 'POST' && pathname === '/api/admin/player/shuffle') {
    const body = requireObject(await readJsonBody<unknown>(req));
    await callLibrespot(() => deps.librespot.getClient().setShuffle(Boolean(body.enabled)));
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method === 'POST' && pathname === '/api/admin/player/repeat') {
    const body = requireObject(await readJsonBody<unknown>(req));
    const mode = body.mode;
    if (mode !== 'off' && mode !== 'context' && mode !== 'track') {
      throw new HttpError(400, 'mode must be one of "off", "context", or "track"');
    }
    await callLibrespot(async () => {
      const client = deps.librespot.getClient();
      await client.setRepeatContext(mode === 'context');
      await client.setRepeatTrack(mode === 'track');
    });
    sendJson(res, 200, { ok: true });
    return;
  }

  sendJson(res, 404, { error: 'Not found' });
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  deps: AppServerDeps,
): Promise<void> {
  try {
    await routeRequest(req, res, deps);
  } catch (err) {
    const status = err instanceof HttpError ? err.statusCode : 500;
    const message = errorMessage(err);

    if (status >= 500) {
      try {
        deps.addLog('app', 'error', `${req.method || 'GET'} ${req.url || '/'}: ${message}`);
      } catch {
        // Ignore logging failures while handling an error response.
      }
    }

    if (res.headersSent) {
      try {
        res.end();
      } catch {
        // Ignore.
      }
      return;
    }

    sendJson(res, status, { error: message });
  }
}

export function createHttpServer(deps: AppServerDeps): http.Server {
  const server = http.createServer((req, res) => {
    void handleRequest(req, res, deps);
  });
  return server;
}
