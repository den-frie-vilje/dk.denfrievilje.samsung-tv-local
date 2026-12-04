// Wire formats of a Samsung Tizen TV's LAN interfaces, as pure functions.
// Sources and captured examples: docs/protocol.md.

/**
 * Where the TV is on the ladder: off the network, in standby, showing art, or on, showing
 * television.
 */
export type PowerState = 'off' | 'standby' | 'art' | 'tv';

/** How a key goes: a click, or a press and a release with a hold between them. */
export type KeyCommand = 'Click' | 'Press' | 'Release';

/** The `device` object of `GET http://<tv>:8001/api/v2/`. Every field is optional: models differ. */
export interface DeviceInfo {
  readonly PowerState?: string;
  readonly FrameTVSupport?: string;
  readonly TokenAuthSupport?: string;
  readonly name?: string;
  readonly modelName?: string;
  readonly wifiMac?: string;
  readonly id?: string;
}

/** The JSON header of a file on the art side socket; `fileLength` bytes of the file follow it. */
export interface TransferHeader {
  readonly fileLength: number;
  readonly fileType?: string;
  readonly num?: number;
  readonly total?: number;
  readonly [field: string]: unknown;
}

/** One file read off the art side socket. */
export interface TransferFile {
  readonly header: TransferHeader;
  readonly data: Buffer;
}

/** A message on one of the TV's websocket channels. */
export interface ChannelMessage {
  readonly event?: string;
  readonly data?: unknown;
}

/**
 * A message from the art channel, with its JSON body read, and the request it answers when it
 * answers one.
 */
export interface ArtMessage {
  readonly event: string;
  readonly requestId: string | null;
  readonly body: Readonly<Record<string, unknown>>;
}

/** Where a websocket channel is, and the name and token Homey connects with. */
export interface ChannelAddress {
  readonly address: string;
  readonly secure: boolean;
  readonly channel: string;
  readonly name: string;
  readonly token: string | null;
}

const RENDERING_CONTROL = 'urn:schemas-upnp-org:service:RenderingControl:1';
const LONGEST_KEY_REPEAT = 50;

/** The art API nests JSON inside JSON strings; art API 6.0 also sends "" and HTML-escaped quotes. */
export function parseNested(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  if (value === '') return [];
  try {
    return JSON.parse(value);
  } catch {
    return JSON.parse(
      value
        .replace(/&#34;|&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, '&'),
    );
  }
}

/** The Wake-on-LAN packet for a network card: 6 bytes of 0xff, then its MAC address 16 times. */
export function magicPacket(mac: string): Buffer {
  const bytes = Buffer.from(mac.replace(/[^0-9a-f]/gi, ''), 'hex');
  if (bytes.length !== 6) throw new Error(`Invalid MAC address: ${mac}`);
  return Buffer.concat([Buffer.alloc(6, 0xff), ...Array<Buffer>(16).fill(bytes)]);
}

/** File transfer framing on the art side socket: 4-byte big-endian header length, header JSON, bytes. */
export function encodeTransfer(header: TransferHeader, body: Buffer): Buffer {
  const head = Buffer.from(JSON.stringify(header));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(head.length);
  return Buffer.concat([length, head, body]);
}

/**
 * The files in a stream from the art side socket, framed as `encodeTransfer` frames them; a file
 * cut short is left out.
 */
export function decodeTransfer(stream: Buffer): TransferFile[] {
  const files: TransferFile[] = [];
  let offset = 0;
  while (offset + 4 <= stream.length) {
    const start = offset + 4 + stream.readUInt32BE(offset);
    if (start > stream.length) break;
    const header = JSON.parse(stream.subarray(offset + 4, start).toString()) as TransferHeader;
    // the length is the TV's JSON, which may carry it as text
    const length: unknown = header.fileLength;
    const end = start + Number(length);
    if (end > stream.length) break; // the TV closed the socket early
    files.push({ header, data: stream.subarray(start, end) });
    offset = end;
  }
  return files;
}

/** "home, right*3" becomes KEY_HOME, KEY_RIGHT, KEY_RIGHT, KEY_RIGHT. */
export function parseKeySequence(text: string): string[] {
  return text
    .split(/[\s,;]+/)
    .filter(Boolean)
    .flatMap((part) => {
      const [name = '', count = '1'] = part.split('*');
      const key = name.toUpperCase().startsWith('KEY_')
        ? name.toUpperCase()
        : `KEY_${name.toUpperCase()}`;
      // the text comes from a Flow card: a repeat that is not a whole number above zero counts as one
      const repeat = Math.min(Math.max(Math.floor(Number(count)) || 1, 1), LONGEST_KEY_REPEAT);
      return Array<string>(repeat).fill(key);
    });
}

/** The address of one of the TV's websocket channels, with the name Homey shows and its token. */
export function channelUrl({ address, secure, channel, name, token }: ChannelAddress): string {
  // TVs without token authentication (2016 models) only speak plain websocket on port 8001
  const origin = secure ? `wss://${address}:8002` : `ws://${address}:8001`;
  const query = `name=${Buffer.from(name).toString('base64')}${token ? `&token=${token}` : ''}`;
  return `${origin}/api/v2/channels/${channel}?${query}`;
}

/** The remote channel's message for one key. */
export function keyMessage(key: string, command: KeyCommand) {
  return {
    method: 'ms.remote.control',
    params: { Cmd: command, DataOfCmd: key, Option: 'false', TypeOfRemote: 'SendRemoteKey' },
  } as const;
}

/** The old art API reads `id`, the new one `request_id`; both carry the same value. */
export function artRequestMessage(
  request: string,
  id: string,
  extra: Readonly<Record<string, unknown>>,
) {
  return {
    method: 'ms.channel.emit',
    params: {
      event: 'art_app_request',
      to: 'host',
      data: JSON.stringify({ request, id, request_id: id, ...extra }),
    },
  } as const;
}

/** Reads a message from the art channel; null for anything else the channel carries. */
export function parseArtMessage(message: ChannelMessage): ArtMessage | null {
  if (message.event !== 'd2d_service_message' || typeof message.data !== 'string') return null;
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(message.data) as Record<string, unknown>;
  } catch {
    return null;
  }
  const requestId = body['request_id'] ?? body['id'];
  return {
    event: String(body['event']),
    requestId: typeof requestId === 'string' ? requestId : null,
    body,
  };
}

/** A request to the RenderingControl service of the TV's UPnP media renderer. */
export function soapRequest(action: string, argumentsXml = '') {
  return {
    headers: {
      'Content-Type': 'text/xml; charset="utf-8"',
      SOAPAction: `"${RENDERING_CONTROL}#${action}"`,
    },
    body:
      '<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" ' +
      's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>' +
      `<u:${action} xmlns:u="${RENDERING_CONTROL}"><InstanceID>0</InstanceID><Channel>Master</Channel>` +
      `${argumentsXml}</u:${action}></s:Body></s:Envelope>`,
  };
}

const AV_TRANSPORT = 'urn:schemas-upnp-org:service:AVTransport:1';

const escapeXml = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A media address for the TV's renderer to play, with its type and the title the TV shows. */
export interface Media {
  readonly url: string;
  readonly mimeType: string;
  readonly title: string;
}

/** The DIDL-Lite description a UPnP renderer reads to know what a URL holds. */
export function mediaMetadata({ url, mimeType, title }: Media): string {
  const kind = mimeType.split('/')[0];
  const upnpClass =
    kind === 'image'
      ? 'object.item.imageItem.photo'
      : kind === 'audio'
        ? 'object.item.audioItem.musicTrack'
        : 'object.item.videoItem';
  return (
    '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" ' +
    'xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/"><item id="0" parentID="-1" restricted="1">' +
    `<dc:title>${escapeXml(title)}</dc:title><upnp:class>${upnpClass}</upnp:class>` +
    `<res protocolInfo="http-get:*:${escapeXml(mimeType)}:*">${escapeXml(url)}</res></item></DIDL-Lite>`
  );
}

/** An AVTransport call; each argument's text is escaped, so the DIDL-Lite description travels as text. */
export function transportRequest(action: string, args: Readonly<Record<string, string>> = {}) {
  const argumentsXml = Object.entries(args)
    .map(([name, value]) => `<${name}>${escapeXml(value)}</${name}>`)
    .join('');
  return {
    headers: {
      'Content-Type': 'text/xml; charset="utf-8"',
      SOAPAction: `"${AV_TRANSPORT}#${action}"`,
    },
    body:
      '<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" ' +
      's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>' +
      `<u:${action} xmlns:u="${AV_TRANSPORT}"><InstanceID>0</InstanceID>${argumentsXml}</u:${action}></s:Body></s:Envelope>`,
  };
}

/** The error code and description in a UPnP fault, for a message people can act on. */
export function upnpFault(xml: string): string | null {
  const code = /<errorCode>([^<]*)</.exec(xml)?.[1];
  if (code === undefined) return null;
  const description = /<errorDescription>([^<]*)</.exec(xml)?.[1];
  return description ? `${code} ${description}` : code;
}

/** The text of one element of a SOAP reply; it throws when the reply has none. */
export function soapValue(xml: string, tag: string): string {
  const value = new RegExp(`<${tag}>([^<]*)<`).exec(xml)?.[1];
  if (value === undefined) throw new Error(`The TV's reply has no ${tag}.`);
  return value;
}

/**
 * The TV's state from its REST device info and, when known, whether the art channel says art mode
 * is on.
 */
export function derivePowerState(info: DeviceInfo | null, artMode: boolean | null): PowerState {
  if (!info) return 'off';
  // art API 6.0 keeps reporting art mode on in standby, so the REST power state decides first
  if (info.PowerState !== undefined && info.PowerState !== 'on') return 'standby';
  return artMode ? 'art' : 'tv';
}

/** A date in the form the TV records image dates in: `YYYY:MM:DD HH:MM:SS`. */
export function imageDate(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}:${pad(date.getMonth() + 1)}:${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}
