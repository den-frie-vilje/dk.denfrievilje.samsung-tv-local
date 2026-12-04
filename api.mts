// The app's Web API, for its Configure page (settings/index.html): which apps get a button on each TV's remote page.
// Routes are declared in .homeycompose/app.json, as in apps.developer.homey.app/advanced/web-api.

import type Homey from 'homey/lib/Homey.js';

import type { TvApp } from './lib/SamsungTv.mts';
import type { TvController } from './lib/TvController.mts';

/** The slice of a TV device the Configure page uses. */
interface Tv {
  getData(): { id: string };
  getName(): string;
  readonly controller: Pick<TvController, 'remoteAppChoice' | 'remoteAppsFor' | 'addApp'>;
  setRemoteApps(apps: TvApp[]): Promise<void>;
}

interface Request {
  homey: Homey;
  params?: Record<string, string>;
  body?: unknown;
}

const tvs = (homey: Homey) => homey.drivers.getDriver('tv').getDevices() as unknown as Tv[];

function tv(homey: Homey, id: string | undefined): Tv {
  const found = tvs(homey).find((device) => device.getData().id === id);
  if (!found) throw new Error(`No TV ${id}.`);
  return found;
}

export default {
  async getTvs({ homey }: Request) {
    return tvs(homey).map((device) => ({ id: device.getData().id, name: device.getName() }));
  },

  async getRemoteApps({ homey, params }: Request) {
    return tv(homey, params?.['id']).controller.remoteAppChoice();
  },

  /** An app the TV does not list, from the address of its page in Samsung's TV app catalogue; the TV is asked for it. */
  async addRemoteApp({ homey, params, body }: Request) {
    const address = (body as { address?: unknown } | undefined)?.address;
    if (typeof address !== 'string') throw new Error('Expected an address.');
    return tv(homey, params?.['id']).controller.addApp(address);
  },

  async setRemoteApps({ homey, params, body }: Request) {
    const device = tv(homey, params?.['id']);
    const ids = (body as { ids?: unknown } | undefined)?.ids;
    if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string'))
      throw new Error('Expected a list of app ids.');
    await device.setRemoteApps(device.controller.remoteAppsFor(ids));
  },
};
