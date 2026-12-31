# GMod Web Player

A self-hosted **Spotify Connect → Icecast-style MP3 radio bridge** built for
**Garry's Mod Media Player Redux**, with a public Now-Playing web player and an admin
panel. Anyone on your GMod server can listen in sync — only the host needs Spotify
Premium.

## How It Works

Two parts work together:

1. **GMod-compatible Stream / Web Player**
   - `/stream.mp3` — continuous 24/7 CBR MP3 stream with optional ICY metadata
   - `/stream.pls` and `/stream.m3u` — playlists for Media Player Redux's `shoutcast`
     service (true 3D audio, FFT visualizer, never auto-skips)
   - `/` — public Now-Playing web player (album art, progress, visualizer); `/?tv=1` is
     the clean TV kiosk layout
   - `/admin` — password-protected admin panel (playback controls, pairing, mixer, logs)

2. **Spotify Connect virtual speaker**
   - `go-librespot` runs as a Spotify Connect device using your Spotify account.
   - Its PCM output feeds a **PcmPacer** that emits real-time 44.1 kHz stereo audio and
     inserts silence (or a test tone) when Spotify is idle, so the stream never goes
     empty.
   - FFmpeg encodes the PCM to CBR MP3 and **StreamHub** fans it out to all listeners.

```text
 Spotify App / Phone / Desktop
          │  Spotify Connect
          ▼
 go-librespot (virtual speaker, server-side)
          │  44.1kHz stereo s16le PCM
          ▼
   Unix FIFO (DATA_DIR/spotify.fifo)
          │
          ▼
 PcmPacer (20ms clock + silence/test tone + gain/mute)
          │  44100Hz stereo s16le PCM
          ▼
 FFmpeg (libmp3lame CBR MP3, -reservoir 0 -write_xing 0 -id3v2_version 0 -flush_packets 1)
          │  clean live MP3 frames
          ▼
 StreamHub ──► /stream.mp3  (unchunked, close-delimited, optional ICY metadata)
          ├──► /stream.pls  (recommended for GMod Media Player Redux)
          ├──► /stream.m3u
          ├──► /           (Web Player, ?tv=1 for TV mode)
          └──► SPA + SSE API
                  ▲
 Garry's Mod Media Player Redux (shoutcast service → BASS 3D audio)
```

See [`docs/GMOD_COMPATIBILITY.md`](docs/GMOD_COMPATIBILITY.md) for the full source-verified
analysis of Media Player Redux compatibility, ICY/HTTP wire format, and reverse proxy setup.

---

## Audio Sources (3 Ways to Feed Spotify)

All three options feed the **same** `/stream.pls` / `/stream.m3u` / `/stream.mp3` pipeline, so
Garry's Mod never needs to know which one you chose.

### 1. Browser Audio Bridge (Fastest on VPS — immune to `aes key code 1`)

Use a browser you already have — **no extra binaries, no Spotify developer keys**.

1. Open [`open.spotify.com`](https://open.spotify.com) in **Chrome or Edge** and log in
   (Spotify Web Player natively shows up as **"Web Player (Chrome)"** in Spotify Connect).
2. Open `/admin` and click **Broadcast Browser Tab**.
3. In the picker, select the **Spotify tab** and make sure **Share tab audio** is checked.
4. The browser streams live PCM over WebSocket to `/api/admin/ingest`, which feeds the
   encoder and appears on `/stream.pls` immediately.

Works on any VPS (ARM64 or x86_64) with zero extra binaries. Keep the tab open and playing;
closing the tab or stopping the share ends the audio source (the stream falls back to
silence/test tone, so the GMod radio stays connected).

### 2. Official Spotify Soloist (`spotify/soloist`) — 100% Headless VPS

Spotify's official playback engine — **no `code 1` errors, supports Jam & Lossless**.
Requires a Spotify Premium account and a Soloist developer API key.

1. Download the official `soloist` binary for your architecture (`arm64` or `x64`) from the
   [Spotify for Developers Soloist getting-started guide](https://developer.spotify.com/documentation/soloist/tutorials/getting-started)
   and place it at `./bin/soloist` (or set `SOLOIST_PATH`).
2. On Debian/Ubuntu VPSes, run the headless audio helper (ARM64 and x86_64 supported):
   ```bash
   ./scripts/setup-soloist-vps.sh
   ```
   It installs PulseAudio if needed, starts a user daemon, loads the persistent
   `gmod_radio_sink` null sink, and verifies `gmod_radio_sink.monitor` for capture.
3. In `/admin`, switch **Backend** to **Spotify Soloist** and paste your Soloist API key
   (or run `echo "$KEY" | ./bin/soloist setup-api-key --data-dir ./data/soloist`).
4. **Notes:** Soloist builds expire after **90 days** (re-download when needed), and the
   **initial account pairing must be done from a LAN/local browser session**. To move an
   existing pairing to a VPS, copy the Soloist data directory (default `./data/soloist`,
   e.g. a paired session from your LAN machine) to the server.

See `SOLOIST_*` in [Environment Variables](#environment-variables) for tuning the backend.

### 3. `go-librespot` (Built-in default)

Works great on residential IPs and eligible accounts — it is the default Connect speaker and
needs no browser or developer keys. However, Spotify can refuse to hand over the audio
decryption key on **cloud VPS IPs** and some **newer accounts**, which shows up in the logs as
`failed retrieving aes key with code 1`. That refusal is server-side and cannot be fixed by
reconfiguring `go-librespot` — use **Option 1 (Browser Audio Bridge)** or **Option 2
(Spotify Soloist)** above instead.

---

## Quick Start

### Option 1: Docker Compose (Recommended for VPS / Hosting)

```bash
cp .env.example .env    # optional; edit ADMIN_PASSWORD / PUBLIC_URL
docker compose up -d --build
```

Then open:

- Public player: `http://localhost:3000/`
- Admin panel: `http://localhost:3000/admin`

Data (settings, Spotify credentials, FIFO, session secret) persists in `./data`.
Set `ADMIN_PASSWORD` before exposing the panel publicly.

### Option 2: Local macOS / Linux

Requirements: **Node.js 22+**, **FFmpeg**, and build tools for `go-librespot`.

```bash
# macOS prerequisites
brew install node ffmpeg go git pkg-config libogg libvorbis flac mpg123

# Build latest go-librespot into ./bin/go-librespot
./scripts/setup-librespot.sh

# Install dependencies and build
npm ci
npm run build

# Configure (optional)
cp .env.example .env

# Run
npm start
```

For development with auto-reload: `npm run dev`.

On Debian/Ubuntu, `scripts/setup-librespot.sh` prints the exact `apt-get install` command
for the required libraries (`build-essential git golang-go pkg-config libogg-dev
libvorbis-dev libflac-dev libmpg123-dev libasound2-dev`).

---

## Pairing with Spotify

1. Open the **Admin Panel** at `/admin` (sign in with `ADMIN_PASSWORD` if set).
2. Under **Spotify Connect Pairing**, the default auth mode is **Device Pairing**
   (`device_auth`), recommended for VPS / remote servers.
3. The panel shows a pairing code and a link to Spotify's pair page
   (`https://www.spotify.com/pair`). Open it on your phone or browser (or scan/enter the
   code) and approve the login.
4. Once linked, the server appears in your Spotify app under **Connect to a Device** using
   the configured device name (default **GMod Radio**). Select it and play music; the app
   streams it to your listeners.

**LAN Zeroconf option:** If you prefer local-network mDNS discovery instead of device
pairing, change **Spotify Auth Mode** to **Local Network Discovery (LAN)** (`zeroconf`).
Spotify must be on the same LAN. In Docker, Zeroconf needs host networking (see the
commented `network_mode: host` note in `docker-compose.yml`).

**No Spotify yet?** Use **Enable Test Audio Tone** in the Admin Panel to test the full
stream pipeline immediately.

---

## Playing in Garry's Mod

1. Subscribe to Media Player Redux on the Steam Workshop and place a Media Player or TV
   entity in-game.
2. Copy the **`.pls` URL** from the Admin Panel or public player (e.g.
   `http://your-host:3000/stream.pls`). If you use a reverse proxy, set `PUBLIC_URL` so the
   generated URL uses your public origin.
3. Paste it into Media Player Redux and press play. It uses the `shoutcast` service: BASS
   audio, 3D spatial sound, FFT visualizer, `● LIVE`, and no auto-skip. Works on both
   32-bit and x86-64 GMod with no CEF codec patch.

**Important:** Do **not** paste `/stream.mp3` directly — Media Player Redux's `audiofile`
service treats it as a timed file, sees duration `0`, and skips it immediately. Always use
`/stream.pls` (or `/stream.m3u`).

**TV screen mode (optional):** Use `http://your-host:3000/?tv=1` if the GMod server sets
`mediaplayer_allow_webpages 1`. It shows live album art and a visualizer in Chromium; volume
is controlled on the page/Spotify rather than via Media Player's 3D falloff.

---

## Reverse Proxy (HTTPS)

GMod BASS accepts plain `http://` or HTTPS with a trusted certificate (no self-signed
certs). Disable buffering and chunked transfer encoding for the live stream.

### Nginx

```nginx
server {
    listen 443 ssl http2;
    server_name radio.example.com;

    ssl_certificate     /etc/letsencrypt/live/radio.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/radio.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header Connection "";

        proxy_buffering off;
        proxy_cache off;
        chunked_transfer_encoding off;
    }
}
```

### Caddy

```caddy
radio.example.com {
    reverse_proxy 127.0.0.1:3000 {
        flush_interval -1
    }
}
```

Set `PUBLIC_URL=https://radio.example.com` when behind a proxy so `/stream.pls` and
`/stream.m3u` contain the public HTTPS URL. Keep `TRUST_PROXY=true` (default) to honor
`X-Forwarded-Proto` / `X-Forwarded-Host` when `PUBLIC_URL` is empty.

---

## Environment Variables

All variables can be set in `.env` or the process environment (Docker Compose passes the
ones listed in `docker-compose.yml`).

| Variable | Default | Description |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | HTTP bind address |
| `PORT` | `3000` | HTTP listen port (Compose maps `${PORT:-3000}:3000`) |
| `PUBLIC_URL` | *(empty)* | Public base URL used in generated `/stream.pls` and `/stream.m3u`. When empty, derived from the request `Host` / `X-Forwarded-*` headers. Example: `https://radio.example.com` |
| `TRUST_PROXY` | `true` | Trust `X-Forwarded-Proto` / `X-Forwarded-Host` from Nginx, Caddy, Cloudflare. Set `false` or `0` to disable |
| `ADMIN_PASSWORD` | *(empty)* | Admin panel password. Empty disables login (**not recommended** on public hosts) |
| `SESSION_SECRET` | *(auto-generated)* | Secret used to sign admin session cookies. If unset, generated and stored in `DATA_DIR/.session_secret` |
| `DATA_DIR` | `./data` | Persistent settings, Spotify credentials, FIFO, and session secret (`/app/data` in Docker) |
| `FFMPEG_PATH` | `ffmpeg` | Path to the FFmpeg binary (`/usr/bin/ffmpeg` in Docker) |
| `LIBRESPOT_PATH` | auto-detect | Path to `go-librespot`. Auto-detects `./bin/go-librespot`, then `go-librespot` on `PATH` (`/usr/local/bin/go-librespot` in Docker) |
| `LIBRESPOT_API_HOST` | `127.0.0.1` | Bind address of go-librespot's internal HTTP API |
| `LIBRESPOT_API_PORT` | `3678` | Port of go-librespot's internal HTTP API |
| `LIBRESPOT_EXTERNAL` | `false` | Set `true` if you run go-librespot yourself instead of letting the app manage it |
| `LIBRESPOT_FIFO_PATH` | `DATA_DIR/spotify.fifo` | Override the PCM FIFO path |
| `SOLOIST_PATH` | auto-detect | Path to the official Spotify `soloist` binary. Auto-detects `./bin/soloist`, then `soloist` on `PATH` |
| `SOLOIST_WS_HOST` | `127.0.0.1` | Bind address of Soloist's internal WebSocket API |
| `SOLOIST_WS_PORT` | `9090` | Port of Soloist's internal WebSocket API |
| `SOLOIST_EXTERNAL` | `false` | Set `true` if you run Soloist yourself instead of letting the app manage it |
| `SOLOIST_AUDIO_CAPTURE` | `auto` | Audio capture mode for Soloist on headless Linux PulseAudio/PipeWire: `auto`, `parec`, or `disabled` |

---

## HTTP Endpoints

| Route | Description |
| --- | --- |
| `GET /` or `/player` | Public Now-Playing web player (`/?tv=1` for TV kiosk mode) |
| `GET /admin` | Admin panel (protected when `ADMIN_PASSWORD` is set) |
| `GET /stream.mp3` (`HEAD` supported) | Live MP3 stream — browsers/VLC only, **not** for GMod `audiofile` |
| `GET /stream.pls` | GMod playlist pointing at `/stream.mp3` (**recommended**) |
| `GET /stream.m3u` | Alternative M3U playlist pointing at `/stream.mp3` |
| `GET /health` | Health check JSON (`ok`, uptime, encoder/daemon/listener state) |
| `GET /api/public/state`, `/api/public/events` | Public state snapshot and SSE stream |
| `WS /api/admin/ingest` | Protected WebSocket ingest for the **Broadcast Browser Tab** audio bridge (live PCM from browser tab capture) |
| `/api/admin/*` | Protected admin API (state, settings, playback, pairing, mixer, logs) |

---

## Documentation

- [`docs/GMOD_COMPATIBILITY.md`](docs/GMOD_COMPATIBILITY.md) — Media Player Redux source
  analysis: service matrix, URL validation, why `/stream.pls` is required, ICY/HTTP/BASS
  requirements, and reverse proxy configs.
