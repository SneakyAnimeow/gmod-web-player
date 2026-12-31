import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import type { RunningApp } from '../src/index.js';
import { startApp } from '../src/index.js';
import { findMp3FrameSync } from '../src/audio/streamHub.js';

interface TestApp {
  app: RunningApp;
  baseUrl: string;
  port: number;
  tempDir: string;
  cleanup: () => Promise<void>;
}

async function startTestApp(adminPassword = ''): Promise<TestApp> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gmod-server-test-'));
  const dataDir = path.join(tempDir, 'data');
  const librespotConfigDir = path.join(dataDir, 'librespot');
  const fifoPath = path.join(dataDir, 'spotify.fifo');

  const app = await startApp({
    host: '127.0.0.1',
    port: 0,
    dataDir,
    librespotConfigDir,
    fifoPath,
    ffmpegPath: 'ffmpeg',
    librespotPath: '/nonexistent-librespot-for-test',
    publicUrl: '',
    trustProxy: true,
    adminPassword,
    sessionSecret: 'test-session-secret-for-worker-8',
    librespotExternal: false,
    librespotApiHost: '127.0.0.1',
    librespotApiPort: 36789,
  });

  const address = app.server.address();
  if (!address || typeof address !== 'object') {
    await app.stop();
    fs.rmSync(tempDir, { recursive: true, force: true });
    throw new Error('Test server did not expose a TCP port');
  }
  const port = address.port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const cleanup = async (): Promise<void> => {
    try {
      await app.stop();
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  };

  return { app, baseUrl, port, tempDir, cleanup };
}

function waitForMp3Stream(port: number, timeoutMs = 8000): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let combined = Buffer.alloc(0);

    const req = http.get(
      {
        host: '127.0.0.1',
        port,
        path: '/stream.mp3',
        headers: { 'Icy-MetaData': '1' },
      },
      (res) => {
        if (res.statusCode !== 200) {
          cleanup();
          reject(new Error(`Unexpected stream status ${res.statusCode}`));
          return;
        }
        res.on('data', (data: Buffer | string) => {
          if (settled) return;
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
          combined = Buffer.concat([combined, buf]);
          if (findMp3FrameSync(combined) >= 0) {
            cleanup();
            resolve();
          }
        });
        res.on('error', () => {
          // Expected once we destroy the request.
        });
      },
    );

    const timer = setTimeout(() => {
      if (settled) return;
      cleanup();
      reject(new Error(`Timed out waiting for MP3 frames (received ${combined.length} bytes)`));
    }, timeoutMs);

    const onError = (err: Error): void => {
      if (settled) return;
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ECONNRESET') return;
      cleanup();
      reject(err);
    };
    req.on('error', onError);

    let finished = false;
    function cleanup(): void {
      if (finished) return;
      finished = true;
      settled = true;
      clearTimeout(timer);
      req.off('error', onError);
      req.destroy();
    }
  });
}

test('App integration: health, playlists, stream headers, live MP3 stream, and static assets', async () => {
  const testApp = await startTestApp();
  try {
    const { baseUrl, port } = testApp;

    // /health
    {
      const res = await fetch(`${baseUrl}/health`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.ok, true);
      assert.equal(body.daemonState, 'missing_binary');
    }

    // /stream.pls
    {
      const res = await fetch(`${baseUrl}/stream.pls`);
      assert.equal(res.status, 200);
      const contentType = res.headers.get('content-type') ?? '';
      assert.ok(contentType.startsWith('audio/x-scpls'), `unexpected content-type: ${contentType}`);
      const text = await res.text();

      // Media Player Redux's Lua ParsePLS patterns.
      assert.ok(/\[playlist\]/i.test(text), 'PLS missing [playlist]');
      assert.ok(/NumberOfEntries=1/i.test(text), 'PLS missing NumberOfEntries=1');
      assert.ok(
        text.includes(`File1=http://127.0.0.1:${port}/stream.mp3`),
        `PLS missing File1 URL: ${text}`,
      );
      assert.ok(/Title1=.+/i.test(text), 'PLS missing Title1');
      assert.ok(/Length1=-1/i.test(text), 'PLS missing Length1=-1');
      assert.ok(/Version=2/i.test(text), 'PLS missing Version=2');
    }

    // /stream.pls with forwarded proxy headers
    {
      const res = await fetch(`${baseUrl}/stream.pls`, {
        headers: {
          'X-Forwarded-Proto': 'https',
          'X-Forwarded-Host': 'radio.gmod.test',
        },
      });
      assert.equal(res.status, 200);
      const text = await res.text();
      assert.ok(
        text.includes('File1=https://radio.gmod.test/stream.mp3'),
        `PLS did not honor forwarded headers: ${text}`,
      );
    }

    // /stream.m3u
    {
      const res = await fetch(`${baseUrl}/stream.m3u`);
      assert.equal(res.status, 200);
      const contentType = res.headers.get('content-type') ?? '';
      assert.ok(
        contentType.startsWith('audio/x-mpegurl'),
        `unexpected m3u content-type: ${contentType}`,
      );
      const text = await res.text();
      assert.ok(text.includes('#EXTM3U'), 'M3U missing #EXTM3U');
      assert.ok(/#EXTINF:-1,/.test(text), 'M3U missing #EXTINF:-1,');
      assert.ok(
        text.includes(`http://127.0.0.1:${port}/stream.mp3`),
        `M3U missing stream URL: ${text}`,
      );
    }

    // HEAD /stream.mp3
    {
      const res = await fetch(`${baseUrl}/stream.mp3`, { method: 'HEAD' });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'audio/mpeg');
      assert.ok(res.headers.get('icy-name'));
      assert.equal(res.headers.get('icy-br'), '192');
      await res.arrayBuffer();
    }

    // Live GET /stream.mp3 with test tone enabled
    {
      const enableRes = await fetch(`${baseUrl}/api/admin/audio/test-tone`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });
      assert.equal(enableRes.status, 200);
      await enableRes.json();

      await waitForMp3Stream(port);
    }

    // Static assets
    const staticChecks: Array<[string, string]> = [
      ['/', 'text/html; charset=utf-8'],
      ['/admin', 'text/html; charset=utf-8'],
      ['/player.js', 'text/javascript; charset=utf-8'],
      ['/admin.js', 'text/javascript; charset=utf-8'],
    ];
    for (const [route, expectedContentType] of staticChecks) {
      const res = await fetch(`${baseUrl}${route}`);
      assert.equal(res.status, 200, `GET ${route} status`);
      assert.equal(res.headers.get('content-type'), expectedContentType, `GET ${route} content-type`);
      const body = await res.text();
      assert.ok(body.length > 0, `GET ${route} should return content`);
    }
  } finally {
    await testApp.cleanup();
  }
});

test('Admin auth: protection, login cookie, state, settings, test tone, and logout', async () => {
  const testApp = await startTestApp('test-secret-123');
  try {
    const { baseUrl, port } = testApp;

    // auth-status before login
    {
      const res = await fetch(`${baseUrl}/api/admin/auth-status`);
      assert.equal(res.status, 200);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.authEnabled, true);
      assert.equal(body.authenticated, false);
    }

    // Protected state without auth
    {
      const res = await fetch(`${baseUrl}/api/admin/state`);
      assert.equal(res.status, 401);
      await res.arrayBuffer();
    }

    // Login with wrong password
    {
      const res = await fetch(`${baseUrl}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'wrong-password' }),
      });
      assert.equal(res.status, 401);
      await res.arrayBuffer();
    }

    // Login with correct password
    let cookie = '';
    {
      const res = await fetch(`${baseUrl}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'test-secret-123' }),
      });
      assert.equal(res.status, 200);
      const setCookie = res.headers.get('set-cookie') ?? '';
      assert.match(setCookie, /gmod_radio_session=[^;]+; HttpOnly/);
      cookie = setCookie.split(';')[0];
      assert.ok(cookie.startsWith('gmod_radio_session='));
    }

    // Authenticated state endpoint
    {
      const res = await fetch(`${baseUrl}/api/admin/state`, {
        headers: { Cookie: cookie },
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as Record<string, unknown>;
      assert.ok(body.state && typeof body.state === 'object');
      assert.ok(body.urls && typeof body.urls === 'object');
      assert.ok(Array.isArray(body.logs));
    }

    // PATCH settings updates station name and PLS title
    {
      const res = await fetch(`${baseUrl}/api/admin/settings`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookie,
        },
        body: JSON.stringify({ stationName: 'Custom GMod FM' }),
      });
      assert.equal(res.status, 200);
      await res.arrayBuffer();

      const plsRes = await fetch(`${baseUrl}/stream.pls`);
      assert.equal(plsRes.status, 200);
      const plsText = await plsRes.text();
      assert.ok(
        plsText.includes('Title1=Custom GMod FM'),
        `PLS should include updated station name: ${plsText}`,
      );
    }

    // Enable test tone and check public state
    {
      const res = await fetch(`${baseUrl}/api/admin/audio/test-tone`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Cookie: cookie,
        },
        body: JSON.stringify({ enabled: true }),
      });
      assert.equal(res.status, 200);
      const body = (await res.json()) as Record<string, unknown>;
      assert.equal(body.ok, true);
      assert.equal(body.testToneEnabled, true);

      const publicRes = await fetch(`${baseUrl}/api/public/state`);
      assert.equal(publicRes.status, 200);
      const publicBody = (await publicRes.json()) as {
        state: Record<string, unknown>;
        urls: Record<string, unknown>;
      };
      assert.equal(publicBody.state.testToneEnabled, true);
      assert.equal(
        publicBody.urls.mp3,
        `http://127.0.0.1:${port}/stream.mp3`,
      );
    }

    // Logout clears the session cookie
    {
      const res = await fetch(`${baseUrl}/api/admin/logout`, {
        method: 'POST',
        headers: { Cookie: cookie },
      });
      assert.equal(res.status, 200);
      const setCookie = res.headers.get('set-cookie') ?? '';
      assert.ok(setCookie.includes('gmod_radio_session='));
      assert.ok(setCookie.includes('Max-Age=0'));
      await res.arrayBuffer();
    }
  } finally {
    await testApp.cleanup();
  }
});
