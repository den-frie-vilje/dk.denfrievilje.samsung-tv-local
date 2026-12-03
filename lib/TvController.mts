// What a Homey TV device does, kept apart from Homey's runtime so it can be tested:
// it mirrors the TV's state into capabilities and carries out what capabilities and Flow cards ask for.

import type Homey from 'homey';

import { derivePowerState } from './protocol.mts';
import type { PowerState } from './protocol.mts';
import type { Artwork, Features, SamsungTv, TvError } from './SamsungTv.mts';

/** The part of a Homey device the controller uses; a `Homey.Device` satisfies it as it is. */
export type TvHost = Pick<Homey.Device,
  'hasCapability' | 'getCapabilityValue' | 'setCapabilityValue' | 'getStoreValue' | 'setStoreValue'
  | 'getSetting' | 'setAvailable' | 'setUnavailable' | 'error'>;

export interface TvControllerOptions {
  sleep(milliseconds: number): Promise<void>;
  onArtworkChanged(artwork: Artwork): void;
  /** Homey's translation of a key in locales/<language>.json. */
  translate(key: string): string;
}

/** Whether a Frame should come up showing television or art. */
export type ScreenMode = 'tv' | 'art';

const HOLD_TO_POWER_OFF = 3500;
const SECONDS_TO_TURN_ON = 30;
const ART_MODE_ATTEMPTS = 5;
const SETTLE_AFTER_ART_MODE = 3000;
const ARTWORK_EVENTS = new Set(['image_selected', 'slideshow_image_changed', 'auto_rotation_image_changed']);

/** The capabilities a TV's Homey device gets, in the order Homey shows them. */
export function capabilitiesFor(features: Features): string[] {
  return [
    'onoff',
    ...(features.artMode ? ['art_mode'] : []),
    ...(features.upnpVolume ? ['volume_set', 'volume_mute'] : []),
    'volume_up',
    'volume_down',
    'channel_up',
    'channel_down',
    ...(features.ipControl ? ['media_input'] : []),
    ...(features.artMode ? ['art_brightness'] : []),
    'button.pair_tv',
    ...(features.ipControl ? ['button.pair_ip_control'] : []),
  ];
}

/** The device Homey adds for a TV found at pairing; its capabilities follow the TV's detected features. */
export function pairingDevice(id: string, address: string, features: Features, resolvedMac: string | null) {
  return {
    name: features.info.name ?? features.info.modelName ?? 'Samsung TV',
    data: { id },
    store: {
      address,
      secure: features.tokenAuthentication,
      mac: resolvedMac ?? features.info.wifiMac ?? null,
    },
    // a Frame's own remote goes to art mode on power; other TVs go to standby
    settings: { off_behaviour: features.artMode ? 'art' : 'standby' },
    capabilities: capabilitiesFor(features),
  };
}

export class TvController {

  state: PowerState = 'off';
  artwork: Artwork | null = null;

  private readonly tv: SamsungTv;
  private readonly host: TvHost;
  private readonly options: TvControllerOptions;
  private polling: Promise<void> | null = null;
  private denied = false;

  constructor(tv: SamsungTv, host: TvHost, options: TvControllerOptions) {
    this.tv = tv;
    this.host = host;
    this.options = options;
    tv.on('token', (token) => this.store('token', token));
    tv.on('art', (message) => {
      if (message.event === 'art_mode_changed') {
        void this.poll();
      } else if (ARTWORK_EVENTS.has(message.event) && typeof message.body['content_id'] === 'string') {
        this.noteArtwork(message.body as unknown as Artwork);
      }
    });
  }

  translate(key: string): string {
    return this.options.translate(key);
  }

  private has(capability: string): boolean {
    return this.host.hasCapability(capability);
  }

  private set(capability: string, value: boolean | number | string): void {
    if (this.has(capability)) this.host.setCapabilityValue(capability, value).catch((error: unknown) => this.host.error(error));
  }

  private store(key: string, value: unknown): void {
    this.host.setStoreValue(key, value).catch((error: unknown) => this.host.error(error));
  }

  /** Off can mean standby, or art mode, as the device's setting says. */
  private get offMeansArtMode(): boolean {
    return this.has('art_mode') && this.host.getSetting('off_behaviour') === 'art';
  }

  private noteArtwork(artwork: Artwork): void {
    if (artwork.content_id === this.artwork?.content_id) return;
    this.artwork = artwork;
    this.options.onArtworkChanged(artwork);
  }

  // --- Mirroring the TV into Homey ---

  /** Reads the TV and updates the capabilities. Calls that overlap share one round. */
  poll(): Promise<void> {
    this.polling ??= this.refresh().finally(() => {
      this.polling = null;
    });
    return this.polling;
  }

  private async refresh(): Promise<void> {
    const info = await this.tv.info();
    const powered = derivePowerState(info, null) === 'tv';
    if (powered && !(await this.paired())) return;

    let artMode: boolean | null = null;
    if (powered && this.has('art_mode')) {
      artMode = await this.tv.artMode().catch(() => this.host.getCapabilityValue('art_mode') === true);
    }
    const previous = this.state;
    this.state = derivePowerState(info, artMode);
    this.set('art_mode', this.state === 'art');
    this.set('onoff', this.state === 'tv' || (this.state === 'art' && !this.offMeansArtMode));
    if (!powered) return;

    // each part below fails on its own: a TV that lacks or refuses one keeps the others
    await Promise.all([
      this.refreshVolume(),
      this.state === 'tv' ? this.refreshInput() : undefined,
      this.state === 'art' && (previous !== 'art' || !this.artwork) ? this.refreshArt() : undefined,
    ]);
  }

  private async refreshVolume(): Promise<void> {
    if (!this.has('volume_set')) return;
    try {
      const [volume, muted] = await Promise.all([this.tv.volume(), this.tv.muted()]);
      this.set('volume_set', volume / 100);
      this.set('volume_mute', muted);
    } catch {
      // the UPnP renderer is not always up; the next poll tries again
    }
  }

  private async refreshInput(): Promise<void> {
    if (!this.has('media_input') || !this.tv.ipControlToken) return;
    try {
      const input = (await this.tv.ipControl('getTVStates'))['inputSource'];
      if (typeof input === 'string') this.set('media_input', input);
    } catch {
      // IP Control refuses while the TV is busy; the next poll tries again
    }
  }

  private async refreshArt(): Promise<void> {
    try {
      this.noteArtwork(await this.tv.currentArtwork());
      const brightness = Number((await this.tv.artSettings()).brightness);
      if (Number.isFinite(brightness)) this.set('art_brightness', brightness);
    } catch {
      // the art service goes quiet at times; the next poll tries again
    }
  }

  // --- Pairing ---

  /** True once the TV accepts this app. Until then the Allow prompt is on the TV and the device is unavailable. */
  private async paired(): Promise<boolean> {
    if (this.tv.token || !this.tv.secure) return true;
    if (this.denied) return false;
    await this.host.setUnavailable(this.options.translate('pair.allow'));
    try {
      await this.tv.pair();
      await this.host.setAvailable();
      return true;
    } catch (error) {
      if ((error as TvError).code === 'unauthorized') {
        this.denied = true;
        await this.host.setUnavailable(this.options.translate('pair.denied'));
      }
      return false;
    }
  }

  /** Forgets the token and asks the TV again; for a TV that lost it, or that denied access before. */
  async pairAgain(): Promise<void> {
    this.denied = false;
    this.tv.token = null;
    this.tv.close();
    await this.poll();
  }

  async pairIpControl(): Promise<void> {
    const powered = derivePowerState(await this.tv.info(), null) === 'tv';
    const artMode = powered && this.has('art_mode') && await this.tv.artMode().catch(() => false);
    if (!powered || artMode) throw new Error(this.options.translate('pair.ip_control_needs_tv_mode'));
    this.store('ipControlToken', await this.tv.pairIpControl());
  }

  // --- Power ---

  async setOn(on: boolean): Promise<void> {
    if (this.offMeansArtMode) return on ? this.turnOn('tv') : this.setArtMode(true);
    return on ? this.turnOn(null) : this.turnOff();
  }

  /** Turns the TV on from standby or from powered down, then into the screen mode asked for. */
  async turnOn(mode: ScreenMode | null): Promise<void> {
    let nudged = false;
    let on = false;
    for (let second = 0; second < SECONDS_TO_TURN_ON && !on; second++) {
      const info = await this.tv.info();
      on = derivePowerState(info, null) === 'tv';
      if (on) break;
      if (info && !nudged) {
        // in standby the TV still listens on the network
        nudged = true;
        await this.ipControlOr('powerOn', () => this.tv.key('KEY_POWER'));
      } else if (!info && second % 10 === 0) {
        const mac = this.host.getStoreValue('mac') as unknown;
        if (typeof mac === 'string') await this.tv.wake(mac);
      }
      await this.options.sleep(1000);
    }
    if (!on) throw new Error(this.options.translate('error.did_not_turn_on'));
    if (mode && this.has('art_mode')) await this.reachArtMode(mode === 'art');
    await this.poll();
  }

  async turnOff(): Promise<void> {
    // a short press only toggles art mode on a Frame
    const powerKey = this.has('art_mode') ? () => this.tv.hold('KEY_POWER', HOLD_TO_POWER_OFF) : () => this.tv.key('KEY_POWER');
    await this.ipControlOr('powerOff', powerKey);
    await this.poll();
  }

  private async ipControlOr(power: 'powerOn' | 'powerOff', fallback: () => Promise<void>): Promise<void> {
    if (this.tv.ipControlToken) {
      try {
        await this.tv.ipControl('powerControl', { power });
        return;
      } catch {
        // IP Control switched off on the TV, or a token it no longer knows
      }
    }
    await fallback();
  }

  // --- Art mode ---

  async setArtMode(on: boolean): Promise<void> {
    const powered = derivePowerState(await this.tv.info(), null) === 'tv';
    if (on && !powered) return this.turnOn('art');
    if (!powered) return this.poll();
    // the TV does not answer a request for the mode it is already in
    if (await this.tv.artMode().catch(() => !on) !== on) {
      await this.tv.setArtMode(on);
      if (!on) {
        // leaving art mode can end in standby instead of television; give the TV a moment, then check
        await this.options.sleep(SETTLE_AFTER_ART_MODE);
        if (derivePowerState(await this.tv.info(), null) !== 'tv') return this.turnOn('tv');
      }
    }
    await this.poll();
  }

  /** A Frame that is still starting ignores the request, so ask until it reports the mode. */
  private async reachArtMode(on: boolean): Promise<void> {
    for (let attempt = 0; attempt < ART_MODE_ATTEMPTS; attempt++) {
      try {
        if (await this.tv.artMode() === on) return;
        await this.tv.setArtMode(on);
        if (await this.tv.artMode() === on) return;
      } catch {
        // not ready yet
      }
      await this.options.sleep(2000);
    }
    throw new Error(this.options.translate('error.art_mode_not_reached'));
  }

  async setArtBrightness(brightness: number): Promise<void> {
    await this.tv.setArtSetting('brightness', brightness);
    this.set('art_brightness', brightness);
  }

  // --- Volume and input ---

  // With sound on a soundbar or receiver the TV accepts volume requests and ignores them,
  // so both setters read back what the TV kept and show that.

  async setVolume(fraction: number): Promise<void> {
    await this.tv.setVolume(fraction * 100);
    const volume = await this.tv.volume();
    this.set('volume_set', volume / 100);
    if (volume !== Math.round(fraction * 100)) throw new Error(this.options.translate('error.volume_not_applied'));
  }

  async setMuted(muted: boolean): Promise<void> {
    await this.tv.setMuted(muted);
    const kept = await this.tv.muted();
    this.set('volume_mute', kept);
    if (kept !== muted) throw new Error(this.options.translate('error.volume_not_applied'));
  }

  async setInput(input: string): Promise<void> {
    if (!this.tv.ipControlToken) throw new Error(this.options.translate('error.ip_control_not_paired'));
    await this.tv.ipControl('inputSourceControl', { inputSource: input });
    this.set('media_input', input);
  }

}
