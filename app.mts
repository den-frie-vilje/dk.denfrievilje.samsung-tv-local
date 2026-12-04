import Homey from 'homey';

import { MediaServer } from './lib/MediaServer.mts';

/**
 *
 */
export default class SamsungTvApp extends Homey.App {
  /** Serves message pictures to the TVs; it opens its port the first time it is used. */
  media!: MediaServer;

  /**
   *
   */
  override async onInit(): Promise<void> {
    this.media = new MediaServer({
      address: async () => (await this.homey.cloud.getLocalAddress()).split(':')[0] ?? '',
      now: () => Date.now(),
    });
  }

  /**
   *
   */
  override async onUninit(): Promise<void> {
    this.media.close();
  }
}
