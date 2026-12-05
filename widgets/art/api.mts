// The art widget's API: a Frame's photos, the artwork on show, its look, the art mode options, and new photos.
// The widget names its TV by the Homey device id that Homey.getDeviceIds() gives, as Open-Air-Foundation's
// integration-homey widgets/breezy does; only this app's TVs with art mode answer.

import type Homey from 'homey/lib/Homey.js';

import type TvDevice from '../../drivers/tv/device.mts';
import { plainRoutes } from '../../lib/errors.mts';
import { Uploads } from '../../lib/uploads.mts';

interface Request {
  homey: Homey;
  query?: Record<string, string>;
  body?: Record<string, unknown>;
}

const uploads = new Uploads(() => Date.now());

function frame(homey: Homey, id: unknown): TvDevice {
  const device = (homey.drivers.getDriver('tv').getDevices() as unknown as TvDevice[]).find((tv) => tv.getId() === id);
  if (!device?.hasCapability('art_mode')) throw new Error(homey.__('art.no_tv'));
  return device;
}

export default plainRoutes({
  async getGallery({ homey, query }: Request) {
    return frame(homey, query?.['device']).controller.artGallery();
  },

  async getThumbnail({ homey, query }: Request) {
    return { image: await frame(homey, query?.['device']).controller.artThumbnail(query?.['id']) };
  },

  async showArtwork({ homey, body }: Request) {
    await frame(homey, body?.['device']).controller.showArtwork(body?.['id']);
  },

  async setLook({ homey, body }: Request) {
    await frame(homey, body?.['device']).controller.setArtworkLook(body?.['id'], { matte: body?.['matte'], filter: body?.['filter'] });
  },

  async setOption({ homey, body }: Request) {
    await frame(homey, body?.['device']).controller.setArtOption(body?.['key'], body?.['value']);
  },

  async setFavourite({ homey, body }: Request) {
    await frame(homey, body?.['device']).controller.setArtFavourite(body?.['id'], body?.['favourite']);
  },

  async deletePhoto({ homey, query }: Request) {
    await frame(homey, query?.['device']).controller.deletePhoto(query?.['id']);
  },

  /** One part of a photo; the last part to arrive adds the whole photo to My Photos and shows it. */
  async addPhotoPart({ homey, body }: Request) {
    const device = frame(homey, body?.['device']);
    const photo = uploads.add({ upload: body?.['upload'], index: body?.['index'], count: body?.['count'], data: body?.['data'] });
    return photo ? { id: await device.controller.addPhoto(photo) } : { id: null };
  },
});
