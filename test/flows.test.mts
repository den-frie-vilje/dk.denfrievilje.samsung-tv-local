import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';

import { actions, autocompletes, conditions } from '../lib/flows.mts';
import type { FlowContext } from '../lib/flows.mts';
import { decodeTransfer } from '../lib/protocol.mts';
import { SamsungTv } from '../lib/SamsungTv.mts';
import { pairingDevice, TvController } from '../lib/TvController.mts';
import type { TvHost } from '../lib/TvController.mts';
import { FakeTransports, until } from './fakes.mts';

type Json = Record<string, unknown>;

interface FlowCard {
  id: string;
  $filter?: string;
  droptoken?: string[];
  args?: { name: string; type: string }[];
}

const manifest = JSON.parse(
  await readFile(new URL('../drivers/tv/driver.flow.compose.json', import.meta.url), 'utf8'),
) as { actions: FlowCard[]; conditions: FlowCard[]; triggers: FlowCard[] };

const host: TvHost = {
  hasCapability: () => true,
  getCapabilityValue: () => null,
  setCapabilityValue: async () => undefined,
  getStoreValue: () => null,
  setStoreValue: async () => undefined,
  getSetting: () => null,
  getAvailable: () => true,
  setAvailable: async () => undefined,
  setUnavailable: async () => undefined,
  error: () => undefined,
};

function setup() {
  const fake = new FakeTransports();
  fake.artReply = () => ({});
  fake.httpReply = () => ({ body: '{"device":{"PowerState":"on"}}' });
  const tv = new SamsungTv({ address: '10.0.0.2', token: '111' }, fake);
  const controller = new TvController(tv, host, {
    sleep: (milliseconds) => fake.sleep(milliseconds),
    now: () => fake.now(),
    onArtworkChanged: () => undefined,
    translate: (key) => key,
    drawMessage: async (text) => Buffer.from(text),
    publish: async () => 'http://10.0.0.4:40000/media/m.png',
    later: () => undefined,
  });
  const context: FlowContext = { tv, controller, random: () => 0 };
  const requests = () => fake.artRequests.map((request) => request['request']);
  const request = (name: string) => fake.artRequests.find((sent) => sent['request'] === name) ?? {};
  return { fake, tv, controller, context, requests, request };
}

const run = (id: string, context: FlowContext, args: Json = {}) => {
  const action = actions[id];
  assert.ok(action, `no action ${id}`);
  return action(context, args);
};

describe('the Flow manifest and its handlers', () => {
  it('has a handler for every action card, and a card for every handler', () => {
    assert.deepEqual(manifest.actions.map((card) => card.id).sort(), Object.keys(actions).sort());
  });

  it('has a handler for every condition card, and a card for every handler', () => {
    assert.deepEqual(
      manifest.conditions.map((card) => card.id).sort(),
      Object.keys(conditions).sort(),
    );
  });

  it('has a listener for every autocomplete argument', () => {
    const cards = [...manifest.actions, ...manifest.conditions];
    const wanted = cards.flatMap((card) =>
      (card.args ?? [])
        .filter((argument) => argument.type === 'autocomplete')
        .map((argument) => argument.name),
    );
    assert.ok(wanted.length > 0);
    for (const name of wanted)
      assert.ok(autocompletes[name], `no autocomplete listener for ${name}`);
  });

  it('hides every art card on TVs without art mode', () => {
    const cards = [...manifest.actions, ...manifest.conditions, ...manifest.triggers];
    const art = cards.filter((card) =>
      /art|matte|slideshow|photo_filter|favourite|motion|brightness_sensor/.test(card.id),
    );
    assert.ok(art.length >= 15);
    for (const card of art) assert.equal(card.$filter, 'capabilities=art_mode', card.id);
  });

  it('offers the photo filters under the ids a 2022 Frame reports', () => {
    const filter = manifest.actions.find((card) => card.id === 'set_photo_filter')?.args?.[0] as
      { values?: { id: string }[] } | undefined;
    assert.deepEqual(
      filter?.values?.map((value) => value.id),
      ['None', 'Aqua', 'ArtDeco', 'Ink', 'Wash', 'Pastel', 'Feuve'],
    );
  });

  it('matches the generated app.json, which Homey reads, card for card', async () => {
    const generated = JSON.parse(
      await readFile(new URL('../app.json', import.meta.url), 'utf8'),
    ) as { flow: typeof manifest };
    for (const type of ['triggers', 'conditions', 'actions'] as const) {
      const composed = manifest[type].map((card) => ({ id: card.id, args: card.args ?? [] }));
      const built = generated.flow[type].map((card) => ({
        id: card.id,
        args: (card.args ?? []).filter((argument) => argument.type !== 'device'),
      }));
      assert.deepEqual(
        built,
        composed,
        `app.json is out of date for ${type}: run npx homey app validate`,
      );
    }
  });

  it('shows the cards that every Tizen TV supports on every TV', () => {
    for (const id of [
      'send_key',
      'send_keys',
      'send_text',
      'launch_app',
      'close_app',
      'open_url',
      'app_is_running',
      'power_state_is',
    ]) {
      const card = [...manifest.actions, ...manifest.conditions].find(
        (candidate) => candidate.id === id,
      );
      assert.ok(card, id);
      assert.equal(card.$filter, undefined, id);
    }
  });
});

describe('remote and app cards', () => {
  it('sends one key', async () => {
    const { context, fake } = setup();
    await run('send_key', context, { key: 'KEY_HOME' });
    assert.deepEqual(fake.keys, ['Click KEY_HOME']);
  });

  it('sends a written key sequence', async () => {
    const { context, fake } = setup();
    await run('send_keys', context, { keys: 'home, down*2' });
    assert.deepEqual(fake.keys, ['Click KEY_HOME', 'Click KEY_DOWN', 'Click KEY_DOWN']);
  });

  it('opens the app chosen from autocomplete, as the app buttons do', async () => {
    const { context, fake } = setup();
    let opened = false;
    fake.httpReply = (url, request) => {
      if (!url.includes('/applications/')) return { body: '{"device":{"PowerState":"on"}}' };
      if (request.method === 'POST') opened = true;
      return { body: JSON.stringify({ visible: opened }) };
    };
    await run('launch_app', context, { app: { id: '111299001912', name: 'YouTube', type: 2 } });
    assert.ok(
      fake.httpRequests.some(
        ({ url, request }) =>
          request.method === 'POST' && url.endsWith('/api/v2/applications/111299001912'),
      ),
    );
  });

  it('opens a web page in the TV browser', async () => {
    const { context, fake } = setup();
    await run('open_url', context, { url: 'https://example.com' });
    const params = (await fake.channel('samsung.remote.control')).sent[0]?.['params'] as Json;
    assert.equal((params['data'] as Json)['metaTag'], 'https://example.com');
  });

  it('offers the installed apps that match what was typed', async () => {
    const { context, fake } = setup();
    fake.acceptSockets = false;
    const offered = autocompletes['app']?.(context, 'you');
    // the quick-settings service lists no tiles here, so the app list is asked for on the remote channel
    (await fake.channel('com.samsung.tv.mobilebff')).accept();
    const socket = await fake.channel('samsung.remote.control');
    socket.accept();
    await until(() => socket.sent.length !== 0);
    socket.receive({
      event: 'ed.installedApp.get',
      data: {
        data: [
          { appId: '1', app_type: 2, name: 'YouTube' },
          { appId: '2', app_type: 2, name: 'Netflix' },
        ],
      },
    });
    assert.deepEqual(await offered, [{ name: 'YouTube', id: '1', type: 2 }]);
  });

  it('asks the TV again after it listed no apps, instead of keeping the empty list', async () => {
    const { context, fake } = setup();
    const offer = async (apps: Json[]) => {
      const sent =
        fake.sockets.find((one) => one.channel === 'samsung.remote.control')?.sent.length ?? 0;
      const offered = autocompletes['app']?.(context, '');
      const socket = await fake.channel('samsung.remote.control');
      await until(() => socket.sent.length !== sent);
      socket.receive({ event: 'ed.installedApp.get', data: { data: apps } });
      return offered;
    };
    assert.deepEqual(await offer([]), []);
    assert.deepEqual(await offer([{ appId: '1', app_type: 2, name: 'YouTube' }]), [
      { name: 'YouTube', id: '1', type: 2 },
    ]);
  });

  it('tells whether an app is running', async () => {
    const { context, fake } = setup();
    fake.httpReply = () => ({ body: '{"running":true}' });
    assert.equal(await conditions['app_is_running']?.(context, { app: { id: '1' } }), true);
  });

  it('tells what the screen shows', async () => {
    const { context, controller } = setup();
    controller.state = 'art';
    assert.equal(await conditions['power_state_is']?.(context, { state: 'art' }), true);
    assert.equal(await conditions['power_state_is']?.(context, { state: 'tv' }), false);
  });
});

describe('media cards', () => {
  it('plays a media address on the TV, with the type its server reports', async () => {
    const { context, fake } = setup();
    fake.httpReply = (url, request) => {
      if (url.endsWith(':8001/api/v2/')) return { body: '{"device":{"PowerState":"on"}}' };
      return request.method === 'HEAD'
        ? { body: '', headers: { 'content-type': 'application/vnd.apple.mpegurl' } }
        : { body: '<CurrentTransportState>STOPPED</CurrentTransportState>' };
    };
    await run('play_url', context, { url: 'http://10.0.0.5:1984/api/stream.m3u8?src=printer' });
    const set = fake.httpRequests.find((call) =>
      call.request.headers?.['SOAPAction']?.includes('SetAVTransportURI'),
    );
    assert.match(set?.request.body ?? '', /http-get:\*:application\/vnd\.apple\.mpegurl:\*/);
    assert.match(
      set?.request.body ?? '',
      /<CurrentURI>http:\/\/10\.0\.0\.5:1984\/api\/stream\.m3u8\?src=printer<\/CurrentURI>/,
    );
  });

  it('refuses an address the TV cannot fetch, before bothering the TV', async () => {
    const { context, fake } = setup();
    await assert.rejects(
      run('play_url', context, { url: 'rtsps://bblp:code@10.0.0.9:322/streaming/live/1' }),
      /error.url_not_playable/,
    );
    assert.equal(fake.httpRequests.length, 0);
  });

  it('stops playback', async () => {
    const { context, fake } = setup();
    await run('stop_playback', context, {});
    assert.match(fake.httpRequests[0]?.request.headers?.['SOAPAction'] ?? '', /#Stop/);
  });
});

describe('message card', () => {
  it('shows the message for the seconds asked, within sensible bounds', async () => {
    const { context, controller } = setup();
    const shown: [string, number, boolean][] = [];
    controller.showMessage = async (text: string, seconds: number, wake: boolean) => {
      shown.push([text, seconds, wake]);
      return true;
    };
    await run('show_message', context, { text: 'Godnat', seconds: 10 });
    await run('show_message', context, { text: 'Kort', seconds: 0, wake: false });
    await run('show_message', context, { text: 'Lang', seconds: 99999, wake: true });
    assert.deepEqual(shown, [
      ['Godnat', 10, false],
      ['Kort', 3, false],
      ['Lang', 600, true],
    ]);
  });
});

describe('taking a message down', () => {
  it('takes the message on show down before its time', async () => {
    const { context, controller } = setup();
    let dismissed = 0;
    controller.dismissMessage = async () => {
      dismissed += 1;
      return true;
    };
    await run('hide_message', context);
    assert.equal(dismissed, 1);
  });
});

describe('art cards', () => {
  it('selects the artwork chosen from autocomplete', async () => {
    const { context, request } = setup();
    await run('select_artwork', context, { artwork: { id: 'MY-F0003' } });
    assert.equal(request('select_image')['content_id'], 'MY-F0003');
  });

  it('offers my photos and favourites as artworks, described by size and date', async () => {
    const { context, fake } = setup();
    fake.artReply = (sent) => ({
      content_list:
        sent['category'] === 'MY-C0002'
          ? '[{"content_id":"MY-F0001","category_id":"MY-C0002","width":3840,"height":2160,"image_date":"2026:12:03 10:00:00"}]'
          : '[{"content_id":"SAM-S0397","category_id":"MY-C0004"}]',
    });
    assert.deepEqual(await autocompletes['artwork']?.(context, ''), [
      { name: 'MY-F0001', description: '3840 × 2160, 2026:12:03 10:00:00', id: 'MY-F0001' },
      { name: 'SAM-S0397', description: '', id: 'SAM-S0397' },
    ]);
  });

  it('shows the next artwork in a category, and wraps around at the end', async () => {
    const { context, fake, request } = setup();
    fake.artReply = (sent) =>
      sent['request'] === 'get_content_list'
        ? {
            content_list:
              '[{"content_id":"A","category_id":"MY-C0002"},{"content_id":"B","category_id":"MY-C0002"}]',
          }
        : { content_id: 'B' };
    await run('show_next_artwork', context, { direction: 'next', category: 'MY-C0002' });
    assert.equal(request('select_image')['content_id'], 'A');
    assert.equal(request('get_content_list')['category'], 'MY-C0002');
  });

  it('shows the previous artwork', async () => {
    const { context, fake, request } = setup();
    fake.artReply = (sent) =>
      sent['request'] === 'get_content_list'
        ? {
            content_list:
              '[{"content_id":"A","category_id":"MY-C0002"},{"content_id":"B","category_id":"MY-C0002"},{"content_id":"C","category_id":"MY-C0002"}]',
          }
        : { content_id: 'C' };
    await run('show_next_artwork', context, { direction: 'previous', category: 'MY-C0002' });
    assert.equal(request('select_image')['content_id'], 'B');
  });

  it('shows a random artwork other than the one on show', async () => {
    const { context, fake, request } = setup();
    fake.artReply = (sent) =>
      sent['request'] === 'get_content_list'
        ? {
            content_list:
              '[{"content_id":"A","category_id":"MY-C0002"},{"content_id":"B","category_id":"MY-C0002"}]',
          }
        : { content_id: 'A' };
    await run('show_next_artwork', context, { direction: 'random', category: 'MY-C0002' });
    assert.equal(request('select_image')['content_id'], 'B');
  });

  it('fails clearly when the category is empty', async () => {
    const { context, fake } = setup();
    fake.artReply = (sent) =>
      sent['request'] === 'get_content_list' ? { content_list: '' } : { content_id: 'A' };
    await assert.rejects(
      run('show_next_artwork', context, { direction: 'next', category: 'MY-C0002' }),
      /error.no_artworks/,
    );
  });

  it('uploads the image of a Flow tag with a matte, and shows it', async () => {
    const { context, fake, request } = setup();
    fake.artReply = (sent) =>
      sent['request'] === 'send_image'
        ? { conn_info: '{"ip":"10.0.0.2","port":"1","key":"k","secured":false}' }
        : {};
    const image = {
      getStream: async () =>
        Object.assign(Readable.from([Buffer.from('png '), Buffer.from('bytes')]), {
          contentType: 'image/png',
        }),
    };
    const uploaded = run('upload_artwork', context, {
      droptoken: image,
      matte_type: 'shadowbox',
      matte_colour: 'polar',
      show: true,
    });
    await until(() => fake.sentFiles.length !== 0);
    fake.sockets[0]?.receiveArt({ event: 'image_added', content_id: 'MY-F0042' });
    await uploaded;
    assert.equal(request('send_image')['file_type'], 'png');
    assert.equal(request('send_image')['matte_id'], 'shadowbox_polar');
    assert.equal(
      decodeTransfer(fake.sentFiles[0]?.frame ?? Buffer.alloc(0))[0]?.data.toString(),
      'png bytes',
    );
    assert.equal(request('select_image')['content_id'], 'MY-F0042');
  });

  it('uploads without a matte when the matte type is none', async () => {
    const { context, fake, request, requests } = setup();
    fake.artReply = (sent) =>
      sent['request'] === 'send_image'
        ? { conn_info: '{"ip":"10.0.0.2","port":"1","key":"k","secured":false}' }
        : {};
    const image = {
      getStream: async () =>
        Object.assign(Readable.from([Buffer.from('x')]), { contentType: 'image/jpeg' }),
    };
    const uploaded = run('upload_artwork', context, {
      droptoken: image,
      matte_type: 'none',
      matte_colour: 'polar',
      show: false,
    });
    await until(() => fake.sentFiles.length !== 0);
    fake.sockets[0]?.receiveArt({ event: 'image_added', content_id: 'MY-F0042' });
    await uploaded;
    assert.equal(request('send_image')['matte_id'], 'none');
    assert.equal(request('send_image')['file_type'], 'jpg');
    assert.ok(!requests().includes('select_image'));
  });

  it('refuses to upload when the Flow has no image in the tag', async () => {
    const { context } = setup();
    await assert.rejects(run('upload_artwork', context, { droptoken: null }), /error.no_image/);
  });

  it('changes the artwork the TV shows now, not the one Homey last saw', async () => {
    const { context, controller, fake, request } = setup();
    controller.artwork = { content_id: 'OLD' };
    fake.artReply = (sent) =>
      sent['request'] === 'get_current_artwork' ? { content_id: 'NEW' } : {};
    await run('set_matte', context, { matte_type: 'modern', matte_colour: 'navy' });
    assert.equal(request('change_matte')['content_id'], 'NEW');
  });

  it('asks for the artwork lists side by side, and only once while someone types', async () => {
    const { context, fake } = setup();
    fake.artReply = () => ({ content_list: '[{"content_id":"MY-F0001"}]' });
    await autocompletes['artwork']?.(context, '');
    await autocompletes['artwork']?.(context, 'MY');
    assert.equal(
      fake.artRequests.filter((sent) => sent['request'] === 'get_content_list').length,
      2,
    );
  });

  it('changes the matte of the artwork on show', async () => {
    const { context, fake, request } = setup();
    fake.artReply = (sent) =>
      sent['request'] === 'get_current_artwork' ? { content_id: 'MY-F0001' } : {};
    await run('set_matte', context, { matte_type: 'modern', matte_colour: 'navy' });
    assert.deepEqual(
      {
        content_id: request('change_matte')['content_id'],
        matte_id: request('change_matte')['matte_id'],
      },
      { content_id: 'MY-F0001', matte_id: 'modern_navy' },
    );
  });

  it('sets a photo filter and the favourite mark on the artwork on show', async () => {
    const { context, fake, request } = setup();
    fake.artReply = (sent) =>
      sent['request'] === 'get_current_artwork' ? { content_id: 'MY-F0001' } : {};
    await run('set_photo_filter', context, { filter: 'Ink' });
    await run('set_favourite', context, { favourite: 'on' });
    assert.equal(request('set_photo_filter')['filter_id'], 'Ink');
    assert.equal(request('change_favorite')['status'], 'on');
  });

  it('deletes the photo chosen from autocomplete', async () => {
    const { context, request } = setup();
    await run('delete_artwork', context, { photo: { id: 'MY-F0009' } });
    assert.deepEqual(request('delete_image_list')['content_id_list'], [{ content_id: 'MY-F0009' }]);
  });

  it("never deletes Samsung's art, and offers only the person's own uploads for deleting", async () => {
    const { context, fake } = setup();
    fake.artReply = () => ({
      content_list: JSON.stringify([
        { content_id: 'MY_F0026', category_id: 'MY-C0002' },
        { content_id: 'SAM-S0397', category_id: 'MY-C0004' },
      ]),
    });
    await assert.rejects(
      run('delete_artwork', context, { photo: { id: 'SAM-S0397' } }),
      /art.samsung_kept/,
    );
    assert.ok(!fake.artRequests.some((request) => request['request'] === 'delete_image_list'));
    assert.deepEqual(
      (await autocompletes['photo']?.(context, ''))?.map((item) => item.id),
      ['MY_F0026'],
    );
  });

  it('offers no layout passepartout on the matte cards, as the TV keeps one on a photo for good', () => {
    for (const id of ['set_matte', 'upload_artwork']) {
      const card = manifest.actions.find((one) => one.id === id) as unknown as {
        args: { name: string; values?: { id: string }[] }[];
      };
      const types =
        card.args.find((arg) => arg.name === 'matte_type')?.values?.map((value) => value.id) ?? [];
      assert.deepEqual(
        types,
        ['none', 'modernthin', 'modern', 'modernwide', 'flexible', 'shadowbox'],
        id,
      );
    }
  });

  it('sets each art setting under its own request name', async () => {
    const { context, request } = setup();
    await run('set_art_brightness', context, { brightness: 3 });
    await run('set_art_colour_temperature', context, { colour_temperature: -2 });
    await run('set_motion_timer', context, { minutes: '15' });
    await run('set_motion_sensitivity', context, { sensitivity: '2' });
    await run('set_brightness_sensor', context, { enabled: 'on' });
    assert.equal(request('set_brightness')['value'], '3');
    assert.equal(request('set_color_temperature')['value'], '-2');
    assert.equal(request('set_motion_timer')['value'], '15');
    assert.equal(request('set_motion_sensitivity')['value'], '2');
    assert.equal(request('set_brightness_sensor_setting')['value'], 'on');
  });

  it('sets the slideshow', async () => {
    const { context, request } = setup();
    await run('set_slideshow', context, { minutes: 60, category: 'MY-C0004', shuffle: true });
    assert.deepEqual(
      {
        value: request('set_slideshow_status')['value'],
        category_id: request('set_slideshow_status')['category_id'],
        type: request('set_slideshow_status')['type'],
      },
      { value: '60', category_id: 'MY-C0004', type: 'shuffleslideshow' },
    );
  });

  it('switches art mode, and turns on into a screen mode', async () => {
    const { context, fake } = setup();
    let artMode = false;
    fake.artReply = (sent) => {
      if (sent['request'] === 'set_artmode_status') artMode = sent['value'] === 'on';
      return { value: artMode ? 'on' : 'off' };
    };
    // the TV leaves art for television on a short press of the power key
    fake.onKey = (command, key) => {
      if (command === 'Click' && key === 'KEY_POWER') artMode = !artMode;
    };
    await run('set_art_mode', context, { mode: 'on' });
    assert.equal(artMode, true);
    await run('turn_on_in_mode', context, { mode: 'tv' });
    assert.equal(artMode, false);
    assert.deepEqual(fake.keys, ['Click KEY_POWER']);
  });

  it('tells whether art mode is on', async () => {
    const { context, controller } = setup();
    controller.state = 'art';
    assert.equal(await conditions['art_mode_is_on']?.(context, {}), true);
  });
});

describe('pairingDevice', () => {
  const frame = {
    info: { name: 'Soveværelse TV', modelName: 'QE43LS03BAUXXC', wifiMac: '80:8a:bd:c8:83:3d' },
    tokenAuthentication: true,
    artMode: true,
    upnpVolume: true,
    ipControl: true,
  };

  it('describes a Frame with its capabilities, address and MAC address', () => {
    const device = pairingDevice('uuid:1', '10.0.0.2', frame, null);
    assert.equal(device.name, 'Soveværelse TV');
    assert.deepEqual(device.data, { id: 'uuid:1' });
    assert.deepEqual(device.store, { address: '10.0.0.2', secure: true, mac: '80:8a:bd:c8:83:3d' });
    assert.ok(device.capabilities.includes('art_mode'));
  });

  it('prefers the MAC address Homey resolved over the one the TV reports', () => {
    assert.equal(
      pairingDevice('uuid:1', '10.0.0.2', frame, 'aa:bb:cc:dd:ee:ff').store.mac,
      'aa:bb:cc:dd:ee:ff',
    );
  });

  it('gives a Frame the Screen picker, and other TVs the Power button', () => {
    assert.ok(pairingDevice('uuid:1', '10.0.0.2', frame, null).capabilities.includes('screen'));
    assert.ok(
      !pairingDevice('uuid:1', '10.0.0.2', frame, null).capabilities.includes('remote_art'),
    );
    assert.ok(
      pairingDevice('uuid:1', '10.0.0.2', { ...frame, artMode: false }, null).capabilities.includes(
        'remote_power',
      ),
    );
  });

  it('marks a TV without token authentication as a plain websocket TV', () => {
    assert.equal(
      pairingDevice('uuid:1', '10.0.0.2', { ...frame, tokenAuthentication: false }, null).store
        .secure,
      false,
    );
  });

  it('falls back to the model name, then to a generic name', () => {
    assert.equal(
      pairingDevice('uuid:1', '10.0.0.2', { ...frame, info: { modelName: 'UE55' } }, null).name,
      'UE55',
    );
    assert.equal(
      pairingDevice('uuid:1', '10.0.0.2', { ...frame, info: {} }, null).name,
      'Samsung TV',
    );
  });
});
