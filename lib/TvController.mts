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
  /** Milliseconds on a clock that `sleep` advances. */
  now(): number;
  /** `changed` is false for the first artwork seen after a start, which is no change. */
  onArtworkChanged(artwork: Artwork, changed: boolean): void;
  /** Homey's translation of a key in locales/<language>.json. */
  translate(key: string): string;
  /** The message as a PNG picture. */
  drawMessage(text: string): Promise<Buffer>;
  /** Serves bytes to the TV and gives their address, for `lifetime` milliseconds. */
  publish(bytes: Buffer, type: string, extension: string, lifetime: number): Promise<string>;
  /** Runs `run` once after `milliseconds`, without holding up the caller. */
  later(milliseconds: number, run: () => Promise<void>): void;
}

/** Whether a Frame should come up showing television or art. */
export type ScreenMode = 'tv' | 'art';

const HOLD_TO_POWER_OFF = 3500;
const TURN_ON_WITHIN = 30_000;
/** Rounds of a second between the wake-ups that are safe to repeat: IP Control power on and Wake-on-LAN. */
const WAKE_EVERY = 5;
const ART_MODE_ATTEMPTS = 5;
const SECONDS_TO_SETTLE = 4;
const MESSAGE_GRACE = 60_000;   // the TV may fetch the picture again while it shows it
const ARTWORK_EVENTS = new Set(['image_selected', 'slideshow_image_changed', 'auto_rotation_image_changed']);

/** The capabilities a TV's Homey device gets, in the order Homey shows them. */
export function capabilitiesFor(features: Features): string[] {
  return [
    'onoff',
    ...(features.artMode ? ['art_mode', 'off_shows_art'] : []),
    ...(features.upnpVolume ? ['volume_set', 'volume_mute'] : []),
    'volume_up',
    'volume_down',
    'channel_up',
    'channel_down',
    ...(features.ipControl ? ['media_input'] : []),
    ...(features.artMode ? ['art_brightness'] : []),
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
    capabilities: capabilitiesFor(features),
  };
}

/** A host for a TV that is not a Homey device yet: pairing collects its permissions in `store`. */
export function memoryHost(capabilities: readonly string[], store: Record<string, unknown>): TvHost {
  return {
    hasCapability: (capability) => capabilities.includes(capability),
    getCapabilityValue: () => null,
    setCapabilityValue: async () => undefined,
    getStoreValue: (key) => store[key] ?? null,
    setStoreValue: async (key, value) => {
      store[key] = value;
    },
    getSetting: () => null,
    setAvailable: async () => undefined,
    setUnavailable: async () => undefined,
    error: () => undefined,
  };
}

/** What the permission screen shows: whether the TV allows Homey, and where IP Control stands. */
export interface Pairing {
  readonly paired: boolean;
  readonly ipControl: 'unsupported' | 'unpaired' | 'paired';
}

export class TvController {

  state: PowerState = 'off';
  artwork: Artwork | null = null;

  private readonly tv: SamsungTv;
  private readonly host: TvHost;
  private readonly options: TvControllerOptions;
  private polling: Promise<void> | null = null;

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

  close(): void {
    this.tv.close();
  }

  /** Reads what the TV supports; it has to be on. */
  detectFeatures(): Promise<Features> {
    return this.tv.detectFeatures();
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

  /** Off powers the TV off, unless the Frame's switch on the device page says off shows art. */
  private get offMeansArtMode(): boolean {
    return this.has('off_shows_art') && this.host.getCapabilityValue('off_shows_art') === true;
  }

  /** The switch on the device page; on and off follow it at once. */
  async setOffShowsArt(showsArt: boolean): Promise<void> {
    await this.host.setCapabilityValue('off_shows_art', showsArt);
    await this.poll();
  }

  private noteArtwork(artwork: Artwork): void {
    if (artwork.content_id === this.artwork?.content_id) return;
    const changed = this.artwork !== null;
    this.artwork = artwork;
    this.options.onArtworkChanged(artwork, changed);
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
      try {
        artMode = await this.tv.artMode();
      } catch (error) {
        if ((error as TvError).code === 'unauthorized') return this.needsRepair();
        artMode = this.host.getCapabilityValue('art_mode') === true;
      }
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

  // --- Permissions: asked for on the permission screen, when adding a TV and under Repair ---

  get pairing(): Pairing {
    return {
      paired: this.tv.token !== null || !this.tv.secure,
      ipControl: !this.has('media_input') ? 'unsupported' : this.tv.ipControlToken ? 'paired' : 'unpaired',
    };
  }

  /** Without the TV's permission the device is unavailable; it never puts a prompt on the TV by itself. */
  private async paired(): Promise<boolean> {
    if (this.pairing.paired) return true;
    await this.needsRepair();
    return false;
  }

  private async needsRepair(): Promise<void> {
    await this.host.setUnavailable(this.options.translate('pair.repair_needed'));
  }

  /** Puts the Allow prompt on the TV and waits for the answer. Forgets any permission it had. */
  async pairAgain(): Promise<void> {
    if (!(await this.powered())) throw new Error(this.options.translate('pair.tv_not_on'));
    this.tv.token = null;
    this.tv.close();
    try {
      await this.tv.pair();
    } catch (error) {
      throw new Error(this.options.translate((error as TvError).code === 'unauthorized' ? 'pair.denied' : 'pair.not_allowed'));
    }
    await this.host.setAvailable();
    await this.poll();
  }

  /** Puts the IP Control prompt on the TV, which must show television. */
  async pairIpControl(): Promise<void> {
    const powered = await this.powered();
    const artMode = powered && this.has('art_mode') && await this.tv.artMode().catch(() => false);
    if (!powered || artMode) throw new Error(this.options.translate('pair.ip_control_needs_tv_mode'));
    await this.host.setStoreValue('ipControlToken', await this.tv.pairIpControl());
  }

  // --- Power ---

  private async powered(): Promise<boolean> {
    return derivePowerState(await this.tv.info(), null) === 'tv';
  }

  async setOn(on: boolean): Promise<void> {
    // a TV that is off already stays off: the power key toggles, and art mode would light the screen
    if (!on && !(await this.powered())) return this.poll();
    if (this.offMeansArtMode) return on ? this.turnOn('tv') : this.setArtMode(true);
    return on ? this.turnOn(null) : this.turnOff();
  }

  /** Turns the TV on from standby or from powered down, then into the screen mode asked for. */
  async turnOn(mode: ScreenMode | null): Promise<void> {
    await this.powerOn();
    if (mode && this.has('art_mode')) await this.reachArtMode(mode === 'art');
    await this.poll();
  }

  /**
   * IP Control power on and Wake-on-LAN are safe to repeat and are, every few seconds.
   * The power key toggles, so it goes once only, and only to a TV in standby.
   */
  private async powerOn(): Promise<void> {
    const deadline = this.options.now() + TURN_ON_WITHIN;
    let pressed = false;
    for (let round = 0; this.options.now() < deadline; round++) {
      const info = await this.tv.info();
      if (derivePowerState(info, null) === 'tv') return;
      if (round % WAKE_EVERY === 0) {
        const viaIpControl = await this.ipControlPower('powerOn');
        if (!viaIpControl && info && !pressed) {
          pressed = true;
          await this.tv.key('KEY_POWER').catch(() => undefined);
        }
        const mac = this.host.getStoreValue('mac') as unknown;
        if (typeof mac === 'string') await this.tv.wake(mac).catch(() => undefined);
      }
      await this.options.sleep(1000);
    }
    throw new Error(this.options.translate('error.did_not_turn_on'));
  }

  async turnOff(): Promise<void> {
    if (!(await this.ipControlPower('powerOff'))) {
      // a short press only toggles art mode on a Frame
      await (this.has('art_mode') ? this.tv.hold('KEY_POWER', HOLD_TO_POWER_OFF) : this.tv.key('KEY_POWER'));
    }
    await this.poll();
  }

  /** False when IP Control is not paired, switched off on the TV, or holds a token the TV no longer knows. */
  private async ipControlPower(power: 'powerOn' | 'powerOff'): Promise<boolean> {
    if (!this.tv.ipControlToken) return false;
    try {
      await this.tv.ipControl('powerControl', { power });
      return true;
    } catch {
      return false;
    }
  }

  // --- Art mode ---

  async setArtMode(on: boolean): Promise<void> {
    if (await this.powered()) {
      await this.reachArtMode(on);
    } else if (on) {
      return this.turnOn('art');
    } else {
      // a TV that reports standby may still show art, as 2025 Frames do: pass the request on
      await this.tv.setArtMode(false).catch(() => undefined);
    }
    await this.poll();
  }

  /**
   * Brings a TV that is on into art mode or out of it, and checks that it got there.
   * A Frame that is still starting ignores the request, and one that leaves art mode can
   * drop to standby instead of showing television; both are retried.
   */
  private async reachArtMode(on: boolean): Promise<void> {
    for (let attempt = 0; attempt < ART_MODE_ATTEMPTS; attempt++) {
      let asked = true;
      try {
        asked = await this.tv.setArtMode(on);
      } catch {
        // still starting, or the request went unanswered: the checks below tell
      }
      if (!on && asked && !(await this.staysOn())) {
        // a TV that will not wake is the answer, so its error is not retried
        await this.powerOn();
        continue;
      }
      if (await this.tv.artMode().catch(() => null) === on) return;
      await this.options.sleep(2000);
    }
    throw new Error(this.options.translate('error.art_mode_not_reached'));
  }

  /** Watches the power state for a few seconds after leaving art mode. */
  private async staysOn(): Promise<boolean> {
    for (let second = 0; second < SECONDS_TO_SETTLE; second++) {
      await this.options.sleep(1000);
      if (!(await this.powered())) return false;
    }
    return true;
  }

  // --- Messages: a TV has no overlay, so a message replaces the picture for a while ---

  /** Shows the message for `seconds`, on a TV that is on; a TV that is off stays off, as nobody would see it. */
  async showMessage(text: string, seconds: number): Promise<void> {
    if (!(await this.powered())) return;
    const artMode = this.has('art_mode') && await this.tv.artMode().catch(() => false);
    const png = await this.options.drawMessage(text);
    if (artMode) return this.showMessageAsArt(png, seconds);
    const url = await this.options.publish(png, 'image/png', 'png', seconds * 1000 + MESSAGE_GRACE);
    await this.tv.playUrl(url, { mimeType: 'image/png', title: text });
    this.options.later(seconds * 1000, async () => {
      // only if the message is still up: by now the TV may play something else
      if (await this.tv.currentMediaUrl().catch(() => null) === url) await this.tv.stopPlayback();
    });
  }

  /** A Frame in art mode shows the message as an artwork, and the artwork before it afterwards. */
  private async showMessageAsArt(png: Buffer, seconds: number): Promise<void> {
    const previous = await this.tv.currentArtwork();
    const message = await this.tv.upload(png, { fileType: 'png' });
    await this.tv.selectArtwork(message);
    this.options.later(seconds * 1000, async () => {
      await this.tv.selectArtwork(previous.content_id);
      await this.tv.deleteArtwork(message);
    });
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
