import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import type { RawData } from 'ws';
import { AdminAuth } from '../src/auth.js';
import { BrowserIngestServer } from '../src/audio/browserIngest.js';
import {
  BYTES_PER_FRAME,
  CHUNK_BYTES,
  MAX_EXTERNAL_QUEUE_BYTES,
  PcmPacer,
  SAMPLE_RATE,
} from '../src/audio/pcmPacer.js';
import { DEFAULT_SETTINGS } from '../src/config.js';
import { SpotifyController } from '../src/spotify/spotifyController.js';
import type { AudioLevel, EnvConfig } from '../src/types.js';

function rawDataToString(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function makeSinePcm(byteLength: number, frequency = 440, amplitude = 0.5): Buffer {
  const frames = Math.floor(byteLength / BYTES_PER_FRAME);
  const buf = Buffer.alloc(frames * BYTES_PER_FRAME);
  for (let i = 0; i < frames; i += 1) {
    const sample = Math.round(
      Math.sin((2 * Math.PI * frequency * i) / SAMPLE_RATE) * amplitude * 32767,
    );
    buf.writeInt16LE(sample, i * BYTES_PER_FRAME);
    buf.writeInt16LE(sample, i * BYTES_PER_FRAME + 2);
  }
  return buf;
}

async function waitFor(
  predicate: () => boolean,
  label: string,
  timeoutMs = 6000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function waitForPcm(
  pacer: PcmPacer,
  predicate: (chunk: Buffer) => boolean,
  timeoutMs = 3000,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const timer = setTimeout(() => {
      pacer.off('pcm', onPcm);
      reject(new Error('Timed out waiting for matching PCM chunk'));
    }, timeoutMs);
    const onPcm = (chunk: Buffer): void => {
      let matched = false;
      try {
        matched = predicate(chunk);
      } catch (err) {
        clearTimeout(timer);
        pacer.off('pcm', onPcm);
        reject(err);
        return;
      }
      if (matched) {
        clearTimeout(timer);
        pacer.off('pcm', onPcm);
        resolve(chunk);
      }
    };
    pacer.on('pcm', onPcm);
  });
}

function waitForLevel(
  pacer: PcmPacer,
  predicate: (level: AudioLevel) => boolean,
  timeoutMs = 4000,
): Promise<AudioLevel> {
  return new Promise<AudioLevel>((resolve, reject) => {
    const timer = setTimeout(() => {
      pacer.off('level', onLevel);
      reject(new Error('Timed out waiting for matching audio level'));
    }, timeoutMs);
    const onLevel = (level: AudioLevel): void => {
      if (predicate(level)) {
        clearTimeout(timer);
        pacer.off('level', onLevel);
        resolve(level);
      }
    };
    pacer.on('level', onLevel);
  });
}

function waitForJsonMessage(
  ws: WebSocket,
  predicate: (message: Record<string, unknown>) => boolean,
  timeoutMs = 4000,
): Promise<Record<string, unknown>> {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for WebSocket JSON message'));
    }, timeoutMs);
    const cleanup = (): void => {
      clearTimeout(timer);
      ws.off('message', onMessage);
    };
    const onMessage = (data: RawData): void => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawDataToString(data));
      } catch {
        return;
      }
      if (
        parsed !== null &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        predicate(parsed as Record<string, unknown>)
      ) {
        cleanup();
        resolve(parsed as Record<string, unknown>);
      }
    };
    ws.on('message', onMessage);
  });
}

function openWebSocket(
  url: string,
  headers: Record<string, string>,
): Promise<WebSocket> {
  return new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    let settled = false;
    ws.on('error', () => {
      // Swallow late socket errors; connection failures reject below.
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        ws.terminate();
      } catch {
        // Ignore termination failures.
      }
      reject(new Error('Timed out connecting WebSocket'));
    }, 4000);
    ws.once('open', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ws);
    });
    ws.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

function expectUpgradeStatusCode(
  url: string,
  headers: Record<string, string>,
  timeoutMs = 4000,
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        ws.terminate();
      } catch {
        // Ignore termination failures.
      }
      reject(new Error('Timed out waiting for WebSocket upgrade response'));
    }, timeoutMs);
    ws.on('unexpected-response', (req, res) => {
      const status = res.statusCode ?? 0;
      res.resume();
      try {
        req.destroy();
      } catch {
        // Ignore request cleanup failures.
      }
      try {
        ws.terminate();
      } catch {
        // Ignore termination failures.
      }
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(status);
    });
    ws.on('open', () => {
      try {
        ws.close();
      } catch {
        // Ignore close failures.
      }
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error('WebSocket upgrade unexpectedly succeeded'));
    });
    ws.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

function listen(server: http.Server): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address && typeof address === 'object') {
        resolve(address.port);
      } else {
        reject(new Error('Server did not bind to a TCP port'));
      }
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise<void>((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

test('PcmPacer external browser ingest queue emits audio, preserves alignment, honors test tone, and bounds memory', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gmod-pacer-ingest-'));
  const pacer = new PcmPacer({
    fifoPath: path.join(dir, 'spotify.fifo'),
    enableFifo: false,
  });
  try {
    // External source PCM becomes non-silent browser-sourced audio.
    pacer.setExternalSourceActive(true);
    assert.equal(pacer.isExternalSourceActive(), true);
    pacer.pushExternalPcm(makeSinePcm(CHUNK_BYTES, 440, 0.5));

    const browserChunkPromise = waitForPcm(
      pacer,
      () => pacer.getLastLevel().source === 'browser' && pacer.getLastLevel().hasSignal,
    );
    pacer.start();
    const browserChunk = await browserChunkPromise;
    assert.equal(browserChunk.length, CHUNK_BYTES);
    assert.equal(pacer.getLastLevel().source, 'browser');
    assert.equal(pacer.getLastLevel().hasSignal, true);
    assert.ok(
      browserChunk.some((byte) => byte !== 0),
      'expected non-silent PCM from browser ingest',
    );

    // Unaligned chunks: 5 bytes then 7 bytes must combine into 12 aligned bytes.
    const first = Buffer.from([1, 2, 3, 4, 5]);
    const firstWait = waitForPcm(pacer, (chunk) =>
      chunk.subarray(0, 4).equals(first.subarray(0, 4)),
    );
    pacer.pushExternalPcm(first);
    const firstChunk = await firstWait;
    assert.equal(pacer.getLastLevel().source, 'browser');
    assert.equal(firstChunk.subarray(0, 4).equals(first.subarray(0, 4)), true);
    assert.equal(
      firstChunk.subarray(4, 8).every((byte) => byte === 0),
      true,
      'partial trailing frame should be zeroed',
    );

    const second = Buffer.from([6, 7, 8, 9, 10, 11, 12]);
    const expectedCombined = Buffer.from([5, 6, 7, 8, 9, 10, 11, 12]);
    const secondWait = waitForPcm(pacer, (chunk) =>
      chunk.subarray(0, 8).equals(expectedCombined),
    );
    pacer.pushExternalPcm(second);
    const secondChunk = await secondWait;
    assert.equal(secondChunk.subarray(0, 8).equals(expectedCombined), true);
    assert.equal(secondChunk.subarray(0, 8).length % BYTES_PER_FRAME, 0);

    // Test tone overrides browser ingest while the external source remains active.
    const toneWait = waitForPcm(pacer, () => pacer.getLastLevel().source === 'test_tone');
    pacer.setTestTone(true);
    const toneChunk = await toneWait;
    assert.equal(pacer.isExternalSourceActive(), true);
    assert.equal(pacer.getLastLevel().source, 'test_tone');
    assert.equal(pacer.getLastLevel().hasSignal, true);
    assert.ok(toneChunk.some((byte) => byte !== 0));
    pacer.setTestTone(false);

    // Deactivating the external source returns to silence.
    const silenceWait = waitForPcm(pacer, () => pacer.getLastLevel().source === 'silence');
    pacer.setExternalSourceActive(false);
    const silenceChunk = await silenceWait;
    assert.equal(pacer.isExternalSourceActive(), false);
    assert.equal(pacer.getLastLevel().source, 'silence');
    assert.equal(pacer.getLastLevel().hasSignal, false);
    assert.equal(pacer.getLastLevel().peak, 0);
    assert.equal(silenceChunk.every((byte) => byte === 0), true);

    // Queue trimming: pushing >200KB at once must trim from the head and not crash.
    const huge = Buffer.alloc(250_000, 0xaa);
    huge.fill(0xbb, huge.length - MAX_EXTERNAL_QUEUE_BYTES);
    pacer.setExternalSourceActive(true);
    for (let i = 0; i < 3; i += 1) {
      pacer.pushExternalPcm(huge);
    }
    const trimmedWait = waitForPcm(
      pacer,
      (chunk) =>
        pacer.getLastLevel().source === 'browser' &&
        chunk[0] === 0xbb &&
        chunk[1] === 0xbb,
    );
    const trimmedChunk = await trimmedWait;
    assert.equal(trimmedChunk.length, CHUNK_BYTES);
    assert.equal(trimmedChunk[0], 0xbb);
    assert.equal(trimmedChunk[1], 0xbb);
  } finally {
    pacer.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('BrowserIngestServer authenticates WebSocket /api/admin/ingest and streams PCM into PcmPacer', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gmod-ingest-test-'));
  const pacer = new PcmPacer({
    fifoPath: path.join(dir, 'spotify.fifo'),
    enableFifo: false,
  });
  const auth = new AdminAuth('secret-pw', 'sig-secret');
  const ingest = new BrowserIngestServer({ auth, pacer });
  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  ingest.attach(server);
  const clients: WebSocket[] = [];

  try {
    const port = await listen(server);
    const url = `ws://127.0.0.1:${port}/api/admin/ingest`;

    // Unauthenticated upgrade is rejected with HTTP 401.
    const unauthStatus = await expectUpgradeStatusCode(url, {});
    assert.equal(unauthStatus, 401);

    // Authenticated upgrade succeeds with a Bearer admin token.
    const first = await openWebSocket(url, { Authorization: 'Bearer secret-pw' });
    clients.push(first);
    assert.equal(ingest.getStatus().active, true);
    assert.equal(pacer.isExternalSourceActive(), true);

    // ping -> pong
    const pongPromise = waitForJsonMessage(first, (message) => message.type === 'pong');
    first.send(JSON.stringify({ type: 'ping' }));
    const pong = await pongPromise;
    assert.equal(pong.type, 'pong');

    // Metadata updates the ingest status.
    first.send(
      JSON.stringify({
        type: 'meta',
        title: 'Track One',
        artist: 'DJ Test',
        album: 'Live Set',
      }),
    );
    await waitFor(() => {
      const status = ingest.getStatus();
      return (
        status.active === true &&
        status.title === 'Track One' &&
        status.artist === 'DJ Test' &&
        status.album === 'Live Set'
      );
    }, 'ingest metadata status');

    // Binary PCM frames flow into the pacer and produce a browser audio level.
    pacer.start();
    const levelPromise = waitForLevel(
      pacer,
      (level) => level.source === 'browser' && level.hasSignal === true,
    );
    const pcm = makeSinePcm(60_000, 440, 0.5);
    first.send(pcm);
    const level = await levelPromise;
    assert.equal(level.source, 'browser');
    assert.equal(level.hasSignal, true);
    await waitFor(
      () => ingest.getStatus().bytesReceived >= pcm.length,
      'ingest received byte counter',
    );
    assert.ok(ingest.getStatus().bytesReceived > 0);

    // A second authenticated socket (session cookie) replaces the first with code 4000.
    const firstClosed = new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('Timed out waiting for first ingest socket close'));
      }, 4000);
      first.once('close', (code: number) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    const cookie = auth.createSessionCookie().split(';')[0] ?? '';
    assert.ok(cookie.startsWith('gmod_radio_session='));
    const second = await openWebSocket(url, { Cookie: cookie });
    clients.push(second);
    const firstCloseCode = await firstClosed;
    assert.equal(firstCloseCode, 4000);
    assert.equal(second.readyState, WebSocket.OPEN);
    assert.equal(ingest.getStatus().active, true);

    // Stopping the active broadcast resets status and external source flag.
    ingest.stopActiveBroadcast();
    const stoppedStatus = ingest.getStatus();
    assert.equal(stoppedStatus.active, false);
    assert.equal(stoppedStatus.connectedAt, null);
    assert.equal(pacer.isExternalSourceActive(), false);
    await waitFor(
      () => second.readyState === WebSocket.CLOSING || second.readyState === WebSocket.CLOSED,
      'second ingest socket close after stop',
    );
  } finally {
    for (const ws of clients) {
      try {
        ws.terminate();
      } catch {
        // Ignore termination failures.
      }
    }
    ingest.close();
    pacer.stop();
    await closeServer(server);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface MockSoloist {
  port: number;
  commands: Array<Record<string, unknown>>;
  broadcast: (event: Record<string, unknown>) => void;
  close: () => Promise<void>;
}

async function startMockSoloist(): Promise<MockSoloist> {
  const commands: Array<Record<string, unknown>> = [];
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve, reject) => {
    wss.once('listening', () => resolve());
    wss.once('error', reject);
  });
  const address = wss.address();
  if (!address || typeof address !== 'object') {
    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });
    throw new Error('Mock Soloist server did not bind to a TCP port');
  }
  const port = address.port;

  wss.on('connection', (ws) => {
    ws.on('error', () => {
      // Ignore client socket errors during tests.
    });
    ws.send(JSON.stringify({ type: 'auth_state', authenticated: true, username: 'dashie' }));
    ws.send(
      JSON.stringify({
        type: 'playback_state',
        status: 'playing',
        is_active: true,
        volume: 75,
        position: { position_ms: 12000 },
        options: { shuffle: false, repeat: 'off' },
        item: {
          uri: 'spotify:track:ABC',
          name: 'Soloist Song',
          duration_ms: 210000,
          artists: [{ name: 'Artist A' }],
          album: {
            name: 'Album A',
            images: [
              {
                url: 'https://i.scdn.co/image/large',
                width: 640,
                height: 640,
              },
            ],
          },
        },
      }),
    );
    ws.on('message', (data: RawData) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawDataToString(data));
      } catch {
        return;
      }
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        commands.push(parsed as Record<string, unknown>);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'command_result', ok: true }));
        }
      }
    });
  });

  const broadcast = (event: Record<string, unknown>): void => {
    const text = JSON.stringify(event);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(text);
      }
    }
  };

  const close = async (): Promise<void> => {
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        // Ignore termination failures.
      }
    }
    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });
  };

  return { port, commands, broadcast, close };
}

test('SpotifyController Soloist backend integrates with a mock Soloist WebSocket server', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gmod-soloist-test-'));
  const mock = await startMockSoloist();
  const env: EnvConfig = {
    host: '127.0.0.1',
    port: 0,
    publicUrl: '',
    trustProxy: false,
    adminPassword: '',
    sessionSecret: 'test-secret',
    dataDir: tempDir,
    librespotConfigDir: path.join(tempDir, 'librespot'),
    soloistDataDir: path.join(tempDir, 'soloist'),
    fifoPath: path.join(tempDir, 'spotify.fifo'),
    ffmpegPath: 'ffmpeg',
    librespotPath: '/unused-librespot',
    librespotApiHost: '127.0.0.1',
    librespotApiPort: 3678,
    librespotExternal: true,
    soloistPath: '/unused-soloist',
    soloistWsHost: '127.0.0.1',
    soloistWsPort: mock.port,
    soloistExternal: true,
    soloistAudioCapture: 'disabled',
  };
  const controller = new SpotifyController(env, {
    ...DEFAULT_SETTINGS,
    spotifyBackend: 'soloist',
  });
  const playbackEvents: string[] = [];
  controller.on('playbackEvent', (eventType: string) => {
    playbackEvents.push(eventType);
  });

  try {
    await controller.start();
    await waitFor(
      () =>
        controller.getDaemonState() === 'ready' &&
        controller.getPlaybackState().track?.name === 'Soloist Song',
      'Soloist ready state with playback metadata',
    );

    const state = controller.getPlaybackState();
    assert.equal(controller.getDaemonState(), 'ready');
    assert.equal(state.track?.name, 'Soloist Song');
    assert.deepEqual(state.track?.artistNames, ['Artist A']);
    assert.equal(state.track?.albumName, 'Album A');
    assert.equal(state.track?.albumCoverUrl, 'https://i.scdn.co/image/large');
    assert.equal(state.track?.uri, 'spotify:track:ABC');
    assert.equal(state.track?.durationMs, 210000);
    assert.equal(state.track?.positionMs, 12000);
    assert.equal(state.volume, 75);
    assert.equal(state.paused, false);
    assert.equal(state.active, true);
    assert.equal(state.username, 'dashie');

    mock.broadcast({ type: 'playback_changed', status: 'paused' });
    await waitFor(
      () => controller.getPlaybackState().paused === true && playbackEvents.includes('paused'),
      'paused playback event and state',
    );

    mock.broadcast({ type: 'position_sync', position_ms: 45000 });
    await waitFor(
      () =>
        controller.getPlaybackState().track?.positionMs === 45000 &&
        playbackEvents.includes('seek'),
      'position sync update',
    );
    assert.ok(playbackEvents.includes('paused'));
    assert.equal(controller.getPlaybackState().paused, true);
    assert.equal(controller.getPlaybackState().track?.positionMs, 45000);

    const commandStart = mock.commands.length;
    await controller.pause();
    await controller.resume();
    await controller.next();
    await controller.prev();
    await controller.seek(30000);
    await controller.setVolume(60);
    await controller.setShuffle(true);
    await controller.setRepeatContext(true);
    await controller.setRepeatTrack(false);

    await waitFor(
      () => mock.commands.length >= commandStart + 9,
      'Soloist control commands received',
    );
    assert.deepEqual(mock.commands.slice(commandStart), [
      { type: 'command', command: 'pause' },
      { type: 'command', command: 'play' },
      { type: 'command', command: 'skip_next' },
      { type: 'command', command: 'skip_prev' },
      { type: 'command', command: 'seek', position_ms: 30000 },
      { type: 'command', command: 'set_volume', volume: 60 },
      { type: 'command', command: 'set_shuffle', enabled: true },
      { type: 'command', command: 'set_repeat_context', enabled: true },
      { type: 'command', command: 'set_repeat_track', enabled: false },
    ]);
  } finally {
    await controller.stop();
    await mock.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
