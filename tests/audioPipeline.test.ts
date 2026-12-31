import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { Mp3Encoder } from '../src/audio/encoder.js';
import { CHUNK_BYTES, PcmPacer } from '../src/audio/pcmPacer.js';
import {
  buildIcyMetadataBlock,
  findMp3FrameSync,
  ICY_METAINT,
  StreamHub,
} from '../src/audio/streamHub.js';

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

function makePattern(length: number, seed: number): Buffer {
  const buf = Buffer.alloc(length);
  for (let i = 0; i < length; i += 1) {
    buf[i] = (i * 31 + seed) & 0xff;
  }
  return buf;
}

interface OpenedStream {
  req: http.ClientRequest;
  res: http.IncomingMessage;
  waitForBytes: (count: number, timeoutMs?: number) => Promise<Buffer>;
  close: () => Promise<void>;
}

function openStream(port: number, headers: Record<string, string>): Promise<OpenedStream> {
  return new Promise<OpenedStream>((resolve, reject) => {
    const req = http.get(
      {
        host: '127.0.0.1',
        port,
        path: '/stream.mp3',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        const waiters: Array<{ count: number; resolve: (buf: Buffer) => void }> = [];

        res.on('data', (data: Buffer | string) => {
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
          chunks.push(buf);
          total += buf.length;
          for (const waiter of Array.from(waiters)) {
            if (total >= waiter.count) {
              const idx = waiters.indexOf(waiter);
              if (idx >= 0) waiters.splice(idx, 1);
              waiter.resolve(Buffer.concat(chunks));
            }
          }
        });
        res.on('error', () => {
          // Expected when the test destroys the streaming response.
        });

        const waitForBytes = (count: number, timeoutMs = 5000): Promise<Buffer> => {
          if (total >= count) {
            return Promise.resolve(Buffer.concat(chunks));
          }
          return new Promise<Buffer>((resolveWait, rejectWait) => {
            const waiter = {
              count,
              resolve: (buf: Buffer): void => {
                clearTimeout(timer);
                resolveWait(buf);
              },
            };
            const timer = setTimeout(() => {
              const idx = waiters.indexOf(waiter);
              if (idx >= 0) waiters.splice(idx, 1);
              rejectWait(new Error(`Timed out waiting for ${count} bytes (received ${total})`));
            }, timeoutMs);
            waiters.push(waiter);
          });
        };

        const close = (): Promise<void> =>
          new Promise<void>((resolveClose) => {
            let settled = false;
            const done = (): void => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              resolveClose();
            };
            const timer = setTimeout(done, 500);
            timer.unref();
            res.once('close', done);
            req.destroy();
            res.destroy();
          });

        resolve({ req, res, waitForBytes, close });
      },
    );
    req.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ECONNRESET') return;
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

test('PcmPacer emits exact 3528-byte silence chunks when FIFO is empty', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gmod-audio-pacer-silence-'));
  const pacer = new PcmPacer({ fifoPath: path.join(dir, 'spotify.fifo'), enableFifo: true });
  try {
    const chunk = await new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => {
        pacer.off('pcm', onPcm);
        reject(new Error('Timed out waiting for PCM chunk'));
      }, 3000);
      const onPcm = (data: Buffer): void => {
        clearTimeout(timer);
        pacer.off('pcm', onPcm);
        resolve(data);
      };
      pacer.on('pcm', onPcm);
      pacer.start();
    });

    assert.equal(chunk.length, CHUNK_BYTES);
    assert.equal(chunk.length, 3528);
    const level = pacer.getLastLevel();
    assert.equal(level.peak, 0);
    assert.equal(level.hasSignal, false);
    assert.equal(level.source, 'silence');
  } finally {
    pacer.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PcmPacer test tone emits non-silent audio', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gmod-audio-pacer-tone-'));
  const pacer = new PcmPacer({ fifoPath: path.join(dir, 'spotify.fifo'), enableFifo: false });
  try {
    pacer.setTestTone(true);
    assert.equal(pacer.isTestToneEnabled(), true);

    const chunkPromise = waitForPcm(
      pacer,
      () => pacer.getLastLevel().source === 'test_tone',
      3000,
    );
    pacer.start();
    const chunk = await chunkPromise;

    assert.equal(chunk.length, CHUNK_BYTES);
    const level = pacer.getLastLevel();
    assert.equal(level.source, 'test_tone');
    assert.equal(level.hasSignal, true);
    assert.ok(level.rmsDb > -40, `expected rmsDb > -40, got ${level.rmsDb}`);
    assert.ok(level.peak > 0, `expected peak > 0, got ${level.peak}`);
  } finally {
    pacer.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PcmPacer muted output contains only zeroed frames', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gmod-audio-pacer-muted-'));
  const pacer = new PcmPacer({
    fifoPath: path.join(dir, 'spotify.fifo'),
    enableFifo: false,
    muted: true,
  });
  try {
    pacer.setTestTone(true);
    const chunk = await new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => {
        pacer.off('pcm', onPcm);
        reject(new Error('Timed out waiting for muted PCM chunk'));
      }, 3000);
      const onPcm = (data: Buffer): void => {
        clearTimeout(timer);
        pacer.off('pcm', onPcm);
        resolve(data);
      };
      pacer.on('pcm', onPcm);
      pacer.start();
    });

    assert.equal(chunk.length, CHUNK_BYTES);
    assert.equal(pacer.getLastLevel().peak, 0);
    for (const byte of chunk) {
      assert.equal(byte, 0);
    }
  } finally {
    pacer.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('PcmPacer preserves 4-byte frame alignment across FIFO chunk boundaries and flushFifo drains', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gmod-audio-pacer-fifo-'));
  const fifoPath = path.join(dir, 'spotify.fifo');
  const pacer = new PcmPacer({ fifoPath, enableFifo: true });
  let writeFd: number | null = null;
  try {
    pacer.start();
    assert.equal(pacer.isFifoReady(), true);

    writeFd = fs.openSync(
      fifoPath,
      fs.constants.O_WRONLY | fs.constants.O_NONBLOCK,
    );

    // Part 1: 5 bytes = 1 complete stereo frame (4 bytes) + 1 trailing byte.
    const first = Buffer.from([1, 2, 3, 4, 5]);
    let observedSource1 = '';
    const firstWait = waitForPcm(
      pacer,
      (chunk) => {
        if (
          pacer.getLastLevel().source === 'spotify' &&
          chunk.subarray(0, 4).equals(first.subarray(0, 4))
        ) {
          observedSource1 = pacer.getLastLevel().source;
          return true;
        }
        return false;
      },
      3000,
    );
    fs.writeSync(writeFd, first);
    const chunk1 = await firstWait;
    assert.equal(chunk1.length, CHUNK_BYTES);
    assert.equal(observedSource1, 'spotify');
    assert.equal(chunk1.subarray(0, 4).equals(first.subarray(0, 4)), true);
    // The partial trailing frame must be zeroed, not emitted unaligned.
    assert.equal(chunk1.subarray(4, 8).every((b) => b === 0), true);

    // Part 2: 7 more bytes combine with the retained 1-byte remainder to make
    // 8 bytes = 2 stereo frames (12 total bytes = 3 stereo frames).
    const second = Buffer.from([6, 7, 8, 9, 10, 11, 12]);
    const expectedCombined = Buffer.from([5, 6, 7, 8, 9, 10, 11, 12]);
    const secondWait = waitForPcm(
      pacer,
      (chunk) =>
        pacer.getLastLevel().source === 'spotify' &&
        chunk.subarray(0, 8).equals(expectedCombined),
      3000,
    );
    fs.writeSync(writeFd, second);
    const chunk2 = await secondWait;
    assert.equal(chunk2.length, CHUNK_BYTES);
    assert.equal(chunk2.subarray(0, 8).equals(expectedCombined), true);

    // Part 3: flushFifo drains unread bytes and clears any frame remainder.
    const unread = Buffer.from([9, 8, 7, 6, 5, 4, 3, 2, 1, 0, 11, 12]);
    fs.writeSync(writeFd, unread);
    const drained = pacer.flushFifo();
    assert.equal(drained, unread.length);

    const quietChunk = await waitForPcm(
      pacer,
      (chunk) =>
        pacer.getLastLevel().source === 'silence' &&
        pacer.getLastLevel().peak === 0 &&
        chunk.every((b) => b === 0),
      3000,
    );
    assert.equal(quietChunk.length, CHUNK_BYTES);
  } finally {
    if (writeFd !== null) {
      try {
        fs.closeSync(writeFd);
      } catch {
        // Ignore close errors during cleanup.
      }
    }
    pacer.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Mp3Encoder.checkBinary detects ffmpeg', async () => {
  const status = await Mp3Encoder.checkBinary('ffmpeg');
  assert.equal(status.available, true);
  assert.equal(status.path, 'ffmpeg');
  assert.equal(status.error, null);
  assert.ok(status.version && status.version.length > 0);
});

test('Mp3Encoder encodes test-tone PCM into valid MP3 frames', async (t) => {
  const status = await Mp3Encoder.checkBinary('ffmpeg');
  if (!status.available) {
    t.skip('ffmpeg is not available in this environment');
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gmod-audio-encoder-'));
  const pacer = new PcmPacer({ fifoPath: path.join(dir, 'spotify.fifo'), enableFifo: false });
  const encoder = new Mp3Encoder({ ffmpegPath: 'ffmpeg', bitrate: 128 });

  let combined = Buffer.alloc(0);
  try {
    pacer.setTestTone(true);
    pacer.on('pcm', (chunk: Buffer) => {
      encoder.writePcm(chunk);
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('Timed out waiting for encoded MP3 output'));
      }, 8000);
      encoder.on('data', (chunk: Buffer) => {
        combined = Buffer.concat([combined, chunk]);
        if (
          combined.length > 0 &&
          findMp3FrameSync(combined) >= 0 &&
          encoder.getBytesEncoded() > 0
        ) {
          clearTimeout(timer);
          resolve();
        }
      });
      encoder.start();
      pacer.start();
    });

    assert.ok(combined.length > 0);
    assert.ok(findMp3FrameSync(combined) >= 0);
    assert.ok(encoder.getBytesEncoded() > 0);
  } finally {
    pacer.stop();
    await encoder.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildIcyMetadataBlock builds padded ICY metadata blocks', () => {
  assert.deepEqual(buildIcyMetadataBlock(''), Buffer.from([0]));

  const title = "Artist 'X' - Track";
  const buf = buildIcyMetadataBlock(title);
  assert.equal(buf.length, 1 + buf[0] * 16);
  const text = buf.subarray(1).toString('utf8');
  const expected = "StreamTitle='Artist \u2019X\u2019 - Track';";
  assert.ok(text.includes(expected), `expected metadata to contain ${expected}, got ${text}`);
  const payloadBytes = Buffer.byteLength(expected, 'utf8');
  assert.equal(buf.subarray(1 + payloadBytes).every((b) => b === 0), true);
});

test('findMp3FrameSync finds frame sync after junk and returns -1 when absent', () => {
  const junk = Buffer.from([0x00, 0x11, 0x22, 0x33, 0x44]);
  // 0xFF 0xFB 0x90 0x00 is a valid MPEG-1 Layer III frame header prefix.
  const frame = Buffer.from([0xff, 0xfb, 0x90, 0x00]);
  const withJunk = Buffer.concat([junk, frame, Buffer.alloc(16)]);
  assert.equal(findMp3FrameSync(withJunk), junk.length);

  const absent = Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff, 0x00, 0x00, 0x00]);
  assert.equal(findMp3FrameSync(absent), -1);
});

test('StreamHub HTTP stream without ICY metadata sends raw audio and close-delimited headers', async () => {
  const hub = new StreamHub({
    stationName: 'Test Station',
    mp3Bitrate: 192,
    burstBytes: 0,
  });
  const server = http.createServer((req, res) => {
    hub.handleStreamRequest(req, res);
  });
  try {
    const port = await listen(server);
    const stream = await openStream(port, {});
    try {
      assert.equal(stream.res.statusCode, 200);
      assert.equal(stream.res.headers['content-type'], 'audio/mpeg');
      assert.equal(stream.res.headers['connection'], 'close');
      assert.equal(stream.res.headers['transfer-encoding'], undefined);
      assert.equal(stream.res.headers['icy-metaint'], undefined);

      const sent = makePattern(4000, 7);
      const audioPromise = stream.waitForBytes(sent.length);
      hub.pushAudio(sent);
      const received = await audioPromise;
      assert.equal(received.length, sent.length);
      assert.equal(received.equals(sent), true);
    } finally {
      await stream.close();
    }
  } finally {
    hub.close();
    await closeServer(server);
  }
});

test('StreamHub HTTP stream with Icy-MetaData interleaves metadata every 16000 audio bytes', async () => {
  const hub = new StreamHub({
    stationName: 'Test Station',
    mp3Bitrate: 192,
    burstBytes: 0,
  });
  const server = http.createServer((req, res) => {
    hub.handleStreamRequest(req, res);
  });
  try {
    const port = await listen(server);
    const stream = await openStream(port, { 'Icy-MetaData': '1' });
    try {
      assert.equal(stream.res.statusCode, 200);
      assert.equal(stream.res.headers['content-type'], 'audio/mpeg');
      assert.equal(stream.res.headers['icy-metaint'], String(ICY_METAINT));
      assert.equal(stream.res.headers['icy-metaint'], '16000');

      const title1 = 'First Song - First Artist';
      const title2 = 'Second Song - Second Artist';
      const meta1 = buildIcyMetadataBlock(title1);
      const meta2 = buildIcyMetadataBlock(title2);
      const emptyMeta = Buffer.from([0]);

      const audioA = makePattern(ICY_METAINT * 2, 3);
      const audioB = makePattern(ICY_METAINT, 19);
      const expectedLength = ICY_METAINT * 3 + meta1.length + emptyMeta.length + meta2.length;

      const rawPromise = stream.waitForBytes(expectedLength, 5000);

      hub.setStreamTitle(title1);
      hub.pushAudio(audioA);
      hub.setStreamTitle(title2);
      hub.pushAudio(audioB);

      const raw = await rawPromise;

      // Parse out interleaved metadata blocks and audio payload bytes.
      const extractedAudio: Buffer[] = [];
      const extractedMeta: Buffer[] = [];
      let cursor = 0;
      while (cursor < raw.length) {
        const audioLen = Math.min(ICY_METAINT, raw.length - cursor);
        extractedAudio.push(raw.subarray(cursor, cursor + audioLen));
        cursor += audioLen;
        if (cursor >= raw.length) break;
        const blocks = raw[cursor];
        const metaLen = 1 + blocks * 16;
        if (cursor + metaLen > raw.length) {
          throw new Error('Incomplete ICY metadata block in stream');
        }
        extractedMeta.push(raw.subarray(cursor, cursor + metaLen));
        cursor += metaLen;
      }

      const audioBytes = Buffer.concat(extractedAudio);
      assert.equal(audioBytes.equals(Buffer.concat([audioA, audioB])), true);
      assert.equal(extractedMeta.length, 3);
      assert.equal(extractedMeta[0].equals(meta1), true);
      assert.ok(extractedMeta[0].toString('utf8').includes("StreamTitle='First Song - First Artist';"));
      assert.equal(extractedMeta[1].equals(emptyMeta), true);
      assert.equal(extractedMeta[2].equals(meta2), true);
      assert.ok(extractedMeta[2].toString('utf8').includes("StreamTitle='Second Song - Second Artist';"));
    } finally {
      await stream.close();
    }
  } finally {
    hub.close();
    await closeServer(server);
  }
});
