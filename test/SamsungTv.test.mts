import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { decodeTransfer, encodeTransfer } from '../lib/protocol.mts';
import { SamsungTv } from '../lib/SamsungTv.mts';
import type { SamsungTvOptions } from '../lib/SamsungTv.mts';
import { FakeTransports, tiles, until } from './fakes.mts';

type Json = Record<string, unknown>;

function setup(options: Partial<SamsungTvOptions> = {}) {
  const fake = new FakeTransports();
  const tv = new SamsungTv({ address: '10.0.0.2', token: '111', ...options }, fake);
  return { tv, fake };
}

const paramsOf = (message: Json | undefined) => message?.['params'] as Json;

describe('device information', () => {
  it('reads the device description over REST', async () => {
    const { tv, fake } = setup();
    fake.httpReply = () => ({ body: '{"device":{"PowerState":"on","name":"Bedroom"}}' });
    assert.deepEqual(await tv.info(), { PowerState: 'on', name: 'Bedroom' });
    assert.equal(fake.httpRequests[0]?.url, 'http://10.0.0.2:8001/api/v2/');
  });

  it('is null when the TV does not answer', async () => {
    const { tv, fake } = setup();
    fake.httpReply = () => new Error('ECONNREFUSED');
    assert.equal(await tv.info(), null);
  });
});

describe('feature detection', () => {
  it('reports what a wired 2022 Frame with IP Control offers', async () => {
    const { tv, fake } = setup();
    fake.openPorts.add(1516);
    fake.httpReply = (url) =>
      url.includes(':9197')
        ? { body: '<CurrentVolume>7</CurrentVolume>' }
        : {
            body: '{"device":{"FrameTVSupport":"true","TokenAuthSupport":"true","PowerState":"on"}}',
          };
    const features = await tv.detectFeatures();
    assert.deepEqual(
      { ...features, info: undefined },
      {
        info: undefined,
        tokenAuthentication: true,
        artMode: true,
        upnpVolume: true,
        ipControl: true,
      },
    );
  });

  it('reports a plain Tizen TV without art mode, UPnP volume or IP Control', async () => {
    const { tv, fake } = setup();
    fake.httpReply = (url) =>
      url.includes(':9197')
        ? new Error('ECONNREFUSED')
        : { body: '{"device":{"FrameTVSupport":"false","TokenAuthSupport":"false"}}' };
    const features = await tv.detectFeatures();
    assert.deepEqual(
      { ...features, info: undefined },
      {
        info: undefined,
        tokenAuthentication: false,
        artMode: false,
        upnpVolume: false,
        ipControl: false,
      },
    );
  });

  it('refuses to detect features on a TV in standby, where UPnP and IP Control stay silent', async () => {
    const { tv, fake } = setup();
    fake.openPorts.add(1516);
    fake.httpReply = () => ({
      body: '{"device":{"PowerState":"standby","FrameTVSupport":"true"}}',
    });
    await assert.rejects(tv.detectFeatures(), { code: 'standby' });
  });

  it('refuses to detect anything on a TV that does not answer', async () => {
    const { tv, fake } = setup();
    fake.httpReply = () => new Error('ECONNREFUSED');
    await assert.rejects(tv.detectFeatures(), /does not answer/);
  });
});

describe('pairing on the remote channel', () => {
  it('connects without a token, then keeps the token the TV hands out as a string', async () => {
    const { tv, fake } = setup({ token: null });
    fake.acceptSockets = false;
    const tokens: string[] = [];
    tv.on('token', (token) => tokens.push(token));
    const paired = tv.pair();
    const socket = await fake.socket(0);
    assert.equal(
      socket.url,
      'wss://10.0.0.2:8002/api/v2/channels/samsung.remote.control?name=SG9tZXk=',
    );
    socket.accept({ token: 12345678 });
    assert.equal(await paired, '12345678');
    assert.deepEqual(tokens, ['12345678']);
    assert.equal(tv.token, '12345678');
  });

  it('fails with the code unauthorized when the TV denies access', async () => {
    const { tv, fake } = setup({ token: null });
    fake.acceptSockets = false;
    const paired = tv.pair();
    (await fake.socket(0)).receive({ event: 'ms.channel.unauthorized' });
    await assert.rejects(paired, { code: 'unauthorized' });
  });

  it('fails with the code timeOut when nobody chooses Allow', async () => {
    const { tv, fake } = setup({ token: null });
    fake.acceptSockets = false;
    const paired = tv.pair();
    (await fake.socket(0)).receive({ event: 'ms.channel.timeOut' });
    await assert.rejects(paired, { code: 'timeOut' });
  });

  it('fails when the TV never answers', async (test) => {
    test.mock.timers.enable({ apis: ['setTimeout'] });
    const { tv, fake } = setup({ token: null });
    fake.acceptSockets = false;
    const paired = tv.pair(60_000);
    await fake.socket(0);
    test.mock.timers.tick(60_000);
    await assert.rejects(paired, /in time/);
    assert.equal(fake.sockets[0]?.closed, true);
  });

  it('abandons a connection that is still opening when closed', async () => {
    const { tv, fake } = setup({ token: null });
    fake.acceptSockets = false;
    const paired = tv.pair();
    const socket = await fake.socket(0);
    tv.close();
    assert.equal(socket.closed, true);
    await assert.rejects(paired);
    fake.acceptSockets = true;
    await tv.key('KEY_HOME');
    assert.equal(fake.sockets.length, 2);
  });

  it('uses a plain websocket for a TV without token authentication', async () => {
    const { tv, fake } = setup({ token: null, secure: false });
    await tv.pair();
    assert.match(fake.sockets[0]?.url ?? '', /^ws:\/\/10\.0\.0\.2:8001\//);
  });
});

describe('remote keys', () => {
  it('sends a key click and reuses the open channel', async () => {
    const { tv, fake } = setup();
    await tv.key('KEY_HOME');
    await tv.key('KEY_ENTER');
    assert.equal(fake.sockets.length, 1);
    assert.match(fake.sockets[0]?.url ?? '', /&token=111$/);
    assert.deepEqual(fake.keys, ['Click KEY_HOME', 'Click KEY_ENTER']);
  });

  it('paces keys 300 ms apart and keeps their order', async () => {
    const { tv, fake } = setup();
    await Promise.all([tv.key('KEY_1'), tv.key('KEY_2'), tv.key('KEY_3')]);
    assert.deepEqual(fake.keys, ['Click KEY_1', 'Click KEY_2', 'Click KEY_3']);
    assert.deepEqual(fake.sleeps, [300, 300, 300]);
  });

  it('sends a written key sequence', async () => {
    const { tv, fake } = setup();
    await tv.keys('home, down*2');
    assert.deepEqual(fake.keys, ['Click KEY_HOME', 'Click KEY_DOWN', 'Click KEY_DOWN']);
  });

  it('holds a key by pressing, waiting and releasing', async () => {
    const { tv, fake } = setup();
    await tv.hold('KEY_POWER', 3500);
    assert.deepEqual(fake.keys, ['Press KEY_POWER', 'Release KEY_POWER']);
    assert.ok(fake.sleeps.includes(3500));
  });

  it('opens a new channel after the TV dropped the old one', async () => {
    const { tv, fake } = setup();
    await tv.key('KEY_HOME');
    fake.sockets[0]?.close();
    await tv.key('KEY_HOME');
    assert.equal(fake.sockets.length, 2);
  });

  it('keeps sending keys after one of them failed', async () => {
    const { tv, fake } = setup();
    fake.acceptSockets = false;
    const first = tv.key('KEY_1');
    (await fake.socket(0)).fail(new Error('ECONNREFUSED'));
    await assert.rejects(first, /ECONNREFUSED/);
    fake.acceptSockets = true;
    await tv.key('KEY_2');
    assert.deepEqual(fake.keys, ['Click KEY_2']);
  });

  it('types text into the TV as base64', async () => {
    const { tv, fake } = setup();
    await tv.text('søg');
    assert.deepEqual(paramsOf(fake.sockets[0]?.sent[0]), {
      Cmd: Buffer.from('søg').toString('base64'),
      DataOfCmd: 'base64',
      TypeOfRemote: 'SendInputString',
    });
  });
});

describe('apps', () => {
  it('lists the installed apps the TV reports on the remote channel', async () => {
    const { tv, fake } = setup();
    const listed = tv.apps();
    const socket = await fake.channel('samsung.remote.control');
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    socket.receive({
      event: 'ed.installedApp.get',
      data: { data: [{ appId: '111299001912', app_type: 2, name: 'YouTube' }] },
    });
    assert.deepEqual(await listed, [{ id: '111299001912', name: 'YouTube', type: 2 }]);
  });

  it('probes known app ids over REST when the TV no longer answers the list request', async (test) => {
    test.mock.timers.enable({ apis: ['setTimeout'] });
    const { tv, fake } = setup();
    fake.httpReply = (url) =>
      url.endsWith('/3201907018807') ? { body: '{"name":"Netflix"}' } : { status: 404 };
    const listed = tv.apps();
    await fake.channel('samsung.remote.control');
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    test.mock.timers.tick(3000);
    assert.deepEqual(await listed, [{ id: '3201907018807', name: 'Netflix', type: 2 }]);
  });

  it('leaves no listener behind when the TV does not answer the list request', async (test) => {
    test.mock.timers.enable({ apis: ['setTimeout'] });
    const { tv, fake } = setup();
    fake.httpReply = () => ({ status: 404 });
    for (let round = 0; round < 2; round++) {
      const listed = tv.apps();
      await fake.channel('samsung.remote.control');
      for (let turn = 0; turn < 3; turn++) await new Promise(setImmediate);
      test.mock.timers.tick(3000);
      await listed;
    }
    assert.equal(tv.listenerCount('remote'), 0);
  });

  it('launches the browser found by the REST probe natively, as it is not a web app', async (test) => {
    test.mock.timers.enable({ apis: ['setTimeout'] });
    const { tv, fake } = setup();
    fake.httpReply = (url) =>
      url.endsWith('/org.tizen.browser') ? { body: '{"name":"Internet"}' } : { status: 404 };
    const listed = tv.apps();
    await fake.channel('samsung.remote.control');
    for (let turn = 0; turn < 3; turn++) await new Promise(setImmediate);
    test.mock.timers.tick(3000);
    assert.deepEqual(await listed, [{ id: 'org.tizen.browser', name: 'Internet', type: 4 }]);
  });

  it('probes the app catalogue and lists each app once, under the id the TV knows', async (test) => {
    test.mock.timers.enable({ apis: ['setTimeout'] });
    const { tv, fake } = setup();
    const installed = new Set(['11101200001', '111299001912', '3201606009684']); // an older Netflix id, YouTube, Spotify
    fake.httpReply = (url) =>
      installed.has(url.split('/').pop() ?? '') ? { body: '{}' } : { status: 404 };
    const listed = tv.apps();
    await fake.channel('samsung.remote.control');
    for (let turn = 0; turn < 3; turn++) await new Promise(setImmediate);
    test.mock.timers.tick(3000);
    assert.deepEqual((await listed).map((app) => `${app.name} ${app.id}`).sort(), [
      'Netflix 11101200001',
      'Spotify 3201606009684',
      'YouTube 111299001912',
    ]);
  });

  it('only probes a TV that left the list request unanswered once', async (test) => {
    test.mock.timers.enable({ apis: ['setTimeout'] });
    const { tv, fake } = setup();
    fake.httpReply = (url) =>
      url.endsWith('/111299001912') ? { body: '{"name":"YouTube"}' } : { status: 404 };
    const first = tv.apps();
    await fake.channel('samsung.remote.control');
    for (let turn = 0; turn < 3; turn++) await new Promise(setImmediate);
    test.mock.timers.tick(3000);
    await first;
    const asked = () =>
      fake.sockets
        .flatMap((socket) => socket.sent)
        .filter(
          (message) => (message['params'] as Json | undefined)?.['event'] === 'ed.installedApp.get',
        ).length;
    assert.equal(asked(), 1);
    // no timer runs now: the second look is the probe alone
    assert.deepEqual(await tv.apps(), [{ id: '111299001912', name: 'YouTube', type: 2 }]);
    assert.equal(asked(), 1);
  });

  it('asks once more for an app whose connection the TV dropped', async (test) => {
    test.mock.timers.enable({ apis: ['setTimeout'] });
    const { tv, fake } = setup();
    let dropped = false;
    fake.httpReply = (url) => {
      if (!url.endsWith('/111299001912')) return { status: 404 };
      if (!dropped) {
        dropped = true;
        return new TypeError('fetch failed');
      }
      return { body: '{"name":"YouTube"}' };
    };
    const listed = tv.apps();
    await fake.socket(0);
    for (let turn = 0; turn < 3; turn++) await new Promise(setImmediate);
    test.mock.timers.tick(3000);
    assert.deepEqual(await listed, [{ id: '111299001912', name: 'YouTube', type: 2 }]);
  });

  it('lists the apps on the home screen from its quick-settings service, leaving inputs out', async () => {
    const { tv, fake } = setup();
    fake.onEmit = (event, data) =>
      event === '/sec/tv/appdata/mobilebff'
        ? tiles(data, [
            { appId: 'd/webapp@3201901017732', title: 'DRTV' },
            { appId: 'd/webapp@3202205027312', title: 'Hue Sync' },
            { appId: 's/source.layer.hdmi@HDMI1', title: 'PC' },
          ])
        : undefined;
    assert.deepEqual(await tv.apps(), [
      { id: '3201901017732', name: 'DRTV', type: 2 },
      { id: '3202205027312', name: 'Hue Sync', type: 2 },
    ]);
    assert.ok(
      fake.sockets.some((socket) => socket.url.includes('/channels/com.samsung.tv.mobilebff?')),
    );
    assert.ok(
      !fake.httpRequests.some(({ url }) => url.includes('/applications/')),
      'no known id was probed',
    );
  });

  it('opens an app by REST POST, which a 2022 Frame obeys where it ignores the deep link', async () => {
    const { tv, fake } = setup();
    await tv.launch({ id: '111299001912', type: 2 });
    assert.equal(
      fake.httpRequests.at(-1)?.url,
      'http://10.0.0.2:8001/api/v2/applications/111299001912',
    );
    assert.equal(fake.httpRequests.at(-1)?.request.method, 'POST');
    assert.equal(fake.sockets.length, 0);
  });

  it('opens a native app with an address on the remote channel', async () => {
    const { tv, fake } = setup();
    await tv.launch({ id: 'org.tizen.browser', type: 4 }, 'https://example.com');
    assert.deepEqual(paramsOf(fake.sockets[0]?.sent[0])['data'], {
      action_type: 'NATIVE_LAUNCH',
      appId: 'org.tizen.browser',
      metaTag: 'https://example.com',
    });
  });

  it('reads whether an app is running, and closes it, over REST', async () => {
    const { tv, fake } = setup();
    fake.httpReply = () => ({ body: '{"running":true,"visible":true}' });
    assert.equal(await tv.appRunning('111299001912'), true);
    await tv.closeApp('111299001912');
    assert.equal(fake.httpRequests[1]?.request.method, 'DELETE');
    assert.equal(
      fake.httpRequests[1]?.url,
      'http://10.0.0.2:8001/api/v2/applications/111299001912',
    );
  });

  it('reports an app that is not installed as not running', async () => {
    const { tv, fake } = setup();
    fake.httpReply = () => ({ status: 404 });
    assert.equal(await tv.appRunning('nope'), false);
  });
});

describe('art requests', () => {
  it('resolves with the reply that carries the request id', async () => {
    const { tv, fake } = setup();
    fake.artReply = () => ({ event: 'artmode_status', value: 'on' });
    assert.equal(await tv.artMode(), true);
    assert.equal(fake.artRequests[0]?.['request'], 'get_artmode_status');
    assert.equal(fake.artRequests[0]?.['id'], fake.artRequests[0]?.['request_id']);
    assert.match(fake.sockets[0]?.url ?? '', /com\.samsung\.art-app/);
  });

  it('reads the mattes and photo filters the TV offers, as a 2022 Frame sends them', async () => {
    const { tv, fake } = setup();
    fake.artReply = (request) =>
      request['request'] === 'get_matte_list'
        ? {
            matte_type_list: '[{"matte_type":"none"},{"matte_type":"modern"}]',
            matte_color_list:
              '[{"color":"black","R":34,"G":34,"B":33},{"color":"polar","R":232,"G":230,"B":231}]',
          }
        : { filter_list: '[{"filter_id":"None"},{"filter_id":"Aqua"}]' };
    assert.deepEqual(await tv.mattes(), {
      types: ['none', 'modern'],
      colours: ['black', 'polar'],
      swatches: { black: '#222221', polar: '#e8e6e7' },
    });
    assert.deepEqual(await tv.photoFilters(), ['None', 'Aqua']);
  });

  it("lists one category's art, as the TV answers with everything whatever category is asked for", async () => {
    const { tv, fake } = setup();
    fake.artReply = () => ({
      content_list: JSON.stringify([
        { content_id: 'MY_F0026', category_id: 'MY-C0002' },
        { content_id: 'SAM-F0103', category_id: 'MY-C0008' },
      ]),
    });
    assert.deepEqual(
      (await tv.artworks('MY-C0002')).map((artwork) => artwork.content_id),
      ['MY_F0026'],
    );
    assert.deepEqual(
      (await tv.artworks(null)).map((artwork) => artwork.content_id),
      ['MY_F0026', 'SAM-F0103'],
    );
  });

  it('reads the slideshow, off or every so many minutes, in order or shuffled', async () => {
    const { tv, fake } = setup();
    fake.artReply = () => ({ value: 'off', category_id: '', type: '' });
    assert.deepEqual(await tv.slideshow(), { minutes: 0, category: 'MY-C0002', shuffle: false });
    fake.artReply = () => ({ value: '1440', category_id: 'MY-C0004', type: 'shuffleslideshow' });
    assert.deepEqual(await tv.slideshow(), { minutes: 1440, category: 'MY-C0004', shuffle: true });
  });

  it('reads art mode from the status field that art API 5 sends', async () => {
    const { tv, fake } = setup();
    fake.artReply = () => ({ event: 'artmode_status', status: 'off' });
    assert.equal(await tv.artMode(), false);
  });

  it('waits for the channel to be ready before it sends', async () => {
    const { tv, fake } = setup();
    fake.acceptSockets = false;
    fake.artReply = () => ({ value: 'on' });
    const mode = tv.artMode();
    const socket = await fake.socket(0);
    socket.receive({ event: 'ms.channel.connect', data: {} });
    await new Promise(setImmediate);
    assert.equal(socket.sent.length, 0);
    socket.receive({ event: 'ms.channel.ready', data: {} });
    assert.equal(await mode, true);
  });

  it('rejects with the error code the TV sends', async () => {
    const { tv, fake } = setup();
    fake.artReply = () => ({ event: 'error', error_code: '-9' });
    await assert.rejects(tv.art('get_nothing'), /get_nothing.*-9/);
  });

  it('rejects when the TV does not answer in time', async (test) => {
    test.mock.timers.enable({ apis: ['setTimeout'] });
    const { tv, fake } = setup();
    const reply = tv.art('get_artmode_status');
    const socket = await fake.socket(0);
    await until(() => socket.sent.length !== 0);
    test.mock.timers.tick(5000);
    await assert.rejects(reply, /did not answer get_artmode_status/);
  });

  it('emits the events the TV pushes on its own', async () => {
    const { tv, fake } = setup();
    fake.artReply = () => ({ value: 'off' });
    await tv.artMode();
    const events: string[] = [];
    tv.on('art', (message) => events.push(message.event));
    fake.sockets[0]?.receiveArt({ event: 'art_mode_changed', status: 'on' });
    assert.deepEqual(events, ['art_mode_changed']);
  });

  const sets = (fake: FakeTransports) =>
    fake.artRequests.filter((request) => request['request'] === 'set_artmode_status');

  it('turns art mode on with the words on and off, never booleans', async () => {
    const { tv, fake } = setup();
    fake.artReply = (request) =>
      request['request'] === 'get_artmode_status' ? { value: 'off' } : { status: 'on' };
    await tv.setArtMode(true);
    assert.deepEqual(
      sets(fake).map((request) => request['value']),
      ['on'],
    );
  });

  it('accepts an art_mode_changed event in place of a reply', async () => {
    const { tv, fake } = setup();
    fake.artReply = (request) =>
      request['request'] === 'get_artmode_status' ? { value: 'on' } : undefined;
    const changed = tv.setArtMode(false);
    const socket = await fake.socket(0);
    await until(() => sets(fake).length !== 0);
    socket.receiveArt({ event: 'art_mode_changed', status: 'off' });
    await changed;
    assert.deepEqual(
      sets(fake).map((request) => request['value']),
      ['off'],
    );
  });

  it('sends nothing when the TV is already in that mode, since the TV would stay silent', async () => {
    const { tv, fake } = setup();
    fake.artReply = () => ({ value: 'on' });
    await tv.setArtMode(true);
    assert.equal(sets(fake).length, 0);
  });

  it('counts silence as success when the mode could not be read first and the TV turns out to be in it', async (test) => {
    test.mock.timers.enable({ apis: ['setTimeout'] });
    const { tv, fake } = setup();
    let reads = 0;
    fake.artReply = (request) => {
      if (request['request'] !== 'get_artmode_status') return undefined;
      reads += 1;
      return reads === 1 ? { event: 'error', error_code: '-1' } : { value: 'on' };
    };
    const changed = tv.setArtMode(true);
    await until(() => sets(fake).length !== 0);
    test.mock.timers.tick(5000);
    await changed;
    assert.equal(reads, 2);
  });

  it('fails when the TV stays silent and is not in the mode asked for', async (test) => {
    test.mock.timers.enable({ apis: ['setTimeout'] });
    const { tv, fake } = setup();
    fake.artReply = (request) =>
      request['request'] === 'get_artmode_status' ? { value: 'off' } : undefined;
    const changed = tv.setArtMode(true);
    await until(() => sets(fake).length !== 0);
    test.mock.timers.tick(5000);
    await assert.rejects(changed, /did not change art mode/);
  });

  it('lists artworks from the nested content list', async () => {
    const { tv, fake } = setup();
    fake.artReply = () => ({
      content_list: '[{"content_id":"MY-F0001","category_id":"MY-C0002"}]',
    });
    assert.deepEqual(await tv.artworks('MY-C0002'), [
      { content_id: 'MY-F0001', category_id: 'MY-C0002' },
    ]);
    assert.equal(fake.artRequests[0]?.['category'], 'MY-C0002');
  });

  it('selects an artwork and shows it', async () => {
    const { tv, fake } = setup();
    fake.artReply = () => ({});
    await tv.selectArtwork('MY-F0001');
    assert.deepEqual(
      {
        request: fake.artRequests[0]?.['request'],
        content_id: fake.artRequests[0]?.['content_id'],
        show: fake.artRequests[0]?.['show'],
      },
      { request: 'select_image', content_id: 'MY-F0001', show: true },
    );
  });

  it('reads the art settings as one record', async () => {
    const { tv, fake } = setup();
    fake.artReply = () => ({
      data: '[{"item":"brightness","value":"4"},{"item":"motion_timer","value":"off"}]',
    });
    assert.deepEqual(await tv.artSettings(), { brightness: '4', motion_timer: 'off' });
  });

  it('falls back to the single brightness getter of art APIs before 4.x', async () => {
    const { tv, fake } = setup();
    fake.artReply = (request) =>
      request['request'] === 'get_brightness'
        ? { value: '7' }
        : { event: 'error', error_code: '-9' };
    assert.deepEqual(await tv.artSettings(), { brightness: '7' });
  });

  it('sets one art setting by its name', async () => {
    const { tv, fake } = setup();
    fake.artReply = () => ({});
    await tv.setArtSetting('brightness', 5);
    assert.deepEqual(
      { request: fake.artRequests[0]?.['request'], value: fake.artRequests[0]?.['value'] },
      { request: 'set_brightness', value: '5' },
    );
  });

  it('sets the slideshow, and falls back to auto rotation on Frames up to 2021', async () => {
    const { tv, fake } = setup();
    fake.artReply = (request) =>
      request['request'] === 'set_auto_rotation_status' ? {} : { event: 'error', error_code: '-9' };
    await tv.setSlideshow({ minutes: 60, category: 'MY-C0002', shuffle: true });
    assert.deepEqual(
      fake.artRequests.map((request) => request['request']),
      ['set_slideshow_status', 'set_auto_rotation_status'],
    );
    assert.deepEqual(
      {
        value: fake.artRequests[1]?.['value'],
        category_id: fake.artRequests[1]?.['category_id'],
        type: fake.artRequests[1]?.['type'],
      },
      { value: '60', category_id: 'MY-C0002', type: 'shuffleslideshow' },
    );
  });

  it('turns the slideshow off with zero minutes', async () => {
    const { tv, fake } = setup();
    fake.artReply = () => ({});
    await tv.setSlideshow({ minutes: 0, category: 'MY-C0002', shuffle: false });
    assert.equal(fake.artRequests[0]?.['value'], 'off');
    assert.equal(fake.artRequests[0]?.['type'], 'slideshow');
  });
});

describe('art file transfer', () => {
  const connection = '{"ip":"10.0.0.2","port":"51317","key":"secret","secured":true}';

  it('uploads an image over the side socket and resolves with its content id', async () => {
    const { tv, fake } = setup();
    fake.artReply = (request) =>
      request['request'] === 'send_image' ? { conn_info: connection } : {};
    const image = Buffer.from('jpeg bytes');
    const uploaded = tv.upload(image, { fileType: 'jpeg', matte: 'shadowbox_polar' });
    await until(() => fake.sentFiles.length !== 0);
    fake.sockets[0]?.receiveArt({ event: 'image_added', content_id: 'MY-F0042' });
    assert.equal(await uploaded, 'MY-F0042');

    const request = fake.artRequests[0] ?? {};
    assert.equal(request['file_type'], 'jpg');
    assert.equal(request['file_size'], image.length);
    assert.equal(request['matte_id'], 'shadowbox_polar');
    assert.equal((request['conn_info'] as Json)['id'], request['id']);
    assert.equal(request['id'], request['request_id']);

    const sent = fake.sentFiles[0];
    assert.deepEqual(sent?.connection, {
      ip: '10.0.0.2',
      port: 51317,
      key: 'secret',
      secured: true,
    });
    const [file] = decodeTransfer(sent?.frame ?? Buffer.alloc(0));
    assert.equal(file?.header['secKey'], 'secret');
    assert.equal(file?.data.toString(), 'jpeg bytes');
  });

  it('waits a second before opening a secured socket, which a 2022 Frame resets otherwise', async () => {
    const { tv, fake } = setup();
    fake.artReply = (request) =>
      request['request'] === 'send_image' ? { conn_info: connection } : {};
    const uploaded = tv.upload(Buffer.from('x'));
    await until(() => fake.sentFiles.length !== 0);
    assert.deepEqual(fake.sleeps, [1000]);
    fake.sockets[0]?.receiveArt({ event: 'image_added', content_id: 'MY-F0042' });
    await uploaded;
  });

  it('downloads the thumbnail of an artwork', async () => {
    const { tv, fake } = setup();
    fake.artReply = () => ({ conn_info: connection });
    fake.receivedFile = encodeTransfer(
      { fileLength: 5, fileType: 'jpg', num: 0, total: 1 },
      Buffer.from('thumb'),
    );
    const thumbnail = await tv.thumbnail('MY-F0001');
    assert.equal(thumbnail.data.toString(), 'thumb');
    assert.equal(thumbnail.header.fileType, 'jpg');
    assert.equal(fake.artRequests[0]?.['request'], 'get_thumbnail_list');
    assert.deepEqual(fake.artRequests[0]?.['content_id_list'], [{ content_id: 'MY-F0001' }]);
  });

  it('sends one file at a time, as the TV reports a new image without saying which upload it was', async () => {
    const { tv, fake } = setup();
    fake.artReply = (request) =>
      request['request'] === 'send_image' ? { conn_info: connection } : {};
    const first = tv.upload(Buffer.from('first'));
    const second = tv.upload(Buffer.from('second'));
    await until(() => fake.sentFiles.length !== 0);
    for (let turn = 0; turn < 5; turn++) await new Promise(setImmediate);
    assert.equal(
      fake.artRequests.filter((request) => request['request'] === 'send_image').length,
      1,
    );
    fake.sockets[0]?.receiveArt({ event: 'image_added', content_id: 'MY_F0001' });
    assert.equal(await first, 'MY_F0001');
    await until(() => fake.sentFiles.length === 2);
    fake.sockets[0]?.receiveArt({ event: 'image_added', content_id: 'MY_F0002' });
    assert.equal(await second, 'MY_F0002');
  });

  it('fails when the TV sends no thumbnail', async () => {
    const { tv, fake } = setup();
    fake.artReply = () => ({ conn_info: connection });
    await assert.rejects(tv.thumbnail('MY-F0001'), /no thumbnail/);
  });
});

describe('UPnP volume', () => {
  it('reads volume and mute', async () => {
    const { tv, fake } = setup();
    fake.httpReply = () => ({
      body: '<CurrentVolume>12</CurrentVolume><CurrentMute>1</CurrentMute>',
    });
    assert.equal(await tv.volume(), 12);
    assert.equal(await tv.muted(), true);
    assert.equal(fake.httpRequests[0]?.url, 'http://10.0.0.2:9197/upnp/control/RenderingControl1');
  });

  it('sets volume as a whole number and mute as 0 or 1', async () => {
    const { tv, fake } = setup();
    await tv.setVolume(19.6);
    await tv.setMuted(false);
    assert.match(fake.httpRequests[0]?.request.body ?? '', /<DesiredVolume>20<\/DesiredVolume>/);
    assert.match(fake.httpRequests[1]?.request.body ?? '', /<DesiredMute>0<\/DesiredMute>/);
  });

  it('fails when the TV refuses the request', async () => {
    const { tv, fake } = setup();
    fake.httpReply = () => ({ status: 500 });
    await assert.rejects(tv.setVolume(5), /SetVolume/);
  });
});

describe('playing a URL on the TV renderer', () => {
  const action = (call: { request: { headers?: Readonly<Record<string, string>> } }) =>
    call.request.headers?.['SOAPAction']?.replace(/^"[^#]*#|"$/g, '');

  it('stops, hands over the URL, waits until the TV has it, then plays, as Home Assistant does', async () => {
    const { tv, fake } = setup();
    const states = ['TRANSITIONING', 'TRANSITIONING', 'STOPPED'];
    fake.httpReply = (_url, request) =>
      request.headers?.['SOAPAction']?.includes('GetTransportInfo')
        ? { body: `<CurrentTransportState>${states.shift() ?? 'STOPPED'}</CurrentTransportState>` }
        : { body: '' };
    await tv.playUrl('http://10.0.0.5/v.mp4', { mimeType: 'video/mp4', title: 'Printer' });
    assert.deepEqual(fake.httpRequests.map(action), [
      'Stop',
      'SetAVTransportURI',
      'GetTransportInfo',
      'GetTransportInfo',
      'GetTransportInfo',
      'Play',
    ]);
    assert.equal(fake.httpRequests[1]?.url, 'http://10.0.0.2:9197/upnp/control/AVTransport1');
  });

  it('plays even when nothing was playing to stop', async () => {
    const { tv, fake } = setup();
    fake.httpReply = (_url, request) =>
      request.headers?.['SOAPAction']?.includes('#Stop')
        ? {
            status: 500,
            body: '<errorCode>701</errorCode><errorDescription>Transition not available</errorDescription>',
          }
        : { body: '<CurrentTransportState>STOPPED</CurrentTransportState>' };
    await tv.playUrl('http://10.0.0.5/v.mp4', { mimeType: 'video/mp4', title: 'X' });
    assert.equal(action(fake.httpRequests.at(-1) ?? { request: {} }), 'Play');
  });

  it('plays after five seconds of waiting at most', async () => {
    const { tv, fake } = setup();
    fake.httpReply = () => ({
      body: '<CurrentTransportState>TRANSITIONING</CurrentTransportState>',
    });
    await tv.playUrl('http://10.0.0.5/v.mp4', { mimeType: 'video/mp4', title: 'X' });
    assert.ok(fake.sleeps.reduce((total, wait) => total + wait, 0) <= 5000);
    assert.equal(action(fake.httpRequests.at(-1) ?? { request: {} }), 'Play');
  });

  it('tells which URL the renderer holds, unescaped', async () => {
    const { tv, fake } = setup();
    fake.httpReply = () => ({ body: '<CurrentURI>http://10.0.0.4/a?b=1&amp;c=2</CurrentURI>' });
    assert.equal(await tv.currentMediaUrl(), 'http://10.0.0.4/a?b=1&c=2');
  });

  it('stops what the renderer plays', async () => {
    const { tv, fake } = setup();
    await tv.stopPlayback();
    assert.equal(action(fake.httpRequests[0] ?? { request: {} }), 'Stop');
  });

  it('reports the UPnP error the TV sends when it refuses a URL', async () => {
    const { tv, fake } = setup();
    fake.httpReply = (_url, request) =>
      request.headers?.['SOAPAction']?.includes('SetAVTransportURI')
        ? {
            status: 500,
            body: '<s:Fault><detail><UPnPError><errorCode>716</errorCode><errorDescription>Resource not found</errorDescription></UPnPError></detail></s:Fault>',
          }
        : { body: '<CurrentTransportState>STOPPED</CurrentTransportState>' };
    await assert.rejects(
      tv.playUrl('http://x/', { mimeType: 'video/mp4', title: 'X' }),
      /716 Resource not found/,
    );
  });
});

describe('the media type of a URL', () => {
  it('is what the server says to a HEAD request', async () => {
    const { tv, fake } = setup();
    fake.httpReply = () => ({ body: '', headers: { 'content-type': 'video/mp4; charset=binary' } });
    assert.equal(
      await tv.mediaType('http://10.0.0.5:1984/api/stream.mp4?src=printer'),
      'video/mp4',
    );
    assert.equal(fake.httpRequests[0]?.request.method, 'HEAD');
  });

  it('asks for the first byte when the server refuses HEAD', async () => {
    const { tv, fake } = setup();
    fake.httpReply = (_url, request) =>
      request.method === 'HEAD'
        ? { status: 405 }
        : { body: '', headers: { 'content-type': 'image/jpeg' } };
    assert.equal(await tv.mediaType('http://10.0.0.5/snapshot'), 'image/jpeg');
    assert.equal(fake.httpRequests[1]?.request.headers?.['Range'], 'bytes=0-0');
  });

  it('falls back on the file extension, and on MP4 when there is none', async () => {
    const { tv, fake } = setup();
    fake.httpReply = () => new Error('ECONNREFUSED');
    assert.equal(
      await tv.mediaType('http://10.0.0.5/live/stream.m3u8?token=1'),
      'application/x-mpegurl',
    );
    assert.equal(await tv.mediaType('http://10.0.0.5/frame.png'), 'image/png');
    assert.equal(await tv.mediaType('http://10.0.0.5/stream.ts'), 'video/mp2t');
    assert.equal(await tv.mediaType('http://10.0.0.5/api/stream'), 'video/mp4');
  });

  it('ignores a server that answers with a generic type, and uses the extension', async () => {
    const { tv, fake } = setup();
    fake.httpReply = () => ({ body: '', headers: { 'content-type': 'application/octet-stream' } });
    assert.equal(await tv.mediaType('http://10.0.0.5/clip.mp4'), 'video/mp4');
  });
});

describe('IP Control', () => {
  it('sends its access token with every call and returns the result', async () => {
    const { tv, fake } = setup({ ipControlToken: 'abc' });
    fake.rpcReply = () => ({ result: { inputSource: 'HDMI1' } });
    assert.deepEqual(await tv.ipControl('getTVStates'), { inputSource: 'HDMI1' });
    assert.deepEqual(fake.rpcRequests[0], {
      jsonrpc: '2.0',
      id: 1,
      method: 'getTVStates',
      params: { AccessToken: 'abc' },
    });
  });

  it('rejects with the code of a JSON-RPC error', async () => {
    const { tv, fake } = setup({ ipControlToken: 'abc' });
    fake.rpcReply = () => ({ error: { code: -32601, message: 'Method not found' } });
    await assert.rejects(tv.ipControl('inputSourceControl', { inputSource: 'HDMI1' }), {
      code: -32601,
    });
  });

  it('makes one IP Control call at a time, as the TV takes one connection only', async () => {
    const { tv, fake } = setup({ ipControlToken: 'abc' });
    await Promise.all([
      tv.ipControl('getTVStates'),
      tv.ipControl('powerControl'),
      tv.ipControl('getTVStates'),
    ]);
    assert.equal(fake.rpcRequests.length, 3);
    assert.equal(fake.mostRpcsAtOnce, 1);
  });

  it('keeps calling IP Control after one call failed', async () => {
    const { tv, fake } = setup({ ipControlToken: 'abc' });
    fake.rpcReply = (request) =>
      request['method'] === 'bad' ? { error: { code: -32601 } } : { result: { ok: true } };
    await assert.rejects(tv.ipControl('bad'));
    assert.deepEqual(await tv.ipControl('getTVStates'), { ok: true });
  });

  it('refuses to call without a token, so the TV never shows a surprise prompt', async () => {
    const { tv, fake } = setup();
    await assert.rejects(tv.ipControl('getTVStates'), /not paired/);
    assert.equal(fake.rpcRequests.length, 0);
  });

  it('pairs by asking for a token without sending one, and keeps it', async () => {
    const { tv, fake } = setup({ ipControlToken: 'stale' });
    fake.rpcReply = () => ({ result: { AccessToken: 'fresh' } });
    assert.equal(await tv.pairIpControl(), 'fresh');
    assert.deepEqual(fake.rpcRequests[0]?.['params'], {});
    assert.equal(tv.ipControlToken, 'fresh');
  });
});

describe('Wake-on-LAN', () => {
  it('sends the magic packet three times to the broadcast addresses and the TV itself', async () => {
    const { tv, fake } = setup();
    await tv.wake('80:8a:bd:c8:83:3d');
    assert.equal(fake.datagrams.length, 3);
    assert.equal(fake.datagrams[0]?.port, 9);
    assert.equal(fake.datagrams[0]?.packet.length, 102);
    assert.deepEqual(fake.datagrams[0]?.addresses, ['255.255.255.255', '10.0.0.255', '10.0.0.2']);
  });
});
