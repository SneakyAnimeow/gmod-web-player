export type SpotifyAuthMode = 'device_auth' | 'zeroconf' | 'interactive' | 'spotify_token';

export type SpotifyDeviceType =
  | 'speaker'
  | 'computer'
  | 'avr'
  | 'tv'
  | 'game_console'
  | 'cast_audio'
  | 'audio_dongle'
  | 'smartphone'
  | 'tablet';

export type SpotifyBitrate = 96 | 160 | 320;
export type Mp3Bitrate = 128 | 192 | 256 | 320;

export interface AppSettings {
  stationName: string;
  deviceName: string;
  deviceType: SpotifyDeviceType;
  authMode: SpotifyAuthMode;
  zeroconfEnabled: boolean;
  zeroconfPersistCredentials: boolean;
  interactiveCallbackPort: number;
  spotifyTokenUsername: string;
  spotifyTokenAccessToken: string;
  spotifyBitrate: SpotifyBitrate;
  mp3Bitrate: Mp3Bitrate;
  normalisationEnabled: boolean;
  initialVolume: number;
  crossfadeDurationMs: number;
  preferFirewallFriendlyPorts: boolean;
  masterGain: number;
  muted: boolean;
}

export interface EnvConfig {
  host: string;
  port: number;
  publicUrl: string;
  trustProxy: boolean;
  adminPassword: string;
  sessionSecret: string;
  dataDir: string;
  librespotConfigDir: string;
  fifoPath: string;
  ffmpegPath: string;
  librespotPath: string;
  librespotApiHost: string;
  librespotApiPort: number;
  librespotExternal: boolean;
}

export interface TrackInfo {
  uri: string;
  name: string;
  artistNames: string[];
  albumName: string;
  albumCoverUrl: string | null;
  positionMs: number;
  durationMs: number;
  updatedAt: number;
  format?: string;
  codec?: string;
  bitrate?: number | null;
}

export interface DeviceAuthInfo {
  url: string;
  code: string;
  expiresAt: string;
}

export interface InteractiveAuthInfo {
  url: string;
  callbackPort: number | null;
}

export type DaemonState =
  | 'stopped'
  | 'missing_binary'
  | 'starting'
  | 'waiting_auth'
  | 'ready'
  | 'error';

export interface PlaybackState {
  connected: boolean;
  active: boolean;
  stopped: boolean;
  paused: boolean;
  buffering: boolean;
  username: string;
  deviceId: string;
  deviceName: string;
  deviceType: string;
  contextUri: string | null;
  contextName: string | null;
  volume: number;
  volumeSteps: number;
  repeatContext: boolean;
  repeatTrack: boolean;
  shuffleContext: boolean;
  track: TrackInfo | null;
  lastError: string | null;
}

export interface AudioLevel {
  rmsDb: number;
  peak: number;
  hasSignal: boolean;
  source: 'spotify' | 'test_tone' | 'silence';
}

export interface ListenerSummary {
  id: string;
  remoteAddress: string;
  userAgent: string;
  connectedAt: number;
  bytesSent: number;
  icyMeta: boolean;
}

export interface LogEntry {
  id: number;
  timestamp: string;
  source: 'app' | 'librespot' | 'ffmpeg' | 'audio';
  level: 'info' | 'warn' | 'error';
  message: string;
}

export interface BinaryStatus {
  available: boolean;
  path: string;
  version: string | null;
  error: string | null;
}

export interface DiagnosticsState {
  ffmpeg: BinaryStatus;
  librespot: BinaryStatus;
  encoderRunning: boolean;
  encoderRestarts: number;
  fifoPath: string;
  fifoReady: boolean;
  uptimeSeconds: number;
  bytesEncoded: number;
  testToneEnabled: boolean;
}

export interface PublicStateSnapshot {
  stationName: string;
  deviceName: string;
  daemonState: DaemonState;
  playback: PlaybackState;
  audioLevel: AudioLevel;
  listenerCount: number;
  mp3Bitrate: Mp3Bitrate;
  testToneEnabled: boolean;
  muted: boolean;
  hasStoredCredentials: boolean;
  timestamp: number;
}

export interface AdminStateSnapshot extends PublicStateSnapshot {
  settings: Omit<AppSettings, 'spotifyTokenAccessToken'> & {
    hasSpotifyAccessToken: boolean;
  };
  deviceAuth: DeviceAuthInfo | null;
  interactiveAuth: InteractiveAuthInfo | null;
  daemonError: string | null;
  listeners: ListenerSummary[];
  diagnostics: DiagnosticsState;
  authEnabled: boolean;
}

export interface GmodUrls {
  origin: string;
  pls: string;
  m3u: string;
  mp3: string;
  webpage: string;
  tvWebpage: string;
}
