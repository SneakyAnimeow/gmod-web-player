import { EventEmitter } from 'node:events';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import WebSocket, { WebSocketServer } from 'ws';
import type { RawData } from 'ws';
import type { AdminAuth } from '../auth.js';
import type { BrowserIngestStatus } from '../types.js';
import type { PcmPacer } from './pcmPacer.js';

const INGEST_PATH = '/api/admin/ingest';
const MAX_PAYLOAD_BYTES = 512 * 1024;
const MAX_LABEL_LENGTH = 120;
const MAX_TEXT_LENGTH = 240;
const MAX_URL_LENGTH = 1024;

export interface BrowserIngestServerOptions {
  auth: AdminAuth;
  pacer: PcmPacer;
}

function createInactiveStatus(): BrowserIngestStatus {
  return {
    active: false,
    connectedAt: null,
    bytesReceived: 0,
    label: 'Browser Tab Audio',
    title: '',
    artist: '',
    album: '',
    coverUrl: null,
  };
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function sanitizeText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function sanitizeCoverUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_URL_LENGTH) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  return trimmed;
}

function extractPathname(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    return new URL(rawUrl, 'http://localhost').pathname;
  } catch {
    return null;
  }
}

export class BrowserIngestServer extends EventEmitter {
  private readonly auth: AdminAuth;
  private readonly pacer: PcmPacer;
  private readonly wss: WebSocketServer;
  private readonly onUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
  private attachedServer: HttpServer | null = null;
  private activeSocket: WebSocket | null = null;
  private status: BrowserIngestStatus = createInactiveStatus();

  constructor(options: BrowserIngestServerOptions) {
    super();
    this.auth = options.auth;
    this.pacer = options.pacer;
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_PAYLOAD_BYTES,
    });
    this.wss.on('error', (err: Error) => {
      this.emit('log', 'error', `Browser ingest WebSocket server error: ${err.message}`);
    });
    this.onUpgrade = (req, socket, head) => {
      const pathname = extractPathname(req.url);
      if (pathname !== INGEST_PATH) {
        return;
      }

      if (!this.auth.isAuthorized(req)) {
        try {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        } catch {
          // Ignore write failures on a closing socket.
        }
        socket.destroy();
        return;
      }

      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.handleConnection(ws, req);
      });
    };
  }

  attach(server: HttpServer): void {
    if (this.attachedServer === server) return;
    if (this.attachedServer) {
      this.attachedServer.off('upgrade', this.onUpgrade);
    }
    this.attachedServer = server;
    server.on('upgrade', this.onUpgrade);
  }

  getStatus(): BrowserIngestStatus {
    return { ...this.status };
  }

  stopActiveBroadcast(): void {
    const ws = this.activeSocket;
    if (ws) {
      this.activeSocket = null;
      try {
        ws.close(1000, 'Stopped by admin');
      } catch {
        try {
          ws.terminate();
        } catch {
          // Ignore termination failures.
        }
      }
    }

    this.pacer.setExternalSourceActive(false);
    if (this.status.active) {
      this.status = { ...this.status, active: false, connectedAt: null };
      this.emit('state', this.getStatus());
      this.emit('log', 'info', 'Browser ingest broadcast stopped by admin');
    }
  }

  close(): void {
    const ws = this.activeSocket;
    this.activeSocket = null;
    if (ws) {
      try {
        ws.close(1000, 'Server shutting down');
      } catch {
        try {
          ws.terminate();
        } catch {
          // Ignore termination failures.
        }
      }
    }

    this.pacer.setExternalSourceActive(false);
    if (this.status.active) {
      this.status = { ...this.status, active: false, connectedAt: null };
    }

    if (this.attachedServer) {
      this.attachedServer.off('upgrade', this.onUpgrade);
      this.attachedServer = null;
    }

    try {
      this.wss.close();
    } catch {
      // Ignore close failures.
    }
  }

  private handleConnection(ws: WebSocket, req: IncomingMessage): void {
    const previous = this.activeSocket;
    this.activeSocket = ws;

    if (previous && previous !== ws) {
      try {
        previous.close(4000, 'Replaced by a new broadcast session');
      } catch {
        try {
          previous.terminate();
        } catch {
          // Ignore termination failures.
        }
      }
    }

    this.pacer.setExternalSourceActive(true);
    this.status = {
      active: true,
      connectedAt: Date.now(),
      bytesReceived: 0,
      label: 'Browser Tab Audio',
      title: '',
      artist: '',
      album: '',
      coverUrl: null,
    };
    this.emit('state', this.getStatus());
    this.emit(
      'log',
      'info',
      `Browser ingest connected from ${req.socket.remoteAddress || 'unknown address'}`,
    );

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (this.activeSocket !== ws) return;

      if (isBinary) {
        const buf = rawDataToBuffer(data);
        this.status.bytesReceived += buf.length;
        this.pacer.pushExternalPcm(buf);
        return;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawDataToBuffer(data).toString('utf8'));
      } catch {
        this.emit('log', 'warn', 'Ignoring malformed JSON message from browser ingest client');
        return;
      }

      if (!parsed || typeof parsed !== 'object') return;
      const message = parsed as Record<string, unknown>;
      const type = message.type;

      if (type === 'meta') {
        const has = (key: string) => Object.prototype.hasOwnProperty.call(message, key);
        if (has('label')) {
          this.status.label = sanitizeText(message.label, MAX_LABEL_LENGTH);
        }
        if (has('title')) {
          this.status.title = sanitizeText(message.title, MAX_TEXT_LENGTH);
        }
        if (has('artist')) {
          this.status.artist = sanitizeText(message.artist, MAX_TEXT_LENGTH);
        }
        if (has('album')) {
          this.status.album = sanitizeText(message.album, MAX_TEXT_LENGTH);
        }
        if (has('coverUrl')) {
          this.status.coverUrl = sanitizeCoverUrl(message.coverUrl);
        }
        this.emit('state', this.getStatus());
      } else if (type === 'clear_meta') {
        this.status.title = '';
        this.status.artist = '';
        this.status.album = '';
        this.status.coverUrl = null;
        this.emit('state', this.getStatus());
      } else if (type === 'ping') {
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
          } catch {
            // Ignore send failures; the close handler will clean up.
          }
        }
      }
    });

    const handleDisconnect = (level: 'info' | 'warn' | 'error', message: string) => {
      if (this.activeSocket !== ws) return;
      this.activeSocket = null;
      this.pacer.setExternalSourceActive(false);
      this.status = {
        ...this.status,
        active: false,
        connectedAt: null,
      };
      this.emit('state', this.getStatus());
      this.emit('log', level, message);
    };

    ws.on('close', (code: number, reason: Buffer) => {
      const reasonText = reason.length > 0 ? `: ${reason.toString('utf8')}` : '';
      handleDisconnect('info', `Browser ingest disconnected (code ${code}${reasonText})`);
    });

    ws.on('error', (err: Error) => {
      handleDisconnect('warn', `Browser ingest WebSocket error: ${err.message}`);
    });
  }
}
