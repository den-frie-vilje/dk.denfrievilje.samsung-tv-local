// The app's own small HTTP server, for pictures the TV fetches. Homey's Web API answers JSON only and
// lists no HEAD, which TV renderers send first; Athom's homeyduino runs its own server the same way.

import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

/** What the media server needs from Homey. */
export interface MediaServerOptions {
  /** The address the TV reaches this Homey at. */
  address(): Promise<string>;
  now(): number;
}

interface Item {
  readonly bytes: Buffer;
  readonly type: string;
  readonly expires: number;
}

const PATH = /^\/media\/([0-9a-f]{32}\.[a-z0-9]+)$/;

/** Serves pictures to the TV, each for a while, at addresses nobody can guess. */
export class MediaServer {
  private server: http.Server | null = null;
  private readonly items = new Map<string, Item>();
  private readonly options: MediaServerOptions;

  /** A media server that starts with its first picture. */
  constructor(options: MediaServerOptions) {
    this.options = options;
  }

  /** Starts the server on a free port; once started, it stays up. */
  async start(): Promise<void> {
    if (this.server) return;
    // Node 20 and later refuse requests without a Host header; Homey's Node 22 guide turns that off
    const server = http.createServer({ requireHostHeader: false }, (request, response) => {
      this.answer(request, response);
    });
    // no host: Homey's container has no address of its own to bind to
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, resolve));
    this.server = server;
  }

  /** Serves the bytes at an unguessable address with a file extension, until their time is up. */
  async publish(bytes: Buffer, type: string, extension: string, lifetime: number): Promise<string> {
    await this.start();
    const now = this.options.now();
    for (const [name, item] of this.items) if (item.expires <= now) this.items.delete(name);
    const name = `${randomBytes(16).toString('hex')}.${extension}`;
    this.items.set(name, { bytes, type, expires: now + lifetime });
    const { port } = this.server?.address() as AddressInfo;
    return `http://${await this.options.address()}:${port}/media/${name}`;
  }

  private answer(request: http.IncomingMessage, response: http.ServerResponse): void {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405, { Allow: 'GET, HEAD' }).end();
      return;
    }
    const name = PATH.exec(request.url ?? '')?.[1];
    const item = name === undefined ? undefined : this.items.get(name);
    if (!item || item.expires <= this.options.now()) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      'Content-Type': item.type,
      'Content-Length': item.bytes.length,
      'Cache-Control': 'no-store',
    });
    response.end(request.method === 'GET' ? item.bytes : undefined);
  }

  /** Stops the server and forgets every picture. */
  close(): void {
    this.server?.close();
    this.server = null;
    this.items.clear();
  }
}
