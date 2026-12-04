import { setImmediate as nextTurn } from 'node:timers/promises';

import type {
  HttpRequest,
  HttpResponse,
  TransferConnection,
  Transports,
  TvSocket,
} from '../lib/transports.mts';

type Json = Record<string, unknown>;

/** Waits for a condition, a bounded number of event loop turns, and fails instead of spinning forever. */
export async function until(condition: () => boolean, what = 'the condition'): Promise<void> {
  for (let turn = 0; turn < 1000; turn++) {
    if (condition()) return;
    await nextTurn();
  }
  throw new Error(`Gave up waiting for ${what}.`);
}

/** The quick-settings service's answer to a request (MobileBFF), listing these app tiles. */
export function tiles(request: unknown, appTiles: { appId: string; title: string }[]): Json {
  const { id, seqId } = JSON.parse(String(request)) as { id: string; seqId: string };
  return {
    event: '/sec/tv/appdata/mobilebff',
    data: JSON.stringify({
      version: '0.2',
      id,
      seqId,
      statusCode: '100',
      response: id === 'get.apptiles' ? appTiles : [],
    }),
  };
}

/** A websocket that plays the TV's side of a channel. */
export class FakeSocket implements TvSocket {
  readonly sent: Json[] = [];
  closed = false;
  private readonly listeners = new Map<string, ((value: never) => void)[]>();

  readonly url: string;
  private readonly fake: FakeTransports;

  /**
   * A socket to the channel in the address; it connects, or fails for a channel the TV refuses, on
   * the next turn.
   */
  constructor(url: string, fake: FakeTransports) {
    this.url = url;
    this.fake = fake;
    if (fake.refuses(this.channel))
      setImmediate(() => {
        this.fail(new Error('The TV did not accept the connection in time.'));
      });
    else if (fake.acceptSockets)
      setImmediate(() => {
        this.accept();
      });
  }

  /** The name of the channel the socket connects to. */
  get channel(): string {
    return /channels\/([^?]+)/.exec(this.url)?.[1] ?? '';
  }

  /** Listens for messages, errors and the close, as a websocket does. */
  on(event: string, listener: (value: never) => void): void {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
  }

  private emit(event: string, value?: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) listener(value as never);
  }

  /**
   * Takes a message as the TV would: keys, events and art requests are recorded and answered as the
   * test scripts it.
   */
  send(data: string): void {
    const message = JSON.parse(data) as Json;
    this.sent.push(message);
    const params = message['params'] as Json | undefined;
    if (params?.['TypeOfRemote'] === 'SendRemoteKey')
      this.fake.onKey(String(params['Cmd']), String(params['DataOfCmd']));
    if (params?.['to'] === 'host' && typeof params['event'] === 'string') {
      const reply = this.fake.onEmit(params['event'], params['data']);
      if (reply)
        setImmediate(() => {
          this.receive(reply);
        });
    }
    if (params?.['event'] !== 'art_app_request') return;
    const request = JSON.parse(String(params['data'])) as Json;
    this.fake.artRequests.push(request);
    const reply = this.fake.artReply(request);
    if (reply)
      setImmediate(() => {
        this.receiveArt({ request_id: request['request_id'], ...reply });
      });
  }

  /** Closes the socket, once. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.emit('close');
  }

  /** The TV accepts the connection: connect, then ready on the art channel. */
  accept(data: Json = {}): void {
    this.receive({ event: 'ms.channel.connect', data });
    if (this.channel === 'com.samsung.art-app' || this.channel === 'com.samsung.tv.mobilebff')
      this.receive({ event: 'ms.channel.ready', data: {} });
    // the quick-settings service says it is ready once the channel is, as a 2022 Frame does
    if (this.channel === 'com.samsung.tv.mobilebff') {
      this.receive({
        event: '/sec/tv/appdata/mobilebff',
        data: '{"version":"0.1","id":"notify.service.status","seqId":null,"response":{"status":"ready"}}',
      });
    }
  }

  /** A message from the TV on this channel. */
  receive(message: Json): void {
    this.emit('message', JSON.stringify(message));
  }

  /** A message from the art channel, wrapped as the TV wraps it. */
  receiveArt(body: Json): void {
    this.receive({ event: 'd2d_service_message', data: JSON.stringify(body) });
  }

  /** The connection fails. */
  fail(error: Error): void {
    this.emit('error', error);
  }
}

/** Records everything the client sends and answers the way the test scripts it. */
export class FakeTransports implements Transports {
  readonly sockets: FakeSocket[] = [];
  readonly httpRequests: { url: string; request: HttpRequest }[] = [];
  readonly rpcRequests: Json[] = [];
  readonly artRequests: Json[] = [];
  readonly sleeps: number[] = [];
  readonly sentFiles: { connection: TransferConnection; frame: Buffer }[] = [];
  readonly datagrams: { packet: Buffer; port: number; addresses: readonly string[] }[] = [];
  readonly openPorts = new Set<number>();

  acceptSockets = true;
  /** A channel whose service has hung on the TV, such as the art channel after a wake: it fails at once here. */
  refuses: (channel: string) => boolean = () => false;
  receivedFile: Buffer = Buffer.alloc(0);
  artReply: (request: Json) => Json | undefined = () => undefined;
  httpReply: (
    url: string,
    request: HttpRequest,
  ) => { status?: number; body?: string; headers?: Record<string, string> } | Error = () => ({});
  rpcReply: (request: Json) => Json | Error = () => ({ result: {} });
  /** A key the TV received on the remote channel, for a test's scripted TV to act on. */
  onKey: (command: string, key: string) => void = () => undefined;
  /** What the TV answers to an event sent to it on the remote channel, such as the app list; nothing by default. */
  onEmit: (event: string, data?: unknown) => Json | undefined = (event, data) =>
    event === '/sec/tv/appdata/mobilebff' ? tiles(data, []) : undefined;

  /** A socket that plays the TV, recorded for the test. */
  openSocket(url: string): TvSocket {
    const socket = new FakeSocket(url, this);
    this.sockets.push(socket);
    return socket;
  }

  /**
   * Records the request and answers with the test's reply; an error is thrown, as a dropped
   * connection is.
   */
  async http(url: string, request: HttpRequest = {}): Promise<HttpResponse> {
    this.httpRequests.push({ url, request });
    const reply = this.httpReply(url, request);
    if (reply instanceof Error) throw reply;
    const status = reply.status ?? 200;
    const headers = new Headers(reply.headers ?? {});
    return { ok: status < 400, status, headers, text: async () => reply.body ?? '' };
  }

  /** The most IP Control calls that were in flight at once; the TV takes one at a time. */
  mostRpcsAtOnce = 0;
  private rpcsInFlight = 0;

  /** Records an IP Control call and answers it on the next turn, as the test scripts it. */
  async rpc(_address: string, body: string): Promise<string> {
    const request = JSON.parse(body) as Json;
    this.rpcRequests.push(request);
    this.rpcsInFlight += 1;
    this.mostRpcsAtOnce = Math.max(this.mostRpcsAtOnce, this.rpcsInFlight);
    try {
      await nextTurn();
      const reply = this.rpcReply(request);
      if (reply instanceof Error) throw reply;
      return JSON.stringify(reply);
    } finally {
      this.rpcsInFlight -= 1;
    }
  }

  /** Records a file sent to the TV. */
  async sendFile(connection: TransferConnection, frame: Buffer): Promise<void> {
    this.sentFiles.push({ connection, frame });
  }

  /** The file the test has the TV send. */
  async receiveFile(): Promise<Buffer> {
    return this.receivedFile;
  }

  /** Records a datagram, such as a Wake-on-LAN packet. */
  async sendDatagram(packet: Buffer, port: number, addresses: readonly string[]): Promise<void> {
    this.datagrams.push({ packet, port, addresses });
  }

  /** Whether the test opened the port. */
  async portOpen(_address: string, port: number): Promise<boolean> {
    return this.openPorts.has(port);
  }

  /** The time that has passed: the sum of the waits. */
  now(): number {
    return this.sleeps.reduce((total, milliseconds) => total + milliseconds, 0);
  }

  /** Records the wait and yields one turn of the event loop, so a test can change the TV meanwhile. */
  async sleep(milliseconds: number): Promise<void> {
    this.sleeps.push(milliseconds);
    await nextTurn();
  }

  /** Waits until the client has opened its nth socket. */
  async socket(index: number): Promise<FakeSocket> {
    for (let turn = 0; turn < 50; turn++) {
      const socket = this.sockets[index];
      if (socket) return socket;
      await nextTurn();
    }
    throw new Error(`The client never opened socket ${index}.`);
  }

  /** Waits until the client has opened a socket on the named channel, such as samsung.remote.control. */
  async channel(name: string): Promise<FakeSocket> {
    for (let turn = 0; turn < 200; turn++) {
      const socket = this.sockets.find((candidate) => candidate.channel === name);
      if (socket) return socket;
      await nextTurn();
    }
    throw new Error(`The client never opened the ${name} channel.`);
  }

  /** The key names sent on the remote channel, in order, as "Command KEY". */
  get keys(): string[] {
    return this.sockets
      .flatMap((socket) => socket.sent)
      .map((message) => message['params'] as Json)
      .filter((params) => params['TypeOfRemote'] === 'SendRemoteKey')
      .map((params) => `${String(params['Cmd'])} ${String(params['DataOfCmd'])}`);
  }
}
