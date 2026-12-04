import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  artRequestMessage,
  channelUrl,
  decodeTransfer,
  derivePowerState,
  encodeTransfer,
  imageDate,
  keyMessage,
  magicPacket,
  parseArtMessage,
  parseKeySequence,
  parseNested,
  mediaMetadata,
  soapRequest,
  transportRequest,
  soapValue,
} from '../lib/protocol.mts';

describe('parseNested', () => {
  it('parses a JSON string', () => {
    assert.deepEqual(parseNested('[{"content_id":"MY-F0001"}]'), [{ content_id: 'MY-F0001' }]);
  });

  it('passes values through that are already parsed', () => {
    assert.deepEqual(parseNested([{ a: 1 }]), [{ a: 1 }]);
  });

  it('reads the empty string that art API 6.0 sends as an empty list', () => {
    assert.deepEqual(parseNested(''), []);
  });

  it('unescapes the HTML entities that art API 6.0 sends', () => {
    assert.deepEqual(
      parseNested('{&#34;ip&#34;:&quot;10.0.0.2&quot;,&#34;a&#34;:&#34;b &amp; c&#34;}'),
      { ip: '10.0.0.2', a: 'b & c' },
    );
  });

  it('throws on text that is not JSON either way', () => {
    assert.throws(() => parseNested('not json'));
  });
});

describe('magicPacket', () => {
  it('is six 0xff bytes followed by the MAC address sixteen times', () => {
    const packet = magicPacket('80:8a:bd:c8:83:3d');
    assert.equal(packet.length, 102);
    assert.equal(packet.subarray(0, 6).toString('hex'), 'ffffffffffff');
    assert.equal(packet.subarray(6, 12).toString('hex'), '808abdc8833d');
    assert.equal(packet.subarray(96, 102).toString('hex'), '808abdc8833d');
  });

  it('accepts dashes and upper case', () => {
    assert.deepEqual(magicPacket('80-8A-BD-C8-83-3D'), magicPacket('80:8a:bd:c8:83:3d'));
  });

  it('rejects anything that is not six bytes', () => {
    assert.throws(() => magicPacket('80:8a:bd'), /Invalid MAC address/);
  });
});

describe('file transfer framing', () => {
  it('writes a four-byte big-endian header length, the header JSON and the bytes', () => {
    const frame = encodeTransfer({ fileLength: 3 }, Buffer.from('abc'));
    const header = '{"fileLength":3}';
    assert.equal(frame.readUInt32BE(0), header.length);
    assert.equal(frame.subarray(4, 4 + header.length).toString(), header);
    assert.equal(frame.subarray(4 + header.length).toString(), 'abc');
  });

  it('reads back several files from one stream', () => {
    const stream = Buffer.concat([
      encodeTransfer({ fileLength: 3, num: 0, total: 2, fileType: 'jpg' }, Buffer.from('abc')),
      encodeTransfer({ fileLength: 2, num: 1, total: 2, fileType: 'jpg' }, Buffer.from('de')),
    ]);
    const files = decodeTransfer(stream);
    assert.deepEqual(
      files.map((file) => file.data.toString()),
      ['abc', 'de'],
    );
    assert.equal(files[1]?.header.fileType, 'jpg');
  });

  it('drops a file the TV cut short and keeps the complete ones', () => {
    const stream = Buffer.concat([
      encodeTransfer({ fileLength: 3 }, Buffer.from('abc')),
      encodeTransfer({ fileLength: 10 }, Buffer.from('short')),
    ]);
    assert.deepEqual(
      decodeTransfer(stream).map((file) => file.data.toString()),
      ['abc'],
    );
  });

  it('reads nothing from an empty stream', () => {
    assert.deepEqual(decodeTransfer(Buffer.alloc(0)), []);
  });
});

describe('parseKeySequence', () => {
  it('adds the KEY_ prefix, upper-cases and splits on commas and spaces', () => {
    assert.deepEqual(parseKeySequence('home, right KEY_ENTER'), [
      'KEY_HOME',
      'KEY_RIGHT',
      'KEY_ENTER',
    ]);
  });

  it('repeats a key written as name*count', () => {
    assert.deepEqual(parseKeySequence('down*3'), ['KEY_DOWN', 'KEY_DOWN', 'KEY_DOWN']);
  });

  it('caps a repeat at fifty so a typo cannot flood the TV', () => {
    assert.equal(parseKeySequence('up*9999').length, 50);
  });

  it('reads a repeat that is negative, fractional or not a number as something sensible, never a crash', () => {
    assert.deepEqual(parseKeySequence('up*-1'), ['KEY_UP']);
    assert.deepEqual(parseKeySequence('right*2.5'), ['KEY_RIGHT', 'KEY_RIGHT']);
    assert.deepEqual(parseKeySequence('left*many'), ['KEY_LEFT']);
  });

  it('is empty for blank text', () => {
    assert.deepEqual(parseKeySequence('  '), []);
  });
});

describe('channelUrl', () => {
  it('uses TLS on port 8002 and carries the base64 name and the token', () => {
    assert.equal(
      channelUrl({
        address: '10.0.0.2',
        secure: true,
        channel: 'samsung.remote.control',
        name: 'Homey',
        token: '123',
      }),
      'wss://10.0.0.2:8002/api/v2/channels/samsung.remote.control?name=SG9tZXk=&token=123',
    );
  });

  it('leaves the token out before pairing', () => {
    assert.equal(
      channelUrl({
        address: '10.0.0.2',
        secure: true,
        channel: 'com.samsung.art-app',
        name: 'Homey',
        token: null,
      }),
      'wss://10.0.0.2:8002/api/v2/channels/com.samsung.art-app?name=SG9tZXk=',
    );
  });

  it('uses a plain websocket on port 8001 for TVs without token authentication', () => {
    assert.equal(
      channelUrl({
        address: '10.0.0.2',
        secure: false,
        channel: 'samsung.remote.control',
        name: 'Homey',
        token: null,
      }),
      'ws://10.0.0.2:8001/api/v2/channels/samsung.remote.control?name=SG9tZXk=',
    );
  });
});

describe('keyMessage', () => {
  it('builds the remote control payload', () => {
    assert.deepEqual(keyMessage('KEY_VOLUP', 'Click'), {
      method: 'ms.remote.control',
      params: {
        Cmd: 'Click',
        DataOfCmd: 'KEY_VOLUP',
        Option: 'false',
        TypeOfRemote: 'SendRemoteKey',
      },
    });
  });
});

describe('art messages', () => {
  it('wraps a request as a JSON string with the same id in id and request_id', () => {
    const message = artRequestMessage('get_artmode_status', 'abc', {});
    assert.equal(message.method, 'ms.channel.emit');
    assert.equal(message.params.event, 'art_app_request');
    assert.equal(message.params.to, 'host');
    assert.deepEqual(JSON.parse(message.params.data), {
      request: 'get_artmode_status',
      id: 'abc',
      request_id: 'abc',
    });
  });

  it('adds the extra fields of a request', () => {
    const message = artRequestMessage('set_artmode_status', 'abc', { value: 'on' });
    assert.equal((JSON.parse(message.params.data) as { value: unknown }).value, 'on');
  });

  it('unwraps a reply and finds its request id under either name', () => {
    const newApi = parseArtMessage({
      event: 'd2d_service_message',
      data: '{"event":"artmode_status","value":"on","request_id":"abc"}',
    });
    const oldApi = parseArtMessage({
      event: 'd2d_service_message',
      data: '{"event":"artmode_status","value":"on","id":"abc"}',
    });
    assert.equal(newApi?.requestId, 'abc');
    assert.equal(oldApi?.requestId, 'abc');
    assert.equal(newApi.event, 'artmode_status');
    assert.equal(newApi.body['value'], 'on');
  });

  it('ignores other channel events and unreadable data', () => {
    assert.equal(parseArtMessage({ event: 'ms.channel.clientConnect', data: {} }), null);
    assert.equal(parseArtMessage({ event: 'd2d_service_message', data: 'not json' }), null);
  });
});

describe('SOAP', () => {
  it('builds a RenderingControl request with its SOAPAction header', () => {
    const request = soapRequest('SetVolume', '<DesiredVolume>20</DesiredVolume>');
    assert.equal(
      request.headers.SOAPAction,
      '"urn:schemas-upnp-org:service:RenderingControl:1#SetVolume"',
    );
    assert.match(
      request.body,
      /<u:SetVolume xmlns:u="urn:schemas-upnp-org:service:RenderingControl:1">/,
    );
    assert.match(
      request.body,
      /<InstanceID>0<\/InstanceID><Channel>Master<\/Channel><DesiredVolume>20<\/DesiredVolume>/,
    );
  });

  it('reads a value from the reply the TV sends', () => {
    const reply =
      '<s:Body><u:GetVolumeResponse><CurrentVolume>1</CurrentVolume>\n</u:GetVolumeResponse></s:Body>';
    assert.equal(soapValue(reply, 'CurrentVolume'), '1');
  });

  it('throws when the value is missing', () => {
    assert.throws(() => soapValue('<s:Body/>', 'CurrentVolume'), /CurrentVolume/);
  });
});

describe('media for the TV renderer', () => {
  it('describes a video URL as a DIDL-Lite item with its MIME type, escaping the URL', () => {
    const didl = mediaMetadata({
      url: 'http://10.0.0.5:1984/api/stream.mp4?src=printer&x=1',
      mimeType: 'video/mp4',
      title: 'Printer',
    });
    assert.match(didl, /^<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0\/DIDL-Lite\/"/);
    assert.match(didl, /<upnp:class>object\.item\.videoItem<\/upnp:class>/);
    assert.match(
      didl,
      /<res protocolInfo="http-get:\*:video\/mp4:\*">http:\/\/10\.0\.0\.5:1984\/api\/stream\.mp4\?src=printer&amp;x=1<\/res>/,
    );
    assert.match(didl, /<dc:title>Printer<\/dc:title>/);
  });

  it('describes an image as a photo', () => {
    const didl = mediaMetadata({
      url: 'http://10.0.0.4/api/image/abc',
      mimeType: 'image/jpeg',
      title: 'Message',
    });
    assert.match(didl, /<upnp:class>object\.item\.imageItem\.photo<\/upnp:class>/);
  });

  it('describes audio as a music track', () => {
    assert.match(
      mediaMetadata({ url: 'http://x/a.mp3', mimeType: 'audio/mpeg', title: 'Radio' }),
      /object\.item\.audioItem\.musicTrack/,
    );
  });

  it('escapes the title', () => {
    assert.match(
      mediaMetadata({ url: 'http://x/', mimeType: 'video/mp4', title: 'Tom & <Jerry>' }),
      /Tom &amp; &lt;Jerry&gt;/,
    );
  });

  it('builds an AVTransport request that carries the URL and its description, escaped once more inside SOAP', () => {
    const didl = mediaMetadata({
      url: 'http://x/v.mp4?a=1&b=2',
      mimeType: 'video/mp4',
      title: 'V',
    });
    const request = transportRequest('SetAVTransportURI', {
      CurrentURI: 'http://x/v.mp4?a=1&b=2',
      CurrentURIMetaData: didl,
    });
    assert.equal(
      request.headers.SOAPAction,
      '"urn:schemas-upnp-org:service:AVTransport:1#SetAVTransportURI"',
    );
    assert.match(
      request.body,
      /<InstanceID>0<\/InstanceID><CurrentURI>http:\/\/x\/v\.mp4\?a=1&amp;b=2<\/CurrentURI>/,
    );
    assert.match(request.body, /<CurrentURIMetaData>&lt;DIDL-Lite /);
    assert.doesNotMatch(request.body, /<Channel>/);
  });

  it('builds Play with its speed and Stop with nothing else', () => {
    assert.match(
      transportRequest('Play', { Speed: '1' }).body,
      /<u:Play xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0<\/InstanceID><Speed>1<\/Speed><\/u:Play>/,
    );
    assert.match(
      transportRequest('Stop').body,
      /<u:Stop xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"><InstanceID>0<\/InstanceID><\/u:Stop>/,
    );
  });
});

describe('derivePowerState', () => {
  it('is off when the TV does not answer', () => {
    assert.equal(derivePowerState(null, null), 'off');
  });

  it('is standby whatever the art channel says, because art API 6.0 still reports on in standby', () => {
    assert.equal(derivePowerState({ PowerState: 'standby' }, true), 'standby');
  });

  it('is art when the TV is on and art mode is on', () => {
    assert.equal(derivePowerState({ PowerState: 'on' }, true), 'art');
  });

  it('is tv when the TV is on and art mode is off or unknown', () => {
    assert.equal(derivePowerState({ PowerState: 'on' }, false), 'tv');
    assert.equal(derivePowerState({ PowerState: 'on' }, null), 'tv');
  });

  it('treats a TV that answers without a power state as on, as older models do', () => {
    assert.equal(derivePowerState({}, null), 'tv');
  });
});

describe('imageDate', () => {
  it('formats a date the way the art API expects', () => {
    assert.equal(imageDate(new Date(2026, 11, 3, 9, 5, 7)), '2026:12:03 09:05:07');
  });
});
