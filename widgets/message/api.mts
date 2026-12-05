// The message widget's API: a text on the TV for a while, drawn and shown as the Show a message card does
// (a picture while the TV shows television, an artwork in art mode).

import type Homey from 'homey/lib/Homey.js';

import type TvDevice from '../../drivers/tv/device.mts';
import { plainError, plainRoutes } from '../../lib/errors.mts';

interface Request {
  homey: Homey;
  query?: Record<string, string>;
  body?: Record<string, unknown>;
}

/** The times the widget offers, in seconds. */
const SECONDS = [10, 30, 60, 300, 600];

const tv = (homey: Homey, id: unknown) =>
  (homey.drivers.getDriver('tv').getDevices() as unknown as TvDevice[]).find(
    (one) => one.getId() === id,
  );

/** Tells the widget whether a message is up now, and anything a person should read, as a later event. */
const announce = (homey: Homey, device: TvDevice, up: boolean, message?: string) =>
  homey.api
    .realtime('message', { device: device.getId(), up, ...(message ? { message } : {}) })
    .catch(() => undefined);

export default plainRoutes({
  /** Takes the message on show down before its time; drawing and clearing outlast a request, so it answers by event. */
  async dismissMessage({ homey, query }: Request) {
    const device = tv(homey, query?.['device']);
    if (!device) throw new Error(homey.__('art.no_tv'));
    void device.controller.dismissMessage().then(
      () => announce(homey, device, false),
      (error: unknown) =>
        announce(homey, device, true, plainError(error, (key) => homey.__(key)).message),
    );
  },

  async showMessage({ homey, body }: Request) {
    const device = tv(homey, body?.['device']);
    const text = typeof body?.['text'] === 'string' ? body['text'].trim() : '';
    const seconds = body?.['seconds'];
    if (!device || !text || text.length > 500 || !SECONDS.includes(seconds as number))
      throw new Error(homey.__('error.no_answer'));
    // drawing the picture and showing it take longer than a request may, so ack now and report the outcome by event
    void device.controller.showMessage(text, seconds as number, body?.['wake'] === true).then(
      (shown) => announce(homey, device, shown, shown ? undefined : homey.__('message.tv_off')),
      (error: unknown) =>
        announce(homey, device, false, plainError(error, (key) => homey.__(key)).message),
    );
  },
});
