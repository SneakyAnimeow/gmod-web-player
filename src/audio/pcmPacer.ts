import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AudioLevel } from '../types.js';

export const SAMPLE_RATE = 44100;
export const CHANNELS = 2;
export const BYTES_PER_FRAME = 4; // 2 channels * 2 bytes (s16le)
export const TICK_MS = 20;
export const CHUNK_FRAMES = 882; // 44100 * 20 / 1000
export const CHUNK_BYTES = 3528; // 882 * 4
export const MAX_EXTERNAL_QUEUE_BYTES = CHUNK_BYTES * 30; // ~600ms

const TICK_NS = 20_000_000n;
const MAX_CATCH_UP_TICKS = 3;
const LEVEL_EMIT_EVERY_TICKS = 5;
const FLUSH_CHUNK_BYTES = 16 * 1024;
const FLUSH_MAX_BYTES = 512 * 1024;

// Test tone: soft ambient A-major chord (A3 + C#4 + E4).
const TONE_F1 = 220.0;
const TONE_F2 = 277.18;
const TONE_F3 = 329.63;
const TONE_W1 = 0.45;
const TONE_W2 = 0.3;
const TONE_W3 = 0.25;
const TONE_PEAK = 0.18;
const TONE_BREATH_HZ = 0.5;
const TWO_PI = Math.PI * 2;

const EMPTY_BUFFER = Buffer.alloc(0);
const SILENCE_LEVEL: AudioLevel = {
  rmsDb: -60,
  peak: 0,
  hasSignal: false,
  source: 'silence',
};

export interface PcmPacerOptions {
  fifoPath: string;
  enableFifo?: boolean;
  masterGain?: number;
  muted?: boolean;
}

export class PcmPacer extends EventEmitter {
  private readonly fifoPath: string;
  private readonly enableFifo: boolean;
  private masterGain: number;
  private muted: boolean;

  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private nextDeadline = 0n;
  private tickCount = 0;

  private fifoFd: number | null = null;
  private frameRemainder: Buffer = EMPTY_BUFFER;

  private externalActive = false;
  private externalChunks: Buffer[] = [];
  private externalQueuedBytes = 0;
  private externalRemainder: Buffer = EMPTY_BUFFER;

  private testToneEnabled = false;
  private tonePhase1 = 0;
  private tonePhase2 = 0;
  private tonePhase3 = 0;
  private toneTime = 0;

  private readonly drainScratch = Buffer.allocUnsafe(FLUSH_CHUNK_BYTES);
  private lastLevel: AudioLevel = { ...SILENCE_LEVEL };

  constructor(options: PcmPacerOptions) {
    super();
    this.fifoPath = options.fifoPath;
    this.enableFifo = options.enableFifo !== false;
    this.masterGain = clampGain(options.masterGain ?? 1);
    this.muted = options.muted ?? false;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.tickCount = 0;
    this.frameRemainder = EMPTY_BUFFER;

    if (this.enableFifo) {
      this.setupFifo();
    }

    this.emitLog(
      'info',
      `PCM pacer started (${SAMPLE_RATE}Hz ${CHANNELS}ch s16le, ${TICK_MS}ms ticks, FIFO: ${this.fifoPath})`,
    );

    this.nextDeadline = process.hrtime.bigint();
    this.tick();
  }

  stop(): void {
    if (!this.running && this.timer === null && this.fifoFd === null) return;
    this.running = false;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.frameRemainder = EMPTY_BUFFER;
    this.closeFifo();
    this.emitLog('info', 'PCM pacer stopped');
  }

  setTestTone(enabled: boolean): void {
    if (this.testToneEnabled === enabled) return;
    this.testToneEnabled = enabled;
    if (enabled) {
      this.frameRemainder = EMPTY_BUFFER;
    }
    this.emitLog('info', `Test tone ${enabled ? 'enabled' : 'disabled'}`);
  }

  isTestToneEnabled(): boolean {
    return this.testToneEnabled;
  }

  setExternalSourceActive(active: boolean): void {
    if (this.externalActive === active) {
      if (!active) {
        this.clearExternalPcm();
      }
      return;
    }
    this.externalActive = active;
    this.clearExternalPcm();
  }

  isExternalSourceActive(): boolean {
    return this.externalActive;
  }

  pushExternalPcm(chunk: Buffer): void {
    if (!this.externalActive || chunk.length === 0) return;

    const copy = Buffer.from(chunk);
    this.externalChunks.push(copy);
    this.externalQueuedBytes += copy.length;

    while (this.externalQueuedBytes > MAX_EXTERNAL_QUEUE_BYTES && this.externalChunks.length > 0) {
      const excess = this.externalQueuedBytes - MAX_EXTERNAL_QUEUE_BYTES;
      const head = this.externalChunks[0];
      if (head.length <= excess) {
        this.externalChunks.shift();
        this.externalQueuedBytes -= head.length;
      } else {
        this.externalChunks[0] = head.subarray(excess);
        this.externalQueuedBytes -= excess;
      }
    }
  }

  clearExternalPcm(): void {
    this.externalChunks = [];
    this.externalQueuedBytes = 0;
    this.externalRemainder = EMPTY_BUFFER;
  }

  setMasterGain(gain: number): void {
    if (!Number.isFinite(gain)) return;
    this.masterGain = clampGain(gain);
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
  }

  flushFifo(): number {
    this.frameRemainder = EMPTY_BUFFER;
    if (this.fifoFd === null) return 0;
    let total = 0;
    while (total < FLUSH_MAX_BYTES) {
      const toRead = Math.min(this.drainScratch.length, FLUSH_MAX_BYTES - total);
      let read: number;
      try {
        read = fs.readSync(this.fifoFd, this.drainScratch, 0, toRead, null);
      } catch (err) {
        if (!isWouldBlock(err)) {
          this.emitLog('warn', `Failed to drain FIFO: ${formatError(err)}`);
        }
        break;
      }
      if (read <= 0) break;
      total += read;
    }
    this.frameRemainder = EMPTY_BUFFER;
    return total;
  }

  isFifoReady(): boolean {
    return this.fifoFd !== null;
  }

  getLastLevel(): AudioLevel {
    return { ...this.lastLevel };
  }

  private setupFifo(): void {
    try {
      const dir = path.dirname(this.fifoPath);
      fs.mkdirSync(dir, { recursive: true });

      let needsCreate = true;
      try {
        const stat = fs.lstatSync(this.fifoPath);
        if (stat.isFIFO()) {
          needsCreate = false;
        } else {
          fs.unlinkSync(this.fifoPath);
          needsCreate = true;
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw err;
        }
        needsCreate = true;
      }

      if (needsCreate) {
        execFileSync('mkfifo', [this.fifoPath]);
      }

      const flags = fs.constants.O_RDWR | fs.constants.O_NONBLOCK;
      this.fifoFd = fs.openSync(this.fifoPath, flags);
      this.emitLog('info', `Opened audio FIFO: ${this.fifoPath}`);
    } catch (err) {
      this.fifoFd = null;
      this.emitLog('error', `Failed to set up audio FIFO at ${this.fifoPath}: ${formatError(err)}`);
    }
  }

  private closeFifo(): void {
    if (this.fifoFd === null) return;
    const fd = this.fifoFd;
    this.fifoFd = null;
    try {
      fs.closeSync(fd);
    } catch (err) {
      this.emitLog('warn', `Failed to close audio FIFO: ${formatError(err)}`);
    }
  }

  private tick = (): void => {
    if (!this.running) return;

    const now = process.hrtime.bigint();

    if (now - this.nextDeadline > TICK_NS * BigInt(MAX_CATCH_UP_TICKS)) {
      // Fell far behind: emit a single tick and reset the schedule rather
      // than bursting a backlog of audio.
      this.processTick();
      this.nextDeadline = process.hrtime.bigint() + TICK_NS;
    } else {
      let ticks = 0;
      while (this.nextDeadline <= now && ticks < MAX_CATCH_UP_TICKS) {
        this.processTick();
        this.nextDeadline += TICK_NS;
        ticks += 1;
      }
      if (!this.running) return;
      if (this.nextDeadline <= now) {
        // Still behind after the capped catch-up; do not spin.
        this.nextDeadline = now + TICK_NS;
      }
    }

    if (!this.running) return;

    const after = process.hrtime.bigint();
    const delayNs = this.nextDeadline - after;
    const delayMs = delayNs > 0n ? Number(delayNs) / 1_000_000 : 0;
    this.timer = setTimeout(this.tick, delayMs);
  };

  private processTick(): void {
    const out = Buffer.alloc(CHUNK_BYTES);
    let source: AudioLevel['source'];

    if (this.testToneEnabled) {
      if (this.fifoFd !== null) {
        this.drainFifoLimited(CHUNK_BYTES);
      }
      this.frameRemainder = EMPTY_BUFFER;
      this.clearExternalPcm();
      this.renderTestTone(out);
      source = 'test_tone';
    } else if (this.externalActive) {
      if (this.fifoFd !== null) {
        this.drainFifoLimited(CHUNK_BYTES);
      }
      this.frameRemainder = EMPTY_BUFFER;
      this.readExternalChunk(out);
      source = 'browser';
    } else if (this.fifoFd !== null) {
      const alignedBytes = this.readFifoChunk(out);
      source = alignedBytes > 0 ? 'spotify' : 'silence';
    } else {
      source = 'silence';
    }

    if (this.muted) {
      out.fill(0);
    } else if (this.masterGain !== 1) {
      applyGain(out, this.masterGain);
    }

    const level = computeLevel(out, source);
    this.lastLevel = level;

    this.tickCount += 1;
    if (this.tickCount % LEVEL_EMIT_EVERY_TICKS === 0) {
      this.emit('level', { ...level });
    }

    // `out` is freshly allocated for every tick, so consumers may safely
    // retain references to it.
    this.emit('pcm', out);
  }

  private readFifoChunk(out: Buffer): number {
    const fd = this.fifoFd;
    if (fd === null) return 0;

    let total = 0;
    if (this.frameRemainder.length > 0) {
      const copyLen = Math.min(this.frameRemainder.length, out.length);
      this.frameRemainder.copy(out, 0, 0, copyLen);
      total = copyLen;
      this.frameRemainder = EMPTY_BUFFER;
    }

    while (total < out.length) {
      let read: number;
      try {
        read = fs.readSync(fd, out, total, out.length - total, null);
      } catch (err) {
        if (isWouldBlock(err)) break;
        this.emitLog('warn', `Failed to read from FIFO: ${formatError(err)}`);
        break;
      }
      if (read <= 0) break;
      total += read;
    }

    const trailing = total % BYTES_PER_FRAME;
    const aligned = total - trailing;
    if (trailing > 0) {
      this.frameRemainder = Buffer.from(out.subarray(aligned, total));
      // Zero out the partial trailing frame so the emitted chunk contains
      // only whole, aligned stereo frames.
      out.fill(0, aligned, total);
    }

    return aligned;
  }

  private readExternalChunk(out: Buffer): number {
    let total = 0;

    if (this.externalRemainder.length > 0 && total < out.length) {
      const copyLen = Math.min(this.externalRemainder.length, out.length - total);
      this.externalRemainder.copy(out, total, 0, copyLen);
      total += copyLen;
      if (copyLen < this.externalRemainder.length) {
        this.externalRemainder = Buffer.from(this.externalRemainder.subarray(copyLen));
      } else {
        this.externalRemainder = EMPTY_BUFFER;
      }
    }

    while (total < out.length && this.externalChunks.length > 0) {
      const head = this.externalChunks[0];
      const space = out.length - total;
      const take = Math.min(space, head.length);
      head.copy(out, total, 0, take);
      total += take;
      this.externalQueuedBytes -= take;
      if (take >= head.length) {
        this.externalChunks.shift();
      } else {
        this.externalChunks[0] = head.subarray(take);
      }
    }

    const trailing = total % BYTES_PER_FRAME;
    const aligned = total - trailing;
    if (trailing > 0) {
      this.externalRemainder = Buffer.from(out.subarray(aligned, total));
      out.fill(0, aligned, total);
    }

    return aligned;
  }

  private drainFifoLimited(maxBytes: number): void {
    const fd = this.fifoFd;
    if (fd === null) return;
    let total = 0;
    while (total < maxBytes) {
      const toRead = Math.min(this.drainScratch.length, maxBytes - total);
      let read: number;
      try {
        read = fs.readSync(fd, this.drainScratch, 0, toRead, null);
      } catch (err) {
        if (!isWouldBlock(err)) {
          this.emitLog('warn', `Failed to drain FIFO: ${formatError(err)}`);
        }
        break;
      }
      if (read <= 0) break;
      total += read;
    }
  }

  private renderTestTone(out: Buffer): void {
    const inc1 = (TWO_PI * TONE_F1) / SAMPLE_RATE;
    const inc2 = (TWO_PI * TONE_F2) / SAMPLE_RATE;
    const inc3 = (TWO_PI * TONE_F3) / SAMPLE_RATE;
    const breathInc = TWO_PI * TONE_BREATH_HZ;
    const dt = 1 / SAMPLE_RATE;

    let offset = 0;
    for (let frame = 0; frame < CHUNK_FRAMES; frame += 1) {
      const envelope = 0.8 + 0.2 * Math.sin(breathInc * this.toneTime);
      const summed =
        TONE_W1 * Math.sin(this.tonePhase1) +
        TONE_W2 * Math.sin(this.tonePhase2) +
        TONE_W3 * Math.sin(this.tonePhase3);
      let sample = summed * TONE_PEAK * envelope;
      if (sample > 1) sample = 1;
      else if (sample < -1) sample = -1;

      const value = Math.round(sample * 32767);
      out.writeInt16LE(value, offset);
      out.writeInt16LE(value, offset + 2);
      offset += BYTES_PER_FRAME;

      this.tonePhase1 += inc1;
      if (this.tonePhase1 >= TWO_PI) this.tonePhase1 -= TWO_PI;
      this.tonePhase2 += inc2;
      if (this.tonePhase2 >= TWO_PI) this.tonePhase2 -= TWO_PI;
      this.tonePhase3 += inc3;
      if (this.tonePhase3 >= TWO_PI) this.tonePhase3 -= TWO_PI;
      this.toneTime += dt;
    }
  }

  private emitLog(level: 'info' | 'warn' | 'error', message: string): void {
    this.emit('log', level, message);
  }
}

function clampGain(gain: number): number {
  if (!Number.isFinite(gain)) return 1;
  if (gain < 0) return 0;
  if (gain > 4) return 4;
  return gain;
}

function isWouldBlock(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === 'EAGAIN' || code === 'EWOULDBLOCK';
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function applyGain(buf: Buffer, gain: number): void {
  const knee = 0.75;
  const headroom = 0.22; // smooth soft ceiling at 0.97 (-0.26 dBFS)
  for (let i = 0; i + 1 < buf.length; i += 2) {
    const normalized = (buf.readInt16LE(i) / 32768) * gain;
    const abs = normalized < 0 ? -normalized : normalized;
    let limited: number;
    if (abs <= knee) {
      limited = normalized;
    } else {
      const shaped = knee + headroom * Math.tanh((abs - knee) / headroom);
      limited = normalized < 0 ? -shaped : shaped;
    }
    let scaled = Math.round(limited * 32767);
    if (scaled > 32767) scaled = 32767;
    else if (scaled < -32768) scaled = -32768;
    buf.writeInt16LE(scaled, i);
  }
}

function computeLevel(buf: Buffer, source: AudioLevel['source']): AudioLevel {
  const sampleCount = Math.floor(buf.length / 2);
  let sumSquares = 0;
  let peakAbs = 0;

  for (let i = 0; i + 1 < buf.length; i += 2) {
    const sample = buf.readInt16LE(i);
    const abs = sample < 0 ? -sample : sample;
    if (abs > peakAbs) peakAbs = abs;
    const normalized = sample / 32768;
    sumSquares += normalized * normalized;
  }

  const rms = sampleCount > 0 ? Math.sqrt(sumSquares / sampleCount) : 0;
  const rmsDb = rms > 0 ? Math.max(-60, 20 * Math.log10(rms)) : -60;
  const peak = Math.min(1, peakAbs / 32768);
  const hasSignal = peak > 0.001;

  return { rmsDb, peak, hasSignal, source };
}
