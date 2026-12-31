import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  AppSettings,
  EnvConfig,
  Mp3Bitrate,
  SpotifyAuthMode,
  SpotifyBackendType,
  SpotifyBitrate,
  SpotifyDeviceType,
} from './types.js';

export const DEFAULT_SETTINGS: AppSettings = {
  stationName: 'GMod Spotify Radio',
  deviceName: 'GMod Radio',
  deviceType: 'speaker',
  spotifyBackend: 'librespot',
  authMode: 'device_auth',
  zeroconfEnabled: false,
  zeroconfPersistCredentials: true,
  interactiveCallbackPort: 36842,
  spotifyTokenUsername: '',
  spotifyTokenAccessToken: '',
  soloistAudioDevice: 'gmod_radio_sink',
  soloistApiKey: '',
  spotifyBitrate: 320,
  mp3Bitrate: 192,
  normalisationEnabled: true,
  initialVolume: 100,
  crossfadeDurationMs: 0,
  preferFirewallFriendlyPorts: true,
  masterGain: 1.0,
  muted: false,
};

const DEVICE_TYPES: readonly SpotifyDeviceType[] = [
  'speaker',
  'computer',
  'avr',
  'tv',
  'game_console',
  'cast_audio',
  'audio_dongle',
  'smartphone',
  'tablet',
];

const AUTH_MODES: readonly SpotifyAuthMode[] = [
  'device_auth',
  'zeroconf',
  'interactive',
  'spotify_token',
];

const SPOTIFY_BITRATES: readonly SpotifyBitrate[] = [96, 160, 320];
const MP3_BITRATES: readonly Mp3Bitrate[] = [128, 192, 256, 320];
const SPOTIFY_BACKENDS: readonly SpotifyBackendType[] = ['librespot', 'soloist'];
const SOLOIST_AUDIO_CAPTURE_MODES = ['auto', 'parec', 'disabled'] as const;

function parseEnvFile(content: string): Record<string, string> {
  const result: Record<string, string> = {};

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }

    const withoutExport = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = withoutExport.indexOf('=');
    if (eq <= 0) {
      continue;
    }

    const key = withoutExport.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      continue;
    }

    let value = withoutExport.slice(eq + 1).trim();
    if (value.length >= 2) {
      const quote = value[0];
      if ((quote === '"' || quote === "'") && value.endsWith(quote)) {
        value = value.slice(1, -1);
      } else {
        // Strip unquoted trailing comments preceded by whitespace.
        const commentIndex = value.search(/\s#/);
        if (commentIndex >= 0) {
          value = value.slice(0, commentIndex).trim();
        }
      }
    } else {
      const commentIndex = value.search(/\s#/);
      if (commentIndex >= 0) {
        value = value.slice(0, commentIndex).trim();
      }
    }

    result[key] = value;
  }

  return result;
}

function loadDotEnv(): void {
  const envPath = path.join(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) {
    return;
  }

  try {
    const content = fs.readFileSync(envPath, 'utf8');
    const parsed = parseEnvFile(content);
    for (const [key, value] of Object.entries(parsed)) {
      if (process.env[key] === undefined) {
        process.env[key] = value;
      }
    }
  } catch {
    // Ignore unreadable .env files; environment variables still apply.
  }
}

function parsePort(value: string | undefined, fallback: number): number {
  if (!value) {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 65535) {
    return fallback;
  }
  return parsed;
}

function loadOrCreateSessionSecret(dataDir: string): string {
  const secretPath = path.join(dataDir, '.session_secret');
  try {
    if (fs.existsSync(secretPath)) {
      const existing = fs.readFileSync(secretPath, 'utf8').trim();
      if (existing.length > 0) {
        return existing;
      }
    }
  } catch {
    // Fall through to generating a new secret.
  }

  const secret = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(secretPath, secret, { mode: 0o600 });
    fs.chmodSync(secretPath, 0o600);
  } catch {
    // Even if persistence fails, keep the generated secret for this process.
  }
  return secret;
}

export function loadEnvConfig(): EnvConfig {
  loadDotEnv();

  const dataDir = path.resolve(process.env.DATA_DIR || './data');
  const librespotConfigDir = path.join(dataDir, 'librespot');
  const soloistDataDir = path.join(dataDir, 'soloist');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(librespotConfigDir, { recursive: true });
  fs.mkdirSync(soloistDataDir, { recursive: true });

  const fifoPath = process.env.LIBRESPOT_FIFO_PATH
    ? path.resolve(process.env.LIBRESPOT_FIFO_PATH)
    : path.join(dataDir, 'spotify.fifo');

  const envSessionSecret = (process.env.SESSION_SECRET || '').trim();
  const sessionSecret = envSessionSecret.length > 0
    ? envSessionSecret
    : loadOrCreateSessionSecret(dataDir);

  let librespotPath: string;
  if (process.env.LIBRESPOT_PATH) {
    librespotPath = process.env.LIBRESPOT_PATH;
  } else {
    const bundledPath = path.resolve('bin/go-librespot');
    librespotPath = fs.existsSync(bundledPath) ? bundledPath : 'go-librespot';
  }

  let soloistPath: string;
  if (process.env.SOLOIST_PATH && process.env.SOLOIST_PATH.trim().length > 0) {
    soloistPath = process.env.SOLOIST_PATH;
  } else {
    const bundledSoloistPath = path.resolve('bin/soloist');
    soloistPath = fs.existsSync(bundledSoloistPath) ? bundledSoloistPath : 'soloist';
  }

  const ffmpegPath = process.env.FFMPEG_PATH || 'ffmpeg';
  const host = process.env.HOST || '0.0.0.0';
  const port = parsePort(process.env.PORT, 3000);
  const publicUrl = (process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  const trustProxy = !(process.env.TRUST_PROXY === 'false' || process.env.TRUST_PROXY === '0');
  const adminPassword = process.env.ADMIN_PASSWORD || '';
  const librespotApiHost = process.env.LIBRESPOT_API_HOST || '127.0.0.1';
  const librespotApiPort = parsePort(process.env.LIBRESPOT_API_PORT, 3678);
  const librespotExternal =
    process.env.LIBRESPOT_EXTERNAL === 'true' || process.env.LIBRESPOT_EXTERNAL === '1';
  const soloistWsHost = process.env.SOLOIST_WS_HOST || '127.0.0.1';
  const soloistWsPort = parsePort(process.env.SOLOIST_WS_PORT, 9090);
  const soloistExternal =
    process.env.SOLOIST_EXTERNAL === 'true' || process.env.SOLOIST_EXTERNAL === '1';
  const soloistAudioCaptureRaw = (process.env.SOLOIST_AUDIO_CAPTURE || '').trim().toLowerCase();
  const soloistAudioCapture: EnvConfig['soloistAudioCapture'] =
    (SOLOIST_AUDIO_CAPTURE_MODES as readonly string[]).includes(soloistAudioCaptureRaw)
      ? (soloistAudioCaptureRaw as EnvConfig['soloistAudioCapture'])
      : 'auto';

  return {
    host,
    port,
    publicUrl,
    trustProxy,
    adminPassword,
    sessionSecret,
    dataDir,
    librespotConfigDir,
    soloistDataDir,
    fifoPath,
    ffmpegPath,
    librespotPath,
    librespotApiHost,
    librespotApiPort,
    librespotExternal,
    soloistPath,
    soloistWsHost,
    soloistWsPort,
    soloistExternal,
    soloistAudioCapture,
  };
}

function clamp(value: number, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, value));
}

function clampInt(value: number, min: number, max: number, fallback: number): number {
  return Math.round(clamp(value, min, max, fallback));
}

function asBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function asString(value: unknown, fallback: string): string {
  if (typeof value !== 'string') {
    return fallback;
  }
  return value.trim();
}

function asNonEmptyString(value: unknown, fallback: string): string {
  const trimmed = asString(value, fallback);
  return trimmed.length > 0 ? trimmed : fallback;
}

function sanitizeSettings(input: unknown): AppSettings {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const defaults = DEFAULT_SETTINGS;

  const deviceType = DEVICE_TYPES.includes(raw.deviceType as SpotifyDeviceType)
    ? (raw.deviceType as SpotifyDeviceType)
    : defaults.deviceType;

  const authMode = AUTH_MODES.includes(raw.authMode as SpotifyAuthMode)
    ? (raw.authMode as SpotifyAuthMode)
    : defaults.authMode;

  const spotifyBackend = SPOTIFY_BACKENDS.includes(raw.spotifyBackend as SpotifyBackendType)
    ? (raw.spotifyBackend as SpotifyBackendType)
    : defaults.spotifyBackend;

  const spotifyBitrate = SPOTIFY_BITRATES.includes(Number(raw.spotifyBitrate) as SpotifyBitrate)
    ? (Number(raw.spotifyBitrate) as SpotifyBitrate)
    : defaults.spotifyBitrate;

  const mp3Bitrate = MP3_BITRATES.includes(Number(raw.mp3Bitrate) as Mp3Bitrate)
    ? (Number(raw.mp3Bitrate) as Mp3Bitrate)
    : defaults.mp3Bitrate;

  return {
    stationName: asNonEmptyString(raw.stationName, defaults.stationName),
    deviceName: asNonEmptyString(raw.deviceName, defaults.deviceName),
    deviceType,
    spotifyBackend,
    authMode,
    zeroconfEnabled: asBoolean(raw.zeroconfEnabled, defaults.zeroconfEnabled),
    zeroconfPersistCredentials: asBoolean(
      raw.zeroconfPersistCredentials,
      defaults.zeroconfPersistCredentials,
    ),
    interactiveCallbackPort: clampInt(
      raw.interactiveCallbackPort as number,
      0,
      65535,
      defaults.interactiveCallbackPort,
    ),
    spotifyTokenUsername: asString(raw.spotifyTokenUsername, defaults.spotifyTokenUsername),
    spotifyTokenAccessToken: asString(raw.spotifyTokenAccessToken, defaults.spotifyTokenAccessToken),
    soloistAudioDevice: asNonEmptyString(raw.soloistAudioDevice, defaults.soloistAudioDevice),
    soloistApiKey: asString(raw.soloistApiKey, defaults.soloistApiKey),
    spotifyBitrate,
    mp3Bitrate,
    normalisationEnabled: asBoolean(raw.normalisationEnabled, defaults.normalisationEnabled),
    initialVolume: clampInt(raw.initialVolume as number, 0, 100, defaults.initialVolume),
    crossfadeDurationMs: clampInt(
      raw.crossfadeDurationMs as number,
      0,
      12000,
      defaults.crossfadeDurationMs,
    ),
    preferFirewallFriendlyPorts: asBoolean(
      raw.preferFirewallFriendlyPorts,
      defaults.preferFirewallFriendlyPorts,
    ),
    masterGain: clamp(raw.masterGain as number, 0, 4, defaults.masterGain),
    muted: asBoolean(raw.muted, defaults.muted),
  };
}

export class SettingsStore {
  private readonly filePath: string;
  private settings: AppSettings;

  constructor(private readonly dataDir: string) {
    this.filePath = path.join(dataDir, 'settings.json');
    this.settings = { ...DEFAULT_SETTINGS };
  }

  load(): AppSettings {
    let parsed: unknown = {};
    try {
      if (fs.existsSync(this.filePath)) {
        const content = fs.readFileSync(this.filePath, 'utf8');
        parsed = JSON.parse(content);
      }
    } catch {
      parsed = {};
    }

    const merged =
      parsed && typeof parsed === 'object'
        ? { ...DEFAULT_SETTINGS, ...(parsed as Partial<AppSettings>) }
        : { ...DEFAULT_SETTINGS };

    this.settings = sanitizeSettings(merged);
    return { ...this.settings };
  }

  get(): AppSettings {
    return { ...this.settings };
  }

  update(patch: Partial<AppSettings>): AppSettings {
    const next = sanitizeSettings({ ...this.settings, ...patch });
    this.settings = next;
    this.persist();
    return { ...next };
  }

  toPublicSafeSettings(): Omit<AppSettings, 'spotifyTokenAccessToken' | 'soloistApiKey'> & {
    hasSpotifyAccessToken: boolean;
    hasSoloistApiKey: boolean;
  } {
    const { spotifyTokenAccessToken, soloistApiKey, ...rest } = this.settings;
    return {
      ...rest,
      hasSpotifyAccessToken: spotifyTokenAccessToken.length > 0,
      hasSoloistApiKey: soloistApiKey.length > 0,
    };
  }

  private persist(): void {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const tmpPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(this.settings, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }
}
