import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type {
  AppSettings,
  BinaryStatus,
  DaemonState,
  EnvConfig,
  PlaybackState,
} from '../types.js';
import { createIdlePlaybackState } from './librespotClient.js';
import { SoloistClient, type SoloistClientOptions } from './soloistClient.js';

export { createIdlePlaybackState } from './librespotClient.js';

const RESTART_BASE_DELAY_MS = 2000;
const RESTART_MAX_DELAY_MS = 10000;
const KILL_GRACE_MS = 2000;
const API_KEY_TIMEOUT_MS = 15000;

const MISSING_BINARY_ERROR =
  'Spotify Soloist binary not found. Download from Spotify for Developers and place at bin/soloist (or set SOLOIST_PATH).';

const SOLOIST_SETTING_KEYS: ReadonlyArray<keyof AppSettings> = [
  'deviceName',
  'soloistAudioDevice',
  'soloistApiKey',
];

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

function isFatalSoloistLine(line: string): string | null {
  const lower = line.toLowerCase();

  if (
    /(api[-_ ]?key).*(invalid|missing|required|expired|rejected|not set|unauthorized)/.test(lower) ||
    /(invalid|missing|required|expired|rejected|unauthorized).*(api[-_ ]?key)/.test(lower)
  ) {
    return `Spotify Soloist rejected the API key: ${line}`;
  }

  if (
    /(binary|build|version).*(expired|expir)/.test(lower) ||
    /(expired|expir).*(binary|build|version)/.test(lower) ||
    /90[- ]?day/.test(lower) && /(expir|lifetime|old)/.test(lower)
  ) {
    return `Spotify Soloist binary has expired (binaries have a 90-day build lifetime; download a fresh build from Spotify for Developers): ${line}`;
  }

  return null;
}

export class SoloistManager extends EventEmitter {
  private readonly env: EnvConfig;
  private settings: AppSettings;
  private readonly client: SoloistClient;

  private playback: PlaybackState;
  private daemonState: DaemonState = 'stopped';
  private lastError: string | null = null;
  private binaryStatus: BinaryStatus;

  private child: ChildProcess | null = null;
  private childGeneration = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private shouldRun = false;
  private fatalError = false;
  private restartAttempt = 0;
  private authenticated = false;

  private parecChild: ChildProcess | null = null;
  private parecStream: fs.WriteStream | null = null;
  private parecGeneration = 0;

  constructor(env: EnvConfig, initialSettings: AppSettings) {
    super();
    this.env = env;
    this.settings = { ...initialSettings };
    this.binaryStatus = {
      available: false,
      path: env.soloistPath,
      version: null,
      error: null,
    };
    this.playback = createIdlePlaybackState(initialSettings.deviceName);

    const clientOptions: SoloistClientOptions = {
      host: env.soloistWsHost,
      port: env.soloistWsPort,
      deviceName: initialSettings.deviceName,
    };
    this.client = new SoloistClient(clientOptions);

    this.client.on('connected', () => {
      if (!this.shouldRun) return;
      this.markReady();
    });

    this.client.on('disconnected', () => {
      if (!this.shouldRun) return;
      this.emitState();
    });

    this.client.on('auth', (info: { authenticated: boolean; username: string }) => {
      if (!this.shouldRun) return;
      this.authenticated = Boolean(info.authenticated);
      if (info.authenticated) {
        this.markReady();
      } else if (
        this.daemonState !== 'ready' &&
        this.daemonState !== 'waiting_auth' &&
        !this.fatalError
      ) {
        this.daemonState = 'waiting_auth';
        this.emitState();
      }
    });

    this.client.on('status', (state: PlaybackState) => {
      if (!this.shouldRun) return;
      this.playback = state;
      if (state.active && this.daemonState !== 'ready' && !this.fatalError) {
        this.markReady();
      } else {
        this.emitState();
      }
    });

    this.client.on('playbackEvent', (eventType: string) => {
      if (!this.shouldRun) return;
      this.emit('playbackEvent', eventType);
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
                error: `Spotify Soloist binary not found at ${binaryPath}`,
              });
              return;
            }

            if (code === 'EACCES' || code === 'EPERM') {
              resolve({
                available: false,
                path: binaryPath,
                version: null,
                error: `Spotify Soloist binary at ${binaryPath} is not executable`,
              });
              return;
            }

            if (typeof code === 'string') {
              resolve({
                available: false,
                path: binaryPath,
                version: null,
                error: `Failed to execute Spotify Soloist binary at ${binaryPath}: ${error.message}`,
              });
              return;
            }

            if (errno.killed) {
              resolve({
                available: false,
                path: binaryPath,
                version: null,
                error: `Timed out while checking Spotify Soloist version at ${binaryPath}`,
              });
              return;
            }

            // Numeric exit codes still mean the binary exists and ran.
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

  async configureApiKey(apiKey: string): Promise<void> {
    const key = typeof apiKey === 'string' ? apiKey.trim() : '';
    if (!key) {
      throw new Error('Spotify Soloist API key is empty.');
    }

    const binaryPath = this.env.soloistPath;
    fs.mkdirSync(this.env.soloistDataDir, { recursive: true });

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let stdout = '';
      let stderr = '';

      let child: ChildProcess;
      try {
        child = spawn(binaryPath, ['setup-api-key', '--data-dir', this.env.soloistDataDir], {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        reject(new Error(`Failed to start "soloist setup-api-key": ${reason}`));
        return;
      }

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore.
        }
        reject(
          new Error(
            `Timed out after ${API_KEY_TIMEOUT_MS}ms while storing the Spotify Soloist API key.`,
          ),
        );
      }, API_KEY_TIMEOUT_MS);

      const finish = (err: Error | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };

      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });

      child.on('error', (err: NodeJS.ErrnoException) => {
        const missing = err.code === 'ENOENT';
        finish(
          new Error(
            missing
              ? `Spotify Soloist binary not found at ${binaryPath}. Download from Spotify for Developers and place at bin/soloist (or set SOLOIST_PATH).`
              : `Failed to run "soloist setup-api-key": ${err.message}`,
          ),
        );
      });

      child.on('close', (code, signal) => {
        if (code === 0) {
          finish(null);
          return;
        }
        const output = `${stderr}\n${stdout}`.trim();
        const reason =
          code !== null && code !== undefined
            ? `exit code ${code}`
            : signal
              ? `signal ${signal}`
              : 'unknown reason';
        finish(
          new Error(
            `Spotify Soloist API key setup failed (${reason})${output ? `: ${output}` : ''}`,
          ),
        );
      });

      try {
        child.stdin?.end(`${key}\n`);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        finish(new Error(`Failed to pass API key to "soloist setup-api-key": ${reason}`));
      }
    });
  }

  async start(): Promise<void> {
    if (this.shouldRun) return;

    this.shouldRun = true;
    this.lastError = null;
    this.fatalError = false;
    this.restartAttempt = 0;
    this.authenticated = false;

    if (this.env.soloistExternal) {
      this.binaryStatus = {
        available: true,
        path: this.env.soloistPath,
        version: 'external',
        error: null,
      };
      this.daemonState = 'starting';
      this.emitState();
      this.client.start();
      this.startAudioBridge();
      return;
    }

    this.daemonState = 'starting';
    this.emitState();

    const binary = await SoloistManager.checkBinary(this.env.soloistPath);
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

    const apiKey = this.settings.soloistApiKey.trim();
    if (apiKey) {
      try {
        await this.configureApiKey(apiKey);
      } catch (err) {
        if (!this.shouldRun) return;
        const reason = err instanceof Error ? err.message : String(err);
        this.fatalError = true;
        this.shouldRun = false;
        this.daemonState = 'error';
        this.lastError = reason;
        this.emit('log', 'error', reason);
        this.emitState();
        return;
      }
    }
    if (!this.shouldRun) return;

    this.launchDaemon();
  }

  async stop(): Promise<void> {
    await this.stopInternal(true);
  }

  async applySettings(settings: AppSettings): Promise<void> {
    const prev = this.settings;
    const next: AppSettings = { ...settings };
    const relevantChanged = SOLOIST_SETTING_KEYS.some((key) => prev[key] !== next[key]);

    this.settings = next;
    this.client.setDeviceName(next.deviceName);

    if (relevantChanged && (this.shouldRun || this.child !== null)) {
      await this.restart();
      return;
    }

    this.emitState();
  }

  async restart(): Promise<void> {
    this.emit('log', 'info', 'Restarting Spotify Soloist...');
    await this.stopInternal(false);
    await this.start();
  }

  async resetCredentials(): Promise<void> {
    this.emit('log', 'info', 'Resetting Spotify Soloist session data...');
    await this.stopInternal(false);

    try {
      if (fs.existsSync(this.env.soloistDataDir)) {
        for (const entry of fs.readdirSync(this.env.soloistDataDir)) {
          const target = path.join(this.env.soloistDataDir, entry);
          fs.rmSync(target, { recursive: true, force: true });
        }
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.emit('log', 'warn', `Failed to clear Spotify Soloist data directory: ${reason}`);
    }

    this.authenticated = false;
    this.fatalError = false;
    this.lastError = null;
    this.playback = createIdlePlaybackState(this.settings.deviceName);
    this.emitState();

    await this.start();
  }

  getDaemonState(): DaemonState {
    return this.daemonState;
  }

  getPlaybackState(): PlaybackState {
    return this.playback;
  }

  getLastError(): string | null {
    return this.lastError;
  }

  getBinaryStatus(): BinaryStatus {
    return this.binaryStatus;
  }

  hasStoredCredentials(): boolean {
    const root = this.env.soloistDataDir;
    const visit = (dir: string): boolean => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return false;
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (visit(full)) return true;
          continue;
        }
        if (!entry.isFile()) continue;
        const lower = entry.name.toLowerCase();
        if (lower.includes('api_key') || lower.includes('api-key') || lower.includes('apikey')) {
          continue;
        }
        try {
          if (fs.statSync(full).size > 0) return true;
        } catch {
          // Ignore unreadable entries.
        }
      }
      return false;
    };
    return visit(root);
  }

  getClient(): SoloistClient {
    return this.client;
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private emitState(): void {
    this.emit('state');
  }

  private markReady(): void {
    if (!this.shouldRun) return;
    const changed =
      this.daemonState !== 'ready' || this.lastError !== null;
    this.authenticated = true;
    this.restartAttempt = 0;
    this.lastError = null;
    this.daemonState = 'ready';
    if (changed) this.emitState();
  }

  private buildArgs(): string[] {
    const args = [
      '--data-dir',
      this.env.soloistDataDir,
      '--device-name',
      this.settings.deviceName,
      '--ws',
      `${this.env.soloistWsHost}:${this.env.soloistWsPort}`,
    ];
    const audioDevice = this.settings.soloistAudioDevice.trim();
    if (audioDevice) {
      args.push('--audio-device', audioDevice);
    }
    return args;
  }

  private launchDaemon(): void {
    if (!this.shouldRun) return;

    try {
      fs.mkdirSync(this.env.soloistDataDir, { recursive: true });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.fatalError = true;
      this.lastError = `Failed to create Spotify Soloist data directory: ${reason}`;
      this.daemonState = 'error';
      this.emit('log', 'error', this.lastError);
      this.emitState();
      return;
    }

    let child: ChildProcess;
    try {
      child = spawn(this.env.soloistPath, this.buildArgs(), {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          PULSE_SINK: this.settings.soloistAudioDevice || 'gmod_radio_sink',
        },
        windowsHide: true,
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.lastError = `Failed to start Spotify Soloist: ${reason}`;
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
        ? `Spotify Soloist binary not found at ${this.env.soloistPath}.`
        : `Failed to start Spotify Soloist: ${err.message}`;
      if (missing) {
        this.binaryStatus = {
          available: false,
          path: this.env.soloistPath,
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
      if (!this.shouldRun) return;

      if (this.fatalError) {
        if (this.daemonState !== 'error') {
          this.daemonState = 'error';
          this.emitState();
        }
        return;
      }

      const reason =
        code !== null && code !== undefined
          ? `code ${code}`
          : signal
            ? `signal ${signal}`
            : 'unknown reason';
      this.lastError = `Spotify Soloist exited unexpectedly (${reason}).`;
      this.daemonState = 'error';
      this.emit('log', 'warn', this.lastError);
      this.emitState();
      this.scheduleRestart();
    });

    this.client.start();
    this.startAudioBridge();
  }

  private handleDaemonLine(line: string, generation: number): void {
    if (generation !== this.childGeneration) return;
    const trimmed = line.trim();
    if (!trimmed) return;

    const level = determineLogLevel(trimmed);
    this.emit('log', level, trimmed);

    if (this.fatalError) return;

    const fatal = isFatalSoloistLine(trimmed);
    if (fatal) {
      this.fatalError = true;
      this.lastError = fatal;
      this.daemonState = 'error';
      this.emit('log', 'error', fatal);
      this.emitState();
      const child = this.child;
      if (child) {
        try {
          child.kill('SIGTERM');
        } catch {
          // Ignore.
        }
      }
    }
  }

  private startAudioBridge(): void {
    const mode = this.env.soloistAudioCapture;
    if (mode === 'disabled') return;
    if (process.platform !== 'linux') return;
    if (this.env.soloistExternal && mode !== 'parec') return;

    this.stopAudioBridgeNow();

    const generation = ++this.parecGeneration;
    const sink = this.settings.soloistAudioDevice || 'gmod_radio_sink';
    const device = `${sink}.monitor`;

    let child: ChildProcess;
    try {
      child = spawn(
        'parec',
        ['--format=s16le', '--rate=44100', '--channels=2', `--device=${device}`],
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.emit(
        'log',
        'warn',
        `Failed to start parec audio capture from ${device}: ${reason}`,
      );
      return;
    }

    this.parecChild = child;

    let warnedMissing = false;
    child.on('error', (err: NodeJS.ErrnoException) => {
      if (generation !== this.parecGeneration) return;
      if (err.code === 'ENOENT') {
        if (!warnedMissing) {
          warnedMissing = true;
          this.emit(
            'log',
            'warn',
            'parec was not found on PATH; Soloist audio capture is disabled. Install PulseAudio utilities (pulseaudio-utils) to enable the FIFO bridge.',
          );
        }
      } else {
        this.emit('log', 'warn', `parec audio capture error: ${err.message}`);
      }
      this.cleanupParec(generation);
    });

    if (child.stderr) {
      const stderrLines = createInterface({ input: child.stderr, crlfDelay: Infinity });
      stderrLines.on('line', (line) => {
        if (generation !== this.parecGeneration) return;
        const trimmed = line.trim();
        if (trimmed) this.emit('log', 'warn', `parec: ${trimmed}`);
      });
    }

    child.on('exit', (code, signal) => {
      if (generation !== this.parecGeneration) return;
      const parent = this.parecChild;
      this.cleanupParec(generation, parent);
      if (this.shouldRun && !this.fatalError) {
        const reason =
          code !== null && code !== undefined
            ? `code ${code}`
            : signal
              ? `signal ${signal}`
              : 'unknown reason';
        this.emit('log', 'warn', `parec audio capture exited (${reason}).`);
      }
    });

    if (!child.stdout) return;

    let stream: fs.WriteStream;
    try {
      stream = fs.createWriteStream(this.env.fifoPath, { flags: 'w' });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.emit('log', 'warn', `Failed to open audio FIFO ${this.env.fifoPath}: ${reason}`);
      this.cleanupParec(generation);
      return;
    }

    this.parecStream = stream;

    stream.on('error', (err) => {
      if (generation !== this.parecGeneration) return;
      this.emit('log', 'warn', `Audio FIFO write error (${this.env.fifoPath}): ${err.message}`);
      this.cleanupParec(generation);
    });

    child.stdout.on('error', () => {
      // Ignore pipe read errors during shutdown.
    });

    child.stdout.pipe(stream);
  }

  private cleanupParec(generation: number, childOverride?: ChildProcess | null): void {
    const child = childOverride !== undefined ? childOverride : this.parecChild;
    const stream = this.parecStream;
    if (generation === this.parecGeneration) {
      this.parecChild = null;
      this.parecStream = null;
    }
    if (stream) {
      try {
        stream.destroy();
      } catch {
        // Ignore.
      }
    }
    if (child) {
      try {
        child.stdout?.destroy();
      } catch {
        // Ignore.
      }
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore.
      }
    }
  }

  private stopAudioBridgeNow(): void {
    this.parecGeneration += 1;
    const child = this.parecChild;
    const stream = this.parecStream;
    this.parecChild = null;
    this.parecStream = null;
    if (stream) {
      try {
        stream.destroy();
      } catch {
        // Ignore.
      }
    }
    if (child) {
      try {
        child.stdout?.destroy();
      } catch {
        // Ignore.
      }
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGTERM');
        } catch {
          // Ignore.
        }
      }
    }
  }

  private async stopAudioBridge(): Promise<void> {
    const child = this.parecChild;
    const stream = this.parecStream;
    this.parecGeneration += 1;
    this.parecChild = null;
    this.parecStream = null;
    if (stream) {
      try {
        stream.destroy();
      } catch {
        // Ignore.
      }
    }
    if (child) {
      try {
        child.stdout?.destroy();
      } catch {
        // Ignore.
      }
      await this.terminateChild(child);
    }
  }

  private scheduleRestart(): void {
    if (!this.shouldRun || this.fatalError || this.env.soloistExternal) return;
    if (this.restartTimer) return;

    const delay = Math.min(
      RESTART_MAX_DELAY_MS,
      RESTART_BASE_DELAY_MS * 2 ** this.restartAttempt,
    );
    this.restartAttempt += 1;
    this.emit('log', 'warn', `Restarting Spotify Soloist in ${delay}ms...`);

    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (!this.shouldRun || this.fatalError) return;
      this.launchDaemon();
    }, delay);
  }

  private async stopInternal(emitStopped: boolean): Promise<void> {
    this.shouldRun = false;

    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }

    this.client.stop();
    await this.stopAudioBridge();

    this.childGeneration += 1;
    const child = this.child;
    this.child = null;
    if (child) {
      await this.terminateChild(child);
      child.stdout?.destroy();
      child.stderr?.destroy();
    }

    this.playback = createIdlePlaybackState(this.settings.deviceName);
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
