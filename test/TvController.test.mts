import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { SamsungTv } from '../lib/SamsungTv.mts';
import type { Artwork } from '../lib/SamsungTv.mts';
import {
  appIdFrom,
  capabilitiesFor,
  memoryHost,
  MESSAGE_IMAGE_DATE,
  remoteAppButtons,
  TvController,
} from '../lib/TvController.mts';
import type { TvHost } from '../lib/TvController.mts';
import { FakeTransports, tiles, until } from './fakes.mts';

type Json = Record<string, unknown>;

/** The slice of a Homey device the controller uses. */
class FakeHost implements TvHost {
  readonly capabilities = new Map<string, unknown>();
  readonly store = new Map<string, unknown>();
  readonly settings = new Map<string, unknown>();
  readonly errors: unknown[] = [];
  unavailable: string | null = null;

  constructor(capabilities: string[]) {
    for (const capability of capabilities) this.capabilities.set(capability, null);
  }

  hasCapability(id: string) {
    return this.capabilities.has(id);
  }
  getCapabilityValue(id: string) {
    return this.capabilities.get(id);
  }
  async setCapabilityValue(id: string, value: unknown) {
    if (!this.capabilities.has(id)) throw new Error(`invalid_capability ${id}`);
    this.capabilities.set(id, value);
  }
  getStoreValue(key: string) {
    return this.store.get(key) ?? null;
  }
  async setStoreValue(key: string, value: unknown) {
    this.store.set(key, value);
  }
  getSetting(key: string) {
    return this.settings.get(key) ?? null;
  }
  getAvailable() {
    return this.unavailable === null;
  }
  async setAvailable() {
    this.unavailable = null;
  }
  async setUnavailable(message?: string | null) {
    this.unavailable = message ?? '';
  }
  error(...values: unknown[]) {
    this.errors.push(values);
  }
}

const quietOptions = {
  sleep: async () => undefined,
  now: () => 0,
  onArtworkChanged: () => undefined,
  translate: (key: string) => key,
  drawMessage: async () => Buffer.alloc(0),
  publish: async () => 'http://10.0.0.4/media/x.png',
  later: () => undefined,
};

const FRAME = [
  'onoff',
  'remote_power',
  'remote_art',
  'volume_set',
  'volume_mute',
  'art_mode',
  'art_brightness',
  'media_input',
];

interface Scene {
  power?: 'on' | 'standby' | null;
  artMode?: boolean;
  volume?: number;
  muted?: boolean;
  input?: string;
  /** Sound goes to a soundbar or receiver: the TV accepts volume requests and ignores them. */
  externalSpeaker?: boolean;
  /** Seen on a 2022 Frame: leaving art mode can end in standby instead of television. How many times it does. */
  sleepsOnLeavingArtMode?: number;
  /** A Frame comes back from standby showing art. */
  wakesInArtMode?: boolean;
  /** What shows when art does not: an input, home (which a Frame opens on its Art tab), or an app's id. */
  screen?: string;
  /** Art requests sent while the TV was in standby, which leave its next wake into art dark. */
  artRequestsInStandby?: number;
  /** The apps the TV lists as installed. */
  installed?: { appId: string; name: string; app_type: number }[];
  /** The art service has hung: the art channel does not connect until the TV restarts. */
  artSilent?: boolean;
  /** Apps that say they are neither running nor visible while on screen, as DRTV did on a 2022 Frame. */
  unseenApps?: string[];
  /** The artwork on show, and the photos in My Photos. */
  current?: string;
  photos?: { content_id: string; image_date: string }[];
}

function setup(
  capabilities: string[] = FRAME,
  scene: Scene = {},
  tokens: { token?: string | null; ipControlToken?: string | null } = {},
) {
  const fake = new FakeTransports();
  const world: Required<Scene> = {
    power: 'on',
    artMode: false,
    volume: 10,
    muted: false,
    input: 'HDMI1',
    externalSpeaker: false,
    sleepsOnLeavingArtMode: 0,
    wakesInArtMode: false,
    current: 'MY-F0001',
    photos: [],
    screen: 'input',
    artRequestsInStandby: 0,
    installed: [],
    artSilent: false,
    unseenApps: [],
    ...scene,
  };
  fake.refuses = (channel) => channel === 'com.samsung.art-app' && world.artSilent;
  fake.onEmit = (event, data) => {
    if (event === 'ed.installedApp.get') return { event, data: { data: world.installed } };
    if (event === '/sec/tv/appdata/mobilebff')
      return tiles(
        data,
        world.installed.map((app) => ({ appId: `d/webapp@${app.appId}`, title: app.name })),
      );
    return undefined;
  };
  // as the 2022 Frame behaved with its owner watching (docs/protocol.md, States as seen on screen)
  const leaveArt = (screen: string) => {
    world.artMode = false;
    world.screen = screen;
    if (world.sleepsOnLeavingArtMode > 0) {
      world.sleepsOnLeavingArtMode -= 1;
      world.power = 'standby';
    }
  };
  fake.onKey = (command, key) => {
    if (key !== 'KEY_POWER' || command !== 'Click' || world.power !== 'on') return;
    // a short press goes from art to the input, and from anything else to art
    if (world.artMode) leaveArt('input');
    else world.artMode = true;
  };
  fake.httpReply = (url, request) => {
    if (url.includes(':9197')) {
      const set = /<Desired(Volume|Mute)>(\d+)</.exec(request.body ?? '');
      if (set?.[1] === 'Volume' && !world.externalSpeaker) world.volume = Number(set[2]);
      if (set?.[1] === 'Mute' && !world.externalSpeaker) world.muted = set[2] === '1';
      return {
        body: `<CurrentVolume>${world.volume}</CurrentVolume><CurrentMute>${world.muted ? 1 : 0}</CurrentMute>`,
      };
    }
    if (world.power === null) return new Error('EHOSTUNREACH');
    const app = /\/api\/v2\/applications\/([^/?]+)/.exec(url)?.[1];
    if (app && request.method === 'POST') {
      if (world.power === 'on') leaveArt(app);
      return { body: 'true' };
    }
    if (app)
      return {
        body: JSON.stringify({
          id: app,
          running: !world.unseenApps.includes(app),
          visible:
            world.power === 'on' &&
            !world.artMode &&
            world.screen === app &&
            !world.unseenApps.includes(app),
        }),
      };
    return { body: JSON.stringify({ device: { PowerState: world.power } }) };
  };
  fake.artReply = (request) => {
    switch (request['request']) {
      case 'get_artmode_status':
        return { value: world.artMode ? 'on' : 'off' };
      case 'set_artmode_status':
        if (world.power !== 'on') {
          world.artRequestsInStandby += 1;
          return undefined;
        }
        // a real TV stays silent when asked for the mode it is already in
        if (world.artMode === (request['value'] === 'on')) return undefined;
        // leaving art by request lands on home
        if (request['value'] === 'on') world.artMode = true;
        else leaveArt('home');
        return { status: request['value'] };
      case 'get_current_artwork':
        return { content_id: world.current, category_id: 'MY-C0002', matte_id: 'flexible_polar' };
      case 'get_matte_list':
        return {
          matte_type_list:
            '[{"matte_type":"none"},{"matte_type":"flexible"},{"matte_type":"triptych"}]',
          matte_color_list:
            '[{"color":"polar","R":232,"G":230,"B":231},{"color":"black","R":34,"G":34,"B":33}]',
        };
      case 'get_photo_filter_list':
        return { filter_list: '[{"filter_id":"None"},{"filter_id":"Ink"}]' };
      case 'get_slideshow_status':
        return { value: 'off', category_id: '', type: '' };
      case 'select_image':
        world.current = String(request['content_id']);
        return {};
      case 'get_content_list':
        return {
          content_list: JSON.stringify(
            world.photos.map((photo) => ({ category_id: 'MY-C0002', ...photo })),
          ),
        };
      case 'delete_image_list': {
        const gone = (request['content_id_list'] as { content_id: string }[]).map(
          (item) => item.content_id,
        );
        world.photos = world.photos.filter((photo) => !gone.includes(photo.content_id));
        return {};
      }
      case 'get_artmode_settings':
        return { data: '[{"item":"brightness","value":"4"}]' };
      default:
        return {};
    }
  };
  fake.rpcReply = (request) => {
    const params = request['params'] as Json;
    if (request['method'] === 'powerControl' && params['power'] === 'reboot') {
      // a restart clears a hung art service; the Frame came back in standby
      world.artSilent = false;
      world.power = 'standby';
      return { result: {} };
    }
    if (request['method'] === 'powerControl') {
      if (params['power'] === 'powerOn' && world.power !== 'on' && world.wakesInArtMode)
        world.artMode = true;
      world.power = params['power'] === 'powerOn' ? 'on' : 'standby';
    }
    if (request['method'] === 'inputSourceControl') {
      if (world.artMode) return new Error('IP Control refused the call (-32601).');
      world.input = String(params['inputSource']);
      world.screen = 'input';
    }
    return { result: { inputSource: world.input } };
  };
  const host = new FakeHost(capabilities);
  const tv = new SamsungTv(
    { address: '10.0.0.2', token: '111', ipControlToken: null, ...tokens },
    fake,
  );
  const artworks: Artwork[] = [];
  const changes: boolean[] = [];
  const published: { url: string; type: string; lifetime: number }[] = [];
  const pending: (() => Promise<void>)[] = [];
  const controller = new TvController(tv, host, {
    sleep: (milliseconds) => fake.sleep(milliseconds),
    now: () => fake.now(),
    onArtworkChanged: (artwork, changed) => {
      artworks.push(artwork);
      changes.push(changed);
    },
    translate: (key) => key,
    drawMessage: async (text) => Buffer.from(`png:${text}`),
    publish: async (_bytes, type, extension, lifetime) => {
      const url = `http://10.0.0.4:40000/media/${published.length}.${extension}`;
      published.push({ url, type, lifetime });
      return url;
    },
    later: (_milliseconds, run) => {
      pending.push(run);
    },
  });
  return { fake, world, host, tv, controller, artworks, changes, published, pending };
}

describe('capabilitiesFor', () => {
  const info = {};

  it('gives every Tizen TV power, relative volume and channel keys', () => {
    assert.deepEqual(
      capabilitiesFor({
        info,
        tokenAuthentication: true,
        artMode: false,
        upnpVolume: false,
        ipControl: false,
      }),
      [
        'onoff',
        'transitioning',
        'remote_power',
        'remote_up',
        'remote_down',
        'remote_left',
        'remote_right',
        'remote_select',
        'remote_back',
        'remote_home',
        'remote_source',
        'volume_up',
        'volume_down',
        'channel_up',
        'channel_down',
      ],
    );
  });

  it('adds absolute volume and mute when the TV answers UPnP', () => {
    const capabilities = capabilitiesFor({
      info,
      tokenAuthentication: true,
      artMode: false,
      upnpVolume: true,
      ipControl: false,
    });
    assert.ok(capabilities.includes('volume_set') && capabilities.includes('volume_mute'));
  });

  it('gives a Frame the Screen picker (off, art, on) in place of the Power and Art buttons, and other TVs the Power button', () => {
    const frame = capabilitiesFor({
      info,
      tokenAuthentication: true,
      artMode: true,
      upnpVolume: false,
      ipControl: false,
    });
    assert.ok(
      ['screen', 'art_mode', 'art_brightness'].every((capability) => frame.includes(capability)),
    );
    assert.ok(!frame.some((capability) => ['remote_power', 'remote_art'].includes(capability)));
    const plain = capabilitiesFor({
      info,
      tokenAuthentication: true,
      artMode: false,
      upnpVolume: false,
      ipControl: false,
    });
    assert.ok(plain.includes('remote_power'));
    assert.ok(
      !plain.some((capability) =>
        ['screen', 'art_mode', 'art_brightness', 'remote_art'].includes(capability),
      ),
    );
  });

  it('adds input selection when IP Control is switched on', () => {
    const capabilities = capabilitiesFor({
      info,
      tokenAuthentication: true,
      artMode: false,
      upnpVolume: false,
      ipControl: true,
    });
    assert.ok(capabilities.includes('media_input'));
  });

  it('leaves pairing to Repair, with no buttons among the capabilities', () => {
    const capabilities = capabilitiesFor({
      info,
      tokenAuthentication: true,
      artMode: true,
      upnpVolume: true,
      ipControl: true,
    });
    assert.deepEqual(
      capabilities.filter((capability) => capability.startsWith('button')),
      [],
    );
  });

  it('gives a wired 2022 Frame with IP Control everything', () => {
    assert.deepEqual(
      capabilitiesFor({
        info,
        tokenAuthentication: true,
        artMode: true,
        upnpVolume: true,
        ipControl: true,
      }),
      [
        'onoff',
        'transitioning',
        'screen',
        'remote_up',
        'remote_down',
        'remote_left',
        'remote_right',
        'remote_select',
        'remote_back',
        'remote_home',
        'remote_source',
        'volume_up',
        'volume_down',
        'volume_mute',
        'channel_up',
        'channel_down',
        'media_input',
        'volume_set',
        'art_brightness',
        'art_mode',
      ],
    );
  });
});

describe('polling', () => {
  it('reports a TV showing television', async () => {
    const { controller, host } = setup(FRAME, { volume: 25, muted: true });
    await controller.poll();
    assert.equal(controller.state, 'tv');
    assert.equal(host.capabilities.get('onoff'), true);
    assert.equal(host.capabilities.get('art_mode'), false);
    assert.equal(host.capabilities.get('volume_set'), 0.25);
    assert.equal(host.capabilities.get('volume_mute'), true);
  });

  it('keeps a TV shown on while a heavy app blocks REST but the port stays open, and marks it off when unreachable', async () => {
    const { controller, host, world, fake } = setup(FRAME, { volume: 25 });
    await controller.poll();
    assert.equal(host.capabilities.get('onoff'), true);
    fake.openPorts.add(8001);
    world.power = null; // the REST body is blocked while an app loads, but the port stays open
    await controller.poll();
    assert.equal(host.capabilities.get('onoff'), true);
    assert.equal(controller.state, 'tv');
    fake.openPorts.delete(8001); // the TV is off: the port refuses
    await controller.poll();
    assert.equal(host.capabilities.get('onoff'), false);
  });

  it('reports a Frame in art mode, with its brightness', async () => {
    const { controller, host } = setup(FRAME, { artMode: true });
    await controller.poll();
    assert.equal(controller.state, 'art');
    assert.equal(host.capabilities.get('art_mode'), true);
    assert.equal(host.capabilities.get('art_brightness'), 4);
  });

  it('reports standby without asking the art channel, and keeps the device available', async () => {
    const { controller, host, fake } = setup(FRAME, { power: 'standby', artMode: true });
    await controller.poll();
    assert.equal(controller.state, 'standby');
    assert.equal(host.capabilities.get('onoff'), false);
    assert.equal(host.capabilities.get('art_mode'), false);
    assert.equal(fake.artRequests.length, 0);
    assert.equal(host.unavailable, null);
  });

  it('reports a TV that does not answer as off', async () => {
    const { controller, host } = setup(FRAME, { power: null });
    await controller.poll();
    assert.equal(controller.state, 'off');
    assert.equal(host.capabilities.get('onoff'), false);
  });

  it('never touches art mode or volume on a TV that has neither', async () => {
    const { controller, host, fake } = setup(['onoff']);
    await controller.poll();
    assert.equal(host.capabilities.get('onoff'), true);
    assert.equal(fake.artRequests.length, 0);
    assert.equal(fake.httpRequests.filter((call) => call.url.includes(':9197')).length, 0);
    assert.deepEqual(host.errors, []);
  });

  it('keeps the last art mode when the art channel stays silent', async () => {
    const { controller, host, fake } = setup(FRAME, { artMode: true });
    await controller.poll();
    fake.artReply = () => ({ event: 'error', error_code: '-1' });
    await controller.poll();
    assert.equal(host.capabilities.get('art_mode'), true);
  });

  it('reads the input source over IP Control while the TV shows television', async () => {
    const { controller, host } = setup(FRAME, { input: 'HDMI2' }, { ipControlToken: 'abc' });
    await controller.poll();
    assert.equal(host.capabilities.get('media_input'), 'HDMI2');
  });

  it('leaves IP Control alone in art mode, where the TV refuses those calls', async () => {
    const { controller, fake } = setup(FRAME, { artMode: true }, { ipControlToken: 'abc' });
    await controller.poll();
    assert.equal(fake.rpcRequests.length, 0);
  });

  it('does not start a second poll while one is running', async () => {
    const { controller, fake } = setup(['onoff']);
    await Promise.all([controller.poll(), controller.poll()]);
    assert.equal(fake.httpRequests.filter(({ url }) => url.endsWith(':8001/api/v2/')).length, 1);
  });
});

describe('what on and off mean', () => {
  it('shows the step of the ladder on the Screen picker: off in standby and powered down, art, on', async () => {
    const screen = ['screen', 'onoff', 'art_mode'];
    for (const [scene, expected] of [
      [{ power: 'standby' }, 'off'],
      [{ power: null }, 'off'],
      [{ artMode: true }, 'art'],
      [{}, 'on'],
    ] as const) {
      const { controller, host } = setup(screen, scene);
      await controller.poll();
      assert.equal(host.capabilities.get('screen'), expected, JSON.stringify(scene));
    }
  });

  it('climbs and descends the ladder from the Screen picker', async () => {
    const { controller, world } = setup(
      ['screen', 'onoff', 'art_mode'],
      { power: 'standby' },
      { ipControlToken: 'abc' },
    );
    await controller.setScreen('art');
    assert.deepEqual([world.power, world.artMode], ['on', true]);
    await controller.setScreen('on');
    assert.deepEqual([world.power, world.artMode], ['on', false]);
    await controller.setScreen('off');
    assert.equal(world.power, 'standby');
  });

  it('counts art as a step below on, so On is off while a Frame shows art', async () => {
    const { controller, host } = setup(FRAME, { artMode: true });
    await controller.poll();
    assert.equal(host.capabilities.get('onoff'), false);
    assert.equal(host.capabilities.get('art_mode'), true);
  });

  it('takes a Frame from art up to television when switched on', async () => {
    const { controller, world, fake } = setup(FRAME, { artMode: true });
    await controller.setOn(true);
    assert.equal(world.artMode, false);
    assert.deepEqual(fake.keys, ['Click KEY_POWER']);
  });

  it('switches a Frame in standby on into television, also when it went to standby from art', async () => {
    const { controller, world } = setup(
      FRAME,
      { power: 'standby', artMode: true },
      { ipControlToken: 'abc' },
    );
    await controller.setOn(true);
    assert.equal(world.power, 'on');
    assert.equal(world.artMode, false);
  });

  it('powers a Frame fully off on off, also while it shows art', async () => {
    const { controller, world } = setup(FRAME, { artMode: true }, { ipControlToken: 'abc' });
    await controller.poll();
    await controller.setOn(false);
    assert.equal(world.power, 'standby');
  });
});

describe('app buttons', () => {
  const apps = [
    { id: '111299001912', name: 'YouTube', type: 2 },
    { id: 'org.tizen.browser', name: 'Internet', type: 4 },
  ];

  it('give a known app a button of its own, which carries its icon and name', () => {
    assert.deepEqual(remoteAppButtons(apps), {
      capabilities: ['remote_app_youtube', 'remote_app_internet'],
      capabilitiesOptions: {},
    });
  });

  it('give each id of an app the same button', () => {
    const netflix = [
      { id: '3201907018807', name: 'Netflix', type: 2 },
      { id: '11101200001', name: 'Netflix', type: 2 },
    ];
    assert.deepEqual(
      netflix.map((app) => remoteAppButtons([app]).capabilities[0]),
      ['remote_app_netflix', 'remote_app_netflix'],
    );
  });

  it('give an app the app does not know the shared app button, titled with its name', () => {
    assert.deepEqual(remoteAppButtons([{ id: 'com.example.app', name: 'Example', type: 4 }]), {
      capabilities: ['remote_app.com_example_app'],
      capabilitiesOptions: { 'remote_app.com_example_app': { title: { en: 'Example' } } },
    });
  });

  it('sit right after the remote keys', () => {
    const capabilities = capabilitiesFor(
      { info: {}, tokenAuthentication: true, artMode: false, upnpVolume: false, ipControl: false },
      apps,
    );
    const source = capabilities.indexOf('remote_source');
    assert.deepEqual(capabilities.slice(source + 1, source + 3), [
      'remote_app_youtube',
      'remote_app_internet',
    ]);
  });

  it('are offered from the TV and from earlier choices, each app once', async (test) => {
    const { controller, host, tv } = setup(['onoff']);
    const netflix = { id: '3201907018807', name: 'Netflix', type: 2 };
    host.store.set('remoteApps', [apps[1], netflix]);
    test.mock.method(tv, 'apps', async () => apps);
    assert.deepEqual(await controller.remoteAppChoice(), {
      apps: [...apps, netflix],
      chosen: ['org.tizen.browser', '3201907018807'],
      listed: true,
    });
  });

  it('share one look at the TV between requests close together', async (test) => {
    const { controller, tv, fake } = setup(['onoff']);
    const asked = test.mock.method(tv, 'apps', async () => apps);
    await Promise.all([controller.remoteAppChoice(), controller.remoteAppChoice()]);
    await controller.remoteAppChoice();
    assert.equal(asked.mock.callCount(), 1);
    await fake.sleep(61_000);
    await controller.remoteAppChoice();
    assert.equal(asked.mock.callCount(), 2);
  });

  it('keep the earlier choices on offer while the TV is off, without asking it', async (test) => {
    const { controller, host, tv } = setup(['onoff'], { power: 'standby' });
    host.store.set('remoteApps', [apps[0]]);
    const asked = test.mock.method(tv, 'apps', async () => apps);
    assert.deepEqual(await controller.remoteAppChoice(), {
      apps: [apps[0]],
      chosen: ['111299001912'],
      listed: false,
    });
    assert.equal(asked.mock.callCount(), 0);
  });

  it('are chosen by id, named by the TV, an earlier choice or the known apps, never by the request', async (test) => {
    const { controller, host, tv } = setup(['onoff']);
    const before = { id: 'chosen.before', name: 'Before', type: 4 };
    host.store.set('remoteApps', [before]);
    test.mock.method(tv, 'apps', async () => [apps[0]]);
    await controller.remoteAppChoice();
    assert.deepEqual(
      controller.remoteAppsFor(['chosen.before', '111299001912', '3201907018807', 'made.up']),
      [before, apps[0], { id: '3201907018807', name: 'Netflix', type: 2 }],
    );
  });

  it('light up while their app is on screen, and only then', async () => {
    const { controller, host, fake } = setup([
      'onoff',
      'remote_app_youtube',
      'remote_app_internet',
    ]);
    host.store.set('remoteApps', apps);
    const httpReply = fake.httpReply;
    fake.httpReply = (url, request) =>
      url.includes('/applications/')
        ? {
            body: JSON.stringify(
              url.endsWith('/111299001912')
                ? { running: true, visible: true }
                : { running: true, visible: false },
            ),
          }
        : httpReply(url, request);
    await controller.poll();
    assert.deepEqual(
      [host.capabilities.get('remote_app_youtube'), host.capabilities.get('remote_app_internet')],
      [true, false],
    );
  });

  it('keep their light when the TV drops the question', async () => {
    const { controller, host, fake } = setup(['onoff', 'remote_app_youtube']);
    host.store.set('remoteApps', apps);
    const httpReply = fake.httpReply;
    fake.httpReply = (url, request) =>
      url.includes('/applications/')
        ? { body: JSON.stringify({ visible: true }) }
        : httpReply(url, request);
    await controller.poll();
    fake.httpReply = (url, request) => {
      if (url.includes('/applications/')) throw new Error('ECONNRESET');
      return httpReply(url, request);
    };
    await controller.poll();
    assert.equal(host.capabilities.get('remote_app_youtube'), true);
  });

  it('open their app from standby, waking the TV first', async () => {
    const { controller, host, world } = setup(
      ['onoff', 'remote_app_youtube'],
      { power: 'standby' },
      { ipControlToken: 'abc' },
    );
    host.store.set('remoteApps', apps);
    await controller.press('remote_app_youtube', true);
    assert.equal(world.power, 'on');
    assert.equal(world.screen, '111299001912');
  });

  it('open their app from art, which the app takes over', async () => {
    const { controller, host, world } = setup(['onoff', 'art_mode', 'remote_app_youtube'], {
      artMode: true,
    });
    host.store.set('remoteApps', apps);
    await controller.press('remote_app_youtube', true);
    assert.equal(world.artMode, false);
    assert.equal(world.screen, '111299001912');
  });

  it('say so when the TV does not open their app', async () => {
    const { controller, host, fake } = setup(['onoff', 'remote_app_youtube']);
    host.store.set('remoteApps', apps);
    const httpReply = fake.httpReply;
    fake.httpReply = (url, request) =>
      url.includes('/applications/')
        ? { body: JSON.stringify({ visible: false }) }
        : httpReply(url, request);
    await assert.rejects(controller.press('remote_app_youtube', true), /error.app_not_opened/);
  });

  it('close their app when pressed while lit', async () => {
    const { controller, host, fake } = setup(['onoff', 'remote_app_youtube']);
    host.store.set('remoteApps', apps);
    await controller.press('remote_app_youtube', false);
    assert.ok(
      fake.httpRequests.some(
        (call) =>
          call.request.method === 'DELETE' && call.url.endsWith('/applications/111299001912'),
      ),
    );
  });

  it('open their app', async () => {
    const { controller, host, fake } = setup(['onoff']);
    host.store.set('remoteApps', apps);
    await controller.press('remote_app_internet', true);
    const params = fake.sockets[0]?.sent[0]?.['params'] as Json;
    assert.deepEqual(params['data'], {
      action_type: 'NATIVE_LAUNCH',
      appId: 'org.tizen.browser',
      metaTag: '',
    });
  });
});

describe('the app on screen', () => {
  it('is named when it is an app the TV has installed, also one without a button of its own', async () => {
    const { controller, world } = setup(['onoff'], {
      screen: '111399002178',
      installed: [{ appId: '111399002178', name: 'MUBI', app_type: 2 }],
    });
    await controller.poll();
    assert.deepEqual(controller.app, { id: '111399002178', name: 'MUBI', type: 2 });
    world.screen = 'input';
    await controller.poll();
    assert.equal(controller.app, null);
  });

  it('is not named in art or in standby', async () => {
    const { controller } = setup(['onoff', 'art_mode'], {
      artMode: true,
      screen: '111399002178',
      installed: [{ appId: '111399002178', name: 'MUBI', app_type: 2 }],
    });
    await controller.poll();
    assert.equal(controller.app, null);
  });
});

describe('adding an app the TV does not list', () => {
  const MUBI_PAGE =
    'https://www.samsung.com/dk/tvs/smart-tv/samsung-tv-apps-detail/?appId=111399002178';
  const installed = (fake: FakeTransports) => {
    const httpReply = fake.httpReply;
    fake.httpReply = (url, request) => {
      if (url.endsWith('/applications/111399002178'))
        return { body: '{"id":"111399002178","name":"MUBI","running":false,"visible":false}' };
      if (url.includes('/applications/')) return { status: 404 };
      return httpReply(url, request);
    };
  };

  it('reads the id from the address of its page in Samsung\u2019s TV app catalogue, or takes an id on its own', () => {
    assert.equal(appIdFrom(MUBI_PAGE), '111399002178');
    assert.equal(appIdFrom(' 111399002178 '), '111399002178');
    assert.equal(appIdFrom('org.tizen.browser'), 'org.tizen.browser');
    for (const address of ['https://example.com/', 'MUBI', '../../api', '111399002178/../x', ''])
      assert.equal(appIdFrom(address), null, address);
  });

  it('adds the app as the TV names it, once the TV says it has it, and offers it from then on', async () => {
    const { controller, fake } = setup(['onoff']);
    installed(fake);
    assert.deepEqual(await controller.addApp(MUBI_PAGE), {
      id: '111399002178',
      name: 'MUBI',
      type: 2,
    });
    const choice = await controller.remoteAppChoice();
    assert.ok(choice.apps.some((app) => app.id === '111399002178' && app.name === 'MUBI'));
    assert.deepEqual(controller.remoteAppsFor(['111399002178']), [
      { id: '111399002178', name: 'MUBI', type: 2 },
    ]);
  });

  it('refuses an app the TV does not have, an address that names no app, and a TV that is off', async () => {
    const { controller, fake } = setup(['onoff']);
    installed(fake);
    await assert.rejects(
      controller.addApp(
        'https://www.samsung.com/dk/tvs/smart-tv/samsung-tv-apps-detail/?appId=3202301029838',
      ),
      /apps.not_installed/,
    );
    const before = fake.httpRequests.length;
    await assert.rejects(controller.addApp('https://example.com/'), /apps.not_an_app/);
    assert.equal(fake.httpRequests.length, before);
    const off = setup(['onoff'], { power: 'standby' });
    await assert.rejects(off.controller.addApp(MUBI_PAGE), /apps.add_needs_tv/);
  });
});

describe('the remote buttons', () => {
  it('sends each key to the TV', async () => {
    const { controller, fake } = setup(['onoff']);
    for (const button of [
      'remote_up',
      'remote_down',
      'remote_left',
      'remote_right',
      'remote_select',
      'remote_back',
      'remote_home',
      'remote_source',
    ]) {
      await controller.press(button, true);
    }
    assert.deepEqual(fake.keys, [
      'Click KEY_UP',
      'Click KEY_DOWN',
      'Click KEY_LEFT',
      'Click KEY_RIGHT',
      'Click KEY_ENTER',
      'Click KEY_RETURN',
      'Click KEY_HOME',
      'Click KEY_SOURCE',
    ]);
  });

  it('lights Power while the TV shows television, and Art while it shows art: one step of the ladder each', async () => {
    const tv = setup(FRAME);
    await tv.controller.poll();
    assert.deepEqual(
      [tv.host.capabilities.get('remote_power'), tv.host.capabilities.get('remote_art')],
      [true, false],
    );
    const art = setup(FRAME, { artMode: true });
    await art.controller.poll();
    assert.deepEqual(
      [art.host.capabilities.get('remote_power'), art.host.capabilities.get('remote_art')],
      [false, true],
    );
    const off = setup(FRAME, { power: 'standby' });
    await off.controller.poll();
    assert.deepEqual(
      [off.host.capabilities.get('remote_power'), off.host.capabilities.get('remote_art')],
      [false, false],
    );
  });

  it('switches a TV in standby on with Power', async () => {
    const { controller, world } = setup(
      ['onoff', 'remote_power'],
      { power: 'standby' },
      { ipControlToken: 'abc' },
    );
    await controller.press('remote_power', true);
    assert.equal(world.power, 'on');
  });

  it('switches the TV off with lit Power', async () => {
    const { controller, world } = setup(FRAME, { artMode: true }, { ipControlToken: 'abc' });
    await controller.press('remote_power', false);
    assert.equal(world.power, 'standby');
  });

  it('offers no wait until the TV is powered off, then a power-on cooldown for the widget to count down', async () => {
    const { controller, world } = setup(FRAME, { artMode: true }, { ipControlToken: 'abc' });
    const initial = controller.wait;
    assert.equal(initial, null);
    await controller.setOn(false);
    assert.equal(world.power, 'standby');
    const wait = controller.wait;
    assert.ok(wait?.totalMs === 22_000 && wait.remainingMs > 0 && wait.remainingMs <= 22_000);
  });

  it('waits the power-on cooldown out before waking, so turning off then straight on does not fail', async () => {
    const { controller, world, fake } = setup(FRAME, { artMode: true }, { ipControlToken: 'abc' });
    await controller.setOn(false);
    const before = fake.sleeps.length;
    await controller.setOn(true);
    assert.equal(world.power, 'on');
    // the wake slept out the cooldown that was still left
    assert.ok(fake.sleeps.slice(before).some((ms) => ms >= 10_000));
  });

  it('shows Transitioning while a transition runs and clears it when the TV settles', async () => {
    const { controller, host } = setup(
      [...FRAME, 'transitioning'],
      { power: 'standby' },
      { ipControlToken: 'abc' },
    );
    const settling = controller.setOn(true);
    assert.equal(host.capabilities.get('transitioning'), true);
    await settling;
    assert.equal(host.capabilities.get('transitioning'), false);
  });

  it('shows the goal at once and keeps it once the reading confirms it', async () => {
    const { controller, world, host, fake } = setup(['onoff', 'remote_power'], {
      power: 'standby',
    });
    const turningOn = controller.setOn(true);
    // the goal shows before the wake is confirmed, so the button does not wait on a round trip
    assert.equal(host.capabilities.get('remote_power'), true);
    await until(() => fake.keys.length !== 0);
    world.power = 'on';
    await turningOn;
    assert.equal(host.capabilities.get('remote_power'), true); // the reading confirms it
  });

  it('holds a failed goal with its error instead of snapping back to the state left behind', async () => {
    const { controller, host } = setup(['onoff', 'remote_power'], { power: 'standby' });
    await assert.rejects(controller.setOn(true), /error.did_not_turn_on/);
    // on stays shown, so the widget keeps the goal and its error rather than reverting to off
    assert.equal(host.capabilities.get('remote_power'), true);
  });

  it('shows art when Art is lit, also from standby', async () => {
    const { controller, world } = setup(FRAME, { power: 'standby' }, { ipControlToken: 'abc' });
    await controller.press('remote_art', true);
    assert.equal(world.power, 'on');
    assert.equal(world.artMode, true);
  });

  it('goes back to television when lit Art is pressed again', async () => {
    const { controller, world } = setup(FRAME, { artMode: true });
    await controller.press('remote_art', false);
    assert.equal(world.artMode, false);
    assert.equal(world.power, 'on');
  });
});

describe('turning off a TV that is already off', () => {
  it('leaves a TV in standby alone, as the power key would turn it on', async () => {
    const { controller, fake, world } = setup(['onoff'], { power: 'standby' });
    await controller.setOn(false);
    assert.deepEqual(fake.keys, []);
    assert.equal(world.power, 'standby');
  });

  it('leaves a powered-down TV alone, without an error', async () => {
    const { controller, fake } = setup(['onoff'], { power: null });
    await controller.setOn(false);
    assert.equal(fake.sockets.length, 0);
  });

  it('leaves a Frame in standby dark', async () => {
    const { controller, fake, world } = setup(
      FRAME,
      { power: 'standby' },
      { ipControlToken: 'abc' },
    );
    await controller.setOn(false);
    assert.equal(world.power, 'standby');
    assert.ok(
      !fake.rpcRequests.some((request) => (request['params'] as Json)['power'] === 'powerOn'),
    );
  });
});

describe('turning off', () => {
  it('uses IP Control when it is paired', async () => {
    const { controller, world, fake, host } = setup(FRAME, {}, { ipControlToken: 'abc' });
    await controller.setOn(false);
    assert.equal(world.power, 'standby');
    assert.deepEqual(fake.keys, []);
    assert.equal(host.capabilities.get('onoff'), false);
  });

  it('asks IP Control again before holding the power key, as a held key may power a Frame fully down', async () => {
    const { controller, world, fake } = setup(FRAME, {}, { ipControlToken: 'abc' });
    const rpcReply = fake.rpcReply;
    let refusals = 1;
    fake.rpcReply = (request) =>
      request['method'] === 'powerControl' && refusals-- > 0
        ? new Error('Server error')
        : rpcReply(request);
    await controller.setOn(false);
    assert.deepEqual(fake.keys, []);
    assert.equal(world.power, 'standby');
  });

  it('holds the power key on a Frame, where a click only toggles art mode', async () => {
    const { controller, fake } = setup(FRAME);
    await controller.setOn(false);
    assert.deepEqual(fake.keys, ['Press KEY_POWER', 'Release KEY_POWER']);
    assert.ok(fake.sleeps.includes(3500));
  });

  it('clicks the power key on a TV without art mode', async () => {
    const { controller, fake } = setup(['onoff']);
    await controller.setOn(false);
    assert.deepEqual(fake.keys, ['Click KEY_POWER']);
  });

  it('falls back to the power key when IP Control fails', async () => {
    const { controller, fake } = setup(['onoff'], {}, { ipControlToken: 'abc' });
    fake.rpcReply = () => ({ error: { code: -32601 } });
    await controller.setOn(false);
    assert.deepEqual(fake.keys, ['Click KEY_POWER']);
  });
});

describe('turning on', () => {
  it('does nothing to a TV that is already on', async () => {
    const { controller, fake } = setup(['onoff']);
    await controller.setOn(true);
    assert.deepEqual(fake.keys, []);
    assert.equal(fake.datagrams.length, 0);
  });

  it('uses IP Control from standby when it is paired', async () => {
    const { controller, world, fake } = setup(
      ['onoff'],
      { power: 'standby' },
      { ipControlToken: 'abc' },
    );
    await controller.setOn(true);
    assert.equal(world.power, 'on');
    assert.deepEqual(fake.keys, []);
  });

  it('clicks the power key from standby without IP Control', async () => {
    const { controller, world, fake } = setup(['onoff'], { power: 'standby' });
    const keysBefore = fake.keys.length;
    const turnedOn = controller.setOn(true);
    await until(() => fake.keys.length !== keysBefore);
    world.power = 'on';
    await turnedOn;
    assert.deepEqual(fake.keys, ['Click KEY_POWER']);
  });

  it('sends Wake-on-LAN to a TV that does not answer, using the stored MAC address', async () => {
    const { controller, world, fake, host } = setup(['onoff'], { power: null });
    host.store.set('mac', '80:8a:bd:c8:83:3d');
    const turnedOn = controller.setOn(true);
    await until(() => fake.datagrams.length !== 0);
    world.power = 'on';
    await turnedOn;
    assert.equal(fake.datagrams[0]?.packet.subarray(6, 12).toString('hex'), '808abdc8833d');
  });

  it('fails when the TV stays off, having sent the power key once only, as it toggles', async () => {
    const { controller, fake } = setup(['onoff'], { power: 'standby' });
    await assert.rejects(controller.setOn(true), /error.did_not_turn_on/);
    assert.deepEqual(fake.keys, ['Click KEY_POWER']);
  });

  it('gives up within about half a minute of waiting', async () => {
    const { controller, fake } = setup(['onoff'], { power: null });
    await assert.rejects(controller.setOn(true), /error.did_not_turn_on/);
    assert.ok(fake.now() <= 31_000, `waited ${fake.now()} ms`);
  });

  it('keeps going when the power key cannot be sent, and wakes the TV over the network', async () => {
    const { controller, fake, world, host } = setup(['onoff'], { power: 'standby' });
    host.store.set('mac', '80:8a:bd:c8:83:3d');
    fake.acceptSockets = false;
    const turnedOn = controller.setOn(true);
    (await fake.socket(0)).fail(new Error('ECONNREFUSED'));
    await until(() => fake.datagrams.length !== 0);
    world.power = 'on';
    await turnedOn;
  });

  it('repeats IP Control power on, which is safe to repeat, when the TV ignored the first', async () => {
    const { controller, fake, world } = setup(
      ['onoff'],
      { power: 'standby' },
      { ipControlToken: 'abc' },
    );
    let asked = 0;
    fake.rpcReply = (request) => {
      if ((request['params'] as Json)['power'] === 'powerOn') {
        asked += 1;
        if (asked > 1) world.power = 'on';
      }
      return { result: {} };
    };
    await controller.setOn(true);
    assert.ok(asked >= 2);
    assert.deepEqual(fake.keys, []);
  });

  it('can turn on straight into art mode', async () => {
    const { controller, world } = setup(FRAME, { power: 'standby' }, { ipControlToken: 'abc' });
    await controller.turnOn('art');
    assert.equal(world.power, 'on');
    assert.equal(world.artMode, true);
  });

  it('can turn on into television, leaving the art mode the Frame woke up in', async () => {
    const { controller, world } = setup(
      FRAME,
      { power: 'standby', artMode: true },
      { ipControlToken: 'abc' },
    );
    await controller.turnOn('tv');
    assert.equal(world.artMode, false);
  });
});

describe('art mode', () => {
  it('switches art mode on and off on a TV that is on', async () => {
    const { controller, world, host } = setup(FRAME);
    await controller.setArtMode(true);
    assert.equal(world.artMode, true);
    assert.equal(host.capabilities.get('art_mode'), true);
    await controller.setArtMode(false);
    assert.equal(world.artMode, false);
  });

  it('leaves art for television with a short press of the power key, as leaving by request lands on home', async () => {
    const { controller, world, fake } = setup(FRAME, { artMode: true });
    await controller.setArtMode(false);
    assert.equal(world.artMode, false);
    assert.equal(world.screen, 'input');
    assert.deepEqual(fake.keys, ['Click KEY_POWER']);
    assert.ok(!fake.artRequests.some((request) => request['request'] === 'set_artmode_status'));
  });

  it('presses nothing while the art channel cannot say the TV shows art, as a press would toggle television into art, and reaches television best effort rather than failing', async () => {
    const { controller, fake } = setup(FRAME, { artMode: true });
    fake.artReply = () => ({ event: 'error', error_code: '-1' });
    await assert.doesNotReject(controller.setArtMode(false));
    assert.deepEqual(fake.keys, []);
  });

  it('wakes a Frame that slept in art into television with one short press', async () => {
    const { controller, world, fake } = setup(
      FRAME,
      { power: 'standby', artMode: true },
      { ipControlToken: 'abc' },
    );
    await controller.turnOn('tv');
    assert.equal(world.power, 'on');
    assert.equal(world.artMode, false);
    assert.equal(world.screen, 'input');
    assert.deepEqual(fake.keys, ['Click KEY_POWER']);
  });

  it('presses again when the remote channel does not open in time just after a wake, as the press never went out', async () => {
    const { controller, world, fake } = setup(
      FRAME,
      { power: 'standby', artMode: true },
      { ipControlToken: 'abc' },
    );
    let refusals = 1;
    fake.refuses = (channel) => channel === 'samsung.remote.control' && refusals-- > 0;
    await controller.turnOn('tv');
    assert.equal(world.power, 'on');
    assert.equal(world.artMode, false);
    assert.deepEqual(fake.keys, ['Click KEY_POWER']);
  });

  it('wakes a Frame that slept on an input into art, sending no art request while it is in standby', async () => {
    const { controller, world } = setup(
      FRAME,
      { power: 'standby', artMode: false },
      { ipControlToken: 'abc' },
    );
    await controller.turnOn('art');
    assert.equal(world.power, 'on');
    assert.equal(world.artMode, true);
    assert.equal(world.artRequestsInStandby, 0);
  });

  it('presses once when the art status still reads art just after the press, as a second press would toggle back', async () => {
    const { controller, world, fake } = setup(FRAME, { artMode: true });
    const artReply = fake.artReply;
    let stale = 0;
    const onKey = fake.onKey;
    fake.onKey = (command, key) => {
      onKey(command, key);
      stale = 1;
    };
    fake.artReply = (request) => {
      if (request['request'] === 'get_artmode_status' && stale > 0) {
        stale -= 1;
        return { value: 'on' };
      }
      return artReply(request);
    };
    await controller.setArtMode(false);
    assert.deepEqual(fake.keys, ['Click KEY_POWER']);
    assert.equal(world.artMode, false);
  });

  it('runs one transition at a time, so two presses of the lit Art button at once press the power key once', async () => {
    const { controller, world, fake } = setup(FRAME, { artMode: true });
    await Promise.all([
      controller.press('remote_art', false),
      controller.press('remote_art', false),
    ]);
    assert.deepEqual(fake.keys, ['Click KEY_POWER']);
    assert.equal(world.artMode, false);
  });

  it('restarts a Frame whose art service has hung, when it woke it for art, and carries on to art', async () => {
    const { controller, world, fake } = setup(
      FRAME,
      { power: 'standby', artSilent: true },
      { ipControlToken: 'abc' },
    );
    await controller.turnOn('art');
    assert.ok(
      fake.rpcRequests.some((request) => (request['params'] as Json)['power'] === 'reboot'),
    );
    assert.equal(world.power, 'on');
    assert.equal(world.artMode, true);
  });

  it('does not restart a Frame whose art channel is only slow to open just after a wake', async () => {
    const { controller, world, fake } = setup(
      FRAME,
      { power: 'standby' },
      { ipControlToken: 'abc' },
    );
    let refusals = 3;
    fake.refuses = (channel) =>
      channel === 'com.samsung.art-app' && world.power === 'on' && refusals-- > 0;
    await controller.turnOn('art');
    assert.ok(
      !fake.rpcRequests.some((request) => (request['params'] as Json)['power'] === 'reboot'),
    );
    assert.equal(world.artMode, true);
  });

  it('does not restart a Frame it has not seen yet when its art channel is silent from the start, as someone may be watching', async () => {
    const { controller, world, fake } = setup(
      FRAME,
      { artSilent: true },
      { ipControlToken: 'abc' },
    );
    await assert.rejects(controller.setArtMode(true), /art.art_silent/);
    assert.ok(
      !fake.rpcRequests.some((request) => (request['params'] as Json)['power'] === 'reboot'),
    );
    assert.equal(world.power, 'on');
  });

  it('does not restart a Frame showing television when its art service has hung, and says so at once', async () => {
    const { controller, world, fake } = setup(
      FRAME,
      { artSilent: true },
      { ipControlToken: 'abc' },
    );
    controller.state = 'tv';
    await assert.rejects(controller.setArtMode(true), /art.art_silent/);
    assert.ok(
      !fake.rpcRequests.some((request) => (request['params'] as Json)['power'] === 'reboot'),
    );
    assert.equal(world.power, 'on');
  });

  it('reaches television with a hung art service instead of failing on it, since television does not need the art channel', async () => {
    const { controller } = setup(FRAME, { artSilent: true }, { ipControlToken: 'abc' });
    controller.state = 'tv';
    await assert.doesNotReject(controller.setOn(true));
  });

  it('keeps the order of quick presses: art off then art on, fired at once from art, ends in art without a press', async () => {
    const { controller, world, fake } = setup(FRAME, { artMode: true });
    await Promise.all([controller.setArtMode(false), controller.setArtMode(true)]);
    assert.equal(world.artMode, true);
    assert.deepEqual(fake.keys, []);
  });

  it('says within two launches that an app does not open, rather than launching it again and again', async () => {
    const NETFLIX = '3201907018807';
    const { controller, fake } = setup(FRAME, { unseenApps: [NETFLIX] });
    await assert.rejects(controller.launchApp({ id: NETFLIX, type: 2 }), /error.app_not_opened/);
    const launches = fake.httpRequests.filter(
      ({ url, request }) => url.includes(`/applications/${NETFLIX}`) && request.method === 'POST',
    );
    assert.equal(launches.length, 2);
  });

  it('opens DRTV, which never says it is on screen, with one launch and without failing', async () => {
    const DRTV = '3201901017732';
    const { controller, world, fake } = setup(FRAME, { unseenApps: [DRTV] });
    await controller.launchApp({ id: DRTV, type: 2 });
    assert.equal(world.screen, DRTV);
    const launches = fake.httpRequests.filter(
      ({ url, request }) => url.includes(`/applications/${DRTV}`) && request.method === 'POST',
    );
    assert.equal(launches.length, 1);
  });

  it('runs the newest of quick presses, skipping the ones in between, and presses the power key once', async () => {
    const { controller, world, fake } = setup(FRAME, { artMode: true });
    const presses = [false, true, false, true, false].map((on) => controller.setArtMode(on));
    await Promise.all(presses);
    assert.equal(world.artMode, false);
    assert.deepEqual(fake.keys, ['Click KEY_POWER']);
  });

  it('stops a running transition at its next step when a newer goal arrives', async () => {
    const { controller, world, fake } = setup(
      FRAME,
      { power: 'standby', artMode: false },
      { ipControlToken: 'abc' },
    );
    const toArt = controller.turnOn('art');
    const off = controller.setOn(false);
    await Promise.all([toArt, off]);
    assert.equal(world.power, 'standby');
    assert.ok(
      !fake.artRequests.some((request) => request['request'] === 'set_artmode_status'),
      'art was not asked for',
    );
  });

  it('does not press the power key again within its settle when a newer transition finds art still showing', async () => {
    const { controller, world, fake } = setup(FRAME, { artMode: true });
    const artReply = fake.artReply;
    let stale = 0;
    fake.artReply = (request) => {
      if (request['request'] === 'get_artmode_status' && stale > 0) {
        stale -= 1;
        return { value: 'on' };
      }
      return artReply(request);
    };
    await controller.setArtMode(false);
    // the TV still says art once more, just after the first transition saw it leave
    stale = 1;
    await controller.setArtMode(false);
    assert.deepEqual(fake.keys, ['Click KEY_POWER']);
    assert.equal(world.artMode, false);
  });

  it('does not ask for the art mode the TV is already in, which the TV would not answer', async () => {
    const { controller, fake } = setup(FRAME, { artMode: true });
    await controller.setArtMode(true);
    assert.ok(!fake.artRequests.some((request) => request['request'] === 'set_artmode_status'));
  });

  it('turns the TV back on when leaving art mode sent it to standby', async () => {
    const { controller, world, host } = setup(
      FRAME,
      { artMode: true, sleepsOnLeavingArtMode: 1 },
      { ipControlToken: 'abc' },
    );
    await controller.setArtMode(false);
    assert.equal(world.power, 'on');
    assert.equal(world.artMode, false);
    assert.equal(host.capabilities.get('onoff'), true);
  });

  it('leaves art mode again when the Frame it had to wake came back showing art', async () => {
    const { controller, world } = setup(
      FRAME,
      { artMode: true, sleepsOnLeavingArtMode: 1, wakesInArtMode: true },
      { ipControlToken: 'abc' },
    );
    await controller.setArtMode(false);
    assert.equal(world.power, 'on');
    assert.equal(world.artMode, false);
  });

  it('reaches television from the lit Art button too, when leaving art mode drops the Frame to standby', async () => {
    const { controller, world, host } = setup(
      FRAME,
      { artMode: true, sleepsOnLeavingArtMode: 1, wakesInArtMode: true },
      { ipControlToken: 'abc' },
    );
    await controller.press('remote_art', false);
    assert.equal(world.power, 'on');
    assert.equal(world.artMode, false);
    assert.equal(host.capabilities.get('onoff'), true);
  });

  it('reports a Frame that will not come back from standby as not turning on, after pressing it out of art once', async () => {
    const { controller, fake } = setup(FRAME, { artMode: true, sleepsOnLeavingArtMode: 1 });
    await assert.rejects(controller.setArtMode(false), /error.did_not_turn_on/);
    // one press out of art, and the one press that may wake a TV without IP Control
    assert.deepEqual(fake.keys, ['Click KEY_POWER', 'Click KEY_POWER']);
  });

  it('fails, and does not report success, when the Frame keeps dropping to standby', async () => {
    const { controller } = setup(
      FRAME,
      { artMode: true, sleepsOnLeavingArtMode: 99, wakesInArtMode: true },
      { ipControlToken: 'abc' },
    );
    await assert.rejects(controller.setArtMode(false), /error.art_mode_not_reached/);
  });

  it('sends no art request to a TV in standby when art is switched off, as it made a 2022 Frame wake into the Art Store', async () => {
    const { controller, world } = setup(FRAME, { power: 'standby', artMode: true });
    await controller.setArtMode(false);
    assert.equal(world.artRequestsInStandby, 0);
    assert.equal(world.power, 'standby');
  });

  it('turns the TV on first when art mode is asked for from standby', async () => {
    const { controller, world } = setup(FRAME, { power: 'standby' }, { ipControlToken: 'abc' });
    await controller.poll();
    await controller.setArtMode(true);
    assert.equal(world.power, 'on');
    assert.equal(world.artMode, true);
  });

  it('sets the art brightness', async () => {
    const { controller, fake, host } = setup(FRAME, { artMode: true });
    await controller.setArtBrightness(7);
    assert.deepEqual(
      fake.artRequests
        .filter((request) => request['request'] === 'set_brightness')
        .map((request) => request['value']),
      ['7'],
    );
    assert.equal(host.capabilities.get('art_brightness'), 7);
  });

  it('reports the artwork on show once, and again when the TV changes it', async () => {
    const { controller, fake, artworks, changes } = setup(FRAME, { artMode: true });
    await controller.poll();
    await controller.poll();
    assert.deepEqual(
      artworks.map((artwork) => artwork.content_id),
      ['MY-F0001'],
    );
    fake.sockets[0]?.receiveArt({ event: 'image_selected', content_id: 'MY-F0002' });
    assert.deepEqual(
      artworks.map((artwork) => artwork.content_id),
      ['MY-F0001', 'MY-F0002'],
    );
    assert.equal(controller.artwork?.content_id, 'MY-F0002');
    // the first read after a start is not a change, so it must not start Flows
    assert.deepEqual(changes, [false, true]);
  });

  it('polls again when the TV reports that art mode changed', async () => {
    const { controller, fake, world, host } = setup(FRAME);
    await controller.poll();
    world.artMode = true;
    fake.sockets[0]?.receiveArt({ event: 'art_mode_changed', status: 'on' });
    await until(() => host.capabilities.get('art_mode') === true);
    assert.equal(controller.state, 'art');
  });
});

describe('messages', () => {
  const mediaUrl = (fake: FakeTransports) =>
    fake.httpRequests.find((call) =>
      call.request.headers?.['SOAPAction']?.includes('SetAVTransportURI'),
    )?.request.body ?? '';

  it('leaves a TV that is off alone, drawing nothing, and says so', async () => {
    const { controller, published, fake } = setup(['onoff'], { power: 'standby' });
    assert.equal(await controller.showMessage('Godnat', 10), false);
    assert.equal(published.length, 0);
    assert.equal(mediaUrl(fake), '');
  });

  it('turns a Frame in standby on into art for the message when asked, and back to standby after it', async () => {
    const { controller, pending, fake, world } = setup(
      FRAME,
      { power: 'standby' },
      { ipControlToken: 'abc' },
    );
    const artReply = fake.artReply;
    fake.artReply = (request) =>
      request['request'] === 'send_image'
        ? { conn_info: '{"ip":"10.0.0.2","port":"1","key":"k","secured":false}' }
        : artReply(request);
    const shown = controller.showMessage('Godnat', 10, true);
    await until(() => fake.sentFiles.length > 0, 'the message upload');
    fake.sockets
      .find((socket) => socket.url.includes('art-app'))
      ?.receiveArt({ event: 'image_added', content_id: 'MY_F0099' });
    assert.equal(await shown, true);
    assert.equal(world.power, 'on');
    assert.equal(world.artMode, true);
    assert.equal(world.current, 'MY_F0099');
    await pending[0]?.();
    assert.equal(world.current, 'MY-F0001');
    assert.equal(world.power, 'standby');
  });

  const wakeForMessage = async (scene: Scene = {}) => {
    const context = setup(FRAME, { power: 'standby', ...scene }, { ipControlToken: 'abc' });
    const artReply = context.fake.artReply;
    context.fake.artReply = (request) =>
      request['request'] === 'send_image'
        ? { conn_info: '{"ip":"10.0.0.2","port":"1","key":"k","secured":false}' }
        : artReply(request);
    const shown = context.controller.showMessage('Godnat', 10, true);
    await until(() => context.fake.sentFiles.length > 0, 'the message upload');
    context.fake.sockets
      .find((socket) => socket.url.includes('art-app'))
      ?.receiveArt({ event: 'image_added', content_id: 'MY_F0099' });
    await shown;
    return context;
  };

  it('takes a message down before its time, as its time running out would, and only once', async () => {
    const { controller, pending, world, fake } = await wakeForMessage();
    assert.equal(await controller.dismissMessage(), true);
    assert.equal(world.current, 'MY-F0001');
    assert.equal(world.power, 'standby');
    const requests = fake.artRequests.length;
    await pending[0]?.();
    assert.equal(fake.artRequests.length, requests);
    assert.equal(await controller.dismissMessage(), false);
  });

  it('tries the delete once more when the TV is busy, and goes back to standby either way', async () => {
    const { controller, world, fake } = await wakeForMessage();
    const artReply = fake.artReply;
    let refused = 0;
    fake.artReply = (request) => {
      if (request['request'] === 'delete_image_list' && refused++ < 2)
        return { event: 'error', error_code: '-10' };
      return artReply(request);
    };
    await controller.dismissMessage();
    assert.equal(refused, 2);
    assert.equal(world.power, 'standby');
  });

  it('leaves a TV it turned on for a message on, when someone took it over meanwhile', async () => {
    const { controller, pending, fake, world } = setup(
      FRAME,
      { power: 'standby' },
      { ipControlToken: 'abc' },
    );
    const artReply = fake.artReply;
    fake.artReply = (request) =>
      request['request'] === 'send_image'
        ? { conn_info: '{"ip":"10.0.0.2","port":"1","key":"k","secured":false}' }
        : artReply(request);
    const shown = controller.showMessage('Godnat', 10, true);
    await until(() => fake.sentFiles.length > 0, 'the message upload');
    fake.sockets
      .find((socket) => socket.url.includes('art-app'))
      ?.receiveArt({ event: 'image_added', content_id: 'MY_F0099' });
    await shown;
    world.artMode = false;
    await pending[0]?.();
    assert.equal(world.power, 'on');
  });

  it('shows the message as a picture on a TV that shows television, for as long as asked', async () => {
    const { controller, published, pending, fake } = setup(FRAME);
    assert.equal(await controller.showMessage('Godnat', 10), true);
    assert.equal(published[0]?.type, 'image/png');
    assert.ok((published.at(0)?.lifetime ?? 0) >= 10_000);
    assert.match(mediaUrl(fake), /http:\/\/10\.0\.0\.4:40000\/media\/0\.png/);
    assert.match(mediaUrl(fake), /image\/png/);
    assert.equal(pending.length, 1);
  });

  it('takes the picture away afterwards, when it is still on the screen', async () => {
    const { controller, pending, fake } = setup(['onoff']);
    await controller.showMessage('Godnat', 10);
    fake.httpReply = (_url, request) =>
      request.headers?.['SOAPAction']?.includes('GetMediaInfo')
        ? { body: '<CurrentURI>http://10.0.0.4:40000/media/0.png</CurrentURI>' }
        : { body: '' };
    const before = fake.httpRequests.length;
    await pending[0]?.();
    assert.ok(
      fake.httpRequests
        .slice(before)
        .some((call) => call.request.headers?.['SOAPAction']?.includes('#Stop')),
    );
  });

  it('leaves the screen alone afterwards when something else plays by then', async () => {
    const { controller, pending, fake } = setup(['onoff']);
    await controller.showMessage('Godnat', 10);
    fake.httpReply = () => ({ body: '<CurrentURI>http://10.0.0.5/film.mp4</CurrentURI>' });
    const before = fake.httpRequests.length;
    await pending[0]?.();
    assert.ok(
      !fake.httpRequests
        .slice(before)
        .some((call) => call.request.headers?.['SOAPAction']?.includes('#Stop')),
    );
  });

  it('shows the message as artwork on a Frame in art mode, then brings back the artwork before it', async () => {
    const { controller, pending, fake } = setup(FRAME, { artMode: true });
    const artReply = fake.artReply;
    fake.artReply = (request) =>
      request['request'] === 'send_image'
        ? { conn_info: '{"ip":"10.0.0.2","port":"1","key":"k","secured":false}' }
        : artReply(request);
    const shown = controller.showMessage('Godnat', 10);
    await until(() => fake.sentFiles.length > 0);
    fake.sockets
      .find((socket) => socket.url.includes('art-app'))
      ?.receiveArt({ event: 'image_added', content_id: 'MY_F0099' });
    await shown;
    const requests = () =>
      fake.artRequests.map(
        (request) =>
          `${String(request['request'])} ${(request['content_id'] as string | undefined) ?? ''}`,
      );
    assert.ok(requests().includes('select_image MY_F0099'));
    assert.equal(
      fake.artRequests.find((request) => request['request'] === 'send_image')?.['file_type'],
      'png',
    );
    await pending[0]?.();
    assert.ok(requests().includes('select_image MY-F0001'));
    assert.ok(
      fake.artRequests.some(
        (request) =>
          request['request'] === 'delete_image_list' &&
          JSON.stringify(request['content_id_list']).includes('MY_F0099'),
      ),
    );
  });

  it('marks a message picture with a date no photo has, so a leftover is known by it', async () => {
    const { controller, fake } = setup(FRAME, { artMode: true });
    const artReply = fake.artReply;
    fake.artReply = (request) =>
      request['request'] === 'send_image'
        ? { conn_info: '{"ip":"10.0.0.2","port":"1","key":"k","secured":false}' }
        : artReply(request);
    const shown = controller.showMessage('Godnat', 10);
    await until(() => fake.sentFiles.length > 0);
    fake.sockets
      .find((socket) => socket.url.includes('art-app'))
      ?.receiveArt({ event: 'image_added', content_id: 'MY_F0099' });
    await shown;
    assert.equal(
      fake.artRequests.find((request) => request['request'] === 'send_image')?.['image_date'],
      MESSAGE_IMAGE_DATE,
    );
  });

  it('clears message pictures left behind, bringing back the artwork a hanging message replaced', async () => {
    const photos = [
      { content_id: 'MY_F0001', image_date: '2024:06:01 12:00:00' },
      { content_id: 'MY_F0098', image_date: MESSAGE_IMAGE_DATE },
      { content_id: 'MY_F0099', image_date: MESSAGE_IMAGE_DATE },
    ];
    const { controller, world, host } = setup(FRAME, {
      artMode: true,
      current: 'MY_F0099',
      photos,
    });
    host.store.set('artBeforeMessage', 'SAM-S0397');
    await controller.poll();
    assert.equal(world.current, 'SAM-S0397');
    assert.deepEqual(
      world.photos.map((photo) => photo.content_id),
      ['MY_F0001'],
    );
  });

  it('clears leftovers while the TV shows television too, setting the artwork back without showing art', async () => {
    const photos = [{ content_id: 'MY_F0098', image_date: MESSAGE_IMAGE_DATE }];
    const { controller, world, host, fake } = setup(FRAME, { current: 'MY_F0098', photos });
    host.store.set('artBeforeMessage', 'MY_F0026');
    await controller.poll();
    assert.equal(world.current, 'MY_F0026');
    assert.equal(world.photos.length, 0);
    assert.equal(
      fake.artRequests.find((request) => request['request'] === 'select_image')?.['show'],
      false,
    );
  });

  it('leaves the message that shows now, and sweeps again after the TV has been off', async () => {
    const photos = [{ content_id: 'MY_F0098', image_date: MESSAGE_IMAGE_DATE }];
    const { controller, world } = setup(FRAME, { artMode: true, photos });
    await controller.poll();
    assert.equal(world.photos.length, 0);
    world.photos.push({ content_id: 'MY_F0097', image_date: MESSAGE_IMAGE_DATE });
    await controller.poll();
    assert.equal(world.photos.length, 1, 'one sweep per time the TV shows art');
    world.power = 'standby';
    await controller.poll();
    world.power = 'on';
    await controller.poll();
    assert.deepEqual(world.photos, []);
  });
});

describe('volume and input', () => {
  it('sets the volume from a fraction and mirrors it', async () => {
    const { controller, world, host } = setup(FRAME);
    await controller.setVolume(0.3);
    assert.equal(world.volume, 30);
    assert.equal(host.capabilities.get('volume_set'), 0.3);
  });

  it('shows the volume the TV kept, and says why, when an external speaker makes the TV ignore the request', async () => {
    const { controller, host } = setup(FRAME, { volume: 16, externalSpeaker: true });
    await assert.rejects(controller.setVolume(0.3), /error.volume_not_applied/);
    assert.equal(host.capabilities.get('volume_set'), 0.16);
  });

  it('shows the mute state the TV kept when it ignores the request', async () => {
    const { controller, host } = setup(FRAME, { externalSpeaker: true });
    await assert.rejects(controller.setMuted(true), /error.volume_not_applied/);
    assert.equal(host.capabilities.get('volume_mute'), false);
  });

  it('mutes', async () => {
    const { controller, world } = setup(FRAME);
    await controller.setMuted(true);
    assert.equal(world.muted, true);
  });

  it('selects an input over IP Control', async () => {
    const { controller, world } = setup(FRAME, {}, { ipControlToken: 'abc' });
    await controller.setInput('HDMI3');
    assert.equal(world.input, 'HDMI3');
  });

  it('selects an input from art, going to television first, as IP Control refuses inputs in art', async () => {
    const { controller, world, fake } = setup(FRAME, { artMode: true }, { ipControlToken: 'abc' });
    await controller.setInput('HDMI3');
    assert.deepEqual(fake.keys, ['Click KEY_POWER']);
    assert.equal(world.artMode, false);
    assert.equal(world.input, 'HDMI3');
  });

  it('selects an input from standby, waking the TV first', async () => {
    const { controller, world } = setup(FRAME, { power: 'standby' }, { ipControlToken: 'abc' });
    await controller.setInput('HDMI3');
    assert.equal(world.power, 'on');
    assert.equal(world.input, 'HDMI3');
  });

  it('explains that input selection needs IP Control to be paired', async () => {
    const { controller } = setup(FRAME);
    await assert.rejects(controller.setInput('HDMI3'), /error.ip_control_not_paired/);
  });
});

describe('pairing', () => {
  it('marks a TV without permission unavailable and points to Repair, without putting a prompt on the TV', async () => {
    const { controller, host, fake } = setup(['onoff'], {}, { token: null });
    await controller.poll();
    assert.equal(host.unavailable, 'pair.repair_needed');
    assert.equal(fake.sockets.length, 0);
  });

  it('points to Repair when the TV no longer accepts the permission it gave', async () => {
    const { controller, host, fake, world } = setup(FRAME);
    fake.acceptSockets = false;
    const polled = controller.poll();
    (await fake.socket(0)).receive({ event: 'ms.channel.unauthorized' });
    await polled;
    assert.equal(host.unavailable, 'pair.repair_needed');
    // in standby the TV is not asked, and the refusal still stands
    world.power = 'standby';
    await controller.poll();
    assert.equal(host.unavailable, 'pair.repair_needed');
  });

  it('comes back when the TV answers, after Homey lost it from discovery', async () => {
    const { controller, host } = setup(FRAME);
    host.unavailable = '';
    await controller.poll();
    assert.equal(host.unavailable, null);
  });

  it('stays available while the TV is off the network, in standby without art, so Homey can wake it', async () => {
    const { controller, host } = setup(['onoff'], { power: null });
    host.unavailable = '';
    await controller.poll();
    assert.equal(host.unavailable, null);
    assert.equal(host.capabilities.get('onoff'), false);
  });

  it('comes back while the TV is in standby too, so Homey can switch it on', async () => {
    const { controller, host } = setup(FRAME, { power: 'standby' });
    host.unavailable = '';
    await controller.poll();
    assert.equal(host.unavailable, null);
  });

  it('asks the TV without the old permission, then stores the new one and makes the device available', async () => {
    const { controller, host, fake } = setup(['onoff'], {}, { token: 'forgotten' });
    fake.acceptSockets = false;
    const paired = controller.pairAgain();
    const socket = await fake.socket(0);
    assert.doesNotMatch(socket.url, /token=/);
    socket.accept({ token: 555 });
    await paired;
    assert.equal(host.store.get('token'), '555');
    assert.equal(host.unavailable, null);
    assert.equal(host.capabilities.get('onoff'), true);
  });

  it('says so when nobody chose Allow', async () => {
    const { controller, fake } = setup(['onoff']);
    fake.acceptSockets = false;
    const paired = controller.pairAgain();
    (await fake.socket(0)).receive({ event: 'ms.channel.timeOut' });
    await assert.rejects(paired, /pair.not_allowed/);
  });

  it('says so when the TV denied access', async () => {
    const { controller, fake } = setup(['onoff']);
    fake.acceptSockets = false;
    const paired = controller.pairAgain();
    (await fake.socket(0)).receive({ event: 'ms.channel.unauthorized' });
    await assert.rejects(paired, /pair.denied/);
  });

  it('wakes a TV in standby by IP Control before asking, as the prompt shows only on a TV that is on', async () => {
    const { controller, world, fake } = setup(
      ['onoff'],
      { power: 'standby' },
      { token: 'forgotten', ipControlToken: 'abc' },
    );
    fake.acceptSockets = false;
    const paired = controller.pairAgain();
    const socket = await fake.channel('samsung.remote.control');
    assert.equal(world.power, 'on');
    socket.accept({ token: 556 });
    await paired;
  });

  it('says so when the TV is not on, and puts no prompt on it', async () => {
    const { controller, fake } = setup(['onoff'], { power: 'standby' });
    await assert.rejects(controller.pairAgain(), /pair.tv_not_on/);
    assert.equal(fake.sockets.length, 0);
  });

  it('needs no permission on a TV without token authentication', async () => {
    const fake = new FakeTransports();
    fake.httpReply = () => ({ body: '{"device":{}}' });
    const host = new FakeHost(['onoff']);
    const tv = new SamsungTv({ address: '10.0.0.2', token: null, secure: false }, fake);
    const controller = new TvController(tv, host, { ...quietOptions });
    await controller.poll();
    assert.equal(host.unavailable, null);
    assert.deepEqual(controller.pairing, { paired: true, ipControl: 'unsupported' });
  });

  it('reports what is paired, for the permission screen', () => {
    assert.deepEqual(setup(['onoff']).controller.pairing, {
      paired: true,
      ipControl: 'unsupported',
    });
    assert.deepEqual(setup(FRAME).controller.pairing, { paired: true, ipControl: 'unpaired' });
    assert.deepEqual(setup(FRAME, {}, { ipControlToken: 'abc' }).controller.pairing, {
      paired: true,
      ipControl: 'paired',
    });
    assert.deepEqual(setup(['onoff'], {}, { token: null }).controller.pairing, {
      paired: false,
      ipControl: 'unsupported',
    });
  });

  it('pairs IP Control and stores its token', async () => {
    const { controller, host, fake } = setup(FRAME);
    fake.rpcReply = () => ({ result: { AccessToken: 'fresh' } });
    await controller.pairIpControl();
    assert.equal(host.store.get('ipControlToken'), 'fresh');
    assert.equal(controller.pairing.ipControl, 'paired');
  });

  it('goes to television before asking for IP Control, as its prompt shows only there', async () => {
    const { controller, world, fake, host } = setup(FRAME, { artMode: true });
    const rpcReply = fake.rpcReply;
    fake.rpcReply = (request) =>
      request['method'] === 'createAccessToken'
        ? { result: { AccessToken: 'fresh' } }
        : rpcReply(request);
    await controller.pairIpControl();
    assert.deepEqual(fake.keys, ['Click KEY_POWER']);
    assert.equal(world.artMode, false);
    assert.equal(host.store.get('ipControlToken'), 'fresh');
  });

  it('pairs a TV that is not a Homey device yet, collecting the permissions for its store', async () => {
    const fake = new FakeTransports();
    fake.httpReply = () => ({ body: '{"device":{"PowerState":"on"}}' });
    fake.rpcReply = () => ({ result: { AccessToken: 'fresh' } });
    const store: Record<string, unknown> = { address: '10.0.0.2', secure: true };
    const host = memoryHost(['onoff', 'media_input'], store);
    const tv = new SamsungTv({ address: '10.0.0.2', token: null }, fake);
    const controller = new TvController(tv, host, { ...quietOptions });
    fake.acceptSockets = false;
    const paired = controller.pairAgain();
    (await fake.socket(0)).accept({ token: 42 });
    await paired;
    await controller.pairIpControl();
    assert.deepEqual(store, {
      address: '10.0.0.2',
      secure: true,
      token: '42',
      ipControlToken: 'fresh',
    });
  });
});

describe('the art widget', () => {
  const photos = [
    { content_id: 'MY_F0026', image_date: '2024:07:04 10:18:24' },
    { content_id: 'MY_F0026', image_date: '2024:07:04 10:18:24' },
    { content_id: 'MY_F0099', image_date: MESSAGE_IMAGE_DATE },
  ];

  it("shows the TV's own photos, without message pictures, the artwork on show and the TV's lists and options", async () => {
    const { controller } = setup(FRAME, { artMode: true, current: 'MY_F0026', photos });
    await controller.poll();
    const gallery = await controller.artGallery();
    assert.deepEqual(
      gallery.pieces.map((piece) => piece.id),
      ['MY_F0026'],
    );
    assert.deepEqual(gallery.current, { id: 'MY_F0026', matte: 'flexible_polar' });
    assert.deepEqual(gallery.mattes, {
      types: ['none', 'flexible'],
      colours: ['polar', 'black'],
      swatches: { polar: '#e8e6e7', black: '#222221' },
    });
    assert.deepEqual(gallery.filters, ['None', 'Ink']);
    assert.equal(gallery.mounts['triptych']?.windows.length, 3);
    assert.deepEqual(gallery.options, {
      colourTemperature: 0,
      motionTimer: 'off',
      motionSensitivity: '2',
      brightnessSensor: false,
      slideshow: { minutes: 0, category: 'MY-C0002', shuffle: false },
    });
    assert.equal(gallery.artMode, true);
  });

  it("shows only artworks from the TV's own lists, without bringing up art while the TV shows television", async () => {
    const { controller, fake } = setup(FRAME, {
      photos: [{ content_id: 'MY_F0026', image_date: '' }],
    });
    await controller.poll();
    await controller.showArtwork('MY_F0026');
    const selected = fake.artRequests.find((request) => request['request'] === 'select_image');
    assert.deepEqual([selected?.['content_id'], selected?.['show']], ['MY_F0026', false]);
    await assert.rejects(controller.showArtwork('SAM-S0001'), /art.out_of_date/);
    await assert.rejects(controller.showArtwork({ id: 1 }), /art.out_of_date/);
  });

  it('selects the artwork on show again after changing its look, as the TV only redraws then', async () => {
    const { controller, fake } = setup(FRAME, {
      artMode: true,
      current: 'MY_F0026',
      photos: [{ content_id: 'MY_F0026', image_date: '' }],
    });
    await controller.poll();
    await controller.setArtworkLook('MY_F0026', { matte: 'flexible_black' });
    const order = fake.artRequests
      .map((request) => String(request['request']))
      .filter((name) => name === 'change_matte' || name === 'select_image');
    assert.deepEqual(order, ['change_matte', 'select_image']);
    assert.equal(
      fake.artRequests.find((request) => request['request'] === 'select_image')?.['show'],
      true,
    );
  });

  it("lists the person's photos first, then Samsung's pieces, each with its mount, favourites marked", async () => {
    const photos = [
      {
        content_id: 'SAM-S0397',
        image_date: '',
        category_id: 'MY-C0008',
        matte_id: 'shadowbox_polar',
      },
      { content_id: 'SAM-S0397', image_date: '', category_id: 'MY-C0004' },
      {
        content_id: 'MY_F0026',
        image_date: '2024:07:04 10:18:24',
        category_id: 'MY-C0002',
        matte_id: 'triptych_black',
      },
      { content_id: 'MY_F0099', image_date: MESSAGE_IMAGE_DATE, category_id: 'MY-C0002' },
    ];
    const { controller } = setup(FRAME, { current: 'SAM-S0001', photos });
    assert.deepEqual((await controller.artGallery()).pieces, [
      { id: 'MY_F0026', own: true, matte: 'triptych_black', favourite: false },
      { id: 'SAM-S0397', own: false, matte: 'shadowbox_polar', favourite: true },
    ]);
  });

  it("marks only Samsung's pieces as favourites, as the TV refuses favourites on the person's own photos", async () => {
    const photos = [
      { content_id: 'MY_F0026', image_date: '' },
      { content_id: 'SAM-S0397', image_date: '', category_id: 'MY-C0008' },
    ];
    const { controller, fake } = setup(FRAME, { current: 'MY_F0026', photos });
    await controller.setArtFavourite('SAM-S0397', true);
    assert.equal(
      fake.artRequests.find((request) => request['request'] === 'change_favorite')?.['status'],
      'on',
    );
    await assert.rejects(controller.setArtFavourite('MY_F0026', true), /art.out_of_date/);
  });

  it('says why the art cannot be shown: the TV is off, or its art is not answering', async () => {
    const off = setup(FRAME, { power: 'standby' });
    off.fake.artReply = () => ({ event: 'error', error_code: '-1' });
    await assert.rejects(off.controller.artGallery(), /art.tv_off/);
    const silent = setup(FRAME);
    silent.fake.artReply = () => ({ event: 'error', error_code: '-1' });
    await assert.rejects(silent.controller.artGallery(), /art.art_silent/);
  });

  it('offers only the passepartouts the TV lets Homey change back, as a 2022 Frame keeps triptych, mix, squares and panoramic', async () => {
    const { controller } = setup(FRAME, { current: 'MY_F0026' });
    assert.deepEqual((await controller.artGallery()).mattes.types, ['none', 'flexible']);
  });

  it('changes the colour of a layout passepartout, which the TV allows, but not the layout itself', async () => {
    const { controller, fake } = setup(FRAME, { current: 'MY_F0026' });
    const artReply = fake.artReply;
    fake.artReply = (request) =>
      request['request'] === 'get_current_artwork'
        ? { content_id: 'MY_F0026', category_id: 'MY-C0002', matte_id: 'triptych_polar' }
        : artReply(request);
    await controller.artGallery();
    await controller.setArtworkLook('MY_F0026', { matte: 'triptych_black' });
    assert.ok(
      fake.artRequests.some(
        (request) =>
          request['request'] === 'change_matte' && request['matte_id'] === 'triptych_black',
      ),
    );
    await assert.rejects(
      controller.setArtworkLook('MY_F0026', { matte: 'squares_black' }),
      /art.out_of_date/,
    );
  });

  it("sets a matte and a filter only from the TV's own lists", async () => {
    const { controller, fake } = setup(FRAME, { current: 'MY_F0026' });
    await controller.setArtworkLook('MY_F0026', { matte: 'flexible_black', filter: 'Ink' });
    assert.ok(
      fake.artRequests.some(
        (request) =>
          request['request'] === 'change_matte' && request['matte_id'] === 'flexible_black',
      ),
    );
    assert.ok(
      fake.artRequests.some(
        (request) => request['request'] === 'set_photo_filter' && request['filter_id'] === 'Ink',
      ),
    );
    await controller.setArtworkLook('MY_F0026', { matte: 'none' });
    for (const look of [
      { matte: 'flexible_gold' },
      { matte: 'frame_polar' },
      { matte: 'triptych_polar' },
      { filter: 'Sepia' },
      { matte: 42 },
    ]) {
      await assert.rejects(
        controller.setArtworkLook('MY_F0026', look),
        /art.out_of_date/,
        JSON.stringify(look),
      );
    }
  });

  it('sets each option only within what the TV takes', async () => {
    const { controller, fake } = setup(FRAME);
    await controller.setArtOption('colour_temperature', -3);
    await controller.setArtOption('motion_timer', '15');
    await controller.setArtOption('motion_sensitivity', '3');
    await controller.setArtOption('brightness_sensor', true);
    await controller.setArtOption('slideshow', {
      minutes: 60,
      category: 'MY-C0004',
      shuffle: true,
    });
    const sent = fake.artRequests.map((request) =>
      `${String(request['request'])} ${(request['value'] as string | number | undefined) ?? ''} ${(request['type'] as string | undefined) ?? ''}`.trim(),
    );
    assert.deepEqual(
      sent.filter((line) => line.startsWith('set_')),
      [
        'set_color_temperature -3',
        'set_motion_timer 15',
        'set_motion_sensitivity 3',
        'set_brightness_sensor_setting on',
        'set_slideshow_status 60 shuffleslideshow',
      ],
    );
    for (const [key, value] of [
      ['colour_temperature', 6],
      ['colour_temperature', 1.5],
      ['motion_timer', '7'],
      ['motion_sensitivity', '4'],
      ['brightness_sensor', 'yes'],
      ['slideshow', { minutes: 7, category: 'MY-C0002', shuffle: false }],
      ['slideshow', { minutes: 60, category: 'SAM-C1', shuffle: false }],
      ['volume', 3],
    ] as const) {
      await assert.rejects(
        controller.setArtOption(key, value),
        /art.out_of_date/,
        `${key} ${JSON.stringify(value)}`,
      );
    }
  });

  it('adds a photo to My Photos and shows it while the TV shows art', async () => {
    const { controller, fake } = setup(FRAME, { artMode: true });
    const artReply = fake.artReply;
    fake.artReply = (request) =>
      request['request'] === 'send_image'
        ? { conn_info: '{"ip":"10.0.0.2","port":"1","key":"k","secured":false}' }
        : artReply(request);
    await controller.poll();
    const added = controller.addPhoto(Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    await until(() => fake.sentFiles.length > 0);
    fake.sockets
      .find((socket) => socket.url.includes('art-app'))
      ?.receiveArt({ event: 'image_added', content_id: 'MY_F0100' });
    assert.equal(await added, 'MY_F0100');
    const selected = fake.artRequests.find((request) => request['request'] === 'select_image');
    assert.deepEqual([selected?.['content_id'], selected?.['show']], ['MY_F0100', true]);
    assert.notEqual(
      fake.artRequests.find((request) => request['request'] === 'send_image')?.['image_date'],
      MESSAGE_IMAGE_DATE,
    );
  });
});

describe('deleting from the art widget', () => {
  const photos = [
    { content_id: 'MY_F0026', image_date: '' },
    { content_id: 'MY_F0030', image_date: '' },
  ];

  it("deletes one of the TV's own photos, putting up another first when it is the one on show", async () => {
    const { controller, world } = setup(FRAME, {
      artMode: true,
      current: 'MY_F0030',
      photos: [...photos],
    });
    await controller.poll();
    await controller.artGallery();
    await controller.deletePhoto('MY_F0030');
    assert.equal(world.current, 'MY_F0026');
    assert.deepEqual(
      world.photos.map((photo) => photo.content_id),
      ['MY_F0026'],
    );
  });

  it("deletes only the TV's own photos", async () => {
    const { controller, world } = setup(FRAME, {
      artMode: true,
      current: 'SAM-S0397',
      photos: [...photos],
    });
    await controller.poll();
    await assert.rejects(controller.deletePhoto('SAM-S0397'), /art.out_of_date/);
    await assert.rejects(controller.deletePhoto('MY_F9999'), /art.out_of_date/);
    assert.equal(world.photos.length, 2);
  });

  it("never deletes Samsung's own art, bought or given, even when it sits in My Photos", async () => {
    const { controller, world } = setup(FRAME, {
      photos: [...photos, { content_id: 'SAM-F0103', image_date: '' }],
    });
    await controller.poll();
    await controller.artGallery();
    await assert.rejects(controller.deletePhoto('SAM-F0103'), /art.out_of_date/);
    assert.equal(world.photos.length, 3);
  });
});
