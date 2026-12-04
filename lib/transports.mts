// The network edges of the TV client. Tests replace this object with a fake;
// tools/tv.mts exercises the real one against a TV.

import dgram from 'node:dgram';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { setTimeout as sleep } from 'node:timers/promises';

import WebSocket from 'ws';

/** A websocket to one of the TV's channels. */
export interface TvSocket {
  send(data: string): void;
  close(): void;
  on(event: 'message', listener: (data: string) => void): void;
  on(event: 'close', listener: () => void): void;
  on(event: 'error', listener: (error: Error) => void): void;
}

/** An HTTP request to the TV; `timeout` is in milliseconds. */
export interface HttpRequest {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeout?: number;
}

/** The TV's answer to an HTTP request. */
export interface HttpResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: Headers;
  text(): Promise<string>;
}

/** Where the TV wants a file sent to, or fetched from, during an art request. */
export interface TransferConnection {
  readonly ip: string;
  readonly port: number;
  readonly key: string;
  readonly secured: boolean;
}

/**
 * Everything the TV client sends and receives on the network; the tests put a scripted TV in its
 * place.
 */
export interface Transports {
  openSocket(url: string): TvSocket;
  http(url: string, request?: HttpRequest): Promise<HttpResponse>;
  /** POSTs a JSON-RPC body to the TV's IP Control port and resolves with the reply text. */
  rpc(address: string, body: string, timeout: number): Promise<string>;
  sendFile(connection: TransferConnection, frame: Buffer): Promise<void>;
  receiveFile(connection: TransferConnection): Promise<Buffer>;
  sendDatagram(packet: Buffer, port: number, addresses: readonly string[]): Promise<void>;
  portOpen(address: string, port: number): Promise<boolean>;
  sleep(milliseconds: number): Promise<void>;
}

const IP_CONTROL_PORT = 1516;
const TRANSFER_TIMEOUT = 15_000;

// The TV signs its own certificates, on the websocket, the transfer socket and IP Control alike.
const SELF_SIGNED = { rejectUnauthorized: false } as const;

function transferSocket(connection: TransferConnection): net.Socket {
  const target = { host: connection.ip, port: connection.port };
  const socket = connection.secured
    ? tls.connect({ ...target, ...SELF_SIGNED })
    : net.connect(target);
  socket.setTimeout(TRANSFER_TIMEOUT, () =>
    socket.destroy(new Error('The TV stopped the file transfer.')),
  );
  return socket;
}

/** The transports over the real network. */
export const networkTransports: Transports = {
  openSocket(url) {
    const socket = new WebSocket(url, { ...SELF_SIGNED, handshakeTimeout: 5000 });
    return {
      send: (data) => {
        socket.send(data);
      },
      close: () => {
        socket.terminate();
      },
      on(event: string, listener: (value: never) => void) {
        if (event === 'message')
          // ws hands every frame over as a Buffer, its default binary type
          socket.on('message', (data) => {
            (listener as (text: string) => void)((data as Buffer).toString());
          });
        else socket.on(event, listener as (...values: unknown[]) => void);
      },
    };
  },

  async http(url, request = {}) {
    const { timeout = 3000, ...init } = request;
    return fetch(url, { ...init, signal: AbortSignal.timeout(timeout) });
  },

  rpc(address, body, timeout) {
    return new Promise((resolve, reject) => {
      const request = https.request(
        {
          host: address,
          port: IP_CONTROL_PORT,
          method: 'POST',
          timeout,
          ...SELF_SIGNED,
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'Content-Length': Buffer.byteLength(body),
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('end', () => {
            resolve(Buffer.concat(chunks).toString());
          });
        },
      );
      request.on('timeout', () =>
        request.destroy(new Error('The TV did not answer on IP Control.')),
      );
      request.on('error', reject);
      request.end(body);
    });
  },

  sendFile(connection, frame) {
    return new Promise((resolve, reject) => {
      const socket = transferSocket(connection);
      socket.once('error', reject);
      socket.end(frame, resolve);
    });
  },

  receiveFile(connection) {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      const socket = transferSocket(connection);
      socket.on('data', (chunk: Buffer) => chunks.push(chunk));
      socket.once('error', reject);
      socket.once('close', () => {
        resolve(Buffer.concat(chunks));
      });
    });
  },

  sendDatagram(packet, port, addresses) {
    return new Promise((resolve, reject) => {
      const socket = dgram.createSocket('udp4');
      let left = addresses.length;
      socket.once('error', reject);
      socket.bind(() => {
        socket.setBroadcast(true);
        for (const address of addresses) {
          socket.send(packet, port, address, () => {
            left -= 1;
            if (left === 0)
              socket.close(() => {
                resolve();
              });
          });
        }
      });
    });
  },

  portOpen(address, port) {
    return new Promise((resolve) => {
      const socket = net.connect({ host: address, port, timeout: 2000 });
      const settle = (open: boolean) => () => {
        socket.destroy();
        resolve(open);
      };
      socket
        .once('connect', settle(true))
        .once('timeout', settle(false))
        .once('error', settle(false));
    });
  },

  sleep: (milliseconds) => sleep(milliseconds),
};
