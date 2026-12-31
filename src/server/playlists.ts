import type { IncomingMessage } from 'node:http';
import type { TLSSocket } from 'node:tls';
import type {
  BrowserIngestStatus,
  EnvConfig,
  GmodUrls,
  PlaybackState,
} from '../types.js';

export function sanitizeHeaderValue(value: string, maxLen = 128): string {
  const cleaned = String(value ?? '')
    // Remove CR, LF, control characters, and DEL.
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim();
  return cleaned.slice(0, Math.max(0, maxLen));
}

function firstHeaderValue(header: string | string[] | undefined): string {
  if (Array.isArray(header)) {
    header = header[0];
  }
  if (!header) {
    return '';
  }
  const comma = header.indexOf(',');
  const first = comma >= 0 ? header.slice(0, comma) : header;
  return first.trim();
}

export function resolvePublicOrigin(
  req: IncomingMessage,
  env: Pick<EnvConfig, 'publicUrl' | 'trustProxy'>,
): string {
  const configured = (env.publicUrl || '').trim().replace(/\/+$/, '');
  if (configured.length > 0) {
    return configured;
  }

  let proto = '';
  let host = '';

  if (env.trustProxy) {
    const forwardedProto = firstHeaderValue(req.headers['x-forwarded-proto']).toLowerCase();
    if (forwardedProto === 'http' || forwardedProto === 'https') {
      proto = forwardedProto;
    }
    host = sanitizeHeaderValue(firstHeaderValue(req.headers['x-forwarded-host']), 255);
  }

  if (!proto) {
    const encrypted = Boolean(
      (req.socket as TLSSocket | undefined)?.encrypted === true,
    );
    proto = encrypted ? 'https' : 'http';
  }

  if (!host) {
    const hostHeader = Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host;
    host = sanitizeHeaderValue(hostHeader || 'localhost:3000', 255) || 'localhost:3000';
  }

  return `${proto}://${host}`.replace(/\/+$/, '');
}

export function buildGmodUrls(origin: string): GmodUrls {
  const base = origin.trim().replace(/\/+$/, '');
  return {
    origin: base,
    pls: `${base}/stream.pls`,
    m3u: `${base}/stream.m3u`,
    mp3: `${base}/stream.mp3`,
    webpage: `${base}/`,
    tvWebpage: `${base}/?tv=1`,
  };
}

export function formatNowPlayingTitle(
  stationName: string,
  playback: PlaybackState,
  browserIngest?: BrowserIngestStatus,
): string {
  if (browserIngest?.active) {
    const title = browserIngest.title.trim();
    if (title.length > 0) {
      const artist = browserIngest.artist.trim();
      return sanitizeHeaderValue(artist.length > 0 ? `${artist} - ${title}` : title);
    }
    const label = browserIngest.label.trim();
    if (label.length > 0) {
      return sanitizeHeaderValue(`${label} | ${stationName || 'GMod Spotify Radio'}`);
    }
  }

  if (playback.track && playback.track.name && !playback.stopped) {
    const name = playback.track.name.trim();
    const artists = (playback.track.artistNames ?? [])
      .map((artist) => String(artist ?? '').trim())
      .filter((artist) => artist.length > 0)
      .join(', ');
    const raw = artists.length > 0 ? `${artists} - ${name}` : name;
    const title = sanitizeHeaderValue(raw, 200);
    if (title.length > 0) {
      return title;
    }
  }

  const station = sanitizeHeaderValue(stationName || 'GMod Spotify Radio', 128);
  return station.length > 0 ? station : 'GMod Spotify Radio';
}

export function generatePlsPlaylist(streamUrl: string, title: string): string {
  const cleanUrl = sanitizeHeaderValue(streamUrl, 2048);
  const cleanTitle = sanitizeHeaderValue(title, 200) || 'GMod Spotify Radio';
  return (
    '[playlist]\r\n' +
    'NumberOfEntries=1\r\n' +
    `File1=${cleanUrl}\r\n` +
    `Title1=${cleanTitle}\r\n` +
    'Length1=-1\r\n' +
    'Version=2\r\n'
  );
}

export function generateM3uPlaylist(streamUrl: string, title: string): string {
  const cleanUrl = sanitizeHeaderValue(streamUrl, 2048);
  const cleanTitle = sanitizeHeaderValue(title, 200) || 'GMod Spotify Radio';
  return `#EXTM3U\r\n#EXTINF:-1,${cleanTitle}\r\n${cleanUrl}\r\n`;
}
