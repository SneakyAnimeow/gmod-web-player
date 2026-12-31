import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import type { ListenerSummary, Mp3Bitrate } from '../types.js';

export const ICY_METAINT = 16000;

const MAX_ICY_META_PAYLOAD = 255 * 16; // 4080 bytes
const DEFAULT_BURST_BYTES = 48 * 1024;
const DEFAULT_MAX_QUEUE_BYTES = 512 * 1024;
const EMPTY_META_BLOCK = Buffer.from([0]);

export function buildIcyMetadataBlock(streamTitle: string): Buffer {
  if (!streamTitle) return Buffer.from([0]);

  const clean = streamTitle.replace(/[\r\n]/g, ' ').replace(/'/g, '\u2019').trim();
  const prefix = "StreamTitle='";
  const suffix = "';";
  const prefixBuf = Buffer.from(prefix, 'utf8');
  const suffixBuf = Buffer.from(suffix, 'utf8');

  let titleBuf = Buffer.from(clean, 'utf8');
  const maxTitleBytes = Math.max(
    0,
    MAX_ICY_META_PAYLOAD - prefixBuf.length - suffixBuf.length,
  );
  if (titleBuf.length > maxTitleBytes) {
    // Back up past any split multi-byte UTF-8 sequence before truncating.
    let end = maxTitleBytes;
    while (end > 0 && (titleBuf[end] & 0xc0) === 0x80) {
      end -= 1;
    }
    titleBuf = titleBuf.subarray(0, end);
  }

  const payload = Buffer.concat([prefixBuf, titleBuf, suffixBuf]);
  const blocks = Math.ceil(payload.length / 16);
  const buf = Buffer.alloc(1 + blocks * 16);
  buf[0] = blocks;
  payload.copy(buf, 1);
  return buf;
}

export function findMp3FrameSync(buf: Buffer): number {
  for (let i = 0; i <= buf.length - 4; i += 1) {
    if (
      buf[i] === 0xff &&
      (buf[i + 1] & 0xe0) === 0xe0 &&
      (buf[i + 1] & 0x18) === 0x18 &&
      (buf[i + 1] & 0x06) === 0x02 &&
      (buf[i + 2] & 0xf0) !== 0xf0 &&
      (buf[i + 2] & 0x0c) !== 0x0c
    ) {
      return i;
    }
  }
  return -1;
}

export interface StreamHubOptions {
  stationName: string;
  mp3Bitrate: Mp3Bitrate;
  burstBytes?: number;
  maxQueueBytes?: number;
}

interface ClientState {
  id: string;
  remoteAddress: string;
  userAgent: string;
  connectedAt: number;
  bytesSent: number;
  icyMeta: boolean;
  res: ServerResponse;
  req: IncomingMessage;
  icyAudioBytes: number;
  lastSentTitle: string | null;
  closed: boolean;
}

export class StreamHub extends EventEmitter {
  private stationName: string;
  private mp3Bitrate: Mp3Bitrate;
  private streamTitle = '';

  private readonly burstBytes: number;
  private readonly maxQueueBytes: number;
  private burst: Buffer = Buffer.alloc(0);

  private readonly clients = new Map<string, ClientState>();

  constructor(options: StreamHubOptions) {
    super();
    this.stationName = options.stationName;
    this.mp3Bitrate = options.mp3Bitrate;
    const burstBytes = options.burstBytes ?? DEFAULT_BURST_BYTES;
    this.burstBytes = Number.isFinite(burstBytes) ? Math.max(0, Math.floor(burstBytes)) : DEFAULT_BURST_BYTES;
    const maxQueueBytes = options.maxQueueBytes ?? DEFAULT_MAX_QUEUE_BYTES;
    this.maxQueueBytes = Number.isFinite(maxQueueBytes)
      ? Math.max(0, Math.floor(maxQueueBytes))
      : DEFAULT_MAX_QUEUE_BYTES;
  }

  handleStreamRequest(req: IncomingMessage, res: ServerResponse): void {
    const wantsIcyMeta = String(req.headers['icy-metadata'] ?? '').trim() === '1';

    // GMod BASS expects a close-delimited, non-chunked MP3 stream.
    res.useChunkedEncodingByDefault = false;
    res.shouldKeepAlive = false;
    if (res.socket) {
      res.socket.setNoDelay(true);
    }

    const sanitizedStationName = sanitizeStationName(this.stationName);
    const headers: OutgoingHttpHeaders = {
      'Content-Type': 'audio/mpeg',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      Pragma: 'no-cache',
      Expires: '0',
      Connection: 'close',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*',
      'Accept-Ranges': 'none',
      'icy-name': sanitizedStationName,
      'icy-genre': 'Spotify Connect',
      'icy-br': String(this.mp3Bitrate),
      'icy-pub': '0',
    };
    if (wantsIcyMeta) {
      headers['icy-metaint'] = String(ICY_METAINT);
    }

    res.writeHead(200, headers);
    res.flushHeaders();

    const id = randomUUID();
    const client: ClientState = {
      id,
      remoteAddress: req.socket.remoteAddress ?? 'unknown',
      userAgent: String(req.headers['user-agent'] ?? ''),
      connectedAt: Date.now(),
      bytesSent: 0,
      icyMeta: wantsIcyMeta,
      res,
      req,
      icyAudioBytes: 0,
      lastSentTitle: null,
      closed: false,
    };

    this.clients.set(id, client);

    const cleanup = (): void => {
      this.removeClient(id);
    };

    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('error', () => {
      this.removeClient(id);
      try {
        res.destroy();
      } catch {
        // Ignore destroy errors.
      }
    });

    this.emitListeners();

    // Send a valid, frame-aligned burst immediately so BASS can start playing
    // and pass GMod's PreRequest right away.
    const burst = this.burst;
    if (burst.length > 0) {
      const syncOffset = findMp3FrameSync(burst);
      if (syncOffset >= 0 && syncOffset < burst.length) {
        this.writeAudio(client, burst.subarray(syncOffset));
      }
    }
  }

  pushAudio(chunk: Buffer): void {
    if (!chunk || chunk.length === 0) return;

    this.appendBurst(chunk);

    for (const client of this.clients.values()) {
      if (client.closed) continue;
      this.writeAudio(client, chunk);
    }
  }

  setStreamTitle(title: string): void {
    this.streamTitle = title ?? '';
  }

  setStationName(name: string): void {
    this.stationName = name ?? '';
  }

  setMp3Bitrate(bitrate: Mp3Bitrate): void {
    this.mp3Bitrate = bitrate;
  }

  getListeners(): ListenerSummary[] {
    const out: ListenerSummary[] = [];
    for (const client of this.clients.values()) {
      out.push({
        id: client.id,
        remoteAddress: client.remoteAddress,
        userAgent: client.userAgent,
        connectedAt: client.connectedAt,
        bytesSent: client.bytesSent,
        icyMeta: client.icyMeta,
      });
    }
    return out;
  }

  getListenerCount(): number {
    return this.clients.size;
  }

  close(): void {
    this.burst = Buffer.alloc(0);
    if (this.clients.size === 0) return;

    const clients = Array.from(this.clients.values());
    this.clients.clear();
    for (const client of clients) {
      client.closed = true;
      try {
        client.res.end();
      } catch {
        // Ignore.
      }
      try {
        client.res.destroy();
      } catch {
        // Ignore.
      }
    }
    this.emitListeners();
  }

  private appendBurst(chunk: Buffer): void {
    if (this.burstBytes <= 0) return;
    const combined =
      this.burst.length === 0 ? chunk : Buffer.concat([this.burst, chunk]);
    if (combined.length > this.burstBytes) {
      this.burst = Buffer.from(combined.subarray(combined.length - this.burstBytes));
    } else {
      this.burst = Buffer.from(combined);
    }
  }

  private writeAudio(client: ClientState, chunk: Buffer): void {
    if (client.closed) return;

    if (!client.icyMeta) {
      this.writeToClient(client, chunk);
      return;
    }

    let offset = 0;
    while (offset < chunk.length) {
      if (client.closed) return;

      const remainingUntilMeta = ICY_METAINT - client.icyAudioBytes;
      const take = Math.min(remainingUntilMeta, chunk.length - offset);
      if (take > 0) {
        const slice = chunk.subarray(offset, offset + take);
        if (!this.writeToClient(client, slice)) return;
        client.icyAudioBytes += take;
        offset += take;
      }

      if (client.icyAudioBytes >= ICY_METAINT) {
        client.icyAudioBytes = 0;
        let meta: Buffer;
        if (client.lastSentTitle !== this.streamTitle) {
          meta = buildIcyMetadataBlock(this.streamTitle);
          client.lastSentTitle = this.streamTitle;
        } else {
          meta = EMPTY_META_BLOCK;
        }
        if (!this.writeToClient(client, meta)) return;
      }
    }
  }

  private writeToClient(client: ClientState, data: Buffer): boolean {
    const res = client.res;
    if (client.closed || res.destroyed || res.writableEnded) return false;

    try {
      res.write(data);
    } catch {
      this.removeClient(client.id, true);
      return false;
    }

    client.bytesSent += data.length;

    if (res.writableLength > this.maxQueueBytes) {
      this.removeClient(client.id, true);
      return false;
    }

    return true;
  }

  private removeClient(id: string, destroy = false): void {
    const client = this.clients.get(id);
    if (!client) return;
    this.clients.delete(id);
    client.closed = true;
    if (destroy) {
      try {
        client.res.destroy();
      } catch {
        // Ignore.
      }
    }
    this.emitListeners();
  }

  private emitListeners(): void {
    this.emit('listeners', this.getListeners());
  }
}

function sanitizeStationName(name: string): string {
  const cleaned = String(name ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[^\x20-\x7e\xa0-\xff]/g, '')
    .trim();
  return cleaned.length > 0 ? cleaned : 'GMod Web Player';
}
