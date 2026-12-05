import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import api from '../widgets/remote/api.mts';

function setup(values: Record<string, unknown>) {
  const pressed: [string, unknown][] = [];
  const settles: Record<string, unknown>[] = [];
  const device = {
    getId: () => 'tv-1',
    getName: () => 'The Frame',
    hasCapability: (capability: string) => capability in values,
    getCapabilities: () => Object.keys(values),
    getCapabilityValue: (capability: string) => values[capability] ?? null,
    getCapabilityOptions: () => ({ values: [{ id: 'HDMI1', title: { en: 'HDMI 1' } }] }),
    getStoreValue: () => [{ id: '111299001912', name: 'YouTube', type: 2 }],
    controller: { state: 'tv', app: { id: '111299001912', name: 'YouTube', type: 2 } },
    triggerCapabilityListener: async (capability: string, value: unknown) => {
      if (capability === 'channel_down') throw new Error('The TV refused SendKey.');
      pressed.push([capability, value]);
    },
  };
  const homey = {
    drivers: { getDriver: () => ({ getDevices: () => [device] }) },
    manifest: {
      capabilities: { remote_app_youtube: { icon: '/assets/capabilities/apps/youtube.svg' } },
    },
    i18n: { getLanguage: () => 'da' },
    api: {
      realtime: (_event: string, data: Record<string, unknown>) => {
        settles.push(data);
        return Promise.resolve();
      },
    },
    __: (key: string) => key,
  };
  return { homey: homey as never, pressed, settles };
}

// the settle event is sent after the press resolves, on a later microtask
const flush = () => new Promise((resolve) => setImmediate(resolve));

const FRAME = {
  screen: 'on',
  remote_up: null,
  remote_select: null,
  volume_up: null,
  volume_mute: false,
  volume_set: 0.14,
  media_input: 'HDMI1',
  remote_app_youtube: true,
  onoff: true,
  art_brightness: 5,
};

describe('the remote widget', () => {
  it('reports the TV as its buttons show it: power, art, input, volume, and the app on screen with its icon', async () => {
    const { homey } = setup(FRAME);
    const state = await api.getState({ homey, query: { device: 'tv-1' } });
    assert.equal(state.screen, 'on');
    assert.deepEqual(state.steps, ['off', 'art', 'on']);
    assert.equal(state.input, 'HDMI 1');
    assert.equal(state.onScreen, 'YouTube');
    assert.equal(state.volume, 14);
    assert.equal(state.muted, false);
    assert.deepEqual(state.buttons, ['remote_up', 'remote_select', 'volume_up', 'volume_mute']);
    assert.equal(state.apps.length, 1);
    assert.equal(state.apps[0]?.name, 'YouTube');
    assert.equal(state.apps[0].lit, true);
    assert.match(state.apps[0].icon, /^<svg/);
  });

  it('presses the TV’s own buttons, with the value asked for', async () => {
    const { homey, pressed } = setup(FRAME);
    await api.press({ homey, body: { device: 'tv-1', capability: 'remote_up' } });
    await api.press({
      homey,
      body: { device: 'tv-1', capability: 'remote_app_youtube', value: false },
    });
    await api.press({ homey, body: { device: 'tv-1', capability: 'volume_mute', value: true } });
    await api.press({ homey, body: { device: 'tv-1', capability: 'screen', value: 'art' } });
    assert.deepEqual(pressed, [
      ['remote_up', true],
      ['remote_app_youtube', false],
      ['volume_mute', true],
      ['screen', 'art'],
    ]);
  });

  it('climbs a TV without art from off to on with its Power button, and refuses art there', async () => {
    const { homey, pressed } = setup({ remote_power: false, remote_up: null, onoff: false });
    const state = await api.getState({ homey, query: { device: 'tv-1' } });
    assert.deepEqual([state.screen, state.steps], ['off', ['off', 'on']]);
    await api.press({ homey, body: { device: 'tv-1', capability: 'screen', value: 'on' } });
    await assert.rejects(
      api.press({ homey, body: { device: 'tv-1', capability: 'screen', value: 'art' } }),
    );
    assert.deepEqual(pressed, [['remote_power', true]]);
  });

  it('refuses a capability that is not a button, one the TV lacks, and a TV it does not know', async () => {
    const { homey, pressed } = setup(FRAME);
    for (const body of [
      { device: 'tv-1', capability: 'art_brightness', value: 0 },
      { device: 'tv-1', capability: 'onoff', value: false },
      { device: 'tv-1', capability: 'channel_up' },
      { device: 'tv-1', capability: 'screen', value: 'standby' },
      { device: 'tv-2', capability: 'remote_up' },
    ])
      await assert.rejects(api.press({ homey, body }), JSON.stringify(body));
    assert.deepEqual(pressed, []);
  });

  it('acks a press at once and reports a refusal by its id, so a slow transition is never mistaken for a failure', async () => {
    const { homey, settles } = setup({ ...FRAME, channel_down: null });
    await api.press({ homey, body: { device: 'tv-1', capability: 'channel_down', id: 7 } });
    await flush();
    assert.deepEqual(settles.at(-1), {
      device: 'tv-1',
      settled: 'channel_down',
      id: 7,
      error: 'error.no_answer',
    });
  });

  it('reports a press that reached the TV with no error, under its id', async () => {
    const { homey, settles } = setup(FRAME);
    await api.press({ homey, body: { device: 'tv-1', capability: 'remote_up', id: 3 } });
    await flush();
    assert.deepEqual(settles.at(-1), { device: 'tv-1', settled: 'remote_up', id: 3 });
  });

  it("refuses a button it doesn't offer, before anything is sent", async () => {
    const { homey } = setup({ ...FRAME, channel_down: null });
    await assert.rejects(
      api.press({ homey, body: { device: 'tv-1', capability: 'onoff', value: true } }),
      { message: 'error.no_answer' },
    );
  });
});
