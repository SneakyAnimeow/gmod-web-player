export type SpotifyBackendType = 'librespot' | 'soloist';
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
  spotifyBackend: SpotifyBackendType;
  authMode: SpotifyAuthMode;
  zeroconfEnabled: boolean;
  zeroconfPersistCredentials: boolean;
  interactiveCallbackPort: number;
  spotifyTokenUsername: string;
  spotifyTokenAccessToken: string;
  soloistAudioDevice: string;
  soloistApiKey: string;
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
  soloistDataDir: string;
  fifoPath: string;
  ffmpegPath: string;
  librespotPath: string;
  librespotApiHost: string;
  librespotApiPort: number;
  librespotExternal: boolean;
  soloistPath: string;
  soloistWsHost: string;
  soloistWsPort: number;
  soloistExternal: boolean;
  soloistAudioCapture: 'auto' | 'parec' | 'disabled';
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
  source: 'spotify' | 'browser' | 'test_tone' | 'silence';
}

export interface BrowserIngestStatus {
  active: boolean;
  connectedAt: number | null;
  bytesReceived: number;
  label: string;
  title: string;
  artist: string;
  album: string;
  coverUrl: string | null;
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
  source: 'app' | 'librespot' | 'soloist' | 'ingest' | 'ffmpeg' | 'audio';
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
  soloist: BinaryStatus;
  activeBackend: SpotifyBackendType;
  encoderRunning: boolean;
  encoderRestarts: number;
  fifoPath: string;
  fifoReady: boolean;
  uptimeSeconds: number;
  bytesEncoded: number;
  testToneEnabled: boolean;
  browserIngestActive: boolean;
}

export interface PublicStateSnapshot {
  stationName: string;
  deviceName: string;
  spotifyBackend: SpotifyBackendType;
  daemonState: DaemonState;
  playback: PlaybackState;
  audioLevel: AudioLevel;
  browserIngest: BrowserIngestStatus;
  listenerCount: number;
  mp3Bitrate: Mp3Bitrate;
  testToneEnabled: boolean;
  muted: boolean;
  hasStoredCredentials: boolean;
  timestamp: number;
}

export interface AdminStateSnapshot extends PublicStateSnapshot {
  settings: Omit<AppSettings, 'spotifyTokenAccessToken' | 'soloistApiKey'> & {
    hasSpotifyAccessToken: boolean;
    hasSoloistApiKey: boolean;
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
