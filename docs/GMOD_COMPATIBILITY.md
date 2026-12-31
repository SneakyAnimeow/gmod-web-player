# Garry's Mod Media Player Redux Compatibility

This document is a source-verified technical analysis of how **Garry's Mod Media Player Redux**
([Steam Workshop `3001397905`](https://steamcommunity.com/sharedfiles/filedetails/?id=3001397905),
GitHub [`PurrCoding/gm-mediaplayer`](https://github.com/PurrCoding/gm-mediaplayer)) handles
network audio, and why this project is designed the way it is.

**TL;DR:** In Garry's Mod, always paste the playlist URL **`/stream.pls`** (or `/stream.m3u`)
into Media Player Redux. Do **not** paste `/stream.mp3` directly, and do **not** use plain
website URLs unless your GMod server explicitly enables `mediaplayer_allow_webpages 1`.

---

## 1. URL Validation Gate (`sv_requests.lua` & `sh_cvars.lua`)

Media Player Redux does not hand arbitrary URLs to a browser or BASS. Every URL submitted to
the server is first validated against a registry of built-in services.

- `mediaplayer_allow_webpages` defaults to **`0`** (`sh_cvars.lua`).
- With the default value, plain websites such as `https://example.com/` are rejected with
  **`Invalid URL`**.
- A URL is accepted only when it matches the `Match(url)` method of one of the registered
  services (`shoutcast`, `audiofile`, `webpage`, `directmedia`, ...).
- The `webpage` service is only consulted when `mediaplayer_allow_webpages` is enabled.

This is why our Admin Panel and public player promote **`/stream.pls`**: it matches the
`shoutcast` service by extension and works on every default GMod server.

---

## 2. Service Compatibility Matrix

The table below compares the actual Lua services shipped with Media Player Redux against
the endpoints served by this project.

| Service | Prefix / Match | Accepted URL | Plays via | Timed? | 3D Audio / FFT | Works on default servers | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **`shoutcast`** | `scr` | URL containing `.pls` or `.m3u` (**not** `.m3u8`) | **BASS** (`sound.PlayURL`) | **No** (`IsTimed() = false`, `SyncTime()` no-op) | **Yes** — true 3D spatial audio + 28-band FFT + `● LIVE` overlay | **Yes** (`mediaplayer_allow_webpages 0`) | **Recommended.** Never auto-skips. |
| `audiofile` | `af` | Direct `.mp3`, `.ogg`, `.wav` | BASS (`sound.PlayURL`) | **Yes** (inherited from `base/shared.lua`) | Yes (when it plays) | Yes | **LIVE STREAM TRAP** — see below. |
| `webpage` | `www` | `/` or `/?tv=1` | DHTML Chromium (`browser:OpenURL`) + HTML5 `<audio>` | No (`IsTimed() = false` from `resource/shared.lua`) | No (no 3D falloff) | **No** — requires `mediaplayer_allow_webpages 1` | TV screen mode: album art, title, progress, canvas visualizer. |
| `directmedia` | `dm5` | `.m3u8` / `.mpd` | Chromium + `hls.js` | No | No | Requires webpage/CEF support | Higher latency, requires x86-64 Chromium + codecs. |

### 2.1 `shoutcast` (`scr`) — Recommended

- `Match(url)` accepts any URL containing **`.pls`** or **`.m3u`** (it does **not** match
  `.m3u8`, so `.m3u` is fine while HLS URLs are not mistaken for SHOUTcast).
- The service explicitly overrides:
  - `SERVICE:IsTimed()` → `return false`
  - `SERVICE:SyncTime()` → no-op
- Because the stream is never treated as a timed track, Media Player Redux **never
  auto-skips** it, no matter how long it plays.
- Audio is played through GMod's native **BASS audio engine** (`sound.PlayURL`), which gives:
  - **True 3D spatial audio** (`mediaplayer_3daudio 1`) and proximity attenuation
    around the in-game speaker/TV entity.
  - A live **28-band FFT spectrum visualizer**.
  - The **`● LIVE`** overlay.
- Works on **both 32-bit and x86-64 Garry's Mod** without GModPatchTool or any CEF codec
  fix, because BASS decodes the MP3 directly.
- Works on **default GMod servers** (`mediaplayer_allow_webpages 0`).

`shoutcast:PreRequest()` first probes the stream with
`sound.PlayURL(url, "noplay noblock")`; see section 4 for why the stream must always
contain audio frames.

**Our URLs:**
- `/stream.pls` — `[playlist]` containing `File1=<origin>/stream.mp3`, `Length1=-1`
- `/stream.m3u` — `#EXTM3U` / `#EXTINF:-1,<title>` / `<origin>/stream.mp3`

Both playlists embed the current `StationName` or `Artist - Track` as the title and
resolve their `<origin>` from `PUBLIC_URL`, or from the request `Host` / `X-Forwarded-*`
headers when `TRUST_PROXY=true`.

### 2.2 `audiofile` (`af`) — Live Stream Trap

- `audiofile` handles direct `.mp3`, `.ogg`, and `.wav` files.
- It inherits `IsTimed() == true` from `base/shared.lua`.
- For an infinite live MP3 stream, BASS `channel:GetLength()` returns **`0`** (or `-1`).
- On the server's `MEDIAPLAYER:Think()` tick, the check `time > duration` (with
  `duration > 0`) fires, calling `self:OnMediaFinished()` — Media Player Redux
  **immediately skips/kills the stream**.
- **Therefore: always give Media Player Redux `/stream.pls` or `/stream.m3u` (which point
  to `/stream.mp3`), never `/stream.mp3` directly.** `/stream.mp3` is intended for VLC,
  browsers, and the web player's `<audio>` element.

### 2.3 `webpage` (`www`) — TV Screen Mode

- Only accepted when the GMod server enables **`mediaplayer_allow_webpages 1`**.
- Inherits `IsTimed() == false` from `resource/shared.lua`, so it does not auto-skip.
- Opens our public Now-Playing page (`/` or `/?tv=1` for the clean 16:9 kiosk layout) in
  DHTML Chromium via `browser:OpenURL`.
- Displays live album art, artist/title, progress bar, and a canvas visualizer, while the
  page plays `/stream.mp3` through an HTML5 `<audio>` element.
- **Volume limitation:** `webpage.lua` does not implement `SetVolume`, so Media Player
  Redux's volume control and 3D distance falloff cannot control playback volume. Control
  volume on the page itself or via Spotify. There is also no 3D spatial audio and no FFT
  data for the in-game visualizer.
- Requires x86-64 Garry's Mod with working Chromium media codecs (HTML5 MP3 playback).

### 2.4 `directmedia` (`dm5`) — HLS/DASH

- Matches `.m3u8` / `.mpd` URLs and plays them in Chromium using `hls.js`.
- Live (`IsTimed() == false`), but has higher latency, no 3D audio, and requires x86-64
  Chromium with working codec support. This project does not expose HLS; prefer
  `/stream.pls`.

---

## 3. Why the Spotify Web Playback SDK Cannot Run Inside GMod

Spotify's Web Playback SDK requires HTML5 Encrypted Media Extensions (EME) with the
proprietary **Widevine CDM (`com.widevine.alpha`)**. Garry's Mod's embedded
CEF/Chromium strips proprietary Widevine binaries, so the Widevine license handshake always
fails inside the game — even on servers that allow webpages.

This project avoids the problem entirely:

1. **`go-librespot`** runs server-side as a Spotify Connect speaker, authenticated with
   **your** Spotify Premium account. It decrypts Spotify audio and outputs 44.1 kHz stereo
   PCM (`s16le`) to a Unix FIFO (`DATA_DIR/spotify.fifo`).
2. **`PcmPacer`** reads the FIFO and emits a real-time 20 ms paced PCM stream, inserting
   silence (or an optional test tone) whenever Spotify is idle.
3. **FFmpeg** encodes that PCM to a standard non-DRM CBR MP3 stream.
4. **`StreamHub`** fans the MP3 stream out to every listener over standard HTTP.

The result is a plain Icecast/SHOUTcast-style MP3 stream: GMod's BASS engine can decode it
on any platform, and **every player on the GMod server hears synchronized audio** without
needing their own Spotify account or client.

---

## 4. HTTP & Encoding Requirements for GMod BASS (`sound.PlayURL`)

### 4.1 24/7 continuous audio frames

`shoutcast:PreRequest()` tests the stream with `sound.PlayURL(url, "noplay noblock")`. If
no MP3 frames arrive because Spotify is paused, idle, or not yet paired, BASS times out and
rejects the request, so the radio never starts.

Our `PcmPacer` ticks every 20 ms and emits exactly **882 stereo frames** (44.1 kHz, s16le,
3528 bytes). When the FIFO has no Spotify audio, it feeds exact real-time silence, so
FFmpeg always produces MP3 frames. GMod connects instantly at any time and never drops due
to silence. The Admin Panel can also enable a soft ambient test tone, which flows through
the same pipeline.

### 4.2 Unchunked, close-delimited HTTP

GMod's BASS HTTP reader expects a classic Icecast2/SHOUTcast wire format. `StreamHub`
therefore:

- Disables Node's chunked encoding (`res.useChunkedEncodingByDefault = false`) and sets
  `Connection: close` with no `Content-Length` — a close-delimited stream.
- Responds with `Content-Type: audio/mpeg` and ICY headers:
  `icy-name`, `icy-genre: Spotify Connect`, `icy-br: <bitrate>`, `icy-pub: 0`.
- Sends `Cache-Control: no-cache, no-store, must-revalidate`, `Pragma: no-cache`,
  `Expires: 0`, and `X-Accel-Buffering: no` (to disable Nginx buffering).
- Sets `TCP_NODELAY` on the connection.
- Supports `HEAD /stream.mp3` for probing clients.

### 4.3 Clean live MP3 frames

The FFmpeg encoder is spawned with:

```
-f s16le -ar 44100 -ac 2 -i pipe:0
-c:a libmp3lame -b:a <128|192|256|320>k -ar 44100 -ac 2
-reservoir 0 -write_xing 0 -id3v2_version 0 -flush_packets 1
-f mp3 pipe:1
```

- `-reservoir 0`, `-write_xing 0`, and `-id3v2_version 0` remove bit-reservoir, Xing
  header, and ID3v2 tag artifacts that can confuse live-stream parsers.
- `-flush_packets 1` delivers MP3 frames immediately instead of buffering.
- On connect, `StreamHub` immediately sends a frame-aligned burst (up to 48 KiB of recent
  audio, trimmed to the first MP3 frame sync) so BASS starts playback and passes
  `PreRequest` right away.

### 4.4 Optional ICY metadata

`StreamHub` sends `icy-metaint: 16000` **only** when the client request includes
`Icy-MetaData: 1`. Every 16,000 bytes of audio it inserts a metadata block containing
`StreamTitle='Artist - Track';` (or the station name when idle). Clients that do not ask
for ICY metadata receive a pure MP3 byte stream with no interleaved metadata.

### 4.5 HTTPS / Reverse Proxy

GMod's BASS needs either:

- plain **`http://`**, or
- **HTTPS with a valid, trusted TLS certificate** (Let's Encrypt, etc.). Self-signed
  certificates are rejected.

If you terminate TLS in front of the app, disable proxy buffering and chunked encoding so
the stream reaches BASS as a live close-delimited stream.

#### Nginx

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

        # Critical for GMod/BASS live MP3 streaming:
        proxy_buffering off;
        proxy_cache off;
        chunked_transfer_encoding off;
    }
}
```

#### Caddy

```caddy
radio.example.com {
    reverse_proxy 127.0.0.1:3000 {
        flush_interval -1
    }
}
```

Set `PUBLIC_URL=https://radio.example.com` (so `/stream.pls` and `/stream.m3u` always
contain the public HTTPS origin) and keep `TRUST_PROXY=true` if you rely on forwarded
headers instead.

---

## 5. Spotify Playback Backends & `aes key code 1` on VPS

Spotify playback can be sourced three different ways. **All three feed the exact same
GMod BASS-compatible `/stream.pls` / `/stream.m3u` / `/stream.mp3` pipeline** described
above, so Media Player Redux compatibility is identical regardless of the source.

| Backend | How audio enters the app | Best for | Limitations |
| --- | --- | --- | --- |
| **`go-librespot`** (default) | Spotify Connect speaker → PCM FIFO → PcmPacer → FFmpeg | Residential IPs, eligible accounts | Cloud VPS IPs and some newer accounts get a server-side `failed retrieving aes key with code 1` refusal from Spotify; not fixable client-side |
| **Official `Spotify Soloist`** (`spotify/soloist`) | Official Spotify playback engine → PulseAudio null sink (`gmod_radio_sink.monitor`) → `parec` → FFmpeg | 100% headless VPS, Jam & Lossless | Requires Spotify Premium + Soloist developer API key; builds expire after 90 days; initial pairing must happen from LAN/local session (copy `data/soloist` to the VPS) |
| **Browser Tab Audio Bridge** | Chrome/Edge tab (`open.spotify.com`, shows as "Web Player (Chrome)") captures tab audio → WebSocket `WS /api/admin/ingest` → FFmpeg | Fastest VPS setup, zero extra binaries, immune to `code 1` | Browser tab must stay open and sharing; convenient manual/desktop-assisted operation |

### `aes key code 1` on VPS IPs

`go-librespot` relies on Spotify's librespot protocol to obtain the track's AES decryption key.
Spotify increasingly refuses that request with **`failed retrieving aes key with code 1`** for
cloud/datacenter IP ranges and newer accounts. This happens server-side during key retrieval,
before any audio is decoded, so it is not a bug in `go-librespot`, this project, or GMod.

Workarounds:

1. **Browser Tab Audio Bridge** — `/admin` → **Broadcast Browser Tab** → pick the Spotify tab
   with **Share tab audio** checked. Streams live PCM to `/api/admin/ingest`. No binaries, works
   on any VPS.
2. **Spotify Soloist** — install the official binary at `./bin/soloist`, run
   `./scripts/setup-soloist-vps.sh` on Debian/Ubuntu (creates the headless PulseAudio
   `gmod_radio_sink` null sink and monitor), then select **Spotify Soloist** in `/admin` and
   paste the API key.

---

## 6. Quick Reference

| Goal | URL | Requirements |
| --- | --- | --- |
| GMod radio with 3D audio, FFT, no auto-skip | `http://<host>:3000/stream.pls` | None — works on default servers |
| Alternative playlist | `http://<host>:3000/stream.m3u` | None |
| In-game TV screen with album art | `http://<host>:3000/?tv=1` | GMod server `mediaplayer_allow_webpages 1`, x86-64 Chromium |
| Web player (browser) | `http://<host>:3000/` | Any modern browser |
| VLC / external player | `http://<host>:3000/stream.mp3` | **Never paste into GMod** |
| Admin panel | `http://<host>:3000/admin` | `ADMIN_PASSWORD` recommended |
