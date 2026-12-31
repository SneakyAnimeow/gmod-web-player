import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import type { PlaybackState, TrackInfo } from '../types.js';
import { createIdlePlaybackState } from './librespotClient.js';

const RECONNECT_MIN_DELAY_MS = 1000;
const RECONNECT_MAX_DELAY_MS = 5000;

export interface SoloistClientOptions {
  host: string;
  port: number;
  deviceName?: string;
}

type LogLevel = 'info' | 'warn' | 'error';

interface SoloistImage {
  url?: unknown;
  width?: unknown;
  height?: unknown;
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

function pickLargestImage(images: unknown): string | null {
  if (!Array.isArray(images)) return null;
  let bestUrl: string | null = null;
  let bestArea = -1;
  for (const raw of images) {
    const image = asRecord(raw) as SoloistImage | null;
    if (!image) continue;
    const url = typeof image.url === 'string' ? image.url : null;
    if (!url) continue;
    const width = asNumber(image.width, 0);
    const height = asNumber(image.height, 0);
    const area = width > 0 && height > 0 ? width * height : 0;
    if (bestUrl === null || area > bestArea) {
      bestUrl = url;
      bestArea = area;
    }
  }
  return bestUrl;
}

function parseSoloistTrack(raw: unknown, positionMs: number, bitDepth?: number): TrackInfo | null {
  const item = asRecord(raw);
  if (!item) return null;

  const artistsRaw = Array.isArray(item.artists) ? item.artists : [];
  const artistNames: string[] = [];
  for (const entry of artistsRaw) {
    if (typeof entry === 'string') {
      if (entry) artistNames.push(entry);
      continue;
    }
    const artist = asRecord(entry);
    const name = artist ? asString(artist.name) : '';
    if (name) artistNames.push(name);
  }

  const album = asRecord(item.album);
  const albumName = album ? asString(album.name) : '';
  const albumCoverUrl = album ? pickLargestImage(album.images) : null;
  const durationMs = asNumber(item.duration_ms, 0);
  const clampedPosition = Math.max(0, Math.min(positionMs, durationMs > 0 ? durationMs : positionMs));

  return {
    uri: asString(item.uri),
    name: asString(item.name),
    artistNames,
    albumName,
    albumCoverUrl,
    positionMs: Math.max(0, clampedPosition),
    durationMs,
    updatedAt: Date.now(),
    format: bitDepth !== undefined ? `${bitDepth}-bit` : undefined,
    codec: undefined,
    bitrate: null,
  };
}

function parseContext(raw: unknown): { uri: string | null; name: string | null } {
  const ctx = asRecord(raw);
  if (!ctx) return { uri: null, name: null };
  return {
    uri: asNullableString(ctx.uri),
    name: asNullableString(ctx.name),
  };
}

function extractPosition(obj: Record<string, unknown>): number | null {
  const position = asRecord(obj.position);
  if (position) {
    if (position.position_ms !== undefined) {
      return Math.max(0, asNumber(position.position_ms, 0));
    }
  }
  if (obj.position_ms !== undefined) {
    return Math.max(0, asNumber(obj.position_ms, 0));
  }
  return null;
}

export class SoloistClient extends EventEmitter {
  private readonly host: string;
  private readonly port: number;
  private defaultDeviceName: string;
  private state: PlaybackState;

  private ws: WebSocket | null = null;
  private running = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;

  constructor(options: SoloistClientOptions) {
    super();
    this.host = options.host;
    this.port = options.port;
    this.defaultDeviceName = options.deviceName ?? 'GMod Radio';
    this.state = createIdlePlaybackState(this.defaultDeviceName);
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

  isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  getLastPlaybackState(): PlaybackState {
    return this.state;
  }

  setDeviceName(name: string): void {
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!trimmed) return;
    this.defaultDeviceName = trimmed;
    if (this.state.deviceName !== trimmed) {
      this.state = { ...this.state, deviceName: trimmed };
      this.emit('status', this.state);
    }
  }

  // ---------------------------------------------------------------------------
  // Control commands
  // ---------------------------------------------------------------------------

  async resume(): Promise<void> {
    await this.sendCommand({ command: 'play' });
  }

  async pause(): Promise<void> {
    await this.sendCommand({ command: 'pause' });
  }

  async playPause(): Promise<void> {
    const state = this.state;
    if (state.paused || state.stopped) {
      await this.resume();
    } else {
      await this.pause();
    }
  }

  async next(): Promise<void> {
    await this.sendCommand({ command: 'skip_next' });
  }

  async prev(): Promise<void> {
    await this.sendCommand({ command: 'skip_prev' });
  }

  async seek(positionMs: number): Promise<void> {
    const position = Math.max(0, Math.round(asNumber(positionMs, 0)));
    await this.sendCommand({ command: 'seek', position_ms: position });
  }

  async setVolume(volume: number): Promise<void> {
    const value = Math.max(0, Math.min(100, Math.round(asNumber(volume, 0))));
    await this.sendCommand({ command: 'set_volume', volume: value });
  }

  async setShuffle(enabled: boolean): Promise<void> {
    await this.sendCommand({ command: 'set_shuffle', enabled: Boolean(enabled) });
  }

  async setRepeatContext(enabled: boolean): Promise<void> {
    await this.sendCommand({ command: 'set_repeat_context', enabled: Boolean(enabled) });
  }

  async setRepeatTrack(enabled: boolean): Promise<void> {
    await this.sendCommand({ command: 'set_repeat_track', enabled: Boolean(enabled) });
  }

  async playUri(_uriOrUrl: string): Promise<void> {
    throw new Error(
      'Spotify Soloist plays via Spotify Connect: start playback from your Spotify app and select this Soloist device.',
    );
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private get wsUrl(): string {
    return `ws://${formatHost(this.host)}:${this.port}`;
  }

  private async sendCommand(payload: Record<string, unknown>): Promise<void> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error(
        `Spotify Soloist WebSocket is not connected at ${this.wsUrl}. Wait for the daemon to start and connect.`,
      );
    }

    const message = JSON.stringify({ type: 'command', ...payload });
    await new Promise<void>((resolve, reject) => {
      try {
        ws.send(message, (err) => {
          if (err) {
            reject(new Error(`Failed to send Spotify Soloist command "${String(payload.command)}": ${err.message}`));
            return;
          }
          resolve();
        });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        reject(new Error(`Failed to send Spotify Soloist command "${String(payload.command)}": ${reason}`));
      }
    });
  }

  private connect(): void {
    if (!this.running) return;

    let ws: WebSocket;
    try {
      ws = new WebSocket(this.wsUrl);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.emit('log', 'warn', `Failed to create Spotify Soloist WebSocket: ${reason}`);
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

      try {
        ws.send(JSON.stringify({ type: 'command', command: 'get_state' }));
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        this.emit('log', 'warn', `Failed to request Spotify Soloist state: ${reason}`);
      }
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
      this.emit('log', 'warn', `Spotify Soloist WebSocket error: ${err.message}`);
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

  private handleMessage(text: string): void {
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      this.emit('log', 'warn', 'Received malformed JSON from Spotify Soloist WebSocket');
      return;
    }

    const obj = asRecord(payload);
    if (!obj || typeof obj.type !== 'string' || !obj.type) return;

    this.applyEvent(obj.type, obj);
  }

  private applyStatus(status: string, isActive: boolean): Partial<PlaybackState> {
    switch (status) {
      case 'playing':
        return { active: true, stopped: false, paused: false, buffering: false };
      case 'paused':
        return { active: true, stopped: false, paused: true, buffering: false };
      case 'buffering':
        return { active: true, stopped: false, paused: false, buffering: true };
      case 'idle':
      default:
        return {
          active: isActive,
          stopped: !isActive,
          paused: false,
          buffering: false,
        };
    }
  }

  private applyEvent(type: string, obj: Record<string, unknown>): void {
    switch (type) {
      case 'auth_state': {
        const authenticated =
          asBoolean(obj.authenticated) || asBoolean(obj.logged_in);
        const username = asString(obj.username, this.state.username);
        this.state = {
          ...this.state,
          username,
        };
        this.emit('auth', { authenticated, username });
        this.emit('status', this.state);
        return;
      }

      case 'playback_state': {
        const prev = this.state;
        const status = asString(obj.status, 'idle');
        const isActive = asBoolean(obj.is_active);
        const statusFields = this.applyStatus(status, isActive);
        const position = extractPosition(obj);
        const audioQuality = asRecord(obj.audio_quality);
        const bitDepth =
          audioQuality && audioQuality.source_bit_depth !== undefined
            ? asNumber(audioQuality.source_bit_depth, 0)
            : undefined;
        const itemPresent = obj.item !== undefined && obj.item !== null;
        const track = itemPresent
          ? parseSoloistTrack(obj.item, position ?? 0, bitDepth)
          : null;
        const options = asRecord(obj.options);
        const repeat = options ? asString(options.repeat, 'off') : 'off';
        const context = parseContext(obj.context);

        this.state = {
          ...prev,
          connected: this.state.connected,
          ...statusFields,
          deviceName: this.defaultDeviceName,
          contextUri: context.uri,
          contextName: context.name,
          volume: obj.volume !== undefined ? asNumber(obj.volume, prev.volume) : prev.volume,
          volumeSteps: 100,
          shuffleContext: options ? asBoolean(options.shuffle) : prev.shuffleContext,
          repeatContext: repeat === 'context',
          repeatTrack: repeat === 'track',
          track,
        };

        this.emit('status', this.state);

        if (this.state.paused && !prev.paused) {
          this.emit('playbackEvent', 'paused');
        } else if (this.state.stopped && !prev.stopped) {
          this.emit('playbackEvent', 'stopped');
          this.emit('playbackEvent', 'inactive');
        }
        return;
      }

      case 'track_changed': {
        const item = obj.item !== undefined ? obj.item : obj;
        const position = extractPosition(obj) ?? 0;
        const track = parseSoloistTrack(item, position);
        this.state = {
          ...this.state,
          track,
        };
        this.emit('status', this.state);
        return;
      }

      case 'playback_changed': {
        const prev = this.state;
        const status = asString(obj.status, 'idle');
        const statusFields = this.applyStatus(status, status !== 'idle');
        this.state = { ...prev, ...statusFields };
        this.emit('status', this.state);

        if (this.state.paused && !prev.paused) {
          this.emit('playbackEvent', 'paused');
        } else if (this.state.stopped && !prev.stopped) {
          this.emit('playbackEvent', 'stopped');
          this.emit('playbackEvent', 'inactive');
        }
        return;
      }

      case 'position_sync': {
        const position = extractPosition(obj);
        if (position === null) return;
        const track = this.state.track
          ? {
              ...this.state.track,
              positionMs: position,
              updatedAt: Date.now(),
            }
          : null;
        this.state = { ...this.state, track };
        this.emit('status', this.state);
        this.emit('playbackEvent', 'seek');
        return;
      }

      case 'volume_changed': {
        if (obj.volume === undefined) return;
        this.state = { ...this.state, volume: asNumber(obj.volume, this.state.volume) };
        this.emit('status', this.state);
        return;
      }

      case 'context_changed': {
        const context = parseContext(obj.context);
        this.state = {
          ...this.state,
          contextUri: context.uri,
          contextName: context.name,
        };
        this.emit('status', this.state);
        return;
      }

      case 'command_result': {
        const ok = obj.ok !== undefined ? asBoolean(obj.ok) : asBoolean(obj.success);
        const okKnown = obj.ok !== undefined || obj.success !== undefined;
        const error = asNullableString(obj.error);
        if (error || (okKnown && !ok)) {
          const message = error ?? 'Spotify Soloist command failed';
          this.state = { ...this.state, lastError: message };
          this.emit('log', 'warn', message);
          this.emit('status', this.state);
        }
        return;
      }

      default:
        return;
    }
  }
}
