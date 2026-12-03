import { setTimeout as sleep } from 'node:timers/promises';

import Homey from 'homey';

import type { FlowContext } from '../../lib/flows.mts';
import { SamsungTv } from '../../lib/SamsungTv.mts';
import type { Artwork } from '../../lib/SamsungTv.mts';
import { TvController } from '../../lib/TvController.mts';

const POLL_INTERVAL = 10_000;

/** One Samsung TV in Homey. The behaviour lives in TvController; this class connects it to Homey. */
export default class TvDevice extends Homey.Device implements FlowContext {

  tv!: SamsungTv;
  controller!: TvController;
  random = Math.random;

  private pollTimer: NodeJS.Timeout | null = null;
  private artworkImage: Homey.Image | null = null;

  override async onInit(): Promise<void> {
    this.tv = new SamsungTv({
      address: this.getStoreValue('address') as string,
      token: this.getStoreValue('token') as string | null,
      ipControlToken: this.getStoreValue('ipControlToken') as string | null,
      secure: this.getStoreValue('secure') !== false,
    });
    this.controller = new TvController(this.tv, this, {
      sleep: (milliseconds) => sleep(milliseconds),
      onArtworkChanged: (artwork) => this.onArtworkChanged(artwork),
      translate: (key) => this.homey.__(key),
    });

    const { controller, tv } = this;
    // a device only has the capabilities its TV supports, so only those get a listener
    const listeners: Record<string, Parameters<Homey.Device['registerCapabilityListener']>[1]> = {
      onoff: (on: boolean) => controller.setOn(on),
      art_mode: (on: boolean) => controller.setArtMode(on),
      art_brightness: (brightness: number) => controller.setArtBrightness(brightness),
      volume_set: (fraction: number) => controller.setVolume(fraction),
      volume_mute: (muted: boolean) => controller.setMuted(muted),
      volume_up: () => tv.key('KEY_VOLUP'),
      volume_down: () => tv.key('KEY_VOLDOWN'),
      channel_up: () => tv.key('KEY_CHUP'),
      channel_down: () => tv.key('KEY_CHDOWN'),
      media_input: (input: string) => controller.setInput(input),
      'button.pair_tv': () => controller.pairAgain(),
      'button.pair_ip_control': () => controller.pairIpControl(),
    };
    for (const [capability, listener] of Object.entries(listeners)) {
      if (this.hasCapability(capability)) this.registerCapabilityListener(capability, listener);
    }

    if (this.hasCapability('art_mode')) await this.showArtworkImage();
    this.pollTimer = this.homey.setInterval(() => this.poll(), POLL_INTERVAL);
    this.poll();
  }

  private poll(): void {
    this.controller.poll().catch(this.error);
  }

  /** The artwork on show, as the device's image in Homey and as the tag of the artwork trigger. */
  private async showArtworkImage(): Promise<void> {
    const image = await this.homey.images.createImage();
    image.setStream(async (stream) => {
      const artwork = this.controller.artwork ?? await this.tv.currentArtwork();
      stream.end((await this.tv.thumbnail(artwork.content_id)).data);
    });
    await this.setCameraImage('artwork', this.homey.__('artwork'), image);
    this.artworkImage = image;
  }

  private onArtworkChanged(artwork: Artwork): void {
    this.artworkImage?.update().catch(this.error);
    this.homey.flow.getDeviceTriggerCard('artwork_changed')
      .trigger(this, { content_id: artwork.content_id, ...(this.artworkImage ? { artwork: this.artworkImage } : {}) })
      .catch(this.error);
  }

  // --- Discovery: Homey tells the device where its TV is ---

  override onDiscoveryResult(result: Homey.DiscoveryResult): boolean {
    return result.id === (this.getData() as { id: string }).id;
  }

  override async onDiscoveryAvailable(result: Homey.DiscoveryResultMDNSSD): Promise<void> {
    this.onDiscoveryAddressChanged(result);
  }

  override onDiscoveryAddressChanged(result: Homey.DiscoveryResultMDNSSD): void {
    if (result.address === this.tv.address) return;
    this.tv.address = result.address;
    this.tv.close();
    this.setStoreValue('address', result.address).catch(this.error);
    this.poll();
  }

  override onDiscoveryLastSeenChanged(): void {
    this.poll();
  }

  override async onSettings(): Promise<void> {
    // Homey stores the new settings after this returns; read them on the next turn
    this.homey.setTimeout(() => this.poll(), 0);
  }

  override async onUninit(): Promise<void> {
    if (this.pollTimer) this.homey.clearInterval(this.pollTimer);
    this.tv.close();
    await this.artworkImage?.unregister();
  }

}
