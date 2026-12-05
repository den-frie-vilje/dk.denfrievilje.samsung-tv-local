// LAN client for one Samsung Tizen TV: REST, the remote and art websocket channels,
// UPnP volume, IP Control and Wake-on-LAN. It knows nothing about Homey.

import { randomInt, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';

import {
  artRequestMessage,
  channelUrl,
  decodeTransfer,
  encodeTransfer,
  imageDate,
  keyMessage,
  magicPacket,
  parseArtMessage,
  parseKeySequence,
  parseNested,
  mediaMetadata,
  soapRequest,
  soapValue,
  transportRequest,
  upnpFault,
} from './protocol.mts';
import type {
  ArtMessage,
  ChannelMessage,
  DeviceInfo,
  KeyCommand,
  Media,
  TransferFile,
} from './protocol.mts';
import { KNOWN_APPS } from './knownApps.mts';
import { networkTransports } from './transports.mts';
import type { TransferConnection, Transports, TvSocket } from './transports.mts';

/** How to reach one TV, and the permissions Homey holds for it. */
export interface SamsungTvOptions {
  address: string;
  token: string | null;
  ipControlToken?: string | null;
  /** False for TVs without token authentication, which speak plain websocket on port 8001. */
  secure?: boolean;
  /** The name the TV shows in its Allow prompt and its device list. */
  name?: string;
}

/** What a TV can do over the LAN; decides which capabilities its Homey device gets. */
export interface Features {
  readonly info: DeviceInfo;
  readonly tokenAuthentication: boolean;
  readonly artMode: boolean;
  readonly upnpVolume: boolean;
  readonly ipControl: boolean;
}

/** An app on the TV, by the id the TV knows it by and the name it shows. */
export interface TvApp {
  readonly id: string;
  readonly name: string;
  /** 2 is a deep-link (web) app; every other type launches natively. */
  readonly type: number;
}

/** An artwork as the art channel lists it, in the TV's own field names. */
export interface Artwork {
  readonly content_id: string;
  readonly category_id?: string;
  readonly matte_id?: string;
  readonly portrait_matte_id?: string;
  readonly image_date?: string;
  readonly width?: number;
  readonly height?: number;
  readonly content_type?: string;
}

/** How a photo goes up to the TV: its file type, its mounts and its date. */
export interface UploadOptions {
  readonly fileType?: string;
  readonly matte?: string;
  readonly portraitMatte?: string;
  /** The image date the TV records, in its own form `YYYY:MM:DD HH:MM:SS`; the time of upload when left out. */
  readonly date?: string;
}

/** The TV's slideshow: how often the artwork changes, from which category, and in what order. */
export interface Slideshow {
  /** Zero turns the slideshow off. */
  readonly minutes: number;
  readonly category: string;
  readonly shuffle: boolean;
}

/** The art mode settings the art channel reads and changes, by the TV's own names. */
export type ArtSetting =
  | 'brightness'
  | 'color_temperature'
  | 'motion_timer'
  | 'motion_sensitivity'
  | 'brightness_sensor_setting';

/**
 * An error from the TV, with the HTTP status or IP Control code it answered, when it answered one.
 */
export type TvError = Error & { code?: string | number };

interface SamsungTvEvents {
  token: [token: string];
  art: [message: ArtMessage];
  remote: [message: ChannelMessage];
  tiles: [message: ChannelMessage];
}

type Reply = Readonly<Record<string, unknown>>;

interface PendingRequest {
  readonly request: string;
  resolve(reply: Reply): void;
  reject(error: Error): void;
}

const REMOTE_CHANNEL = 'samsung.remote.control';
const ART_CHANNEL = 'com.samsung.art-app';
/** The quick-settings service (MobileBFF) of the TV's phone companion, which lists the home screen's app tiles. */
const TILES_CHANNEL = 'com.samsung.tv.mobilebff';
const TILES_EVENT = '/sec/tv/appdata/mobilebff';
const KEY_PACE = 300;
const ART_TIMEOUT = 5000;
const WAKE_ROUNDS = 3;
const PROBES_AT_ONCE = 8;
/** A probe answers in well under a second (0.15 s on a 2022 Frame); longer means the TV is busy. */
const PROBE_TIMEOUT = 2000;
const MEDIA_SETTLE = 5000;
const MEDIA_POLL = 500;
const GENERIC_TYPES = new Set(['application/octet-stream', 'binary/octet-stream']);
const MEDIA_TYPES: Readonly<Record<string, string>> = {
  m3u8: 'application/x-mpegurl',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  ts: 'video/mp2t',
  mkv: 'video/x-mkv',
  webm: 'video/webm',
  mov: 'video/quicktime',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/mp4',
};

/** What the REST description alone tells about a TV, which answers even in standby. */
export function featuresFromInfo(info: DeviceInfo): Features {
  return {
    info,
    tokenAuthentication: info.TokenAuthSupport === 'true',
    artMode: info.FrameTVSupport === 'true',
    upnpVolume: false,
    ipControl: false,
  };
}

function tvError(message: string, code: string | number): TvError {
  return Object.assign(new Error(message), { code });
}

function timeout<Value>(
  promise: Promise<Value>,
  milliseconds: number,
  message: string,
): Promise<Value> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(message));
    }, milliseconds);
    promise.then(resolve, reject).finally(() => {
      clearTimeout(timer);
    });
  });
}

/** One websocket channel, opened on demand and reopened after the TV drops it. */
class Channel {
  private socket: TvSocket | null = null;
  private opening: Promise<TvSocket> | null = null;
  /** The socket being opened; closing the channel abandons it. */
  private connecting: TvSocket | null = null;
  private readonly tv: SamsungTv;
  private readonly transports: Transports;
  private readonly id: string;
  private readonly readyEvent: string;
  private readonly onMessage: (message: ChannelMessage) => void;

  constructor(
    tv: SamsungTv,
    transports: Transports,
    id: string,
    readyEvent: string,
    onMessage: (message: ChannelMessage) => void,
  ) {
    this.tv = tv;
    this.transports = transports;
    this.id = id;
    this.readyEvent = readyEvent;
    this.onMessage = onMessage;
  }

  open(patience = 10_000): Promise<TvSocket> {
    if (this.socket) return Promise.resolve(this.socket);
    this.opening ??= this.connect(patience).finally(() => {
      this.opening = null;
    });
    return this.opening;
  }

  private connect(patience: number): Promise<TvSocket> {
    const { tv } = this;
    const socket = this.transports.openSocket(
      channelUrl({
        address: tv.address,
        secure: tv.secure,
        channel: this.id,
        name: tv.name,
        token: tv.token,
      }),
    );
    this.connecting = socket;
    const ready = new Promise<TvSocket>((resolve, reject) => {
      socket.on('error', reject);
      socket.on('close', () => {
        if (this.socket === socket) this.socket = null;
        reject(new Error('The TV closed the connection.'));
      });
      socket.on('message', (data) => {
        let message: ChannelMessage;
        try {
          message = JSON.parse(data) as ChannelMessage;
        } catch {
          return;
        }
        if (message.event === 'ms.channel.connect') tv.adoptToken(message.data);
        if (message.event === this.readyEvent) {
          if (this.connecting !== socket) {
            reject(new Error('The connection was closed while it opened.'));
            return;
          }
          this.connecting = null;
          this.socket = socket;
          resolve(socket);
        } else if (message.event === 'ms.channel.unauthorized') {
          reject(tvError('The TV denied access.', 'unauthorized'));
        } else if (message.event === 'ms.channel.timeOut') {
          reject(tvError('Nobody chose Allow on the TV.', 'timeOut'));
        } else {
          this.onMessage(message);
        }
      });
    });
    return timeout(ready, patience, 'The TV did not accept the connection in time.').catch(
      (error: unknown) => {
        if (this.connecting === socket) this.connecting = null;
        socket.close();
        throw error;
      },
    );
  }

  async send(payload: object): Promise<void> {
    (await this.open()).send(JSON.stringify(payload));
  }

  close(): void {
    const { socket, connecting } = this;
    this.socket = null;
    this.connecting = null;
    socket?.close();
    connecting?.close();
  }
}

/**
 * One TV on the LAN, over each of its interfaces. It tells of a new token, and of the messages the
 * TV pushes on its channels.
 */
export class SamsungTv extends EventEmitter<SamsungTvEvents> {
  address: string;
  token: string | null;
  ipControlToken: string | null;
  secure: boolean;
  readonly name: string;

  private readonly transports: Transports;
  private readonly remoteChannel: Channel;
  private readonly artChannel: Channel;
  private readonly tilesChannel: Channel;
  /** Whether the quick-settings service said it is ready since its channel opened; it ignores requests before. */
  private tilesReady = false;
  private readonly pending = new Map<string, PendingRequest>();
  private transfers: Promise<unknown> = Promise.resolve();
  /** Whether the TV answers the app list request; null until it has been asked. */
  private answersAppList: boolean | null = null;
  private keyQueue: Promise<void> = Promise.resolve();
  private rpcQueue: Promise<unknown> = Promise.resolve();

  /**
   * A client for the TV at the address given; the tests give it a scripted TV in place of the
   * network.
   */
  constructor(options: SamsungTvOptions, transports: Transports = networkTransports) {
    super();
    this.address = options.address;
    this.token = options.token;
    this.ipControlToken = options.ipControlToken ?? null;
    this.secure = options.secure ?? true;
    this.name = options.name ?? 'Homey';
    this.transports = transports;
    this.remoteChannel = new Channel(
      this,
      transports,
      REMOTE_CHANNEL,
      'ms.channel.connect',
      (message) => this.emit('remote', message),
    );
    this.artChannel = new Channel(this, transports, ART_CHANNEL, 'ms.channel.ready', (message) => {
      this.onArtMessage(message);
    });
    this.tilesChannel = new Channel(
      this,
      transports,
      TILES_CHANNEL,
      'ms.channel.ready',
      (message) => {
        if (
          message.event === TILES_EVENT &&
          String(message.data).includes('"notify.service.status"')
        )
          this.tilesReady = true;
        this.emit('tiles', message);
      },
    );
  }

  /** The TV hands out its token on connect, sometimes as a number, sometimes a new one. */
  adoptToken(data: unknown): void {
    const token = (data as { token?: unknown } | undefined)?.token;
    if ((typeof token !== 'string' && typeof token !== 'number') || String(token) === this.token)
      return;
    this.token = String(token);
    this.emit('token', this.token);
  }

  /** Closes the remote, art and app tile channels. */
  close(): void {
    this.remoteChannel.close();
    this.artChannel.close();
    this.tilesChannel.close();
    this.tilesReady = false;
  }

  // --- REST, port 8001 ---

  /** The TV's description, or null when it does not answer: powered down or off the network. */
  async info(): Promise<DeviceInfo | null> {
    try {
      const response = await this.transports.http(`http://${this.address}:8001/api/v2/`);
      return (JSON.parse(await response.text()) as { device: DeviceInfo }).device;
    } catch {
      return null;
    }
  }

  /**
   * Whether the TV answers on its REST port. A heavy app loading can block the REST body though the TV is on, so a
   * null `info()` with the port still open means on and busy, not off; a TV that is off refuses the port.
   */
  reachable(): Promise<boolean> {
    return this.transports.portOpen(this.address, 8001);
  }

  /** Probes the TV, which has to be on, for what it supports. */
  async detectFeatures(): Promise<Features> {
    const info = await this.info();
    if (!info) throw tvError('The TV does not answer. Turn it on and try again.', 'off');
    if (info.PowerState !== undefined && info.PowerState !== 'on')
      throw tvError('The TV is in standby. Turn it on and try again.', 'standby');
    const [upnpVolume, ipControl] = await Promise.all([
      this.volume().then(
        () => true,
        () => false,
      ),
      this.transports.portOpen(this.address, 1516),
    ]);
    return { ...featuresFromInfo(info), upnpVolume, ipControl };
  }

  private async appRequest(appId: string, method: string, patience = 5000): Promise<Reply> {
    const response = await this.transports.http(
      `http://${this.address}:8001/api/v2/applications/${appId}`,
      {
        method,
        timeout: patience,
        // an empty POST makes some TVs answer with a malformed response
        ...(method === 'GET'
          ? {}
          : { body: '{}', headers: { 'Content-Type': 'application/json' } }),
      },
    );
    if (!response.ok)
      throw tvError(`The TV answered ${response.status} for app ${appId}.`, response.status);
    const body = await response.text();
    return body ? (JSON.parse(body) as Reply) : {};
  }

  /** Whether the app runs, on screen or in the background; false when the TV does not answer. */
  async appRunning(appId: string): Promise<boolean> {
    try {
      const status = await this.appRequest(appId, 'GET');
      return status['running'] === true || status['visible'] === true;
    } catch {
      return false;
    }
  }

  /** The app as the TV names it, when it has the app installed; null when it does not. */
  async installedApp(appId: string): Promise<TvApp | null> {
    try {
      const reply = await this.appRequest(appId, 'GET', PROBE_TIMEOUT);
      return {
        id: appId,
        name: typeof reply['name'] === 'string' && reply['name'] ? reply['name'] : appId,
        type: 2,
      };
    } catch (error) {
      if ((error as TvError).code === 404) return null;
      throw error;
    }
  }

  /** Whether the app is on screen (it can run unseen in the background); undefined when the TV did not answer. */
  async appVisible(appId: string): Promise<boolean | undefined> {
    try {
      return (await this.appRequest(appId, 'GET', PROBE_TIMEOUT))['visible'] === true;
    } catch {
      return undefined;
    }
  }

  /** Closes an app the TV runs. */
  async closeApp(appId: string): Promise<void> {
    await this.appRequest(appId, 'DELETE');
  }

  // --- Remote channel ---

  /** Opens the remote channel; without a token this puts the Allow prompt on the TV. */
  async pair(patience = 60_000): Promise<string | null> {
    await this.remoteChannel.open(patience);
    return this.token;
  }

  /** Keys go out one at a time, 300 ms apart; the TV drops keys that arrive faster. */
  key(key: string, command: KeyCommand = 'Click'): Promise<void> {
    const sent = this.keyQueue.then(async () => {
      await this.remoteChannel.send(keyMessage(key, command));
      await this.transports.sleep(KEY_PACE);
    });
    this.keyQueue = sent.catch(() => undefined);
    return sent;
  }

  /** Presses the keys of a key sequence in turn, repeats included. */
  async keys(sequence: string): Promise<void> {
    for (const key of parseKeySequence(sequence)) await this.key(key);
  }

  /** Holds a key down for a while, as a long press on the remote does. */
  async hold(key: string, milliseconds: number): Promise<void> {
    await this.key(key, 'Press');
    await this.transports.sleep(milliseconds);
    await this.key(key, 'Release');
  }

  /** Types into the text field that has focus on the TV. */
  text(text: string): Promise<void> {
    return this.remoteChannel.send({
      method: 'ms.remote.control',
      params: {
        Cmd: Buffer.from(text).toString('base64'),
        DataOfCmd: 'base64',
        TypeOfRemote: 'SendInputString',
      },
    });
  }

  private emitToHost(event: string, data?: object): Promise<void> {
    return this.remoteChannel.send({
      method: 'ms.channel.emit',
      params: { event, to: 'host', ...(data ? { data } : {}) },
    });
  }

  /**
   * Installed apps: the home screen's app tiles where the TV lists them (a 2022 Frame does), else the older list
   * request, else known ids probed over REST; a TV that left the list request unanswered once is only probed.
   */
  async apps(): Promise<TvApp[]> {
    const tiles = await this.appTiles().catch(() => []);
    if (tiles.length > 0) return tiles;
    if (this.answersAppList === false) return this.probeApps();
    const probe = { stopped: false };
    const probed = this.probeApps(probe);
    try {
      const listed = await this.listApps();
      this.answersAppList = true;
      probe.stopped = true;
      probed.catch(() => undefined);
      return listed;
    } catch {
      this.answersAppList = false;
      return probed;
    }
  }

  /**
   * The apps on the home screen, as the quick-settings service lists its tiles (`get.apptiles`, tile ids
   * `d/webapp@<app id>`); inputs among the tiles are left out. The service takes requests once it says it is ready.
   */
  async appTiles(): Promise<TvApp[]> {
    let listener: (message: ChannelMessage) => void = () => undefined;
    const body = (message: ChannelMessage) => {
      try {
        return message.event === TILES_EVENT
          ? (JSON.parse(String(message.data)) as { id?: string; response?: unknown })
          : null;
      } catch {
        return null;
      }
    };
    try {
      let ready: () => void = () => undefined;
      const serviceReady = new Promise<void>((resolve) => {
        ready = resolve;
      });
      const listed = new Promise<unknown>((resolve) => {
        listener = (message) => {
          const reply = body(message);
          if (reply?.id === 'notify.service.status') ready();
          if (reply?.id === 'get.apptiles') resolve(reply.response);
        };
        this.on('tiles', listener);
      });
      await this.tilesChannel.open(3000);
      if (!this.tilesReady)
        await timeout(
          serviceReady,
          3000,
          'The TV\u2019s quick-settings service did not get ready.',
        );
      await this.tilesChannel.send({
        method: 'ms.channel.emit',
        params: {
          event: TILES_EVENT,
          to: 'host',
          data: JSON.stringify({ version: '0.2', id: 'get.apptiles', seqId: '1', params: {} }),
        },
      });
      const response = await timeout(listed, 5000, 'The TV listed no app tiles.');
      if (!Array.isArray(response)) return [];
      return response.flatMap((tile: { appId?: unknown; title?: unknown }) => {
        const id = /^d\/webapp@(.+)$/.exec(typeof tile.appId === 'string' ? tile.appId : '')?.[1];
        return id
          ? [{ id, name: typeof tile.title === 'string' && tile.title ? tile.title : id, type: 2 }]
          : [];
      });
    } finally {
      this.off('tiles', listener);
    }
  }

  private async listApps(): Promise<TvApp[]> {
    let listener: (message: ChannelMessage) => void = () => undefined;
    try {
      const listed = new Promise<ChannelMessage>((resolve) => {
        listener = (message) => {
          if (message.event === 'ed.installedApp.get') resolve(message);
        };
        this.on('remote', listener);
      });
      await this.emitToHost('ed.installedApp.get');
      const reply = await timeout(listed, 3000, 'The TV sent no app list.');
      const apps = (reply.data as { data: { appId: string; name: string; app_type: number }[] })
        .data;
      return apps.map((app) => ({ id: app.appId, name: app.name, type: app.app_type }));
    } finally {
      this.off('remote', listener);
    }
  }

  /** A few at a time, so the TV is not flooded; the first id found for an app wins, as the newest comes first. */
  private async probeApps(probe = { stopped: false }): Promise<TvApp[]> {
    const found: (TvApp | null)[] = [];
    for (let start = 0; start < KNOWN_APPS.length && !probe.stopped; start += PROBES_AT_ONCE) {
      found.push(
        ...(await Promise.all(
          KNOWN_APPS.slice(start, start + PROBES_AT_ONCE).map((app) => this.probeApp(app)),
        )),
      );
    }
    const apps = found.filter((app) => app !== null);
    return apps.filter(
      (app, index) => apps.findIndex((other) => other.name === app.name) === index,
    );
  }

  /** An app is installed when the TV answers for its id; a connection the TV dropped is asked once more. */
  private async probeApp(app: TvApp, again = true): Promise<TvApp | null> {
    try {
      const status = await this.appRequest(app.id, 'GET', PROBE_TIMEOUT);
      return { ...app, name: typeof status['name'] === 'string' ? status['name'] : app.name };
    } catch (error) {
      // an HTTP status is the TV's answer and a timeout is a TV too busy to ask again; only a dropped connection is
      // retried, after a pause, as a 2022 Frame drops several at once while its remote channel opens
      if (!again || typeof (error as TvError).code === 'number') return null;
      await this.transports.sleep(300);
      return this.probeApp(app, false);
    }
  }

  /**
   * Opens an app by REST POST, which a 2022 Frame obeys from art, home and television where it ignores the
   * deep link (docs/protocol.md, States as seen on screen); a native app with an address goes on the remote channel.
   */
  async launch(app: Pick<TvApp, 'id' | 'type'>, metaTag = ''): Promise<void> {
    if (app.type === 2 && !metaTag) {
      await this.appRequest(app.id, 'POST');
      return;
    }
    await this.emitToHost('ed.apps.launch', {
      action_type: app.type === 2 ? 'DEEP_LINK' : 'NATIVE_LAUNCH',
      appId: app.id,
      metaTag,
    });
  }

  /** Opens a web page in the TV's browser. */
  openUrl(url: string): Promise<void> {
    return this.launch({ id: 'org.tizen.browser', type: 4 }, url);
  }

  // --- Art channel ---

  private onArtMessage(message: ChannelMessage): void {
    const art = parseArtMessage(message);
    if (!art) return;
    const waiter = art.requestId === null ? undefined : this.pending.get(art.requestId);
    if (waiter && art.event === 'error') {
      waiter.reject(
        tvError(
          `The TV refused ${waiter.request} (error ${String(art.body['error_code'])}).`,
          String(art.body['error_code']),
        ),
      );
    } else if (waiter) {
      waiter.resolve(art.body);
    }
    this.emit('art', art);
  }

  /** One art request. Resolves with the TV's reply; rejects on its error or when it stays silent. */
  async art(request: string, extra: Reply = {}, patience = ART_TIMEOUT): Promise<Reply> {
    const id = typeof extra['id'] === 'string' ? extra['id'] : randomUUID();
    const reply = new Promise<Reply>((resolve, reject) => {
      this.pending.set(id, { request, resolve, reject });
    });
    try {
      await this.artChannel.send(artRequestMessage(request, id, extra));
      return await timeout(reply, patience, `The TV did not answer ${request}.`);
    } finally {
      this.pending.delete(id);
    }
  }

  /** Resolves with the next event of that name the TV pushes on the art channel. */
  private artEvent(event: string, patience: number): Promise<Reply> {
    let listener: (message: ArtMessage) => void = () => undefined;
    const pushed = new Promise<Reply>((resolve) => {
      listener = (message) => {
        if (message.event === event) resolve(message.body);
      };
      this.on('art', listener);
    });
    return timeout(pushed, patience, `The TV did not report ${event}.`).finally(() =>
      this.off('art', listener),
    );
  }

  /** Whether the TV shows art, as the art channel says; only a Frame has one. */
  async artMode(): Promise<boolean> {
    const reply = await this.art('get_artmode_status');
    return (reply['value'] ?? reply['status']) === 'on';
  }

  /**
   * Switches art mode and resolves with whether a request was needed.
   * The TV answers a change with a reply or only with an art_mode_changed event,
   * and a request for the mode it is already in with nothing at all.
   */
  async setArtMode(on: boolean): Promise<boolean> {
    if ((await this.artMode().catch(() => null)) === on) return false;
    try {
      await Promise.any([
        this.art('set_artmode_status', { value: on ? 'on' : 'off' }),
        this.artEvent('art_mode_changed', ART_TIMEOUT),
      ]);
    } catch {
      // silence is fine when the mode could not be read first and the TV was in it all along
      if ((await this.artMode().catch(() => null)) !== on)
        throw new Error('The TV did not change art mode.');
    }
    return true;
  }

  /**
   * The art the TV holds, or one category's: MY-C0002 the person's photos, MY-C0004 favourites, MY-C0008 Samsung's.
   * The TV answers with everything whatever category is asked for, so the list is filtered here, as NickWaterton's
   * samsung-tv-ws-api does (art.py, available()).
   */
  async artworks(category: string | null = null): Promise<Artwork[]> {
    const reply = await this.art('get_content_list', { category }, 15_000);
    const artworks = parseNested(reply['content_list']) as Artwork[];
    return category ? artworks.filter((artwork) => artwork.category_id === category) : artworks;
  }

  /** The artwork the TV shows in art mode. */
  async currentArtwork(): Promise<Artwork> {
    return (await this.art('get_current_artwork')) as unknown as Artwork;
  }

  /**
   * Chooses the artwork the TV shows in art mode; with `show` false, a TV showing television stays
   * on television.
   */
  async selectArtwork(contentId: string, show = true): Promise<void> {
    await this.art('select_image', { category_id: null, content_id: contentId, show });
  }

  /** Deletes an artwork from the TV. */
  async deleteArtwork(contentId: string): Promise<void> {
    await this.art('delete_image_list', { content_id_list: [{ content_id: contentId }] });
  }

  /** Gives the artwork a mount, by its matte id: `<type>_<colour>`, or `none`. */
  async setMatte(contentId: string, matte: string): Promise<void> {
    await this.art('change_matte', { content_id: contentId, matte_id: matte });
  }

  /** Gives the photo one of the TV's filters, by the filter's id. */
  async setPhotoFilter(contentId: string, filter: string): Promise<void> {
    await this.art('set_photo_filter', { content_id: contentId, filter_id: filter });
  }

  /** The matte types and colours the TV offers, each colour with its swatch; a matte id is `<type>_<colour>`, or `none`. */
  async mattes(): Promise<{
    types: string[];
    colours: string[];
    swatches: Record<string, string>;
  }> {
    const reply = await this.art('get_matte_list');
    const colours = parseNested(reply['matte_color_list']) as {
      color: string;
      R?: number;
      G?: number;
      B?: number;
    }[];
    const hex = (value: number | undefined) =>
      Math.max(0, Math.min(255, Math.round(value ?? 0)))
        .toString(16)
        .padStart(2, '0');
    return {
      types: (parseNested(reply['matte_type_list']) as { matte_type: string }[]).map(
        (matte) => matte.matte_type,
      ),
      colours: colours.map((colour) => colour.color),
      swatches: Object.fromEntries(
        colours.map((colour) => [
          colour.color,
          `#${hex(colour.R)}${hex(colour.G)}${hex(colour.B)}`,
        ]),
      ),
    };
  }

  /** The ids of the filters the TV offers for photos. */
  async photoFilters(): Promise<string[]> {
    return (
      parseNested((await this.art('get_photo_filter_list'))['filter_list']) as {
        filter_id: string;
      }[]
    ).map((filter) => filter.filter_id);
  }

  /** The slideshow as set; a TV that has never had one reports no category, which is then My Photos. */
  async slideshow(): Promise<Slideshow> {
    const reply = await this.art('get_slideshow_status');
    const minutes = Number(reply['value']);
    return {
      minutes: Number.isFinite(minutes) ? minutes : 0,
      category:
        typeof reply['category_id'] === 'string' && reply['category_id']
          ? reply['category_id']
          : 'MY-C0002',
      shuffle: reply['type'] === 'shuffleslideshow',
    };
  }

  /** Marks the artwork as a favourite, or no longer. */
  async setFavourite(contentId: string, favourite: boolean): Promise<void> {
    await this.art('change_favorite', { content_id: contentId, status: favourite ? 'on' : 'off' });
  }

  /** The art mode settings as one record of setting name to value. */
  async artSettings(): Promise<Partial<Record<ArtSetting, string>>> {
    try {
      const reply = await this.art('get_artmode_settings');
      // a setting's value may come as a number
      const settings = parseNested(reply['data']) as { item: string; value: string | number }[];
      return Object.fromEntries(settings.map((setting) => [setting.item, String(setting.value)]));
    } catch {
      // art APIs before 4.x have one getter per setting
      return { brightness: String((await this.art('get_brightness'))['value']) };
    }
  }

  /** Changes one art mode setting. */
  async setArtSetting(setting: ArtSetting, value: string | number): Promise<void> {
    await this.art(`set_${setting}`, { value: String(value) });
  }

  /** Frames up to 2021 know the same request as auto rotation. */
  async setSlideshow({ minutes, category, shuffle }: Slideshow): Promise<void> {
    const settings = {
      value: minutes > 0 ? String(minutes) : 'off',
      category_id: category,
      type: shuffle ? 'shuffleslideshow' : 'slideshow',
    };
    try {
      await this.art('set_slideshow_status', settings);
    } catch {
      await this.art('set_auto_rotation_status', settings);
    }
  }

  private async transferConnection(reply: Reply): Promise<TransferConnection> {
    const connection = parseNested(reply['conn_info']) as {
      ip: string;
      port: string | number;
      key: string;
      secured?: boolean;
    };
    const secured = connection.secured === true;
    // a 2022 Frame resets a secured socket that is opened straight after its reply
    if (secured) await this.transports.sleep(1000);
    return { ip: connection.ip, port: Number(connection.port), key: connection.key, secured };
  }

  private transferRequest(): Reply {
    const id = randomUUID();
    return { id, conn_info: { d2d_mode: 'socket', connection_id: randomInt(2 ** 32), id } };
  }

  /**
   * Uploads a JPEG or PNG to My Photos and resolves with its content id.
   * The TV reports the new image without a request id, so uploads must not overlap.
   */
  upload(image: Buffer, options: UploadOptions = {}): Promise<string> {
    return this.oneFileAtATime(() => this.sendImage(image, options));
  }

  private async sendImage(
    image: Buffer,
    { fileType = 'jpg', matte = 'none', portraitMatte = matte, date }: UploadOptions,
  ): Promise<string> {
    const type = fileType === 'jpeg' ? 'jpg' : fileType;
    const added = this.artEvent('image_added', 30_000);
    added.catch(() => undefined);
    const reply = await this.art(
      'send_image',
      {
        ...this.transferRequest(),
        file_type: type,
        image_date: date ?? imageDate(new Date()),
        matte_id: matte,
        portrait_matte_id: portraitMatte,
        file_size: image.length,
      },
      10_000,
    );
    const connection = await this.transferConnection(reply);
    await this.transports.sendFile(
      connection,
      encodeTransfer(
        {
          num: 0,
          total: 1,
          fileLength: image.length,
          fileName: 'dummy',
          fileType: type,
          secKey: connection.key,
          version: '0.0.1',
        },
        image,
      ),
    );
    return String((await added)['content_id']);
  }

  /** The thumbnail of one artwork; its header's fileType names the image format. */
  thumbnail(contentId: string): Promise<TransferFile> {
    return this.oneFileAtATime(() => this.receiveThumbnail(contentId));
  }

  /** Uploads and thumbnails take turns: the TV names a new image without saying which upload it was. */
  private oneFileAtATime<Value>(transfer: () => Promise<Value>): Promise<Value> {
    const turn = this.transfers.then(transfer);
    this.transfers = turn.catch(() => undefined);
    return turn;
  }

  private async receiveThumbnail(contentId: string): Promise<TransferFile> {
    const reply = await this.art(
      'get_thumbnail_list',
      {
        ...this.transferRequest(),
        content_id_list: [{ content_id: contentId }],
      },
      10_000,
    );
    const [file] = decodeTransfer(
      await this.transports.receiveFile(await this.transferConnection(reply)),
    );
    if (!file) throw new Error(`The TV sent no thumbnail for ${contentId}.`);
    return file;
  }

  // --- UPnP RenderingControl, port 9197 ---

  private async rendering(action: string, argumentsXml = ''): Promise<string> {
    const response = await this.transports.http(
      `http://${this.address}:9197/upnp/control/RenderingControl1`,
      {
        method: 'POST',
        ...soapRequest(action, argumentsXml),
      },
    );
    if (!response.ok) throw new Error(`The TV refused ${action}.`);
    return response.text();
  }

  // --- UPnP AVTransport, port 9197: the TV's media renderer ---

  private async transport(
    action: string,
    args: Readonly<Record<string, string>> = {},
  ): Promise<string> {
    const response = await this.transports.http(
      `http://${this.address}:9197/upnp/control/AVTransport1`,
      {
        method: 'POST',
        timeout: 10_000,
        ...transportRequest(action, args),
      },
    );
    const body = await response.text();
    if (!response.ok) {
      const fault = upnpFault(body);
      throw new Error(`The TV refused ${action}${fault ? ` (${fault})` : ''}.`);
    }
    return body;
  }

  /**
   * Plays a URL on the TV's own media renderer, which fetches it over HTTP. The sequence is Home
   * Assistant's (async_upnp_client profiles/dlna.py): stop, hand over the URL, wait while the TV
   * takes it in, then play.
   */
  async playUrl(url: string, media: Omit<Media, 'url'>): Promise<void> {
    await this.transport('Stop').catch(() => undefined); // nothing was playing
    await this.transport('SetAVTransportURI', {
      CurrentURI: url,
      CurrentURIMetaData: mediaMetadata({ url, ...media }),
    });
    for (let waited = 0; waited < MEDIA_SETTLE; waited += MEDIA_POLL) {
      if ((await this.transportState().catch(() => null)) !== 'TRANSITIONING') break;
      await this.transports.sleep(MEDIA_POLL);
    }
    await this.transport('Play', { Speed: '1' });
  }

  /**
   * The media type of a URL, found as Home Assistant does: the server's answer to HEAD, then to a
   * request for its first byte, then the file extension. Endless streams answer headers only.
   */
  async mediaType(url: string): Promise<string> {
    for (const request of [
      { method: 'HEAD' },
      { method: 'GET', headers: { Range: 'bytes=0-0' } },
    ]) {
      try {
        const response = await this.transports.http(url, { ...request, timeout: 3000 });
        const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
        if (response.ok && type && !GENERIC_TYPES.has(type)) return type;
      } catch {
        // unreachable or slow; the extension decides
      }
    }
    const extension =
      /\.([a-z0-9]+)(?:[?#]|$)/i.exec(new URL(url).pathname + '?')?.[1]?.toLowerCase() ?? '';
    return MEDIA_TYPES[extension] ?? 'video/mp4';
  }

  /** The renderer's transport state: STOPPED, PLAYING, TRANSITIONING, PAUSED_PLAYBACK or NO_MEDIA_PRESENT. */
  async transportState(): Promise<string> {
    return soapValue(await this.transport('GetTransportInfo'), 'CurrentTransportState');
  }

  /** The URL the renderer holds now, or an empty string. */
  async currentMediaUrl(): Promise<string> {
    return soapValue(await this.transport('GetMediaInfo'), 'CurrentURI')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, '&');
  }

  /** Stops what the TV's media renderer plays. */
  async stopPlayback(): Promise<void> {
    await this.transport('Stop');
  }

  /** The TV's volume, from 0 to 100, as its media renderer reports it. */
  async volume(): Promise<number> {
    return Number(soapValue(await this.rendering('GetVolume'), 'CurrentVolume'));
  }

  /** Sets the TV's volume, from 0 to 100. */
  async setVolume(volume: number): Promise<void> {
    await this.rendering('SetVolume', `<DesiredVolume>${Math.round(volume)}</DesiredVolume>`);
  }

  /** Whether the TV is muted. */
  async muted(): Promise<boolean> {
    return soapValue(await this.rendering('GetMute'), 'CurrentMute') === '1';
  }

  /** Mutes the TV, or turns its sound back on. */
  async setMuted(muted: boolean): Promise<void> {
    await this.rendering('SetMute', `<DesiredMute>${muted ? 1 : 0}</DesiredMute>`);
  }

  // --- Samsung IP Control, JSON-RPC over HTTPS on port 1516 ---

  /** IP Control takes one connection at a time, so calls queue behind each other. */
  private rpc(method: string, params: Reply, patience: number): Promise<Reply> {
    const call = this.rpcQueue.then(() => this.rpcNow(method, params, patience));
    this.rpcQueue = call.catch(() => undefined);
    return call;
  }

  private async rpcNow(method: string, params: Reply, patience: number): Promise<Reply> {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
    const reply = JSON.parse(await this.transports.rpc(this.address, body, patience)) as {
      result?: Reply;
      error?: { code: number; message?: string };
    };
    if (reply.error)
      throw tvError(
        `IP Control ${method}: ${reply.error.message ?? reply.error.code}`,
        reply.error.code,
      );
    return reply.result ?? {};
  }

  /** Calls an IP Control method with the token Homey holds; fails at once when Homey holds none. */
  ipControl(method: string, params: Reply = {}): Promise<Reply> {
    // a call without a token would be taken for a pairing attempt
    if (!this.ipControlToken)
      return Promise.reject(new Error('IP Control is not paired with this TV.'));
    return this.rpc(method, { AccessToken: this.ipControlToken, ...params }, 5000);
  }

  /**
   * Puts an Allow prompt on the TV, which must be on and not in art mode.
   * The TV keeps one token only: pairing here signs out any other IP Control client.
   */
  async pairIpControl(): Promise<string> {
    const result = await this.rpc('createAccessToken', {}, 35_000);
    this.ipControlToken = String(result['AccessToken']);
    return this.ipControlToken;
  }

  // --- Wake-on-LAN ---

  /**
   * Sends Wake-on-LAN packets to the TV's network card, a few times over, to the broadcast
   * addresses and to the TV.
   */
  async wake(mac: string): Promise<void> {
    const packet = magicPacket(mac);
    // shortcut: the directed broadcast assumes a /24 network; make it a setting if a larger LAN needs it
    const addresses = ['255.255.255.255', this.address.replace(/\d+$/, '255'), this.address];
    for (let round = 0; round < WAKE_ROUNDS; round++) {
      await this.transports.sendDatagram(packet, 9, addresses);
      await this.transports.sleep(100);
    }
  }
}
