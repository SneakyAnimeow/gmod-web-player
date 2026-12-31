import type { IncomingMessage, ServerResponse } from 'node:http';

export type SseChannel = 'public' | 'admin';

interface SseClient {
  id: number;
  channel: SseChannel;
  req: IncomingMessage;
  res: ServerResponse;
}

const HEARTBEAT_INTERVAL_MS = 20_000;

export class SseHub {
  private readonly clients = new Map<number, SseClient>();
  private readonly timer: NodeJS.Timeout;
  private nextClientId = 1;
  private closed = false;

  constructor() {
    this.timer = setInterval(() => {
      this.heartbeat();
    }, HEARTBEAT_INTERVAL_MS);
    this.timer.unref();
  }

  addClient(
    req: IncomingMessage,
    res: ServerResponse,
    channel: SseChannel,
    initialPayload?: unknown,
  ): void {
    if (this.closed) {
      res.statusCode = 503;
      res.end();
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*',
    });

    const id = this.nextClientId++;
    const client: SseClient = { id, channel, req, res };
    this.clients.set(id, client);

    res.write('retry: 3000\n\n');
    if (initialPayload !== undefined) {
      let payload: string;
      try {
        payload = JSON.stringify(initialPayload);
      } catch {
        payload = 'null';
      }
      res.write(`event: state\ndata: ${payload}\n\n`);
    }

    const remove = (): void => {
      this.removeClient(id);
    };

    req.on('close', remove);
    res.on('error', remove);
    res.on('close', remove);
  }

  broadcast(channel: SseChannel | 'all', event: string, data: unknown): void {
    let payload: string;
    try {
      payload = JSON.stringify(data);
    } catch {
      payload = 'null';
    }

    const safeEvent = String(event ?? '').replace(/[\r\n]/g, '');
    const frame = `event: ${safeEvent}\ndata: ${payload}\n\n`;

    for (const client of Array.from(this.clients.values())) {
      if (channel !== 'all' && client.channel !== channel) {
        continue;
      }
      this.writeToClient(client, frame);
    }
  }

  getClientCount(channel?: SseChannel): number {
    if (!channel) {
      return this.clients.size;
    }
    let count = 0;
    for (const client of this.clients.values()) {
      if (client.channel === channel) {
        count++;
      }
    }
    return count;
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    clearInterval(this.timer);
    for (const client of Array.from(this.clients.values())) {
      this.clients.delete(client.id);
      try {
        client.res.end();
      } catch {
        // Ignore errors while shutting down.
      }
    }
  }

  private heartbeat(): void {
    for (const client of Array.from(this.clients.values())) {
      this.writeToClient(client, ': ping\n\n');
    }
  }

  private writeToClient(client: SseClient, frame: string): void {
    if (client.res.writableEnded || client.res.destroyed) {
      this.removeClient(client.id);
      return;
    }
    try {
      client.res.write(frame);
    } catch {
      this.removeClient(client.id);
    }
  }

  private removeClient(id: number): void {
    const client = this.clients.get(id);
    if (!client) {
      return;
    }
    this.clients.delete(id);
    try {
      if (!client.res.writableEnded) {
        client.res.end();
      }
    } catch {
      // Ignore cleanup errors.
    }
  }
}
