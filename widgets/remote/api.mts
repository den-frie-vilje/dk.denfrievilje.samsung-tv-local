// The remote widget's API: the TV's state as its buttons show it, and a press of one of its buttons. A press
// goes through the device's own capability listener, as homey-apple's Apple TV remote widget does
// (widgets/apple_tv_remote/api.ts, triggerCapabilityListener), so the widget and the device's button page
// behave alike. A press is answered at once, and how it settled follows as the remote event: a wake or a slow app
// takes longer than a request may, and is not a failure for that.

import { readFile } from 'node:fs/promises';

import type Homey from 'homey/lib/Homey.js';

import type TvDevice from '../../drivers/tv/device.mts';
import { plainError, plainRoutes } from '../../lib/errors.mts';
import type { TvApp } from '../../lib/SamsungTv.mts';
import { isAppButton, REMOTE_KEYS, remoteAppButtons } from '../../lib/TvController.mts';

interface Request {
  homey: Homey;
  query?: Record<string, string>;
  body?: Record<string, unknown>;
}

/** The buttons the widget may press, in the order it reports them; an app's button is allowed besides. */
const BUTTONS = [
  ...Object.keys(REMOTE_KEYS),
  'volume_up',
  'volume_down',
  'volume_mute',
  'channel_up',
  'channel_down',
];

const icons = new Map<string, Promise<string>>();

function tv(homey: Homey, id: unknown): TvDevice {
  const device = (homey.drivers.getDriver('tv').getDevices() as unknown as TvDevice[]).find(
    (one) => one.getId() === id,
  );
  if (!device) throw new Error(homey.__('art.no_tv'));
  return device;
}

/** An app button's icon, as the device's button page shows it; read once. */
function icon(homey: Homey, capability: string): Promise<string> {
  const capabilities = (homey.manifest as { capabilities?: Record<string, { icon?: string }> })
    .capabilities;
  // a shared app button is a sub-capability remote_app.<id>; its icon sits on the base capability
  const path =
    capabilities?.[capability]?.icon ?? capabilities?.[capability.split('.')[0] ?? '']?.icon;
  if (!path) return Promise.resolve('');
  let read = icons.get(path);
  if (!read) {
    read = readFile(new URL(`../..${path}`, import.meta.url), 'utf8').catch(() => '');
    icons.set(path, read);
  }
  return read;
}

export default plainRoutes({
  async getState({ homey, query }: Request) {
    const device = tv(homey, query?.['device']);
    const value = (capability: string): unknown =>
      device.hasCapability(capability) ? (device.getCapabilityValue(capability) as unknown) : null;
    const input = value('media_input') as string | null;
    const inputs = device.hasCapability('media_input')
      ? ((
          device.getCapabilityOptions('media_input') as {
            values?: { id: string; title: Record<string, string> }[];
          }
        ).values ?? [])
      : [];
    const inputTitle = inputs.find((one) => one.id === input)?.title;
    const volume = value('volume_set') as number | null;
    const apps = ((device.getStoreValue('remoteApps') ?? []) as TvApp[])
      .map((app) => ({ app, capability: remoteAppButtons([app]).capabilities[0] ?? '' }))
      .filter(({ capability }) => device.hasCapability(capability));
    return {
      state: device.controller.state,
      // a hardware wait with a known length (the power-on cooldown), for the widget to count down; null when none
      wait: device.controller.wait,
      // the ladder: a Frame's Screen picker (off, art, on), or the Power button's off and on on other TVs
      steps: device.hasCapability('screen') ? ['off', 'art', 'on'] : ['off', 'on'],
      screen: device.hasCapability('screen')
        ? (value('screen') ?? 'off')
        : value('remote_power') === true
          ? 'on'
          : 'off',
      // the known app on screen; nothing when the TV shows something it cannot name (docs/protocol.md)
      onScreen: device.controller.app?.name ?? null,
      power: value('remote_power') === true,
      art: device.hasCapability('remote_art') ? value('remote_art') === true : null,
      muted: device.hasCapability('volume_mute') ? value('volume_mute') === true : null,
      volume: typeof volume === 'number' ? Math.round(volume * 100) : null,
      input: inputTitle
        ? (inputTitle[homey.i18n.getLanguage()] ?? inputTitle['en'] ?? input)
        : input,
      buttons: BUTTONS.filter((button) => device.hasCapability(button)),
      apps: await Promise.all(
        apps.map(async ({ app, capability }) => ({
          capability,
          name: app.name,
          lit: value(capability) === true,
          icon: await icon(homey, capability),
        })),
      ),
    };
  },

  async press({ homey, body }: Request) {
    const device = tv(homey, body?.['device']);
    const capability = typeof body?.['capability'] === 'string' ? body['capability'] : '';
    const id = typeof body?.['id'] === 'number' ? body['id'] : null;
    const pressing = (): Promise<unknown> => {
      if (capability === 'screen') {
        // a step of the ladder, on the Screen picker or, on a TV without art, the Power button
        const step = typeof body?.['value'] === 'string' ? body['value'] : '';
        const frame = device.hasCapability('screen');
        if (!(frame ? ['off', 'art', 'on'] : ['off', 'on']).includes(step))
          throw new Error(homey.__('error.no_answer'));
        return frame
          ? device.triggerCapabilityListener('screen', step)
          : device.triggerCapabilityListener('remote_power', step === 'on');
      }
      // only the TV's own buttons: the widget is no way to set any other capability
      if (
        !(BUTTONS.includes(capability) || isAppButton(capability)) ||
        !device.hasCapability(capability)
      ) {
        throw new Error(homey.__('error.no_answer'));
      }
      return device.triggerCapabilityListener(
        capability,
        body?.['value'] === undefined ? true : body['value'] === true,
      );
    };
    // a refused press fails here; one under way is answered at once, and settles by event
    const pressed = pressing();
    const settled = (error?: unknown) =>
      homey.api
        .realtime('remote', {
          device: device.getId(),
          settled: capability,
          id,
          ...(error === undefined
            ? {}
            : { error: plainError(error, (key) => homey.__(key)).message }),
        })
        .catch(() => undefined);
    pressed.then(
      () => settled(),
      (error: unknown) => settled(error),
    );
  },
});
