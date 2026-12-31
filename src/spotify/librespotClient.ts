import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import type { DeviceAuthInfo, PlaybackState, TrackInfo } from '../types.js';

const REQUEST_TIMEOUT_MS = 5000;
const FALLBACK_SYNC_INTERVAL_MS = 15000;
const RECONNECT_MIN_DELAY_MS = 1000;
const RECONNECT_MAX_DELAY_MS = 5000;

const REFRESH_EVENT_TYPES = new Set([
  'active',
  'metadata',
  'playing',
  'paused',
  'stopped',
]);

export function createIdlePlaybackState(
  deviceName = 'GMod Radio',
  deviceType = 'speaker',
): PlaybackState {
  return {
    connected: false,
    active: false,
    stopped: true,
    paused: false,
    buffering: false,
    username: '',
    deviceId: '',
    deviceName,
    deviceType,
    contextUri: null,
    contextName: null,
    volume: 0,
    volumeSteps: 100,
    repeatContext: false,
    repeatTrack: false,
    shuffleContext: false,
    track: null,
    lastError: null,
  };
}

/**
 * Normalizes supported Spotify URIs and open.spotify.com URLs into the canonical
 * `spotify:<type>:<id>` form. Returns null when the input is not recognized.
 */
export function parseSpotifyUri(input: string): string | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  const uriMatch = /^spotify:(track|album|playlist|artist|episode|show):([A-Za-z0-9]+)$/i.exec(
    trimmed,
  );
  if (uriMatch) {
    const type = uriMatch[1].toLowerCase();
    const id = uriMatch[2];
    return `spotify:${type}:${id}`;
  }

  const urlMatch =
    /^https:\/\/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(track|album|playlist|artist|episode|show)\/([A-Za-z0-9]+)(?:[/?#]|$)/i.exec(
      trimmed,
    );
  if (urlMatch) {
    const type = urlMatch[1].toLowerCase();
    const id = urlMatch[2];
    return `spotify:${type}:${id}`;
  }

  return null;
}

export interface LibrespotClientOptions {
  host: string;
  port: number;
  deviceName?: string;
  deviceType?: string;
}

interface LibrespotEvent {
  type: string;
  data?: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function asString(value: unknown, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return fallback;
  return String(value);
}

function asNumber(value: unknown, fallback = 0): number {
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function asBoolean(value: unknown): boolean {
  return value === true;
}

function asNullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function formatHost(host: string): string {
  if (host.includes(':') && !host.startsWith('[')) return `[${host}]`;
  return host;
}

function parseTrack(raw: unknown, prev: TrackInfo | null): TrackInfo | null {
  const obj = asRecord(raw);
  if (!obj) return null;

  const uri = asString(obj.uri, prev?.uri ?? '');
  const name = asString(obj.name, prev?.name ?? '');

  let artistNames: string[];
  if (Array.isArray(obj.artist_names)) {
    artistNames = obj.artist_names.filter((entry): entry is string => typeof entry === 'string');
  } else if (Array.isArray(obj.artists)) {
    artistNames = obj.artists.filter((entry): entry is string => typeof entry === 'string');
  } else {
    artistNames = prev?.artistNames ?? [];
  }

  const albumName = asString(obj.album_name, prev?.albumName ?? '');
  const albumCoverUrl =
    'album_cover_url' in obj
      ? typeof obj.album_cover_url === 'string'
        ? obj.album_cover_url
        : null
      : prev?.albumCoverUrl ?? null;

  const positionRaw = obj.position ?? obj.position_ms;
  const durationRaw = obj.duration ?? obj.duration_ms;

  const format = typeof obj.format === 'string' ? obj.format : prev?.format;
  const codec = typeof obj.codec === 'string' ? obj.codec : prev?.codec;
  const bitrate =
    typeof obj.bitrate === 'number'
      ? obj.bitrate
      : 'bitrate' in obj && obj.bitrate === null
        ? null
        : prev?.bitrate ?? null;

  return {
    uri,
    name,
    artistNames,
    albumName,
    albumCoverUrl,
    positionMs: asNumber(positionRaw, prev?.positionMs ?? 0),
    durationMs: asNumber(durationRaw, prev?.durationMs ?? 0),
    updatedAt: Date.now(),
    format,
    codec,
    bitrate,
  };
}

function extractNumberField(data: unknown, keys: string[]): number | null {
  if (typeof data === 'number' && Number.isFinite(data)) return data;
  const obj = asRecord(data);
  if (!obj) return null;
  for (const key of keys) {
    if (obj[key] !== undefined && obj[key] !== null) {
      const value = asNumber(obj[key], Number.NaN);
      if (Number.isFinite(value)) return value;
    }
  }
  return null;
}

function extractBooleanField(data: unknown, key: string, fallback: boolean): boolean {
  if (typeof data === 'boolean') return data;
  const obj = asRecord(data);
  if (!obj) return fallback;
  const value = obj[key];
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') return value === 'true' || value === '1';
  return fallback;
}

function extractErrorMessage(data: unknown): string | null {
  if (typeof data === 'string') return data;
  const obj = asRecord(data);
  if (!obj) return null;
  for (const key of ['error', 'message', 'reason']) {
    if (typeof obj[key] === 'string' && obj[key]) return obj[key] as string;
  }
  return null;
}

async function readTextSafely(res: Response): Promise<string> {
  try {
    return (await res.text()).trim();
  } catch {
    return '';
  }
}

async function drainBody(res: Response): Promise<void> {
  try {
    await res.arrayBuffer();
  } catch {
    // Ignore body drain errors.
  }
}

export class LibrespotClient extends EventEmitter {
  private readonly host: string;
  private readonly port: number;
  private defaultDeviceName: string;
  private defaultDeviceType: string;
  private state: PlaybackState;

  private ws: WebSocket | null = null;
  private running = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private syncTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;

  constructor(options: LibrespotClientOptions) {
    super();
    this.host = options.host;
    this.port = options.port;
    this.defaultDeviceName = options.deviceName ?? 'GMod Radio';
    this.defaultDeviceType = options.deviceType ?? 'speaker';
    this.state = createIdlePlaybackState(this.defaultDeviceName, this.defaultDeviceType);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.connect();
  }

  stop(): void {
    this.running = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopSyncTimer();

    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.removeAllListeners();
      ws.on('error', () => {
        // Swallow errors during shutdown.
      });
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.close(1000, 'client stopped');
        } catch {
          try {
            ws.terminate();
          } catch {
            // Ignore.
          }
        }
      } else if (ws.readyState === WebSocket.CONNECTING) {
        try {
          ws.terminate();
        } catch {
          // Ignore.
        }
      }
    }

    if (this.state.connected) {
      this.state = { ...this.state, connected: false };
      this.emit('disconnected');
      this.emit('status', this.state);
    }
  }

  getLastPlaybackState(): PlaybackState {
    return this.state;
  }

  setDeviceDefaults(deviceName: string, deviceType: string): void {
    this.defaultDeviceName = deviceName;
    this.defaultDeviceType = deviceType;
    if (!this.state.active) {
      const changed =
        this.state.deviceName !== deviceName || this.state.deviceType !== deviceType;
      this.state = { ...this.state, deviceName, deviceType };
      if (changed) this.emit('status', this.state);
    }
  }

  // ---------------------------------------------------------------------------
  // REST API
  // ---------------------------------------------------------------------------

  async getRoot(): Promise<boolean> {
    try {
      const res = await this.request('/', { method: 'GET' });
      await drainBody(res);
      return res.ok;
    } catch {
      return false;
    }
  }

  async getStatus(): Promise<PlaybackState | null> {
    const res = await this.request('/status', { method: 'GET' });

    if (res.status === 204) {
      await drainBody(res);
      this.state = {
        ...this.state,
        connected: true,
        active: false,
        stopped: true,
        paused: false,
        buffering: false,
        username: '',
        deviceId: '',
        contextUri: null,
        contextName: null,
        track: null,
      };
      this.emit('status', this.state);
      return null;
    }

    if (!res.ok) {
      const text = await readTextSafely(res);
      throw new Error(
        `go-librespot GET /status failed with HTTP ${res.status}${text ? `: ${text}` : ''}`,
      );
    }

    let payload: unknown;
    try {
      payload = await res.json();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`go-librespot GET /status returned invalid JSON: ${reason}`);
    }

    const data = asRecord(payload);
    if (!data) {
      throw new Error('go-librespot GET /status returned an unexpected response body');
    }

    const previous = this.state;
    const next: PlaybackState = {
      connected: true,
      active: true,
      stopped: asBoolean(data.stopped),
      paused: asBoolean(data.paused),
      buffering: asBoolean(data.buffering),
      username: asString(data.username, previous.username),
      deviceId: asString(data.device_id, previous.deviceId),
      deviceName: asString(data.device_name, previous.deviceName || this.defaultDeviceName),
      deviceType: asString(data.device_type, previous.deviceType || this.defaultDeviceType),
      contextUri: asNullableString(data.context_uri),
      contextName: asNullableString(data.context_name),
      volume: asNumber(data.volume, previous.volume),
      volumeSteps: asNumber(data.volume_steps, previous.volumeSteps),
      repeatContext: asBoolean(data.repeat_context),
      repeatTrack: asBoolean(data.repeat_track),
      shuffleContext: asBoolean(data.shuffle_context),
      track: data.track === null || data.track === undefined ? null : parseTrack(data.track, null),
      lastError: previous.lastError,
    };

    this.state = next;
    this.emit('status', this.state);
    return this.state;
  }

  async getAuthCode(): Promise<DeviceAuthInfo | null> {
    const res = await this.request('/auth/code', { method: 'GET' });

    if (res.status === 204 || res.status === 404) {
      await drainBody(res);
      return null;
    }

    if (!res.ok) {
      const text = await readTextSafely(res);
      throw new Error(
        `go-librespot GET /auth/code failed with HTTP ${res.status}${text ? `: ${text}` : ''}`,
      );
    }

    let payload: unknown;
    try {
      payload = await res.json();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`go-librespot GET /auth/code returned invalid JSON: ${reason}`);
    }

    const data = asRecord(payload);
    if (!data) {
      throw new Error('go-librespot GET /auth/code returned an unexpected response body');
    }

    const url = asString(data.url);
    const code = asString(data.code);
    if (!url || !code) {
      throw new Error('go-librespot GET /auth/code response is missing "url" or "code"');
    }

    return {
      url,
      code,
      expiresAt: asString(data.expires_at),
    };
  }

  async playUri(uriOrUrl: string, skipToUri?: string): Promise<void> {
    const uri = parseSpotifyUri(uriOrUrl);
    if (!uri) {
      throw new Error(
        `Invalid Spotify URI or URL: "${uriOrUrl}". Expected e.g. "spotify:track:..." or "https://open.spotify.com/track/...".`,
      );
    }

    const body: Record<string, unknown> = { uri };
    if (skipToUri !== undefined) {
      const skip = parseSpotifyUri(skipToUri);
      if (!skip) {
        throw new Error(
          `Invalid skipToUri Spotify URI or URL: "${skipToUri}". Expected e.g. "spotify:track:..." or "https://open.spotify.com/track/...".`,
        );
      }
      body.skip_to_uri = skip;
    }

    await this.post('/player/play', body);
  }

  async resume(): Promise<void> {
    await this.post('/player/resume', {});
  }

  async pause(): Promise<void> {
    await this.post('/player/pause', {});
  }

  async playPause(): Promise<void> {
    await this.post('/player/playpause', {});
  }

  async next(): Promise<void> {
    await this.post('/player/next', {});
  }

  async prev(): Promise<void> {
    await this.post('/player/prev', { allow_seeking: true });
  }

  async seek(positionMs: number): Promise<void> {
    const position = Math.max(0, Math.round(asNumber(positionMs, 0)));
    await this.post('/player/seek', { position, relative: false });
  }

  async setVolume(volume: number): Promise<void> {
    const value = Math.max(0, asNumber(volume, 0));
    await this.post('/player/volume', { volume: value, relative: false });
  }

  async setShuffle(enabled: boolean): Promise<void> {
    await this.post('/player/shuffle_context', { shuffle_context: Boolean(enabled) });
  }

  async setRepeatContext(enabled: boolean): Promise<void> {
    await this.post('/player/repeat_context', { repeat_context: Boolean(enabled) });
  }

  async setRepeatTrack(enabled: boolean): Promise<void> {
    await this.post('/player/repeat_track', { repeat_track: Boolean(enabled) });
  }

  async setDeviceName(name: string): Promise<void> {
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!trimmed) {
      throw new Error('Device name must not be empty.');
    }
    await this.post('/set_device_name', { name: trimmed });
    this.defaultDeviceName = trimmed;
    this.state = { ...this.state, deviceName: trimmed };
    this.emit('status', this.state);
  }

  async stopPlayback(): Promise<void> {
    await this.post('/player/stop', {});
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private get baseUrl(): string {
    return `http://${formatHost(this.host)}:${this.port}`;
  }

  private get eventsUrl(): string {
    return `ws://${formatHost(this.host)}:${this.port}/events`;
  }

  private async request(path: string, init: { method?: string; body?: unknown }): Promise<Response> {
    const method = init.method ?? 'GET';
    const url = `${this.baseUrl}${path}`;
    const hasBody = init.body !== undefined;

    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: hasBody
          ? { 'Content-Type': 'application/json', Accept: 'application/json' }
          : { Accept: 'application/json' },
        body: hasBody ? JSON.stringify(init.body) : undefined,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      if (
        err instanceof Error &&
        (err.name === 'TimeoutError' ||
          err.name === 'AbortError' ||
          (err as { code?: string }).code === 'ABORT_ERR')
      ) {
        throw new Error(
          `Request to go-librespot ${method} ${path} timed out after ${REQUEST_TIMEOUT_MS}ms`,
        );
      }
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(`Failed to reach go-librespot at ${url}: ${reason}`);
    }

    return res;
  }

  private async post(path: string, body: unknown): Promise<void> {
    const res = await this.request(path, { method: 'POST', body });
    if (!res.ok) {
      const text = await readTextSafely(res);
      throw new Error(
        `go-librespot POST ${path} failed with HTTP ${res.status}${text ? `: ${text}` : ''}`,
      );
    }
    await drainBody(res);
  }

  private connect(): void {
    if (!this.running) return;

    let ws: WebSocket;
    try {
      ws = new WebSocket(this.eventsUrl);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.emit('log', 'warn', `Failed to create WebSocket for go-librespot events: ${reason}`);
      this.scheduleReconnect();
      return;
    }

    this.ws = ws;

    ws.on('open', () => {
      if (this.ws !== ws || !this.running) return;
      this.reconnectAttempt = 0;
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }

      this.state = { ...this.state, connected: true };
      this.emit('connected');
      this.emit('status', this.state);

      this.startSyncTimer();
      this.refreshStatus();
    });

    ws.on('message', (data) => {
      if (this.ws !== ws) return;
      const text = Buffer.isBuffer(data)
        ? data.toString('utf8')
        : Array.isArray(data)
          ? Buffer.concat(data).toString('utf8')
          : Buffer.from(data as ArrayBuffer).toString('utf8');
      this.handleMessage(text);
    });

    ws.on('error', (err: Error) => {
      if (this.ws !== ws) return;
      this.emit('log', 'warn', `go-librespot event WebSocket error: ${err.message}`);
      const current = this.ws;
      this.handleSocketDown(ws);
      if (current) {
        try {
          current.terminate();
        } catch {
          // Ignore.
        }
      }
    });

    ws.on('close', () => {
      if (this.ws !== ws) return;
      this.handleSocketDown(ws);
    });
  }

  private handleSocketDown(ws: WebSocket): void {
    if (this.ws !== ws) return;
    this.ws = null;
    this.stopSyncTimer();

    const wasConnected = this.state.connected;
    this.state = { ...this.state, connected: false };
    this.emit('disconnected');
    if (wasConnected) this.emit('status', this.state);

    if (this.running) {
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (!this.running || this.reconnectTimer) return;
    const delay = Math.min(
      RECONNECT_MAX_DELAY_MS,
      RECONNECT_MIN_DELAY_MS * 2 ** this.reconnectAttempt,
    );
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.running) return;
      this.connect();
    }, delay);
  }

  private startSyncTimer(): void {
    this.stopSyncTimer();
    this.syncTimer = setInterval(() => {
      if (!this.running || this.ws === null) return;
      this.refreshStatus();
    }, FALLBACK_SYNC_INTERVAL_MS);
  }

  private stopSyncTimer(): void {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
  }

  private refreshStatus(): void {
    void this.getStatus().catch((err) => {
      if (!this.running) return;
      const reason = err instanceof Error ? err.message : String(err);
      this.emit('log', 'warn', `Failed to refresh go-librespot status: ${reason}`);
    });
  }

  private handleMessage(text: string): void {
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      this.emit('log', 'warn', 'Received malformed JSON from go-librespot event WebSocket');
      return;
    }

    const obj = asRecord(payload);
    if (!obj || typeof obj.type !== 'string' || !obj.type) return;

    const evt: LibrespotEvent = { type: obj.type, data: obj.data };
    this.emit('event', evt);

    const mutated = this.applyEvent(evt.type, evt.data);
    if (mutated) {
      this.emit('status', this.state);
    }

    if (REFRESH_EVENT_TYPES.has(evt.type)) {
      this.refreshStatus();
    }
  }

  private applyEvent(type: string, data: unknown): boolean {
    switch (type) {
      case 'active': {
        this.state = {
          ...this.state,
          connected: true,
          active: true,
          stopped: false,
          paused: false,
          buffering: false,
        };
        return true;
      }
      case 'inactive': {
        this.state = {
          ...this.state,
          active: false,
          stopped: true,
          paused: false,
          buffering: false,
          username: '',
          deviceId: '',
          contextUri: null,
          contextName: null,
          track: null,
        };
        return true;
      }
      case 'metadata': {
        const track = parseTrack(data, this.state.track);
        if (track) {
          this.state = { ...this.state, track };
          return true;
        }
        return false;
      }
      case 'will_play': {
        this.state = { ...this.state, buffering: true };
        return true;
      }
      case 'playing': {
        this.state = {
          ...this.state,
          active: true,
          stopped: false,
          paused: false,
          buffering: false,
        };
        return true;
      }
      case 'not_playing': {
        this.state = { ...this.state, paused: true, buffering: false };
        return true;
      }
      case 'paused': {
        this.state = { ...this.state, paused: true, stopped: false, buffering: false };
        return true;
      }
      case 'stopped': {
        const track = this.state.track
          ? { ...this.state.track, positionMs: 0, updatedAt: Date.now() }
          : null;
        this.state = {
          ...this.state,
          stopped: true,
          paused: false,
          buffering: false,
          track,
        };
        return true;
      }
      case 'seek': {
        const position = extractNumberField(data, ['position', 'position_ms', 'positionMs']);
        if (position === null || !this.state.track) return false;
        this.state = {
          ...this.state,
          track: {
            ...this.state.track,
            positionMs: Math.max(0, position),
            updatedAt: Date.now(),
          },
        };
        return true;
      }
      case 'volume': {
        const obj = asRecord(data);
        if (!obj) {
          if (typeof data === 'number' && Number.isFinite(data)) {
            this.state = { ...this.state, volume: data };
            return true;
          }
          return false;
        }
        const next: PlaybackState = { ...this.state };
        if (obj.volume !== undefined) {
          next.volume = asNumber(obj.volume, next.volume);
        }
        if (obj.volume_steps !== undefined) {
          next.volumeSteps = asNumber(obj.volume_steps, next.volumeSteps);
        }
        this.state = next;
        return true;
      }
      case 'shuffle_context': {
        this.state = {
          ...this.state,
          shuffleContext: extractBooleanField(
            data,
            'shuffle_context',
            this.state.shuffleContext,
          ),
        };
        return true;
      }
      case 'repeat_context': {
        this.state = {
          ...this.state,
          repeatContext: extractBooleanField(data, 'repeat_context', this.state.repeatContext),
        };
        return true;
      }
      case 'repeat_track': {
        this.state = {
          ...this.state,
          repeatTrack: extractBooleanField(data, 'repeat_track', this.state.repeatTrack),
        };
        return true;
      }
      case 'playback_error': {
        this.state = {
          ...this.state,
          lastError: extractErrorMessage(data) ?? 'Playback error',
        };
        return true;
      }
      default:
        return false;
    }
  }
}
