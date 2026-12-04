import Homey from 'homey';

import { MediaServer } from './lib/MediaServer.mts';

/** The Homey app: the media server that the TVs share for the pictures of messages. */
export default class SamsungTvApp extends Homey.App {
  /** Serves message pictures to the TVs; it opens its port the first time it is used. */
  media!: MediaServer;

  /** Sets up the media server; it opens its port the first time a message is shown. */
  override async onInit(): Promise<void> {
    this.media = new MediaServer({
      address: async () => (await this.homey.cloud.getLocalAddress()).split(':')[0] ?? '',
      now: () => Date.now(),
    });
  }

  /** Closes the media server's port. */
  override async onUninit(): Promise<void> {
    this.media.close();
  }
}
