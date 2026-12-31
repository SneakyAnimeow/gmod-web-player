import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserIngestServer } from './audio/browserIngest.js';
import { Mp3Encoder } from './audio/encoder.js';
import { PcmPacer } from './audio/pcmPacer.js';
import { StreamHub } from './audio/streamHub.js';
import { AdminAuth } from './auth.js';
import { loadEnvConfig, SettingsStore } from './config.js';
import { buildAdminSnapshot, buildPublicSnapshot, createHttpServer } from './server/httpServer.js';
import type { AppServerDeps } from './server/httpServer.js';
import { buildGmodUrls, formatNowPlayingTitle } from './server/playlists.js';
import { SseHub } from './server/sseHub.js';
import { SpotifyController } from './spotify/spotifyController.js';
import type { AudioLevel, BinaryStatus, EnvConfig, LogEntry } from './types.js';

export interface RunningApp {
  server: http.Server;
  env: EnvConfig;
  stop: () => Promise<void>;
}

const MAX_LOG_ENTRIES = 200;

function resolvePublicDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '..', 'public'),
    path.resolve(here, '..', '..', 'public'),
  ];
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    } catch {
      // Try the next candidate.
    }
  }
  return candidates[0];
}

function normalizeLogLevel(level: unknown): LogEntry['level'] {
  if (level === 'error') return 'error';
  if (level === 'warn' || level === 'warning') return 'warn';
  return 'info';
}

function formatErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

export async function startApp(overrides?: Partial<EnvConfig>): Promise<RunningApp> {
  const baseEnv = loadEnvConfig();
  const definedOverrides: Partial<EnvConfig> = {};
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (value !== undefined) {
        (definedOverrides as Record<string, unknown>)[key] = value;
      }
    }
  }
  const env: EnvConfig = { ...baseEnv, ...definedOverrides };

  fs.mkdirSync(path.dirname(env.fifoPath), { recursive: true });
  fs.mkdirSync(env.dataDir, { recursive: true });
  fs.mkdirSync(env.librespotConfigDir, { recursive: true });
  fs.mkdirSync(env.soloistDataDir, { recursive: true });

  const settingsStore = new SettingsStore(env.dataDir);
  const settings = settingsStore.load();

  const startedAt = Date.now();
  const ffmpegStatus: BinaryStatus = await Mp3Encoder.checkBinary(env.ffmpegPath);

  const auth = new AdminAuth(env.adminPassword, env.sessionSecret);
  const pacer = new PcmPacer({
    fifoPath: env.fifoPath,
    enableFifo: true,
    masterGain: settings.masterGain,
    muted: settings.muted,
  });
  const encoder = new Mp3Encoder({
    ffmpegPath: env.ffmpegPath,
    bitrate: settings.mp3Bitrate,
  });
  const streamHub = new StreamHub({
    stationName: settings.stationName,
    mp3Bitrate: settings.mp3Bitrate,
  });
  const spotify = new SpotifyController(env, settings);
  const browserIngest = new BrowserIngestServer({ auth, pacer });
  const sseHub = new SseHub();

  const logs: LogEntry[] = [];
  let nextLogId = 1;

  const addLog: AppServerDeps['addLog'] = (source, level, message) => {
    const entry: LogEntry = {
      id: nextLogId++,
      timestamp: new Date().toISOString(),
      source,
      level,
      message: String(message ?? ''),
    };
    logs.push(entry);
    if (logs.length > MAX_LOG_ENTRIES) {
      logs.splice(0, logs.length - MAX_LOG_ENTRIES);
    }

    const line = `[${entry.timestamp}] [${entry.source}] [${entry.level}] ${entry.message}`;
    if (entry.level === 'error') {
      console.error(line);
    } else {
      console.log(line);
    }

    sseHub.broadcast('admin', 'log', entry);
  };

  const getLogs = (): LogEntry[] => logs.slice();

  let server: http.Server | null = null;
  let deps: AppServerDeps | null = null;

  function broadcastState(): void {
    const currentDeps = deps;
    if (!currentDeps) return;
    try {
      const configuredOrigin = (env.publicUrl || '').trim().replace(/\/+$/, '');
      const urls = configuredOrigin.length > 0 ? buildGmodUrls(configuredOrigin) : undefined;
      sseHub.broadcast('public', 'state', {
        state: buildPublicSnapshot(currentDeps),
        ...(urls ? { urls } : {}),
      });
      sseHub.broadcast('admin', 'state', {
        state: buildAdminSnapshot(currentDeps),
        ...(urls ? { urls } : {}),
        logs: getLogs(),
      });
    } catch (err) {
      console.error(`[app] Failed to broadcast state: ${formatErrorMessage(err)}`);
    }
  }

  const getFfmpegStatus = (): BinaryStatus => ({ ...ffmpegStatus });

  deps = {
    env,
    settingsStore,
    auth,
    pacer,
    encoder,
    streamHub,
    spotify,
    browserIngest,
    sseHub,
    publicDir: resolvePublicDir(),
    startedAt,
    getFfmpegStatus,
    getLogs,
    addLog,
    broadcastState,
  };

  const updateStreamTitle = (): void => {
    const currentSettings = settingsStore.get();
    const title = formatNowPlayingTitle(
      currentSettings.stationName,
      spotify.getPlaybackState(),
      browserIngest.getStatus(),
    );
    streamHub.setStreamTitle(title);
  };

  // Wire audio, playback, and logging events.
  pacer.on('pcm', (chunk: Buffer) => {
    encoder.writePcm(chunk);
  });
  pacer.on('level', (level: AudioLevel) => {
    sseHub.broadcast('all', 'level', level);
  });
  pacer.on('log', (level: unknown, message: unknown) => {
    addLog('audio', normalizeLogLevel(level), String(message ?? ''));
  });

  encoder.on('data', (chunk: Buffer) => {
    streamHub.pushAudio(chunk);
  });
  encoder.on('state', () => {
    broadcastState();
  });
  encoder.on('log', (level: unknown, message: unknown) => {
    addLog('ffmpeg', normalizeLogLevel(level), String(message ?? ''));
  });

  streamHub.on('listeners', () => {
    broadcastState();
  });

  spotify.on('state', () => {
    updateStreamTitle();
    broadcastState();
  });
  spotify.on('playbackEvent', (evt: unknown) => {
    if (evt === 'paused' || evt === 'stopped' || evt === 'seek' || evt === 'inactive') {
      pacer.flushFifo();
    }
  });
  spotify.on('log', (source: LogEntry['source'], level: unknown, message: unknown) => {
    addLog(source, normalizeLogLevel(level), String(message ?? ''));
  });

  browserIngest.on('state', () => {
    updateStreamTitle();
    broadcastState();
  });
  browserIngest.on('log', (level: unknown, message: unknown) => {
    addLog('ingest', normalizeLogLevel(level), String(message ?? ''));
  });

  updateStreamTitle();

  server = createHttpServer(deps);
  browserIngest.attach(server);

  if (ffmpegStatus.available) {
    addLog(
      'app',
      'info',
      `FFmpeg detected at ${ffmpegStatus.path}${ffmpegStatus.version ? ` (${ffmpegStatus.version})` : ''}`,
    );
    encoder.start();
  } else {
    addLog(
      'app',
      'warn',
      `FFmpeg is not available at ${env.ffmpegPath}: ${ffmpegStatus.error ?? 'binary not found'}. MP3 encoding is disabled.`,
    );
  }

  pacer.start();

  try {
    await spotify.start();
  } catch (err) {
    addLog('app', 'error', `Failed to start Spotify backend: ${formatErrorMessage(err)}`);
  }

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        server?.off('listening', onListening);
        reject(err);
      };
      const onListening = (): void => {
        server?.off('error', onError);
        resolve();
      };
      server!.once('error', onError);
      server!.once('listening', onListening);
      server!.listen(env.port, env.host);
    });
  } catch (err) {
    sseHub.close();
    streamHub.close();
    browserIngest.close();
    try {
      await spotify.stop();
    } catch {
      // Ignore cleanup errors during failed startup.
    }
    try {
      await encoder.stop();
    } catch {
      // Ignore cleanup errors during failed startup.
    }
    pacer.stop();
    try {
      server.close();
    } catch {
      // Ignore cleanup errors during failed startup.
    }
    throw err;
  }

  const address = server.address();
  const actualPort = address && typeof address === 'object' ? address.port : env.port;
  const displayHost = env.host === '0.0.0.0' || env.host === '::' ? 'localhost' : env.host;
  addLog('app', 'info', `HTTP server listening on http://${displayHost}:${actualPort}`);
  broadcastState();

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;

    const currentServer = server;
    const serverClosed = new Promise<void>((resolve) => {
      if (!currentServer || !currentServer.listening) {
        resolve();
        return;
      }
      currentServer.close(() => {
        resolve();
      });
    });

    sseHub.close();
    streamHub.close();
    browserIngest.close();
    if (currentServer && typeof currentServer.closeAllConnections === 'function') {
      currentServer.closeAllConnections();
    }
    await serverClosed;

    try {
      await spotify.stop();
    } catch {
      // Ignore shutdown errors.
    }
    try {
      await encoder.stop();
    } catch {
      // Ignore shutdown errors.
    }
    pacer.stop();
  };

  return { server, env, stop };
}

const isMainScript =
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1] || '');

if (isMainScript) {
  void (async () => {
    try {
      const app = await startApp();
      let shuttingDown = false;

      const shutdown = (signal: string): void => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`[app] Received ${signal}, shutting down...`);
        void app
          .stop()
          .catch((err: unknown) => {
            console.error(`[app] Error during shutdown: ${formatErrorMessage(err)}`);
          })
          .finally(() => {
            process.exit(0);
          });
      };

      process.on('SIGINT', () => shutdown('SIGINT'));
      process.on('SIGTERM', () => shutdown('SIGTERM'));
    } catch (err) {
      console.error(`[app] Failed to start: ${formatErrorMessage(err)}`);
      process.exit(1);
    }
  })();
}
