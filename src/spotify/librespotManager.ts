import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { stringify as stringifyYaml } from 'yaml';
import type {
  AppSettings,
  BinaryStatus,
  DaemonState,
  DeviceAuthInfo,
  EnvConfig,
  InteractiveAuthInfo,
  PlaybackState,
} from '../types.js';
import {
  createIdlePlaybackState,
  LibrespotClient,
  type LibrespotClientOptions,
} from './librespotClient.js';

export { createIdlePlaybackState } from './librespotClient.js';

const AUTH_POLL_INTERVAL_MS = 2500;
const RESTART_BASE_DELAY_MS = 2000;
const RESTART_MAX_DELAY_MS = 10000;
const KILL_GRACE_MS = 2000;
const CALLBACK_TIMEOUT_MS = 5000;
const DEFAULT_INTERACTIVE_CALLBACK_PORT = 36842;

const FORWARDED_PLAYBACK_EVENTS = new Set(['paused', 'stopped', 'seek', 'inactive']);

const DAEMON_SETTING_KEYS: ReadonlyArray<keyof AppSettings> = [
  'authMode',
  'deviceType',
  'spotifyBitrate',
  'normalisationEnabled',
  'crossfadeDurationMs',
  'zeroconfEnabled',
  'zeroconfPersistCredentials',
  'interactiveCallbackPort',
  'spotifyTokenUsername',
  'spotifyTokenAccessToken',
  'initialVolume',
  'preferFirewallFriendlyPorts',
];

const MISSING_BINARY_ERROR =
  'go-librespot binary not found. Run scripts/setup-librespot.sh or deploy with Docker.';

type LogLevel = 'info' | 'warn' | 'error';

function extractVersion(output: string, acceptLooseLine: boolean): string | null {
  const trimmed = output.trim();
  if (!trimmed) return null;

  const match = trimmed.match(/v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/);
  if (match) return match[0];

  if (!acceptLooseLine) return null;
  const firstLine = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return firstLine ? firstLine.slice(0, 200) : null;
}

function determineLogLevel(line: string): LogLevel {
  const lower = line.toLowerCase();
  if (
    lower.includes('level=fatal') ||
    lower.includes('level=panic') ||
    lower.includes('level=error') ||
    lower.includes('"level":"error"') ||
    /\b(fatal|panic)\b/.test(lower)
  ) {
    return 'error';
  }
  if (
    lower.includes('level=warn') ||
    lower.includes('level=warning') ||
    lower.includes('"level":"warn') ||
    /\bwarn(ing)?\b/.test(lower)
  ) {
    return 'warn';
  }
  if (/\berror\b/.test(lower)) return 'error';
  return 'info';
}

export class LibrespotManager extends EventEmitter {
  private readonly env: EnvConfig;
  private settings: AppSettings;
  private readonly client: LibrespotClient;

  private playback: PlaybackState;
  private daemonState: DaemonState = 'stopped';
  private deviceAuth: DeviceAuthInfo | null = null;
  private interactiveAuth: InteractiveAuthInfo | null = null;
  private lastError: string | null = null;
  private binaryStatus: BinaryStatus;

  private child: ChildProcess | null = null;
  private childGeneration = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private authTimer: NodeJS.Timeout | null = null;
  private pollingAuth = false;
  private shouldRun = false;
  private authenticated = false;
  private fatalError = false;
  private restartAttempt = 0;

  constructor(env: EnvConfig, initialSettings: AppSettings) {
    super();
    this.env = env;
    this.settings = { ...initialSettings };
    this.binaryStatus = {
      available: false,
      path: env.librespotPath,
      version: null,
      error: null,
    };
    this.playback = createIdlePlaybackState(
      initialSettings.deviceName,
      initialSettings.deviceType,
    );

    const clientOptions: LibrespotClientOptions = {
      host: env.librespotApiHost,
      port: env.librespotApiPort,
      deviceName: initialSettings.deviceName,
      deviceType: initialSettings.deviceType,
    };
    this.client = new LibrespotClient(clientOptions);

    this.client.on('status', (state: PlaybackState) => {
      if (!this.shouldRun) return;
      this.playback = state;
      if (state.active && this.daemonState !== 'ready' && !this.fatalError) {
        this.markReady();
      } else {
        this.emitState();
      }
    });

    this.client.on('event', (evt: { type: string; data?: unknown }) => {
      if (FORWARDED_PLAYBACK_EVENTS.has(evt.type)) {
        this.emit('playbackEvent', evt.type);
      }
    });

    this.client.on('log', (level: LogLevel, message: string) => {
      this.emit('log', level, message);
    });
  }

  static async checkBinary(binaryPath: string): Promise<BinaryStatus> {
    return new Promise<BinaryStatus>((resolve) => {
      execFile(
        binaryPath,
        ['--version'],
        { timeout: 5000, windowsHide: true },
        (error, stdout, stderr) => {
          const output = `${stdout ?? ''}\n${stderr ?? ''}`.trim();

          if (error) {
            const errno = error as NodeJS.ErrnoException & {
              killed?: boolean;
              signal?: NodeJS.Signals | null;
            };
            const code = errno.code;

            if (code === 'ENOENT') {
              resolve({
                available: false,
                path: binaryPath,
                version: null,
                error: `go-librespot binary not found at ${binaryPath}`,
              });
              return;
            }

            if (code === 'EACCES' || code === 'EPERM') {
              resolve({
                available: false,
                path: binaryPath,
                version: null,
                error: `go-librespot binary at ${binaryPath} is not executable`,
              });
              return;
            }

            if (typeof code === 'string') {
              resolve({
                available: false,
                path: binaryPath,
                version: null,
                error: `Failed to execute go-librespot binary at ${binaryPath}: ${error.message}`,
              });
              return;
            }

            if (errno.killed) {
              resolve({
                available: false,
                path: binaryPath,
                version: null,
                error: `Timed out while checking go-librespot version at ${binaryPath}`,
              });
              return;
            }

            // Numeric exit codes (for example go's flag parser exiting with 2)
            // still mean the binary exists and ran.
            resolve({
              available: true,
              path: binaryPath,
              version: extractVersion(output, false),
              error: null,
            });
            return;
          }

          resolve({
            available: true,
            path: binaryPath,
            version: extractVersion(output, true),
            error: null,
          });
        },
      );
    });
  }

  async start(): Promise<void> {
    if (this.shouldRun) return;

    this.shouldRun = true;
    this.lastError = null;
    this.deviceAuth = null;
    this.interactiveAuth = null;
    this.authenticated = false;
    this.fatalError = false;
    this.restartAttempt = 0;

    if (this.env.librespotExternal) {
      this.binaryStatus = {
        available: true,
        path: this.env.librespotPath,
        version: 'external',
        error: null,
      };
      this.daemonState = 'starting';
      this.emitState();
      this.startClientAndPoller();
      return;
    }

    this.daemonState = 'starting';
    this.emitState();

    const binary = await LibrespotManager.checkBinary(this.env.librespotPath);
    if (!this.shouldRun) return;

    this.binaryStatus = binary;
    if (!binary.available) {
      this.shouldRun = false;
      this.daemonState = 'missing_binary';
      this.lastError = MISSING_BINARY_ERROR;
      this.emitState();
      this.emit('log', 'error', MISSING_BINARY_ERROR);
      return;
    }

    this.launchDaemon();
  }

  async stop(): Promise<void> {
    await this.stopInternal(true);
  }

  async applySettings(settings: AppSettings): Promise<void> {
    const prev = this.settings;
    const next: AppSettings = { ...settings };
    const daemonChanged = DAEMON_SETTING_KEYS.some((key) => prev[key] !== next[key]);
    const deviceNameChanged = prev.deviceName !== next.deviceName;

    this.settings = next;
    this.client.setDeviceDefaults(next.deviceName, next.deviceType);

    if (daemonChanged) {
      if (this.env.librespotExternal) {
        this.stopAuthPolling();
        this.startAuthPolling();
        if (deviceNameChanged) {
          try {
            await this.client.setDeviceName(next.deviceName);
          } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            this.emit('log', 'warn', `Failed to update go-librespot device name: ${reason}`);
          }
        }
        this.emitState();
        return;
      }
      await this.restart();
      return;
    }

    if (!deviceNameChanged) {
      return;
    }

    try {
      this.writeConfigFile();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.emit('log', 'warn', `Failed to write updated go-librespot config: ${reason}`);
    }

    if (this.daemonState === 'ready') {
      try {
        await this.client.setDeviceName(next.deviceName);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        this.emit('log', 'warn', `Failed to update go-librespot device name: ${reason}`);
        if (!this.env.librespotExternal) {
          await this.restart();
          return;
        }
      }
    }

    this.emitState();
  }

  async restart(): Promise<void> {
    this.emit('log', 'info', 'Restarting go-librespot...');
    await this.stopInternal(false);
    await this.start();
  }

  async resetCredentials(): Promise<void> {
    this.emit('log', 'info', 'Resetting go-librespot credentials...');
    await this.stopInternal(false);

    const statePath = path.join(this.env.librespotConfigDir, 'state.json');
    try {
      fs.rmSync(statePath, { force: true });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.emit('log', 'warn', `Failed to remove ${statePath}: ${reason}`);
    }

    this.deviceAuth = null;
    this.interactiveAuth = null;
    this.authenticated = false;
    this.fatalError = false;
    this.lastError = null;
    this.emitState();

    await this.start();
  }

  async submitInteractiveCallback(callbackUrlOrCode: string): Promise<void> {
    const input = typeof callbackUrlOrCode === 'string' ? callbackUrlOrCode.trim() : '';
    if (!input) {
      throw new Error('Interactive login callback URL or authorization code is required.');
    }

    let code: string | null = null;
    let parsedPort: number | null = null;

    if (/^https?:\/\//i.test(input)) {
      let url: URL;
      try {
        url = new URL(input);
      } catch {
        throw new Error(`Invalid interactive login callback URL: "${input}"`);
      }
      code = url.searchParams.get('code');
      if (url.port) {
        const portNumber = Number(url.port);
        if (Number.isFinite(portNumber) && portNumber > 0) parsedPort = portNumber;
      }
      if (!code || !code.trim()) {
        throw new Error(
          `Interactive login callback URL is missing a "code" query parameter: "${input}"`,
        );
      }
      code = code.trim();
    } else if (input.includes('code=')) {
      const queryPart = input.includes('?') ? input.slice(input.indexOf('?') + 1) : input;
      const params = new URLSearchParams(queryPart);
      const fromParams = params.get('code');
      if (!fromParams || !fromParams.trim()) {
        throw new Error('Interactive login callback is missing a non-empty "code" value.');
      }
      code = fromParams.trim();
    } else {
      code = input;
    }

    if (!code) {
      throw new Error('Interactive login authorization code is empty.');
    }

    const port =
      parsedPort ??
      this.interactiveAuth?.callbackPort ??
      (this.settings.interactiveCallbackPort || DEFAULT_INTERACTIVE_CALLBACK_PORT);

    const callbackUrl = `http://127.0.0.1:${port}/login?code=${encodeURIComponent(code)}`;

    let res: Response;
    try {
      res = await fetch(callbackUrl, {
        method: 'GET',
        signal: AbortSignal.timeout(CALLBACK_TIMEOUT_MS),
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Failed to deliver interactive login callback to go-librespot on port ${port}: ${reason}`,
      );
    }

    if (!res.ok) {
      let text = '';
      try {
        text = (await res.text()).trim();
      } catch {
        // Ignore.
      }
      throw new Error(
        `go-librespot interactive login callback failed with HTTP ${res.status}${text ? `: ${text}` : ''}`,
      );
    }

    try {
      await res.arrayBuffer();
    } catch {
      // Ignore.
    }

    this.emit('log', 'info', `Delivered interactive login callback to go-librespot on port ${port}.`);
  }

  getDaemonState(): DaemonState {
    return this.daemonState;
  }

  getPlaybackState(): PlaybackState {
    return this.playback;
  }

  getDeviceAuth(): DeviceAuthInfo | null {
    return this.deviceAuth;
  }

  getInteractiveAuth(): InteractiveAuthInfo | null {
    return this.interactiveAuth;
  }

  getLastError(): string | null {
    return this.lastError;
  }

  getBinaryStatus(): BinaryStatus {
    return this.binaryStatus;
  }

  hasStoredCredentials(): boolean {
    const statePath = path.join(this.env.librespotConfigDir, 'state.json');
    try {
      const raw = fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, '');
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return false;
      const credentials = (parsed as { credentials?: unknown }).credentials;
      if (!credentials || typeof credentials !== 'object') return false;
      const data = (credentials as { data?: unknown }).data;
      if (data === null || data === undefined) return false;
      if (typeof data === 'string') return data.trim().length > 0;
      if (Array.isArray(data)) return data.length > 0;
      if (typeof data === 'object') return Object.keys(data as Record<string, unknown>).length > 0;
      return Boolean(data);
    } catch {
      return false;
    }
  }

  getClient(): LibrespotClient {
    return this.client;
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private emitState(): void {
    this.emit('state');
  }

  private buildConfig(): Record<string, unknown> {
    const settings = this.settings;
    let credentials: Record<string, unknown>;

    switch (settings.authMode) {
      case 'device_auth':
        credentials = { type: 'device_auth' };
        break;
      case 'zeroconf':
        credentials = {
          type: 'zeroconf',
          zeroconf: {
            persist_credentials: settings.zeroconfPersistCredentials,
          },
        };
        break;
      case 'interactive':
        credentials = {
          type: 'interactive',
          interactive: {
            callback_port: settings.interactiveCallbackPort || DEFAULT_INTERACTIVE_CALLBACK_PORT,
          },
        };
        break;
      case 'spotify_token':
        credentials = {
          type: 'spotify_token',
          spotify_token: {
            username: settings.spotifyTokenUsername,
            access_token: settings.spotifyTokenAccessToken,
          },
        };
        break;
      default:
        credentials = { type: 'device_auth' };
        break;
    }

    return {
      log_level: 'info',
      device_name: settings.deviceName,
      device_type: settings.deviceType,
      audio_backend: 'pipe',
      audio_output_pipe: this.env.fifoPath,
      audio_output_pipe_format: 's16le',
      audio_output_pipe_wait_for_reader: false,
      bitrate: settings.spotifyBitrate,
      volume_steps: 100,
      initial_volume: settings.initialVolume,
      normalisation_disabled: !settings.normalisationEnabled,
      crossfade_duration: settings.crossfadeDurationMs,
      prefer_firewall_friendly_ports: settings.preferFirewallFriendlyPorts,
      zeroconf_enabled:
        settings.authMode === 'zeroconf' ? true : settings.zeroconfEnabled,
      credentials,
      server: {
        enabled: true,
        address: this.env.librespotApiHost,
        port: this.env.librespotApiPort,
        image_size: 'large',
      },
      metadata: {
        enabled: true,
      },
    };
  }

  private writeConfigFile(): void {
    fs.mkdirSync(this.env.librespotConfigDir, { recursive: true });
    const configPath = path.join(this.env.librespotConfigDir, 'config.yml');
    fs.writeFileSync(configPath, stringifyYaml(this.buildConfig()), 'utf8');
  }

  private startClientAndPoller(): void {
    this.client.start();
    this.startAuthPolling();
  }

  private launchDaemon(): void {
    if (!this.shouldRun) return;

    try {
      this.writeConfigFile();
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.fatalError = true;
      this.lastError = `Failed to write go-librespot config: ${reason}`;
      this.daemonState = 'error';
      this.emit('log', 'error', this.lastError);
      this.emitState();
      return;
    }

    let child: ChildProcess;
    try {
      child = spawn(this.env.librespotPath, ['--config_dir', this.env.librespotConfigDir], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.lastError = `Failed to start go-librespot: ${reason}`;
      this.daemonState = 'error';
      this.emit('log', 'error', this.lastError);
      this.emitState();
      this.scheduleRestart();
      return;
    }

    const generation = ++this.childGeneration;
    this.child = child;
    this.daemonState = 'starting';
    this.lastError = null;
    this.emitState();

    if (child.stdout) {
      const stdoutLines = createInterface({ input: child.stdout, crlfDelay: Infinity });
      stdoutLines.on('line', (line) => this.handleDaemonLine(line, generation));
    }
    if (child.stderr) {
      const stderrLines = createInterface({ input: child.stderr, crlfDelay: Infinity });
      stderrLines.on('line', (line) => this.handleDaemonLine(line, generation));
    }

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (this.child !== child || generation !== this.childGeneration) return;
      const missing = err.code === 'ENOENT';
      this.lastError = missing
        ? `go-librespot binary not found at ${this.env.librespotPath}.`
        : `Failed to start go-librespot: ${err.message}`;
      if (missing) {
        this.binaryStatus = {
          available: false,
          path: this.env.librespotPath,
          version: null,
          error: err.message,
        };
        this.daemonState = 'missing_binary';
        this.fatalError = true;
      } else {
        this.daemonState = 'error';
      }
      this.emit('log', 'error', this.lastError);
      this.emitState();
      if (!missing) this.scheduleRestart();
    });

    child.on('exit', (code, signal) => {
      if (this.child !== child || generation !== this.childGeneration) return;
      this.child = null;
      child.stdout?.destroy();
      child.stderr?.destroy();
      this.stopAuthPolling();
      if (!this.shouldRun) return;

      if (this.fatalError) {
        if (this.daemonState !== 'error') {
          this.daemonState = 'error';
          this.emitState();
        }
        return;
      }

      this.deviceAuth = null;
      this.interactiveAuth = null;
      const reason =
        code !== null && code !== undefined
          ? `code ${code}`
          : signal
            ? `signal ${signal}`
            : 'unknown reason';
      this.lastError = `go-librespot exited unexpectedly (${reason}).`;
      this.daemonState = 'error';
      this.emit('log', 'warn', this.lastError);
      this.emitState();
      this.scheduleRestart();
    });

    this.startClientAndPoller();
  }

  private handleDaemonLine(line: string, generation: number): void {
    if (generation !== this.childGeneration) return;
    const trimmed = line.trim();
    if (!trimmed) return;

    const level = determineLogLevel(trimmed);
    this.emit('log', level, trimmed);

    if (/unknown credentials[:\s]+["']?device_auth/i.test(trimmed)) {
      this.fatalError = true;
      this.stopAuthPolling();
      this.deviceAuth = null;
      this.lastError =
        'The installed go-librespot binary predates "device_auth" support and rejected the device_auth credentials config. Upgrade go-librespot via scripts/setup-librespot.sh, or switch the auth mode to "zeroconf" or "interactive".';
      this.daemonState = 'error';
      this.emitState();
      return;
    }

    if (this.fatalError) return;

    const urlMatch = trimmed.match(/https:\/\/accounts\.spotify\.com\/authorize[^\s"']+/);
    if (urlMatch) {
      const url = urlMatch[0].replace(/[)\],.;]+$/g, '');
      let decoded = url;
      try {
        decoded = decodeURIComponent(url);
      } catch {
        // Keep the original URL if it cannot be decoded.
      }
      const portMatch = decoded.match(/(?:127\.0\.0\.1|localhost):(\d+)/);
      const callbackPort = portMatch ? Number(portMatch[1]) : null;
      const changed =
        !this.interactiveAuth ||
        this.interactiveAuth.url !== url ||
        this.interactiveAuth.callbackPort !== callbackPort;
      if (changed) {
        this.interactiveAuth = { url, callbackPort };
      }
      if (this.daemonState !== 'ready' && this.daemonState !== 'waiting_auth') {
        this.daemonState = 'waiting_auth';
        this.emitState();
      } else if (changed) {
        this.emitState();
      }
      return;
    }

    const readyPattern = /\b(authenticated|connected)\b/i;
    const negativePattern = /\b(disconnected|unauthenticated)\b|\bnot\s+(?:connected|authenticated)\b/i;
    if (readyPattern.test(trimmed) && !negativePattern.test(trimmed)) {
      this.markReady();
    }
  }

  private markReady(): void {
    if (!this.shouldRun) return;
    const changed =
      this.daemonState !== 'ready' ||
      this.deviceAuth !== null ||
      this.interactiveAuth !== null ||
      this.lastError !== null;
    this.authenticated = true;
    this.restartAttempt = 0;
    this.deviceAuth = null;
    this.interactiveAuth = null;
    this.lastError = null;
    this.daemonState = 'ready';
    this.stopAuthPolling();
    if (changed) this.emitState();
  }

  private startAuthPolling(): void {
    if (this.authTimer) return;
    if (!this.shouldRun || this.fatalError) return;
    if (this.settings.authMode !== 'device_auth' || this.authenticated) return;

    this.authTimer = setInterval(() => {
      void this.pollAuthCode();
    }, AUTH_POLL_INTERVAL_MS);
    void this.pollAuthCode();
  }

  private stopAuthPolling(): void {
    if (this.authTimer) {
      clearInterval(this.authTimer);
      this.authTimer = null;
    }
  }

  private async pollAuthCode(): Promise<void> {
    if (this.pollingAuth) return;
    if (!this.shouldRun || this.fatalError) {
      this.stopAuthPolling();
      return;
    }
    if (this.settings.authMode !== 'device_auth' || this.authenticated) {
      this.stopAuthPolling();
      return;
    }

    this.pollingAuth = true;
    try {
      const info = await this.client.getAuthCode();
      if (!this.shouldRun || this.fatalError) return;

      if (info) {
        const changedAuth =
          !this.deviceAuth ||
          this.deviceAuth.code !== info.code ||
          this.deviceAuth.url !== info.url ||
          this.deviceAuth.expiresAt !== info.expiresAt;
        let changedState = false;

        if (changedAuth) this.deviceAuth = info;
        if (
          !this.authenticated &&
          this.daemonState !== 'ready' &&
          this.daemonState !== 'waiting_auth'
        ) {
          this.daemonState = 'waiting_auth';
          changedState = true;
        }

        if (changedAuth || changedState) this.emitState();
      } else if (this.deviceAuth) {
        const expiresAt = Date.parse(this.deviceAuth.expiresAt);
        if (Number.isFinite(expiresAt) && expiresAt <= Date.now()) {
          this.deviceAuth = null;
          if (this.daemonState === 'waiting_auth' && !this.authenticated) {
            this.daemonState = 'starting';
          }
          this.emitState();
        }
      }
    } catch {
      // Transient errors while the daemon is starting are expected.
    } finally {
      this.pollingAuth = false;
    }
  }

  private scheduleRestart(): void {
    if (!this.shouldRun || this.fatalError || this.env.librespotExternal) return;
    if (this.restartTimer) return;

    const delay = Math.min(
      RESTART_MAX_DELAY_MS,
      RESTART_BASE_DELAY_MS * 2 ** this.restartAttempt,
    );
    this.restartAttempt += 1;
    this.emit('log', 'warn', `Restarting go-librespot in ${delay}ms...`);

    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (!this.shouldRun || this.fatalError) return;
      this.launchDaemon();
    }, delay);
  }

  private async stopInternal(emitStopped: boolean): Promise<void> {
    this.shouldRun = false;
    this.stopAuthPolling();

    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }

    this.client.stop();
    this.childGeneration += 1;
    const child = this.child;
    this.child = null;
    if (child) {
      await this.terminateChild(child);
      child.stdout?.destroy();
      child.stderr?.destroy();
    }

    this.playback = createIdlePlaybackState(this.settings.deviceName, this.settings.deviceType);
    this.deviceAuth = null;
    this.interactiveAuth = null;
    this.authenticated = false;
    this.fatalError = false;

    if (emitStopped) {
      this.daemonState = 'stopped';
      this.lastError = null;
      this.emitState();
    }
  }

  private async terminateChild(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;

    await new Promise<void>((resolve) => {
      let settled = false;
      let killTimer: NodeJS.Timeout | undefined;

      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (killTimer) clearTimeout(killTimer);
        resolve();
      };

      child.once('exit', finish);
      child.once('error', finish);

      try {
        child.kill('SIGTERM');
      } catch {
        finish();
        return;
      }

      killTimer = setTimeout(() => {
        if (settled) return;
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore.
        }
        setTimeout(finish, 250);
      }, KILL_GRACE_MS);
    });
  }
}
