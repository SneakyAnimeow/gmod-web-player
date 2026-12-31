import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { BinaryStatus, Mp3Bitrate } from '../types.js';

const RESTART_DELAYS_MS = [1000, 2000, 5000] as const;
const STABLE_RUN_MS = 30_000;
const KILL_GRACE_MS = 1500;
const FORCE_STOP_WAIT_MS = 4000;
const VERSION_TIMEOUT_MS = 10_000;

export interface Mp3EncoderOptions {
  ffmpegPath: string;
  bitrate: Mp3Bitrate;
}

export class Mp3Encoder extends EventEmitter {
  private readonly ffmpegPath: string;
  private bitrate: Mp3Bitrate;

  private child: ChildProcess | null = null;
  private started = false;
  private stopping = false;
  private running = false;
  private canWrite = true;

  private restartTimer: NodeJS.Timeout | null = null;
  private restartAttempt = 0;

  private bytesEncoded = 0;
  private restartCount = 0;

  constructor(options: Mp3EncoderOptions) {
    super();
    this.ffmpegPath = options.ffmpegPath;
    this.bitrate = options.bitrate;
  }

  static checkBinary(ffmpegPath: string): Promise<BinaryStatus> {
    return new Promise<BinaryStatus>((resolve) => {
      execFile(
        ffmpegPath,
        ['-version'],
        { timeout: VERSION_TIMEOUT_MS, maxBuffer: 1024 * 1024, windowsHide: true },
        (error, stdout, stderr) => {
          if (error) {
            resolve({
              available: false,
              path: ffmpegPath,
              version: null,
              error: error.message || 'FFmpeg is not available',
            });
            return;
          }
          const output = String(stdout || stderr || '').trim();
          const firstLine = output.split(/\r?\n/)[0]?.trim() ?? '';
          resolve({
            available: true,
            path: ffmpegPath,
            version: firstLine.length > 0 ? firstLine : null,
            error: null,
          });
        },
      );
    });
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.stopping = false;
    this.restartAttempt = 0;
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.emitLog('info', `Starting FFmpeg MP3 encoder (${this.bitrate}kbps): ${this.ffmpegPath}`);
    this.spawnChild();
  }

  stop(): Promise<void> {
    this.started = false;
    this.stopping = true;
    this.restartAttempt = 0;

    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }

    const child = this.child;
    if (!child) {
      this.canWrite = false;
      if (this.running) {
        this.running = false;
        this.emit('state', false);
      }
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      let settled = false;
      let killTimer: NodeJS.Timeout | null = null;
      let forceTimer: NodeJS.Timeout | null = null;

      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (killTimer !== null) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        if (forceTimer !== null) {
          clearTimeout(forceTimer);
          forceTimer = null;
        }
        resolve();
      };

      child.once('close', finish);
      this.canWrite = false;

      try {
        child.stdin?.end();
      } catch {
        // Ignore stdin close errors during shutdown.
      }

      try {
        child.kill('SIGTERM');
      } catch {
        // Process may already have exited.
      }

      killTimer = setTimeout(() => {
        killTimer = null;
        if (settled) return;
        try {
          child.kill('SIGKILL');
        } catch {
          // Process may already have exited.
        }
      }, KILL_GRACE_MS);

      // Safety net: resolve even if the child never reports `close`.
      forceTimer = setTimeout(() => {
        forceTimer = null;
        finish();
      }, FORCE_STOP_WAIT_MS);
    });
  }

  async setBitrate(bitrate: Mp3Bitrate): Promise<void> {
    if (bitrate === this.bitrate) return;
    this.bitrate = bitrate;
    if (this.started) {
      await this.stop();
      this.start();
    }
  }

  writePcm(chunk: Buffer): boolean {
    if (!this.running || !this.child || !this.child.stdin) return false;
    if (!this.canWrite) return false;

    const stdin = this.child.stdin;
    if (stdin.destroyed || stdin.writableEnded) {
      this.canWrite = false;
      return false;
    }

    try {
      const ok = stdin.write(chunk);
      if (!ok) {
        this.canWrite = false;
      }
      return ok;
    } catch (err) {
      this.canWrite = false;
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== 'EPIPE') {
        this.emitLog('warn', `Failed to write PCM to FFmpeg: ${formatError(err)}`);
      }
      return false;
    }
  }

  isRunning(): boolean {
    return this.running;
  }

  getRestartCount(): number {
    return this.restartCount;
  }

  getBytesEncoded(): number {
    return this.bytesEncoded;
  }

  private spawnChild(): void {
    if (!this.started || this.stopping) return;
    if (this.child) return;

    const spawnedAt = Date.now();
    const args = [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      's16le',
      '-ar',
      '44100',
      '-ac',
      '2',
      '-i',
      'pipe:0',
      '-c:a',
      'libmp3lame',
      '-b:a',
      `${this.bitrate}k`,
      '-ar',
      '44100',
      '-ac',
      '2',
      '-reservoir',
      '0',
      '-write_xing',
      '0',
      '-id3v2_version',
      '0',
      '-flush_packets',
      '1',
      '-f',
      'mp3',
      'pipe:1',
    ];

    let child: ChildProcess;
    try {
      child = spawn(this.ffmpegPath, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      this.emitLog('error', `Failed to spawn FFmpeg: ${formatError(err)}`);
      this.scheduleRestart(null, null, err);
      return;
    }

    this.child = child;
    this.running = true;
    this.canWrite = true;
    this.emit('state', true);

    let gone = false;
    let spawned = false;
    let epipeLogged = false;
    let stderrResidual = '';

    const handleGone = (
      code: number | null,
      signal: NodeJS.Signals | null,
      reason?: unknown,
    ): void => {
      if (gone) return;
      gone = true;

      const tail = stderrResidual.trim();
      stderrResidual = '';
      if (tail.length > 0) {
        this.emitLog('error', `ffmpeg: ${tail}`);
      }

      if (this.child === child) {
        this.child = null;
      }
      this.canWrite = false;
      try {
        child.stdin?.destroy();
      } catch {
        // Ignore.
      }

      if (this.running) {
        this.running = false;
        this.emit('state', false);
      }

      if (this.stopping || !this.started) return;

      if (Date.now() - spawnedAt >= STABLE_RUN_MS) {
        this.restartAttempt = 0;
      }
      this.scheduleRestart(code, signal, reason);
    };

    child.on('spawn', () => {
      spawned = true;
    });

    child.on('error', (err: Error) => {
      this.emitLog('error', `FFmpeg process error: ${err.message}`);
      if (!spawned) {
        handleGone(null, null, err);
      }
    });

    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      handleGone(code, signal);
    });

    if (child.stdin) {
      child.stdin.on('error', (err: NodeJS.ErrnoException) => {
        this.canWrite = false;
        if (err.code === 'EPIPE') {
          if (!epipeLogged) {
            epipeLogged = true;
            this.emitLog('warn', 'FFmpeg stdin pipe closed (EPIPE)');
          }
        } else {
          this.emitLog('warn', `FFmpeg stdin error: ${err.message}`);
        }
      });
      child.stdin.on('drain', () => {
        if (this.child === child && this.running) {
          this.canWrite = true;
        }
      });
    }

    if (child.stdout) {
      child.stdout.on('data', (data: Buffer | string) => {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        if (buf.length === 0) return;
        this.bytesEncoded += buf.length;
        this.emit('data', buf);
      });
      child.stdout.on('error', (err: Error) => {
        this.emitLog('warn', `FFmpeg stdout error: ${err.message}`);
      });
    }

    if (child.stderr) {
      child.stderr.on('data', (data: Buffer | string) => {
        stderrResidual += data.toString();
        const lines = stderrResidual.split(/\r?\n/);
        stderrResidual = lines.pop() ?? '';
        for (const line of lines) {
          const message = line.trim();
          if (message.length > 0) {
            this.emitLog('error', `ffmpeg: ${message}`);
          }
        }
      });
      child.stderr.on('error', () => {
        // Ignore stderr stream errors; the process close handler handles restarts.
      });
    }
  }

  private scheduleRestart(
    code: number | null,
    signal: NodeJS.Signals | null,
    reason?: unknown,
  ): void {
    if (this.stopping || !this.started) return;
    if (this.restartTimer !== null) return;

    const idx = Math.min(this.restartAttempt, RESTART_DELAYS_MS.length - 1);
    const delayMs = RESTART_DELAYS_MS[idx];
    this.restartAttempt = Math.min(this.restartAttempt + 1, RESTART_DELAYS_MS.length - 1);
    this.restartCount += 1;

    const detail =
      reason !== undefined && reason !== null
        ? formatError(reason)
        : code !== null
          ? `code ${code}`
          : signal !== null
            ? `signal ${signal}`
            : 'unknown reason';

    this.emitLog('warn', `FFmpeg exited unexpectedly (${detail}); restarting in ${delayMs}ms`);

    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.started && !this.stopping) {
        this.spawnChild();
      }
    }, delayMs);
  }

  private emitLog(level: 'info' | 'warn' | 'error', message: string): void {
    this.emit('log', level, message);
  }
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
