import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { WebSocketServer } from 'ws';
import { DEFAULT_SETTINGS } from '../src/config.js';
import { parseSpotifyUri } from '../src/spotify/librespotClient.js';
import { LibrespotManager } from '../src/spotify/librespotManager.js';
import type { EnvConfig } from '../src/types.js';

interface RecordedRequest {
  method: string;
  path: string;
  body: unknown;
}

interface MockLibrespot {
  port: number;
  requests: RecordedRequest[];
  setAuthCode: (payload: Record<string, unknown> | null) => void;
  setStatus: (payload: Record<string, unknown> | null) => void;
  broadcast: (event: unknown) => void;
  close: () => Promise<void>;
}

async function startMockLibrespot(): Promise<MockLibrespot> {
  const requests: RecordedRequest[] = [];
  let authCodePayload: Record<string, unknown> | null = null;
  let statusPayload: Record<string, unknown> | null = null;

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on('end', () => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: unknown = null;
      if (raw.trim().length > 0) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = raw;
        }
      }
      requests.push({ method: req.method ?? '', path: url.pathname, body });

      if (req.method === 'GET' && url.pathname === '/auth/code') {
        if (!authCodePayload) {
          res.writeHead(204);
          res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(authCodePayload));
        }
        return;
      }

      if (req.method === 'GET' && url.pathname === '/status') {
        if (!statusPayload) {
          res.writeHead(204);
          res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(statusPayload));
        }
        return;
      }

      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200);
        res.end();
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });

  const wss = new WebSocketServer({ server, path: '/events' });

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address && typeof address === 'object') {
        resolve(address.port);
      } else {
        reject(new Error('Mock librespot server did not bind to a TCP port'));
      }
    });
  });

  const broadcast = (event: unknown): void => {
    const text = JSON.stringify(event);
    for (const client of wss.clients) {
      if (client.readyState === 1) {
        client.send(text);
      }
    }
  };

  const close = async (): Promise<void> => {
    for (const client of wss.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });
    await new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  };

  return {
    port,
    requests,
    setAuthCode: (payload) => {
      authCodePayload = payload;
    },
    setStatus: (payload) => {
      statusPayload = payload;
    },
    broadcast,
    close,
  };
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

function makeEnv(port: number, tempDir: string): EnvConfig {
  return {
    host: '127.0.0.1',
    port: 0,
    publicUrl: '',
    trustProxy: true,
    adminPassword: '',
    sessionSecret: 'test-secret',
    dataDir: tempDir,
    librespotConfigDir: path.join(tempDir, 'librespot'),
    soloistDataDir: path.join(tempDir, 'soloist'),
    fifoPath: path.join(tempDir, 'spotify.fifo'),
    ffmpegPath: 'ffmpeg',
    librespotPath: '/unused-for-external-mode',
    librespotApiHost: '127.0.0.1',
    librespotApiPort: port,
    librespotExternal: true,
    soloistPath: '/unused-for-external-mode',
    soloistWsHost: '127.0.0.1',
    soloistWsPort: 9090,
    soloistExternal: false,
    soloistAudioCapture: 'disabled',
  };
}

test('parseSpotifyUri normalizes URIs and open.spotify.com URLs', () => {
  assert.equal(
    parseSpotifyUri('spotify:track:4cOdK2wGLETKBW3PvgPWqT'),
    'spotify:track:4cOdK2wGLETKBW3PvgPWqT',
  );
  assert.equal(
    parseSpotifyUri('https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT?si=1234'),
    'spotify:track:4cOdK2wGLETKBW3PvgPWqT',
  );
  assert.equal(
    parseSpotifyUri(
      'https://open.spotify.com/intl-pl/playlist/37i9dQZF1DXcBWIGoYBM5M?si=xyz',
    ),
    'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M',
  );

  const invalid = [
    '',
    '   ',
    'not-a-uri',
    'spotify:unknown:abc',
    'https://example.com/track/4cOdK2wGLETKBW3PvgPWqT',
    'http://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT',
  ];
  for (const input of invalid) {
    assert.equal(parseSpotifyUri(input), null, `expected null for ${JSON.stringify(input)}`);
  }
});

test('LibrespotManager external mode integrates with mock go-librespot over HTTP + WebSocket', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gmod-librespot-test-'));
  const mock = await startMockLibrespot();
  const env = makeEnv(mock.port, tempDir);
  const manager = new LibrespotManager(env, { ...DEFAULT_SETTINGS });

  try {
    // -----------------------------------------------------------------------
    // Phase 1: device pairing
    // -----------------------------------------------------------------------
    const pairingUrl = 'https://spotify.com/pair?code=ABCD-1234';
    mock.setAuthCode({
      url: pairingUrl,
      code: 'ABCD-1234',
      expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    });
    mock.setStatus(null); // 204 Not authenticated yet.

    await manager.start();
    await waitFor(
      () => manager.getDeviceAuth()?.code === 'ABCD-1234' && manager.getDaemonState() === 'waiting_auth',
      'device auth code and waiting_auth state',
    );
    const deviceAuth = manager.getDeviceAuth();
    assert.ok(deviceAuth);
    assert.equal(deviceAuth.code, 'ABCD-1234');
    assert.equal(deviceAuth.url, pairingUrl);
    assert.equal(manager.getDaemonState(), 'waiting_auth');

    // -----------------------------------------------------------------------
    // Phase 2: paired and playing
    // -----------------------------------------------------------------------
    const track = {
      uri: 'spotify:track:4cOdK2wGLETKBW3PvgPWqT',
      name: 'Mock Track Name',
      artist_names: ['Mock Artist'],
      album_name: 'Mock Album',
      album_cover_url: 'https://i.scdn.co/image/mock',
      position: 1000,
      duration: 210000,
    };
    let statusPayload: Record<string, unknown> = {
      stopped: false,
      paused: false,
      buffering: false,
      username: 'mock-user',
      device_id: 'mock-device',
      device_name: 'GMod Radio',
      device_type: 'speaker',
      context_uri: 'spotify:playlist:mock',
      context_name: 'Mock Context',
      volume: 50,
      volume_steps: 100,
      repeat_context: false,
      repeat_track: false,
      shuffle_context: false,
      track,
    };

    mock.setAuthCode(null); // 204: no longer waiting for auth.
    mock.setStatus(statusPayload);
    mock.broadcast({ type: 'metadata', data: track });
    mock.broadcast({ type: 'playing' });

    await waitFor(
      () =>
        manager.getDaemonState() === 'ready' &&
        manager.getDeviceAuth() === null &&
        manager.getPlaybackState().track?.name === 'Mock Track Name',
      'ready state with track metadata',
    );
    assert.equal(manager.getDaemonState(), 'ready');
    assert.equal(manager.getDeviceAuth(), null);
    assert.equal(manager.getPlaybackState().track?.name, 'Mock Track Name');
    assert.deepEqual(manager.getPlaybackState().track?.artistNames, ['Mock Artist']);

    // -----------------------------------------------------------------------
    // Phase 3: playback event forwarding
    // -----------------------------------------------------------------------
    const playbackEvents: string[] = [];
    manager.on('playbackEvent', (evt: string) => {
      playbackEvents.push(evt);
    });

    statusPayload = { ...statusPayload, paused: true };
    mock.setStatus(statusPayload);
    mock.broadcast({ type: 'paused' });
    await waitFor(
      () => playbackEvents.includes('paused') && manager.getPlaybackState().paused === true,
      'paused playback event and state',
    );

    const seekTrack = { ...track, position: 45000 };
    statusPayload = { ...statusPayload, track: seekTrack };
    mock.setStatus(statusPayload);
    mock.broadcast({ type: 'seek', data: { position: 45000 } });
    await waitFor(
      () =>
        playbackEvents.includes('seek') &&
        manager.getPlaybackState().track?.positionMs === 45000,
      'seek playback event and position update',
    );
    assert.ok(playbackEvents.indexOf('paused') >= 0);
    assert.ok(playbackEvents.indexOf('seek') > playbackEvents.indexOf('paused'));
    assert.equal(manager.getPlaybackState().paused, true);
    assert.equal(manager.getPlaybackState().track?.positionMs, 45000);

    // -----------------------------------------------------------------------
    // Phase 4: remote REST controls
    // -----------------------------------------------------------------------
    const client = manager.getClient();
    const requestStart = mock.requests.length;

    await client.playUri('https://open.spotify.com/track/ABC123');
    await client.playPause();
    await client.next();
    await client.prev();
    await client.seek(45000);
    await client.setVolume(80);
    await client.setShuffle(true);
    await client.setRepeatContext(true);
    await client.setRepeatTrack(false);

    const postRequests = mock.requests.slice(requestStart).filter((r) => r.method === 'POST');
    assert.deepEqual(postRequests, [
      {
        method: 'POST',
        path: '/player/play',
        body: { uri: 'spotify:track:ABC123' },
      },
      {
        method: 'POST',
        path: '/player/playpause',
        body: {},
      },
      {
        method: 'POST',
        path: '/player/next',
        body: {},
      },
      {
        method: 'POST',
        path: '/player/prev',
        body: { allow_seeking: true },
      },
      {
        method: 'POST',
        path: '/player/seek',
        body: { position: 45000, relative: false },
      },
      {
        method: 'POST',
        path: '/player/volume',
        body: { volume: 80, relative: false },
      },
      {
        method: 'POST',
        path: '/player/shuffle_context',
        body: { shuffle_context: true },
      },
      {
        method: 'POST',
        path: '/player/repeat_context',
        body: { repeat_context: true },
      },
      {
        method: 'POST',
        path: '/player/repeat_track',
        body: { repeat_track: false },
      },
    ]);
  } finally {
    await manager.stop();
    await mock.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
