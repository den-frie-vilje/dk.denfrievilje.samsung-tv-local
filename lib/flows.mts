// What each Flow card does. The cards themselves are declared in
// drivers/tv/driver.flow.compose.json; a test keeps the two in step.

import type Homey from 'homey';

import type { ArtSetting, Artwork, SamsungTv, TvApp } from './SamsungTv.mts';
import { isOwnUpload, MESSAGE_IMAGE_DATE } from './TvController.mts';
import type { ScreenMode, TvController } from './TvController.mts';

/** What a card's handler works on; the Homey device provides it. */
export interface FlowContext {
  readonly tv: SamsungTv;
  readonly controller: TvController;
  /** A number from 0 up to, not including, 1. */
  random(): number;
}

type Arguments = Readonly<Record<string, unknown>>;
type FlowAction = (context: FlowContext, args: Arguments) => Promise<void>;
type FlowCondition = (context: FlowContext, args: Arguments) => Promise<boolean>;

/** One row of an autocomplete list, as Homey shows it; the extra fields come back as the argument. */
export interface AutocompleteItem {
  readonly name: string;
  readonly description?: string;
  readonly id: string;
  readonly type?: number;
}

type Autocomplete = (context: FlowContext, query: string) => Promise<AutocompleteItem[]>;

const MY_PHOTOS = 'MY-C0002';
const FAVOURITES = 'MY-C0004';
const APP_LIST_LIFETIME = 5 * 60_000;

const ARTWORK_LIST_LIFETIME = 30_000;

const appLists = new WeakMap<SamsungTv, { readonly at: number; readonly apps: Promise<TvApp[]> }>();
const artworkListCache = new WeakMap<
  SamsungTv,
  { readonly at: number; readonly artworks: Promise<Artwork[]> }
>();

// a card's text and number arguments; an argument of another kind is no text
const text = (args: Arguments, name: string) => {
  const value = args[name];
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
};
const chosen = (args: Arguments, name: string) => args[name] as AutocompleteItem;
const matte = (args: Arguments) =>
  args['matte_type'] === 'none'
    ? 'none'
    : `${text(args, 'matte_type')}_${text(args, 'matte_colour')}`;

/** Asks the TV, as its slideshow or remote may have changed the artwork since Homey last heard. */
async function artworkOnShow({ tv, controller }: FlowContext): Promise<string> {
  try {
    return (await tv.currentArtwork()).content_id;
  } catch (error) {
    if (controller.artwork) return controller.artwork.content_id;
    throw error;
  }
}

function artSetting(setting: ArtSetting, argument: string): FlowAction {
  return ({ tv }, args) => tv.setArtSetting(setting, text(args, argument));
}

async function imageBytes(image: Homey.Image): Promise<{ bytes: Buffer; fileType: string }> {
  const stream = await image.getStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return {
    bytes: Buffer.concat(chunks),
    fileType: stream.contentType === 'image/png' ? 'png' : 'jpg',
  };
}

/** My photos and favourites, read side by side and kept briefly, as autocomplete asks on every keystroke. */
function artworkLists(tv: SamsungTv): Promise<Artwork[]> {
  const listed = artworkListCache.get(tv);
  if (listed && Date.now() - listed.at < ARTWORK_LIST_LIFETIME) return listed.artworks;
  const artworks = Promise.all([tv.artworks(MY_PHOTOS), tv.artworks(FAVOURITES)]).then((lists) =>
    lists.flat(),
  );
  artworkListCache.set(tv, { at: Date.now(), artworks });
  artworks.catch(() => artworkListCache.delete(tv));
  return artworks;
}

function installedApps(tv: SamsungTv): Promise<TvApp[]> {
  const listed = appLists.get(tv);
  if (listed && Date.now() - listed.at < APP_LIST_LIFETIME) return listed.apps;
  const apps = tv.apps();
  appLists.set(tv, { at: Date.now(), apps });
  // an empty list means the TV did not answer; ask again next time
  apps.then(
    (list) => list.length === 0 && appLists.delete(tv),
    () => appLists.delete(tv),
  );
  return apps;
}

/** The Flow cards' actions by card id: what each does with the device and the card's arguments. */
export const actions: Readonly<Record<string, FlowAction>> = {
  send_key: ({ tv }, args) => tv.key(text(args, 'key')),
  send_keys: ({ tv }, args) => tv.keys(text(args, 'keys')),
  send_text: ({ tv }, args) => tv.text(text(args, 'text')),
  launch_app: ({ controller }, args) =>
    controller.launchApp({ id: chosen(args, 'app').id, type: chosen(args, 'app').type ?? 2 }),
  close_app: ({ tv }, args) => tv.closeApp(chosen(args, 'app').id),
  open_url: ({ controller }, args) => controller.openUrl(text(args, 'url')),

  async play_url({ tv, controller }, args) {
    const url = text(args, 'url').trim();
    // the TV's media player fetches http and https only; an RTSP camera needs a relay such as go2rtc
    if (!/^https?:\/\//i.test(url)) throw new Error(controller.translate('error.url_not_playable'));
    await controller.playUrl(url, { mimeType: await tv.mediaType(url), title: 'Homey' });
  },
  stop_playback: ({ tv }) => tv.stopPlayback(),

  async show_message({ controller }, args) {
    const seconds = Number(args['seconds']);
    await controller.showMessage(
      text(args, 'text'),
      Math.min(Math.max(Number.isFinite(seconds) ? seconds : 10, 3), 600),
      args['wake'] === true,
    );
  },

  async hide_message({ controller }) {
    await controller.dismissMessage();
  },

  set_screen: ({ controller }, args) => controller.setScreen(text(args, 'screen')),
  turn_on_in_mode: ({ controller }, args) => controller.turnOn(text(args, 'mode') as ScreenMode),
  set_art_mode: ({ controller }, args) => controller.setArtMode(args['mode'] === 'on'),
  select_artwork: ({ tv }, args) => tv.selectArtwork(chosen(args, 'artwork').id),
  // only the person's own uploads: Samsung's art, bought or given, is never deleted
  async delete_artwork({ tv, controller }, args) {
    const id = chosen(args, 'photo').id;
    if (!isOwnUpload(id)) throw new Error(controller.translate('art.samsung_kept'));
    await tv.deleteArtwork(id);
  },

  async show_next_artwork(context, args) {
    const artworks = await context.tv.artworks(text(args, 'category'));
    const onShowId = await artworkOnShow(context);
    const onShow = artworks.findIndex((artwork) => artwork.content_id === onShowId);
    const others = artworks.filter((_, index) => index !== onShow);
    const step = { next: 1, previous: -1 }[text(args, 'direction')];
    // an artwork from another category is on show: next starts at the first, previous at the last
    const from = onShow >= 0 || step !== -1 ? onShow : 0;
    const next =
      step === undefined
        ? (others[Math.floor(context.random() * others.length)] ?? artworks[0])
        : artworks[(from + step + artworks.length) % artworks.length];
    if (!next) throw new Error(context.controller.translate('error.no_artworks'));
    await context.tv.selectArtwork(next.content_id);
  },

  async upload_artwork(context, args) {
    const image = args['droptoken'] as Homey.Image | null | undefined;
    if (!image) throw new Error(context.controller.translate('error.no_image'));
    const { bytes, fileType } = await imageBytes(image);
    const contentId = await context.tv.upload(bytes, { fileType, matte: matte(args) });
    if (args['show'] === true) await context.tv.selectArtwork(contentId);
  },

  set_matte: async (context, args) =>
    context.tv.setMatte(await artworkOnShow(context), matte(args)),
  set_photo_filter: async (context, args) =>
    context.tv.setPhotoFilter(await artworkOnShow(context), text(args, 'filter')),
  set_favourite: async (context, args) =>
    context.tv.setFavourite(await artworkOnShow(context), args['favourite'] === 'on'),

  set_art_brightness: ({ controller }, args) =>
    controller.setArtBrightness(Number(args['brightness'])),
  set_art_colour_temperature: artSetting('color_temperature', 'colour_temperature'),
  set_motion_timer: artSetting('motion_timer', 'minutes'),
  set_motion_sensitivity: artSetting('motion_sensitivity', 'sensitivity'),
  set_brightness_sensor: artSetting('brightness_sensor_setting', 'enabled'),
  set_slideshow: ({ tv }, args) =>
    tv.setSlideshow({
      minutes: Number(args['minutes']),
      category: text(args, 'category'),
      shuffle: args['shuffle'] === true,
    }),
};

/** The Flow cards' conditions by card id: whether each holds for the device and the card's arguments. */
export const conditions: Readonly<Record<string, FlowCondition>> = {
  app_is_running: ({ tv }, args) => tv.appRunning(chosen(args, 'app').id),
  power_state_is: async ({ controller }, args) => controller.state === args['state'],
  art_mode_is_on: async ({ controller }) => controller.state === 'art',
};

/** Listeners for autocomplete arguments, by argument name. */
export const autocompletes: Readonly<Record<string, Autocomplete>> = {
  async app({ tv }, query) {
    const apps = await installedApps(tv);
    return apps
      .filter((app) => app.name.toLowerCase().includes(query.toLowerCase()))
      .map((app) => ({ name: app.name, id: app.id, type: app.type }));
  },

  /** The person's own uploads, the only art a Flow may delete. */
  async photo({ tv }, query) {
    const artworks = await tv.artworks(null);
    return [
      ...new Set(
        artworks
          .filter(
            (artwork) =>
              isOwnUpload(artwork.content_id) && artwork.image_date !== MESSAGE_IMAGE_DATE,
          )
          .map((artwork) => artwork.content_id),
      ),
    ]
      .filter((id) => id.toLowerCase().includes(query.toLowerCase()))
      .map((id) => ({ name: id, id }));
  },

  async artwork({ tv }, query) {
    const artworks = await artworkLists(tv);
    return artworks
      .filter(
        (artwork, index) =>
          artworks.findIndex((other) => other.content_id === artwork.content_id) === index,
      )
      .filter((artwork) => artwork.content_id.toLowerCase().includes(query.toLowerCase()))
      .map((artwork) => ({
        name: artwork.content_id,
        description: [artwork.width && `${artwork.width} × ${artwork.height}`, artwork.image_date]
          .filter(Boolean)
          .join(', '),
        id: artwork.content_id,
      }));
  },
};
