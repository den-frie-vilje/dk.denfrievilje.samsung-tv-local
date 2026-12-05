import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import api from '../widgets/message/api.mts';

function setup(shown = true) {
  const sent: [string, number, boolean][] = [];
  const events: Record<string, unknown>[] = [];
  const device = {
    getId: () => 'tv-1',
    controller: {
      showMessage: async (text: string, seconds: number, wake: boolean) => {
        sent.push([text, seconds, wake]);
        return shown;
      },
      dismissMessage: async () => {
        sent.push(['down', 0, false]);
        return true;
      },
    },
  };
  const homey = {
    drivers: { getDriver: () => ({ getDevices: () => [device] }) },
    api: {
      realtime: (_event: string, data: Record<string, unknown>) => {
        events.push(data);
        return Promise.resolve();
      },
    },
    __: (key: string) => key,
  };
  return { homey: homey as never, sent, events };
}

// the message is drawn and shown after the request is answered, on a later microtask
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('the message widget', () => {
  it('acks at once and puts the message on the TV, telling the widget it is up by event', async () => {
    const { homey, sent, events } = setup();
    await api.showMessage({ homey, body: { device: 'tv-1', text: '  Godnat  ', seconds: 60 } });
    await api.showMessage({
      homey,
      body: { device: 'tv-1', text: 'Vågn op', seconds: 60, wake: true },
    });
    await flush();
    assert.deepEqual(sent, [
      ['Godnat', 60, false],
      ['Vågn op', 60, true],
    ]);
    assert.deepEqual(events, [
      { device: 'tv-1', up: true },
      { device: 'tv-1', up: true },
    ]);
  });

  it('takes the message down before its time, and says by event that none is up', async () => {
    const { homey, sent, events } = setup();
    await api.dismissMessage({ homey, query: { device: 'tv-1' } });
    await flush();
    assert.deepEqual(sent, [['down', 0, false]]);
    assert.deepEqual(events, [{ device: 'tv-1', up: false }]);
  });

  it('says by event when the TV is off, without a failing request', async () => {
    const { homey, events } = setup(false);
    await api.showMessage({ homey, body: { device: 'tv-1', text: 'Godnat', seconds: 60 } });
    await flush();
    assert.deepEqual(events, [{ device: 'tv-1', up: false, message: 'message.tv_off' }]);
  });

  it('refuses an empty or overlong text, a time it does not offer and a TV it does not know', async () => {
    const { homey, sent } = setup();
    for (const body of [
      { device: 'tv-1', text: '   ', seconds: 60 },
      { device: 'tv-1', text: 'x'.repeat(501), seconds: 60 },
      { device: 'tv-1', text: 'Godnat', seconds: 7 },
      { device: 'tv-2', text: 'Godnat', seconds: 60 },
    ])
      await assert.rejects(
        api.showMessage({ homey, body }),
        { message: 'error.no_answer' },
        JSON.stringify(body),
      );
    assert.deepEqual(sent, []);
  });
});
