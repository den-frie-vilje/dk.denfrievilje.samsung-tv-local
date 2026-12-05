import { setTimeout as sleep } from 'node:timers/promises';

import Homey from 'homey';

import { plainError } from '../../lib/errors.mts';
import type { FlowContext } from '../../lib/flows.mts';
import { SamsungTv } from '../../lib/SamsungTv.mts';
import type { Artwork, TvApp } from '../../lib/SamsungTv.mts';
import { drawPng, messageSvg } from '../../lib/message.mts';
import {
  capabilitiesFor,
  isAppButton,
  REMOTE_KEYS,
  remoteAppButtons,
  TvController,
} from '../../lib/TvController.mts';
import SamsungTvApp from '../../app.mts';

const POLL_INTERVAL = 10_000;
const RETIRED_CAPABILITIES = ['button.pair_tv', 'button.pair_ip_control'];

/** One Samsung TV in Homey. The behaviour lives in TvController; this class connects it to Homey. */
export default class TvDevice extends Homey.Device implements FlowContext {
  tv!: SamsungTv;
  controller!: TvController;
  random = Math.random;

  private pollTimer: NodeJS.Timeout | null = null;
  private artworkImage: Homey.Image | null = null;
  /** Homey's error log, for a promise's catch. */
  private readonly logError = (error: unknown): void => {
    this.error(error);
  };

  /** Connects the device to its TV, brings its buttons up to date, and starts following the TV. */
  override async onInit(): Promise<void> {
    this.tv = new SamsungTv({
      address: this.getStoreValue('address') as string,
      token: this.getStoreValue('token') as string | null,
      ipControlToken: this.getStoreValue('ipControlToken') as string | null,
      secure: this.getStoreValue('secure') !== false,
    });
    this.controller = new TvController(this.tv, this, {
      sleep: (milliseconds) => sleep(milliseconds),
      now: () => Date.now(),
      onArtworkChanged: (artwork, changed) => {
        this.onArtworkChanged(artwork, changed);
      },
      translate: (key) => this.homey.__(key),
      drawMessage: (text) => drawPng(messageSvg(text)),
      publish: (bytes, type, extension, lifetime) => {
        const { app } = this.homey;
        if (!(app instanceof SamsungTvApp)) throw new Error('The app is not running.');
        return app.media.publish(bytes, type, extension, lifetime);
      },
      later: (milliseconds, run) => {
        this.homey.setTimeout(() => {
          run().catch(this.logError);
        }, milliseconds);
      },
    });

    // the pairing buttons of the first build moved to Repair; maintenance actions carry no Flow cards
    for (const button of RETIRED_CAPABILITIES) {
      if (this.hasCapability(button)) await this.removeCapability(button);
    }
    // the Off shows art switch made way for the button page, and the TV button for Power; they go first,
    // as Homey checks a device's whole capability list on every change. Their definitions stay for this.
    for (const retired of ['off_shows_art', 'remote_tv']) {
      if (this.hasCapability(retired)) await this.removeCapability(retired);
    }
    // a Frame's Power and Art buttons became the Screen picker, one step of the ladder (off, art, on) each
    const frame = this.hasCapability('art_mode');
    for (const button of frame ? ['remote_power', 'remote_art'] : []) {
      if (this.hasCapability(button)) await this.removeCapability(button);
    }
    const buttons = [frame ? 'screen' : 'remote_power', ...Object.keys(REMOTE_KEYS)];
    for (const button of buttons) {
      if (!this.hasCapability(button)) await this.addCapability(button);
    }
    // the Transitioning sensor, added to TVs paired before it existed (and renamed from the earlier "busy")
    if (this.hasCapability('busy')) await this.removeCapability('busy');
    if (!this.hasCapability('transitioning')) await this.addCapability('transitioning');
    for (const capability of this.getCapabilities()) this.listen(capability);
    // apps chosen before they had buttons of their own move to them
    await this.setRemoteApps((this.getStoreValue('remoteApps') ?? []) as TvApp[]);

    if (this.hasCapability('art_mode')) await this.showArtworkImage();
    this.pollTimer = this.homey.setInterval(() => {
      this.poll();
    }, POLL_INTERVAL);
    this.poll();
  }

  private listen(capability: string): void {
    const { controller, tv } = this;
    const listeners: Record<string, Parameters<Homey.Device['registerCapabilityListener']>[1]> = {
      onoff: (on: boolean) => controller.setOn(on),
      art_mode: (on: boolean) => controller.setArtMode(on),
      art_brightness: (brightness: number) => controller.setArtBrightness(brightness),
      ...Object.fromEntries(
        ['remote_power', 'remote_art', ...Object.keys(REMOTE_KEYS)].map((button) => [
          button,
          (value: boolean) => controller.press(button, value),
        ]),
      ),
      volume_set: (fraction: number) => controller.setVolume(fraction),
      volume_mute: (muted: boolean) => controller.setMuted(muted),
      volume_up: () => tv.key('KEY_VOLUP'),
      volume_down: () => tv.key('KEY_VOLDOWN'),
      channel_up: () => tv.key('KEY_CHUP'),
      channel_down: () => tv.key('KEY_CHDOWN'),
      media_input: (input: string) => controller.setInput(input),
      screen: (step: string) => controller.setScreen(step),
    };
    const listener = isAppButton(capability)
      ? (value: boolean) => controller.press(capability, value)
      : listeners[capability];
    // a button that fails says so in words a person reads, on the device's page and in the remote widget
    if (listener) {
      this.registerCapabilityListener(
        capability,
        async (value: unknown, options: { duration?: number }) => {
          try {
            await listener(value, options);
          } catch (error) {
            throw plainError(error, (key) => this.homey.__(key));
          }
        },
      );
    }
  }

  /**
   * The remote widget follows the TV: a value that changes is told to it, as homey-apple's Apple TV
   * remote hears of its device (src/logic/airplay.ts, homey.api.realtime). The poll sets every value
   * each time, so only a change is told.
   */
  override async setCapabilityValue(capability: string, value: unknown): Promise<void> {
    const changed = this.getCapabilityValue(capability) !== value;
    await super.setCapabilityValue(capability, value);
    if (changed) this.homey.api.realtime('remote', { device: this.getId() }).catch(this.logError);
  }

  /** The apps that get a button on the remote page: buttons for the others go, new ones come. */
  async setRemoteApps(apps: TvApp[]): Promise<void> {
    await this.setStoreValue('remoteApps', apps);
    await this.showRemoteApps();
    const { capabilities, capabilitiesOptions } = remoteAppButtons(apps);
    for (const existing of this.getCapabilities()) {
      if (isAppButton(existing) && !capabilities.includes(existing))
        await this.removeCapability(existing);
    }
    for (const capability of capabilities) {
      if (this.hasCapability(capability)) continue;
      await this.addCapability(capability);
      const options = capabilitiesOptions[capability];
      if (options) await this.setCapabilityOptions(capability, options);
      this.listen(capability);
    }
  }

  /** Names the chosen apps in the device's settings, on the line that points to the app's Configure page. */
  private async showRemoteApps(): Promise<void> {
    const apps = (this.getStoreValue('remoteApps') ?? []) as TvApp[];
    await this.setSettings({ remote_apps: apps.map((app) => app.name).join(', ') });
  }

  /**
   * Adds what the TV supports now and the device lacks, such as input selection once IP Remote is
   * switched on; it never removes a capability, as Flows may use it. Art mode is fixed by the model,
   * and its Flow cards follow the capabilities a device was paired with.
   */
  async adoptDetectedCapabilities(): Promise<void> {
    const features = await this.controller.detectFeatures().catch(() => null);
    if (!features) return;
    for (const capability of capabilitiesFor(features)) {
      if (this.hasCapability(capability)) continue;
      await this.addCapability(capability);
      this.listen(capability);
    }
  }

  private poll(): void {
    this.controller.poll().catch(this.logError);
  }

  /** The artwork on show, as the tag of the artwork trigger; not a camera view, which opened the device on it. */
  private async showArtworkImage(): Promise<void> {
    const image = await this.homey.images.createImage();
    image.setStream(async (stream) => {
      const artwork = this.controller.artwork ?? (await this.tv.currentArtwork());
      stream.end((await this.tv.thumbnail(artwork.content_id)).data);
    });
    this.artworkImage = image;
  }

  private onArtworkChanged(artwork: Artwork, changed: boolean): void {
    this.artworkImage?.update().catch(this.logError);
    // the art widget follows the TV, as Athom's Gallery app tells its widget (app.js, homey.api.realtime)
    this.homey.api
      .realtime('art', { device: this.getId(), id: artwork.content_id })
      .catch(this.logError);
    if (!changed) return;
    this.homey.flow
      .getDeviceTriggerCard('artwork_changed')
      .trigger(this, {
        content_id: artwork.content_id,
        ...(this.artworkImage ? { artwork: this.artworkImage } : {}),
      })
      .catch(this.logError);
  }

  // --- Discovery: Homey tells the device where its TV is ---

  /** Whether a TV Homey found is this device's, by the id it was added with. */
  override onDiscoveryResult(result: Homey.DiscoveryResult): boolean {
    return result.id === (this.getData() as { id: string }).id;
  }

  /** Homey found the TV, perhaps at a new address. */
  override async onDiscoveryAvailable(result: Homey.DiscoveryResultMDNSSD): Promise<void> {
    this.onDiscoveryAddressChanged(result);
  }

  /** Follows the TV to its new address, and reads it there. */
  override onDiscoveryAddressChanged(result: Homey.DiscoveryResultMDNSSD): void {
    if (result.address === this.tv.address) return;
    this.tv.address = result.address;
    this.tv.close();
    this.setStoreValue('address', result.address).catch(this.logError);
    this.poll();
  }

  /** Homey saw the TV again, so it is read at once. */
  override onDiscoveryLastSeenChanged(): void {
    this.poll();
  }

  /** Reads the TV again once Homey has stored the new settings. */
  override async onSettings(): Promise<void> {
    // Homey stores the new settings after this returns; read them on the next turn
    this.homey.setTimeout(() => {
      this.poll();
    }, 0);
  }

  /** Stops following the TV, closes its connections and lets go of the artwork's image. */
  override async onUninit(): Promise<void> {
    if (this.pollTimer) this.homey.clearInterval(this.pollTimer);
    this.tv.close();
    await this.artworkImage?.unregister();
  }
}
