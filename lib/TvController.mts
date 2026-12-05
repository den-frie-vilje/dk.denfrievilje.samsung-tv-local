// What a Homey TV device does, kept apart from Homey's runtime so it can be tested:
// it mirrors the TV's state into capabilities and carries out what capabilities and Flow cards ask for.

import type Homey from 'homey';

import { derivePowerState } from './protocol.mts';
import type { PowerState } from './protocol.mts';
import { APP_BUTTONS } from './appButtons.mts';
import { MOUNTS } from './mounts.mts';
import type { Mount } from './mounts.mts';
import { KNOWN_APPS } from './knownApps.mts';
import type { Artwork, Features, SamsungTv, Slideshow, TvApp, TvError } from './SamsungTv.mts';
import { createActor } from 'xstate';

import { LOOK_EVERY, SETTLE, transitionMachine } from './states.mts';
import type { Goal, Step, TvState } from './states.mts';

/** The part of a Homey device the controller uses; a `Homey.Device` satisfies it as it is. */
export type TvHost = Pick<
  Homey.Device,
  | 'hasCapability'
  | 'getCapabilityValue'
  | 'setCapabilityValue'
  | 'getStoreValue'
  | 'setStoreValue'
  | 'getSetting'
  | 'getAvailable'
  | 'setAvailable'
  | 'setUnavailable'
  | 'error'
>;

/**
 *
 */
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
/**
 * After a power off the TV ignores a power on for a short while. The app waits this out before waking, so turning off
 * then straight on does not fail, and the wait has a length the widget can count down. Measured on the 2022 Frame: a
 * power on was ignored at 18 s and accepted by 21 s, so 22 s leaves a margin for the bar not to empty before the wake.
 */
const POWER_ON_COOLDOWN = 22_000;
/** Rounds of a second between the wake-ups that are safe to repeat: IP Control power on and Wake-on-LAN. */
const WAKE_EVERY = 10;
/** A restart takes a Frame off the network for about a minute (docs/protocol.md, Art service). */
const RESTART_WITHIN = 150_000;
const MESSAGE_GRACE = 60_000; // the TV may fetch the picture again while it shows it
const ARTWORK_EVENTS = new Set([
  'image_selected',
  'slideshow_image_changed',
  'auto_rotation_image_changed',
]);

/** A button per chosen app: its own, with its icon and name, or a sub-capability of remote_app titled with its name. */
export function remoteAppButtons(apps: readonly TvApp[]) {
  const capability = (app: TvApp) =>
    APP_BUTTONS[app.id] ?? `remote_app.${app.id.replace(/[^A-Za-z0-9]/g, '_')}`;
  const shared = apps.filter((app) => !APP_BUTTONS[app.id]);
  return {
    capabilities: [...new Set(apps.map(capability))],
    capabilitiesOptions: Object.fromEntries(
      shared.map((app) => [capability(app), { title: { en: app.name } }]),
    ),
  };
}

/**
 * The app id in the address of an app's page in Samsung's TV app catalogue
 * (samsung.com/<country>/tvs/smart-tv/samsung-tv-apps-detail/?appId=111399002178), or an id given on its own.
 * Only letters, digits and dots pass, as the id goes into the address of a request to the TV.
 */
export function appIdFrom(address: string): string | null {
  const text = address.trim();
  let id = text;
  try {
    id = new URL(text).searchParams.get('appId') ?? '';
  } catch {
    // not an address: an id on its own
  }
  return /^[A-Za-z0-9.]{5,40}$/.test(id) && !id.includes('..') ? id : null;
}

/** A button for an app: one of its own (tools/app_icons.py), or the shared one titled with its name. */
export function isAppButton(capability: string): boolean {
  return capability.startsWith('remote_app_') || capability.startsWith('remote_app.');
}

/** The remote's buttons and the key each sends; listed together, Homey shows them on one button page. */
export const REMOTE_KEYS: Readonly<Record<string, string>> = {
  remote_up: 'KEY_UP',
  remote_down: 'KEY_DOWN',
  remote_left: 'KEY_LEFT',
  remote_right: 'KEY_RIGHT',
  remote_select: 'KEY_ENTER',
  remote_back: 'KEY_RETURN',
  remote_home: 'KEY_HOME',
  remote_source: 'KEY_SOURCE',
};

/**
 * The capabilities a TV's Homey device gets, in the order Homey shows them: on and off, then one page
 * of buttons led by Power (and Art on a Frame), then input, volume and art brightness. Art mode itself
 * has no control of its own; the Art button is that control, and it stays for Flows.
 */
export function capabilitiesFor(features: Features, apps: readonly TvApp[] = []): string[] {
  return [
    'onoff',
    // true while the TV is carrying out a change or waiting out a hardware cooldown
    'transitioning',
    // a Frame's ladder (off, standby, art, on) is one picker; other TVs have off and on, the Power button
    ...(features.artMode ? ['screen'] : ['remote_power']),
    ...Object.keys(REMOTE_KEYS),
    ...remoteAppButtons(apps).capabilities,
    'volume_up',
    'volume_down',
    ...(features.upnpVolume ? ['volume_mute'] : []),
    'channel_up',
    'channel_down',
    ...(features.ipControl ? ['media_input'] : []),
    ...(features.upnpVolume ? ['volume_set'] : []),
    ...(features.artMode ? ['art_brightness', 'art_mode'] : []),
  ];
}

/** The screen a power state shows a person: television is on, art is art, standby and off are both off. */
function screenOf(state: PowerState): 'on' | 'art' | 'off' {
  return state === 'tv' ? 'on' : state === 'art' ? 'art' : 'off';
}

/**
 * The screen a goal will show once reached, for the optimistic display. Null when the destination is not fixed (just
 * waking, or art off that leaves a dark TV dark): those show the real reading rather than a guess.
 */
function goalScreen(goal: Goal): 'on' | 'art' | 'off' | null {
  switch (goal.to) {
    case 'standby':
      return 'off';
    case 'art':
      return 'art';
    case 'app':
      return 'on';
    case 'tv':
      return goal.wake === false ? null : 'on';
    case 'awake':
      return null;
  }
}

/** The device Homey adds for a TV found at pairing; its capabilities follow the TV's detected features. */
export function pairingDevice(
  id: string,
  address: string,
  features: Features,
  resolvedMac: string | null,
) {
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
export function memoryHost(
  capabilities: readonly string[],
  store: Record<string, unknown>,
): TvHost {
  return {
    hasCapability: (capability) => capabilities.includes(capability),
    getCapabilityValue: () => null,
    setCapabilityValue: async () => undefined,
    getStoreValue: (key) => store[key] ?? null,
    setStoreValue: async (key, value) => {
      store[key] = value;
    },
    getSetting: () => null,
    getAvailable: () => true,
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

/**
 * The date message pictures are uploaded with. No photo has it, so the app knows the leftovers of a message by it
 * (after a restart, or a TV that was off when the message's time was up) and clears them without anyone's help.
 */
export const MESSAGE_IMAGE_DATE = '2099:01:01 00:00:00';
const MY_PHOTOS = 'MY-C0002';

/** What a Frame takes, as read and written on a 2022 Frame (docs/protocol.md). */
export const SLIDESHOW_MINUTES: readonly number[] = [0, 15, 60, 720, 1440, 10080];
/**
 *
 */
export const SLIDESHOW_CATEGORIES: readonly string[] = ['MY-C0002', 'MY-C0004'];
/**
 *
 */
export const MOTION_TIMERS: readonly string[] = ['off', '5', '15', '30', '60', '120', '240'];
/**
 *
 */
export const MOTION_SENSITIVITIES: readonly string[] = ['1', '2', '3'];
/**
 * Passepartouts for several photos composed into one. On one photo a 2022 Frame keeps them for good: change_matte
 * then changes only their colour, so they are not offered for a single photo (docs/protocol.md).
 */
export const LAYOUT_MATTES: readonly string[] = ['panoramic', 'triptych', 'mix', 'squares'];

/** The art widget's view of a Frame: its own photos, the artwork on show, and what can be set. */
export interface ArtGallery {
  readonly artMode: boolean;
  readonly current: { readonly id: string; readonly matte: string };
  /** The person's own uploads first, then Samsung's pieces; only Samsung's can be favourites on a 2022 Frame. */
  readonly pieces: readonly {
    readonly id: string;
    readonly own: boolean;
    readonly matte: string;
    readonly favourite: boolean;
  }[];
  readonly mattes: {
    readonly types: readonly string[];
    readonly colours: readonly string[];
    readonly swatches: Readonly<Record<string, string>>;
  };
  readonly filters: readonly string[];
  /** Where each mount's windows sit, for drawing it (lib/mounts.mts). */
  readonly mounts: Readonly<Record<string, Mount>>;
  readonly options: {
    readonly colourTemperature: number;
    readonly motionTimer: string;
    readonly motionSensitivity: string;
    readonly brightnessSensor: boolean;
    readonly slideshow: Slideshow;
  };
}

/** The person's own uploads carry MY_F… (MY-F… on older Frames); Samsung's own art carries SAM-…. */
export function isOwnUpload(contentId: string): boolean {
  return /^MY[_-]F/.test(contentId);
}

/** How long a look at the TV's apps is shared with the Configure page, and with the poll that names the app on screen. */
const APP_LISTING_LIFETIME = 60_000;
const INSTALLED_APPS_LIFETIME = 60 * 60_000;

/**
 *
 */
export class TvController {
  state: PowerState = 'off';
  /** Whether the TV has been read since the controller started; until then `state` says nothing. */
  private seen = false;
  /** When the TV was last powered off, for the power-on cooldown that follows it. */
  private poweredOffAt = -Infinity;
  /**
   * The goal the capabilities show while a transition is under way: set the moment a goal is asked for, held until a
   * reading confirms the TV reached it (then cleared, so the real reading shows) or replaced by a newer goal. A goal
   * that fails stays held, so the widget keeps showing it with the error rather than snapping back.
   */
  private displayGoal: Goal | null = null;
  /** The known app on screen while the TV shows television; null when it is not a known app or unknown. */
  app: TvApp | null = null;
  artwork: Artwork | null = null;

  private readonly tv: SamsungTv;
  private readonly host: TvHost;
  private readonly options: TvControllerOptions;
  private polling: Promise<void> | null = null;
  /** Moves the TV between states (lib/states.mts); capabilities, Flow cards and widgets all go through it. */
  private readonly transitions;
  /** The apps the TV listed last, for naming the apps chosen from that list. */
  private listedApps: TvApp[] = [];
  /** The last look at the TV's apps, shared by requests within a minute of it, as a look takes seconds. */
  private appListing: { at: number; apps: Promise<TvApp[]> } | null = null;
  /** Whether message leftovers were cleared since the TV last came on, and the message on show now. */
  private swept = false;
  /** The artworks, mattes and filters the TV last listed for the art widget; requests are checked against them. */
  private gallery: {
    artworks: Set<string>;
    photos: string[];
    mattes: ArtGallery['mattes'];
    filters: readonly string[];
    /** The layout passepartout each photo carries, if any: its colour can change, its layout cannot. */
    layouts: Map<string, string>;
  } | null = null;
  private readonly thumbnails = new Map<string, string>();
  /** The TV refused the permission Homey holds; the device stays unavailable until Repair asks again. */
  private refused = false;
  private messageOnShow: string | null = null;
  /** Takes the message on show down, as its time running out does; runs once, whichever comes first. */
  private messageEnd: (() => Promise<void>) | null = null;

  /** Mirrors one TV into its Homey device, and moves the TV through the transition machine. */
  constructor(tv: SamsungTv, host: TvHost, options: TvControllerOptions) {
    this.tv = tv;
    this.host = host;
    this.options = options;
    this.transitions = createActor(
      transitionMachine({
        now: () => options.now(),
        sleep: (milliseconds) => options.sleep(milliseconds),
        read: (goal) => this.readState(goal),
        take: (step, goal) => this.take(step, goal),
        restart: () => this.ipControlPower('reboot'),
        awaitRestart: () => this.awaitRestart(),
        translate: (key) => options.translate(key),
      }),
    );
    // Transitioning is true while the machine moves the TV through states toward a goal; the poll mirrors where it
    // got to once it rests again, confirming or (on failure) holding the goal the capabilities already show
    let transitioning = false;
    this.transitions.subscribe((snapshot) => {
      const resting = snapshot.matches('idle');
      if (transitioning !== !resting) {
        transitioning = !resting;
        this.set('transitioning', transitioning);
        if (resting) void this.poll();
      }
    });
    this.transitions.start();
    tv.on('token', (token) => {
      this.store('token', token);
    });
    tv.on('art', (message) => {
      if (message.event === 'art_mode_changed') {
        void this.poll();
      } else if (
        ARTWORK_EVENTS.has(message.event) &&
        typeof message.body['content_id'] === 'string'
      ) {
        this.noteArtwork(message.body as unknown as Artwork);
      }
    });
  }

  /** Closes the connections to the TV. */
  close(): void {
    this.tv.close();
  }

  /** Reads what the TV supports; it has to be on. */
  detectFeatures(): Promise<Features> {
    return this.tv.detectFeatures();
  }

  /** Homey's translation of a key in the app's locales. */
  translate(key: string): string {
    return this.options.translate(key);
  }

  private has(capability: string): boolean {
    return this.host.hasCapability(capability);
  }

  private set(capability: string, value: boolean | number | string): void {
    if (this.has(capability))
      this.host.setCapabilityValue(capability, value).catch((error: unknown) => {
        this.host.error(error);
      });
  }

  /** Mirrors a screen (the real reading, or the goal while a transition is under way) onto the shown capabilities. */
  private showScreen(screen: 'on' | 'art' | 'off'): void {
    this.set('art_mode', screen === 'art');
    // one step of the ladder each: On and Power for television, Art for art
    this.set('onoff', screen === 'on');
    this.set('remote_power', screen === 'on');
    this.set('remote_art', screen === 'art');
    // standby and powered down are both off for a person: neither shows anything, and only standby can be chosen
    this.set('screen', screen);
  }

  private store(key: string, value: unknown): void {
    this.host.setStoreValue(key, value).catch((error: unknown) => {
      this.host.error(error);
    });
  }

  /**
   * A button on the device's button page. Power and Art are stateful: Power is lit while the TV is on,
   * Art while it shows art; pressing a lit one switches the TV off, or Art back to television.
   */
  async press(button: string, value: boolean): Promise<void> {
    if (button === 'remote_art') return this.setArtMode(value);
    if (button === 'remote_power') return this.setOn(value);
    if (isAppButton(button)) {
      const apps = (this.host.getStoreValue('remoteApps') ?? []) as TvApp[];
      const app = apps.find(
        (candidate) => remoteAppButtons([candidate]).capabilities[0] === button,
      );
      // an app button is lit while its app is on screen; pressing it lit closes the app
      if (app) await (value ? this.launchApp(app) : this.tv.closeApp(app.id));
      return;
    }
    const key = REMOTE_KEYS[button];
    if (key) await this.tv.key(key);
  }

  /**
   * The apps on offer for a button of their own: the TV's, while it is on, and those chosen before,
   * which stay on offer while it is off. `listed` says whether the TV was on to list its apps.
   */
  async remoteAppChoice(): Promise<{ apps: TvApp[]; chosen: string[]; listed: boolean }> {
    const chosen = (this.host.getStoreValue('remoteApps') ?? []) as TvApp[];
    const on = await this.tv.info().then(
      (info) => derivePowerState(info, null) === 'tv',
      () => false,
    );
    if (on) this.listedApps = await this.installedApps(APP_LISTING_LIFETIME);
    const listed = on ? this.listedApps : [];
    const added = (this.host.getStoreValue('addedApps') ?? []) as TvApp[];
    const apps = [...listed, ...added, ...chosen].filter(
      (app, index, all) => all.findIndex((one) => one.id === app.id) === index,
    );
    return { apps, chosen: chosen.map((app) => app.id), listed: on };
  }

  /**
   * Adds an app the TV's list does not show, from the address of its page in Samsung's TV app catalogue or its id.
   * The TV says whether it has the app and what it is called; Homey itself never asks Samsung.
   */
  async addApp(address: string): Promise<TvApp> {
    const id = appIdFrom(address);
    if (!id) throw new Error(this.options.translate('apps.not_an_app'));
    if (!(await this.powered())) throw new Error(this.options.translate('apps.add_needs_tv'));
    const app = await this.tv.installedApp(id);
    if (!app) throw new Error(this.options.translate('apps.not_installed'));
    const added = (this.host.getStoreValue('addedApps') ?? []) as TvApp[];
    await this.host.setStoreValue('addedApps', [...added.filter((one) => one.id !== app.id), app]);
    return app;
  }

  /** The TV's installed apps, looked at again once the last look is older than `lifetime`; an empty look is not kept. */
  private async installedApps(lifetime: number): Promise<TvApp[]> {
    if (!this.appListing || this.options.now() - this.appListing.at > lifetime) {
      this.appListing = { at: this.options.now(), apps: this.tv.apps().catch(() => []) };
    }
    const listing = this.appListing;
    const apps = await listing.apps;
    if (apps.length === 0 && this.appListing === listing) this.appListing = null;
    return apps;
  }

  /** The apps behind the ids chosen; a name comes from the TV, an earlier choice or the known apps, never from the request. */
  remoteAppsFor(ids: readonly string[]): TvApp[] {
    const named = [
      ...this.listedApps,
      ...((this.host.getStoreValue('addedApps') ?? []) as TvApp[]),
      ...((this.host.getStoreValue('remoteApps') ?? []) as TvApp[]),
      ...KNOWN_APPS,
    ];
    return ids.flatMap((id) => named.find((app) => app.id === id) ?? []);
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
    // a transition reads the TV itself, and polls when it is done
    if (this.driving) return Promise.resolve();
    this.polling ??= this.refresh().finally(() => {
      this.polling = null;
    });
    return this.polling;
  }

  private async refresh(): Promise<void> {
    const info = await this.tv.info();
    // a heavy app (DRTV) can block the REST body though the TV is on; a null read with the port still open is on, not off
    if (!info && (this.state === 'tv' || this.state === 'art') && (await this.tv.reachable()))
      return;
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
    // a TV is available whether it is on, in standby or off the network, also after Homey's discovery lost it
    // (a TV in deep standby, or restarting), so Homey can always switch it on; only a TV that refused its
    // permission is unavailable, until Repair asks again
    if (!this.refused && this.pairing.paired && !this.host.getAvailable())
      await this.host.setAvailable();
    const previous = this.state;
    this.state = derivePowerState(info, artMode);
    this.seen = true;
    // a goal is shown until a reading confirms the TV reached it; then the real reading takes over. A goal that did
    // not land stays held, so the widget keeps it with the error rather than snapping back to the state left behind.
    const real = screenOf(this.state);
    if (this.displayGoal && goalScreen(this.displayGoal) === real) this.displayGoal = null;
    this.showScreen(this.displayGoal ? (goalScreen(this.displayGoal) ?? real) : real);
    if (!powered) {
      this.swept = false;
      await this.refreshApps();
      return;
    }

    // each part below fails on its own: a TV that lacks or refuses one keeps the others
    await Promise.all([
      this.refreshVolume(),
      this.state === 'tv' ? this.refreshInput() : undefined,
      this.refreshApps(),
      this.state === 'art' && (previous !== 'art' || !this.artwork) ? this.refreshArt() : undefined,
      this.has('art_mode') && !this.swept ? this.sweepMessages().catch(() => undefined) : undefined,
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

  /**
   * Names the known app on screen, and lights the button of a chosen one. The TV does not say which app is in front;
   * it answers for one app at a time, so the chosen, added and installed known apps are each asked in turn.
   */
  private async refreshApps(): Promise<void> {
    const chosen = (this.host.getStoreValue('remoteApps') ?? []) as TvApp[];
    const buttons = chosen
      .map((app) => ({ app, button: remoteAppButtons([app]).capabilities[0] ?? '' }))
      .filter(({ button }) => this.has(button));
    if (this.state !== 'tv') {
      this.app = null;
      for (const { button } of buttons) this.set(button, false);
      return;
    }
    const added = (this.host.getStoreValue('addedApps') ?? []) as TvApp[];
    const candidates = [
      ...chosen,
      ...added,
      ...(await this.installedApps(INSTALLED_APPS_LIFETIME)),
    ].filter((app, index, all) => all.findIndex((one) => one.id === app.id) === index);
    const visible = new Map<string, boolean | undefined>();
    // one at a time, as the TV drops connections when asked many things at once (docs/protocol.md, App probe)
    for (const app of candidates) visible.set(app.id, await this.tv.appVisible(app.id));
    // a dropped answer keeps a light, and the app named, until the TV answers again
    for (const { app, button } of buttons) {
      const lit = visible.get(app.id);
      if (lit !== undefined) this.set(button, lit);
    }
    const onScreen = candidates.find((app) => visible.get(app.id) === true) ?? null;
    if (onScreen || !this.app || visible.get(this.app.id) !== undefined) this.app = onScreen;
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

  /** Which permissions Homey holds: the TV's own, and IP Control's on a TV that has it. */
  get pairing(): Pairing {
    return {
      paired: this.tv.token !== null || !this.tv.secure,
      ipControl: !this.has('media_input')
        ? 'unsupported'
        : this.tv.ipControlToken
          ? 'paired'
          : 'unpaired',
    };
  }

  /** Without the TV's permission the device is unavailable; it never puts a prompt on the TV by itself. */
  private async paired(): Promise<boolean> {
    if (this.pairing.paired) return true;
    await this.needsRepair();
    return false;
  }

  private async needsRepair(): Promise<void> {
    this.refused = true;
    await this.host.setUnavailable(this.options.translate('pair.repair_needed'));
  }

  /** Puts the Allow prompt on the TV and waits for the answer. Forgets any permission it had. */
  async pairAgain(): Promise<void> {
    if (!(await this.powered())) {
      // the prompt shows only on a TV that is on; IP Control wakes it, while the power key would need the very
      // permission being asked for
      if (!this.tv.ipControlToken) throw new Error(this.options.translate('pair.tv_not_on'));
      await this.reachThen({ to: 'awake' }).catch(() => {
        throw new Error(this.options.translate('pair.tv_not_on'));
      });
    }
    this.tv.token = null;
    this.tv.close();
    try {
      await this.tv.pair();
    } catch (error) {
      throw new Error(
        this.options.translate(
          (error as TvError).code === 'unauthorized' ? 'pair.denied' : 'pair.not_allowed',
        ),
        { cause: error },
      );
    }
    this.refused = false;
    await this.host.setAvailable();
    await this.poll();
  }

  /** Puts the IP Control prompt on the TV, which must show television. */
  async pairIpControl(): Promise<void> {
    // the IP Control prompt shows only on television (docs/protocol.md): television first
    await this.reachThen({ to: 'tv' }).catch(() => {
      throw new Error(this.options.translate('pair.ip_control_needs_tv_mode'));
    });
    await this.host.setStoreValue('ipControlToken', await this.tv.pairIpControl());
  }

  // --- Power ---

  private async powered(): Promise<boolean> {
    return derivePowerState(await this.tv.info(), null) === 'tv';
  }

  /**
   * On is the top of the ladder (off, standby, art, on): television. A Frame showing art is taken up to it, and off
   * takes a TV down to standby from either; a TV that is off already stays off, as the power key toggles.
   */
  async setOn(on: boolean): Promise<void> {
    return this.reach(on ? { to: 'tv' } : { to: 'standby' });
  }

  /** The Screen picker: a step of the ladder, off (standby), art or on (television). */
  async setScreen(step: string): Promise<void> {
    if (step === 'art') return this.reach({ to: 'art' });
    return this.reach(step === 'on' ? { to: 'tv' } : { to: 'standby' });
  }

  /** Turns the TV on from standby or from powered down, then into the screen mode asked for. */
  async turnOn(mode: ScreenMode | null): Promise<void> {
    return this.reach(mode && this.has('art_mode') ? { to: mode } : { to: 'tv' });
  }

  /** Opens a web page in the TV's browser, from any state: television first. */
  async openUrl(url: string): Promise<void> {
    await this.reachThen({ to: 'tv' });
    await this.tv.openUrl(url);
  }

  /** Plays a media address on the TV's media renderer, from any state: television first. */
  async playUrl(url: string, options: { mimeType: string; title: string }): Promise<void> {
    await this.reachThen({ to: 'tv' });
    await this.tv.playUrl(url, options);
  }

  /** Opens an app from any state; a TV in standby is woken first. */
  async launchApp(app: Pick<TvApp, 'id' | 'type'>): Promise<void> {
    return this.reach({ to: 'app', app });
  }

  /** Takes the TV down to standby, from art or from television. */
  async turnOff(): Promise<void> {
    return this.reach({ to: 'standby' });
  }

  /** Art mode on a Frame: on takes it to art from anywhere; off takes it from art to television, and leaves a dark TV dark. */
  async setArtMode(on: boolean): Promise<void> {
    // a dark TV has no art to leave, and an art request sent in standby changes what a 2022 Frame wakes into (the Art
    // Store after "off", a dark screen after "on"; docs/protocol.md), so art off leaves it dark; the goal is queued at
    // once, so quick presses keep their order
    return this.reach(on ? { to: 'art' } : { to: 'tv', wake: false });
  }

  /**
   * Moves the TV to a goal one step at a time (lib/states.mts): it reads the state, takes the next step,
   * lets the TV settle and reads again, until it arrives. One transition runs at a time, so a widget and a
   * Flow at once never interleave their steps; the poll waits for it.
   */
  reach(goal: Goal): Promise<void> {
    return this.reachThen(goal).finally(() => this.poll());
  }

  /**
   * The transition alone; the poll that mirrors where it got to follows without being waited for. Quick presses do
   * not queue up: the newest goal replaces any still waiting, and takes over from the one under way after its step.
   * The goal is sent at once, before anything is awaited, so presses keep their order.
   */
  private reachThen(goal: Goal): Promise<void> {
    // show where the TV is heading at once; the poll on arrival confirms it, a failure holds it with its error
    const screen = goalScreen(goal);
    if (screen) {
      this.displayGoal = goal;
      this.showScreen(screen);
    }
    return new Promise((resolve, reject) => {
      this.transitions.send({
        type: 'goal',
        goal,
        watched: this.seen ? this.state === 'tv' : null,
        waiter: { resolve, reject },
      });
    });
  }

  /** Whether a transition is moving the TV now; the poll leaves the TV to it. */
  private get driving(): boolean {
    return !this.transitions.getSnapshot().matches('idle');
  }

  /**
   * A hardware wait under way with a known length, for the widget to count down: the power-on cooldown after a power
   * off. `remainingMs` is measured now, so the widget needs no clock of the TV's; null when no such wait is on.
   */
  get wait(): { remainingMs: number; totalMs: number } | null {
    const remaining = this.poweredOffAt + POWER_ON_COOLDOWN - this.options.now();
    return remaining > 0 ? { remainingMs: remaining, totalMs: POWER_ON_COOLDOWN } : null;
  }

  /** The state as far as the goal needs it; null while the art channel cannot say whether a Frame shows art. */
  private async readState(goal: Goal): Promise<TvState | null> {
    const info = await this.tv.info();
    const power = derivePowerState(info, null);
    if (power !== 'tv') {
      // a heavy app blocks the REST body while it loads; the port staying open means the TV is on, coming up
      if (!info && (await this.tv.reachable())) return { power: 'tv', app: null };
      return { power, app: null };
    }
    if (goal.to === 'app')
      return { power: 'tv', app: (await this.tv.appVisible(goal.app.id)) ? goal.app.id : null };
    if ((goal.to === 'art' || goal.to === 'tv') && this.has('art_mode')) {
      const artMode = await this.tv.artMode().catch(() => null);
      // a silent channel is retried (lib/states.mts); it fails only an art goal, and a television goal reaches best
      // effort, as the channel going quiet is normal on a Frame showing television
      if (artMode === null) return null;
      return { power: artMode ? 'art' : 'tv', app: null };
    }
    return { power: 'tv', app: null };
  }

  private async take(step: Step, goal: Goal): Promise<void> {
    switch (step) {
      // a TV that will not wake is the answer, so its error ends the transition
      case 'wake':
        return this.powerOn();
      case 'art on':
        await this.tv.setArtMode(true).catch(() => undefined);
        return;
      case 'press power':
        return this.tv.key('KEY_POWER');
      case 'launch':
        return goal.to === 'app' ? this.tv.launch(goal.app).catch(() => undefined) : undefined;
      case 'power off':
        // the power-on cooldown counts from here, as the TV ignores a wake for a while after this
        this.poweredOffAt = this.options.now();
        // IP Control can answer "Server error" just after a restart: it is asked a few times before the power key is
        // held, as a held key may power a Frame fully down, out of the network's reach
        for (let attempt = 0; attempt < 3 && this.tv.ipControlToken; attempt++) {
          if (await this.ipControlPower('powerOff')) return;
          await this.options.sleep(SETTLE);
        }
        // a short press only toggles art mode on a Frame
        return this.has('art_mode')
          ? this.tv.hold('KEY_POWER', HOLD_TO_POWER_OFF)
          : this.tv.key('KEY_POWER');
    }
  }

  /**
   * IP Control power on and Wake-on-LAN are safe to repeat and are, every few seconds.
   * The power key toggles, so it goes once only, and only to a TV in standby.
   */
  private async powerOn(): Promise<void> {
    // the TV ignores a power on for a while after a power off; wait that cooldown out first so the wake does not fail
    const cooldownLeft = this.poweredOffAt + POWER_ON_COOLDOWN - this.options.now();
    if (cooldownLeft > 0) await this.options.sleep(cooldownLeft);
    const deadline = this.options.now() + TURN_ON_WITHIN;
    let pressed = false;
    for (let round = 0; this.options.now() < deadline; round++) {
      const info = await this.tv.info();
      if (derivePowerState(info, null) === 'tv') return;
      // woken into a heavy app that blocks REST while it loads: the port is open though the body is not ready
      if (!info && (await this.tv.reachable())) return;
      if (round % WAKE_EVERY === 0) {
        const viaIpControl = await this.ipControlPower('powerOn');
        if (!viaIpControl && info && !pressed) {
          pressed = true;
          await this.tv.key('KEY_POWER').catch(() => undefined);
        }
        const mac = this.host.getStoreValue('mac') as unknown;
        if (typeof mac === 'string') await this.tv.wake(mac).catch(() => undefined);
      }
      await this.options.sleep(LOOK_EVERY);
    }
    throw new Error(this.options.translate('error.did_not_turn_on'));
  }

  /** Waits for a restarting TV to leave the network and to come back to it. */
  private async awaitRestart(): Promise<void> {
    const deadline = this.options.now() + RESTART_WITHIN;
    for (let second = 0; second < 20 && (await this.tv.info()); second += 2)
      await this.options.sleep(2000);
    while (this.options.now() < deadline) {
      if (await this.tv.info()) return;
      await this.options.sleep(5000);
    }
    throw new Error(this.options.translate('error.did_not_turn_on'));
  }

  /** False when IP Control is not paired, switched off on the TV, or holds a token the TV no longer knows. */
  private async ipControlPower(power: 'powerOn' | 'powerOff' | 'reboot'): Promise<boolean> {
    if (!this.tv.ipControlToken) return false;
    try {
      await this.tv.ipControl('powerControl', { power });
      return true;
    } catch {
      return false;
    }
  }

  // --- Messages: a TV has no overlay, so a message replaces the picture for a while ---

  /**
   * Shows the message, and says whether it went up. A TV that is off is left alone, as nobody would see it,
   * unless `wake` asks for it: a Frame then comes on into art and shows the message as an artwork, another
   * TV comes on as it was, and either goes back to standby afterwards if the message is still what it shows.
   */
  async showMessage(text: string, seconds: number, wake = false): Promise<boolean> {
    const woken = !(await this.powered());
    if (woken && !wake) return false;
    // drawn while the TV wakes; the transition is not followed by a poll the message would wait for
    const drawing = this.options.drawMessage(text);
    drawing.catch(() => undefined);
    if (woken) await this.reachThen(this.has('art_mode') ? { to: 'art' } : { to: 'tv' });
    // a Frame woken for the message has just been seen in art
    const artMode = this.has('art_mode') && (woken || (await this.tv.artMode().catch(() => false)));
    const png = await drawing;
    if (artMode) {
      await this.showMessageAsArt(png, seconds, woken);
      return true;
    }
    const url = await this.options.publish(png, 'image/png', 'png', seconds * 1000 + MESSAGE_GRACE);
    await this.tv.playUrl(url, { mimeType: 'image/png', title: text });
    this.endMessageAfter(seconds, async () => {
      // only if the message is still up: by now the TV may play something else
      if ((await this.tv.currentMediaUrl().catch(() => null)) !== url) return;
      await this.tv.stopPlayback();
      if (woken) await this.reach({ to: 'standby' });
    });
    return true;
  }

  /** Takes the message on show down before its time, as its time running out would; false when none is up. */
  async dismissMessage(): Promise<boolean> {
    const end = this.messageEnd;
    if (!end) return false;
    await end();
    return true;
  }

  /** Ends the message after its seconds, or sooner when it is taken down; whichever comes first ends it, once. */
  private endMessageAfter(seconds: number, finish: () => Promise<void>): void {
    let ending: Promise<void> | null = null;
    const end = () => {
      if (this.messageEnd === end) this.messageEnd = null;
      ending ??= finish();
      return ending;
    };
    this.messageEnd = end;
    this.options.later(seconds * 1000, end);
  }

  /** A Frame in art mode shows the message as an artwork, and the artwork before it afterwards. */
  private async showMessageAsArt(png: Buffer, seconds: number, woken = false): Promise<void> {
    const previous = await this.tv.currentArtwork();
    // kept in the device's store, so a sweep after a restart can bring it back
    await this.host.setStoreValue('artBeforeMessage', previous.content_id);
    const message = await this.tv.upload(png, { fileType: 'png', date: MESSAGE_IMAGE_DATE });
    this.messageOnShow = message;
    await this.tv.selectArtwork(message);
    this.endMessageAfter(seconds, async () => {
      this.messageOnShow = null;
      // a TV turned on for the message goes back to standby, unless someone has taken it over meanwhile
      const untouched =
        woken &&
        (await this.tv.artMode().catch(() => false)) &&
        (await this.tv.currentArtwork().catch(() => null))?.content_id === message;
      await this.tv.selectArtwork(previous.content_id).catch(() => undefined);
      // the TV can refuse a delete as busy just after a select (error -10): once more a moment later, and a message
      // picture that stays is cleared by the next sweep
      await this.tv.deleteArtwork(message).catch(async () => {
        await this.options.sleep(1500);
        await this.tv.deleteArtwork(message).catch(() => undefined);
      });
      await this.host.setStoreValue('artBeforeMessage', null);
      if (untouched) await this.reach({ to: 'standby' });
    });
  }

  /**
   * Clears the message pictures left in My Photos, known by their date, once each time the TV is on. A leftover set
   * as the artwork first makes way for the artwork it replaced, or for one of the user's own photos; while the TV
   * shows television that happens without bringing up art.
   */
  private async sweepMessages(): Promise<void> {
    const photos = await this.tv.artworks(MY_PHOTOS);
    const isMessage = (photo: Artwork) => photo.image_date === MESSAGE_IMAGE_DATE;
    const leftovers = photos.filter(
      (photo) => isMessage(photo) && photo.content_id !== this.messageOnShow,
    );
    const current = leftovers.length > 0 ? (await this.tv.currentArtwork()).content_id : null;
    if (leftovers.some((photo) => photo.content_id === current)) {
      const before = this.host.getStoreValue('artBeforeMessage') as string | null;
      const back = before ?? photos.find((photo) => !isMessage(photo))?.content_id;
      if (back) await this.tv.selectArtwork(back, this.state === 'art');
      await this.host.setStoreValue('artBeforeMessage', null);
    }
    for (const leftover of leftovers) await this.tv.deleteArtwork(leftover.content_id);
    this.swept = true;
  }

  // --- The art widget: a Frame's own photos, the artwork on show and what can be set ---

  /** The Frame's artworks, mattes, filters and art settings, as the art widget shows them. */
  async artGallery(): Promise<ArtGallery> {
    const [current, everything, mattes, filters, settings, slideshow] = await Promise.all([
      this.tv.currentArtwork(),
      this.tv.artworks(null),
      this.tv.mattes(),
      this.tv.photoFilters(),
      this.tv.artSettings(),
      this.tv.slideshow(),
    ]).catch(async () => {
      // the TV off, or its art service silent, as a 2022 Frame's can be after a wake (docs/protocol.md)
      const on = await this.tv.info().then(
        (info) => derivePowerState(info, null) === 'tv',
        () => false,
      );
      throw new Error(this.options.translate(on ? 'art.art_silent' : 'art.tv_off'));
    });
    // the TV lists a piece once per category it is in: favourites (MY-C0004) once more
    const favourites = new Set(
      everything
        .filter((artwork) => artwork.category_id === 'MY-C0004')
        .map((artwork) => artwork.content_id),
    );
    const listed = new Map<string, Artwork>();
    for (const artwork of everything) {
      if (
        artwork.image_date === MESSAGE_IMAGE_DATE ||
        (artwork.category_id === 'MY-C0004' && listed.has(artwork.content_id))
      )
        continue;
      if (!listed.has(artwork.content_id) || !listed.get(artwork.content_id)?.matte_id)
        listed.set(artwork.content_id, artwork);
    }
    const ordered = [...listed.values()].sort(
      (a, b) => Number(isOwnUpload(b.content_id)) - Number(isOwnUpload(a.content_id)),
    );
    const pieces = ordered.map((artwork) => ({
      id: artwork.content_id,
      own: isOwnUpload(artwork.content_id),
      matte:
        (artwork.content_id === current.content_id ? current.matte_id : artwork.matte_id) || 'none',
      favourite: favourites.has(artwork.content_id),
    }));
    const own = pieces.filter((piece) => piece.own).map((piece) => piece.id);
    mattes.types = mattes.types.filter((type) => !LAYOUT_MATTES.includes(type));
    const layoutOf = (matte: string | undefined) =>
      LAYOUT_MATTES.find((type) => matte?.toLowerCase().startsWith(`${type}_`));
    const layouts = new Map(
      pieces.flatMap((piece) => {
        const layout = layoutOf(piece.matte);
        return layout ? [[piece.id, layout] as const] : [];
      }),
    );
    const currentLayout = layoutOf(current.matte_id);
    if (currentLayout) layouts.set(current.content_id, currentLayout);
    this.gallery = {
      artworks: new Set([...pieces.map((piece) => piece.id), current.content_id]),
      photos: own,
      mattes,
      filters,
      layouts,
    };
    return {
      artMode: this.state === 'art',
      current: { id: current.content_id, matte: current.matte_id || 'none' },
      pieces,
      mattes,
      filters,
      mounts: MOUNTS,
      options: {
        colourTemperature: Number(settings.color_temperature ?? 0),
        motionTimer: settings.motion_timer ?? 'off',
        motionSensitivity: settings.motion_sensitivity ?? '2',
        brightnessSensor: settings.brightness_sensor_setting === 'on',
        slideshow,
      },
    };
  }

  /** A JPEG data URL of an artwork the TV listed; each is fetched once, as the side socket takes a second. */
  async artThumbnail(id: unknown): Promise<string> {
    const artwork = await this.listedArtwork(id);
    const known = this.thumbnails.get(artwork);
    if (known) return known;
    const image = `data:image/jpeg;base64,${(await this.tv.thumbnail(artwork)).data.toString('base64')}`;
    const oldest = this.thumbnails.size >= 100 ? this.thumbnails.keys().next().value : undefined;
    if (oldest !== undefined) this.thumbnails.delete(oldest);
    this.thumbnails.set(artwork, image);
    return image;
  }

  /** Makes an artwork the one on show; while the TV shows television, without bringing up art. */
  async showArtwork(id: unknown): Promise<void> {
    await this.tv.selectArtwork(await this.listedArtwork(id), this.state === 'art');
  }

  /** Changes an artwork's mount and filter, as far as the TV offers them for that artwork. */
  async setArtworkLook(id: unknown, look: { matte?: unknown; filter?: unknown }): Promise<void> {
    const artwork = await this.listedArtwork(id);
    const gallery = this.gallery;
    if (!gallery) throw this.outOfDate();
    if (look.matte !== undefined) {
      const [type, colour] = typeof look.matte === 'string' ? look.matte.split('_') : [];
      const offered =
        gallery.mattes.types.includes(type ?? '') || gallery.layouts.get(artwork) === type;
      const fits =
        look.matte === 'none' ||
        (offered && type !== 'none' && gallery.mattes.colours.includes(colour ?? ''));
      if (!fits) throw this.outOfDate();
      await this.tv.setMatte(artwork, look.matte as string);
    }
    if (look.filter !== undefined) {
      if (typeof look.filter !== 'string' || !gallery.filters.includes(look.filter))
        throw this.outOfDate();
      await this.tv.setPhotoFilter(artwork, look.filter);
    }
    // the TV keeps the new look but redraws the artwork on show only when it is selected again, as
    // samsung-frame-connect's setMatte does after change_matte
    if ((await this.tv.currentArtwork()).content_id === artwork)
      await this.tv.selectArtwork(artwork, this.state === 'art');
  }

  /** Sets one of the art widget's settings (colour temperature, motion timer and sensitivity, the brightness sensor or the slideshow), when the value is one the TV takes. */
  async setArtOption(key: unknown, value: unknown): Promise<void> {
    if (key === 'colour_temperature' && Number.isInteger(value) && Math.abs(value as number) <= 5) {
      return this.tv.setArtSetting('color_temperature', value as number);
    }
    if (key === 'motion_timer' && MOTION_TIMERS.includes(value as string))
      return this.tv.setArtSetting('motion_timer', value as string);
    if (key === 'motion_sensitivity' && MOTION_SENSITIVITIES.includes(value as string))
      return this.tv.setArtSetting('motion_sensitivity', value as string);
    if (key === 'brightness_sensor' && typeof value === 'boolean')
      return this.tv.setArtSetting('brightness_sensor_setting', value ? 'on' : 'off');
    if (key === 'slideshow' && typeof value === 'object' && value !== null) {
      const { minutes, category, shuffle } = value as Record<string, unknown>;
      if (
        SLIDESHOW_MINUTES.includes(minutes as number) &&
        SLIDESHOW_CATEGORIES.includes(category as string) &&
        typeof shuffle === 'boolean'
      ) {
        return this.tv.setSlideshow({
          minutes: minutes as number,
          category: category as string,
          shuffle,
        });
      }
    }
    throw this.outOfDate();
  }

  /** Adds a JPEG to My Photos and makes it the artwork, shown at once while the TV shows art. */
  async addPhoto(jpeg: Buffer): Promise<string> {
    const id = await this.tv.upload(jpeg, { fileType: 'jpg' });
    this.gallery?.artworks.add(id);
    await this.tv.selectArtwork(id, this.state === 'art');
    return id;
  }

  /**
   * Deletes one of the person's own uploads (MY_F… or MY-F…); one on show first makes way for another of their photos.
   * Samsung's own art (SAM-…), bought or given, is never deleted, even when it sits in My Photos.
   */
  async deletePhoto(id: unknown): Promise<void> {
    if (!this.gallery) await this.artGallery();
    const photos = this.gallery?.photos ?? [];
    if (typeof id !== 'string' || !photos.includes(id) || !isOwnUpload(id)) throw this.outOfDate();
    if ((await this.tv.currentArtwork()).content_id === id) {
      const other = photos.find((photo) => photo !== id);
      if (other) await this.tv.selectArtwork(other, this.state === 'art');
    }
    await this.tv.deleteArtwork(id);
    this.gallery?.artworks.delete(id);
    this.gallery?.photos.splice(photos.indexOf(id), 1);
    this.thumbnails.delete(id);
  }

  /** Marks one of Samsung's pieces as a favourite, or not; a 2022 Frame refuses favourites on the person's own photos. */
  async setArtFavourite(id: unknown, favourite: unknown): Promise<void> {
    const artwork = await this.listedArtwork(id);
    if (isOwnUpload(artwork) || typeof favourite !== 'boolean') throw this.outOfDate();
    await this.tv.setFavourite(artwork, favourite);
  }

  private async listedArtwork(id: unknown): Promise<string> {
    if (!this.gallery) await this.artGallery();
    if (typeof id !== 'string' || !this.gallery?.artworks.has(id)) throw this.outOfDate();
    return id;
  }

  /** A request the TV's lists do not allow: the widget shows what the TV holds now. */
  private outOfDate(): Error {
    return new Error(this.options.translate('art.out_of_date'));
  }

  /** Sets the brightness of the art on show. */
  async setArtBrightness(brightness: number): Promise<void> {
    await this.tv.setArtSetting('brightness', brightness);
    this.set('art_brightness', brightness);
  }

  // --- Volume and input ---

  // With sound on a soundbar or receiver the TV accepts volume requests and ignores them,
  // so both setters read back what the TV kept and show that.

  /** Sets the volume, Homey's fraction of the TV's own steps from 0 to 100. */
  async setVolume(fraction: number): Promise<void> {
    await this.tv.setVolume(fraction * 100);
    const volume = await this.tv.volume();
    this.set('volume_set', volume / 100);
    if (volume !== Math.round(fraction * 100))
      throw new Error(this.options.translate('error.volume_not_applied'));
  }

  /** Mutes the TV, or turns its sound back on. */
  async setMuted(muted: boolean): Promise<void> {
    await this.tv.setMuted(muted);
    const kept = await this.tv.muted();
    this.set('volume_mute', kept);
    if (kept !== muted) throw new Error(this.options.translate('error.volume_not_applied'));
  }

  /** Switches to one of the TV's inputs by IP Control, bringing the TV to television first. */
  async setInput(input: string): Promise<void> {
    if (!this.tv.ipControlToken)
      throw new Error(this.options.translate('error.ip_control_not_paired'));
    // IP Control refuses inputs in art and in standby (docs/protocol.md): television first
    await this.reachThen({ to: 'tv' });
    await this.tv.ipControl('inputSourceControl', { inputSource: input });
    this.set('media_input', input);
  }
}
