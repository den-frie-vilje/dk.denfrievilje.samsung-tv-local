// Walks a TV through its states one command at a time, for a person at the TV to say what the screen shows.
// Each run sends one command, waits for the TV to settle, and records everything the TV reports, with the
// fields of its REST answer that changed since the last run. Readings are appended to .tv-states.jsonl.
//
//   node tools/states.mts <address> <command> [argument]
//
// Raw commands, one request each: read, art-on, art-off, ip-on, ip-off, wol, key <KEY_…>, hold <KEY_…>,
// launch <app> (ed.apps.launch), post <app> (POST to the app's REST address), input <source> (IP Control),
// show <content id>, mute, unmute. An app is Browser, YouTube or Netflix.
// The app's own transitions (lib/TvController.mts): app-on, app-pair, app-on-art, app-on-tv, app-art, app-tv, app-off, app-launch <app>,
// app-burst <goal,goal,…> (fired at once; goals art, tv, off, on, Browser, Netflix), app-message <seconds> (a message that turns the TV on for itself, waited out to its end).

import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

import { SamsungTv } from '../lib/SamsungTv.mts';
import { drawPng, messageSvg } from '../lib/message.mts';
import { memoryHost, TvController } from '../lib/TvController.mts';

const [address, command = 'read', argument] = process.argv.slice(2);
if (!address) throw new Error('Usage: node tools/states.mts <address> <command> [argument]');

const stateFile = new URL('../.tv.json', import.meta.url);
const state = JSON.parse(await readFile(stateFile, 'utf8').catch(() => '{}')) as {
  token?: string;
  ipControlToken?: string;
};
const tv = new SamsungTv({
  address,
  token: state.token ?? null,
  ipControlToken: state.ipControlToken ?? null,
  name: 'Homey (test)',
});
// a token the TV hands out after Allow is kept, as tools/tv.mts and the app keep theirs; the next run would ask again
const saving: Promise<void>[] = [];
tv.on('token', (token) => {
  state.token = token;
  saving.push(writeFile(stateFile, JSON.stringify(state, null, 2)));
});
const log = new URL('../.tv-states.jsonl', import.meta.url);
const raw = tv as unknown as {
  art(request: string): Promise<Record<string, unknown>>;
  appRequest(id: string, method: string): Promise<Record<string, unknown>>;
};

const APPS = { Browser: '3202010022079', YouTube: '111299001912', Netflix: '3201907018807' };
const SETTLE = 6000;
const app = (name: string | undefined) => {
  const id = APPS[name as keyof typeof APPS];
  if (!id) throw new Error(`Unknown app ${name}. Known: ${Object.keys(APPS).join(', ')}`);
  return id;
};

const attempt = async <T,>(read: () => Promise<T>) => {
  try {
    return await Promise.race([read(), sleep(8000).then(() => 'no answer in 8 s')]);
  } catch (error) {
    return `error: ${(error as Error).message}`;
  }
};

/** What a message leaves to do after its time; the tool waits for it before reading the TV. */
const afterwards: Promise<void>[] = [];

function controller(mac: string | null): TvController {
  const host = memoryHost(
    ['onoff', 'remote_power', 'remote_art', 'art_mode', 'media_input'],
    mac ? { mac } : {},
  );
  return new TvController(tv, host, {
    sleep: (milliseconds) => sleep(milliseconds).then(() => undefined),
    now: () => Date.now(),
    onArtworkChanged: () => undefined,
    translate: (key) => key,
    drawMessage: (text) => drawPng(messageSvg(text)),
    publish: () =>
      Promise.reject(
        new Error('A message on television needs the Homey to serve it; test in art mode.'),
      ),
    later: (milliseconds, run) => {
      afterwards.push(sleep(milliseconds).then(run));
    },
  });
}

const rest = async () => (await tv.info()) as Record<string, unknown> | null;
const wifiMac = (await rest())?.['wifiMac'];
const mac = typeof wifiMac === 'string' && wifiMac !== '' ? wifiMac : null;

const commands: Record<string, () => Promise<unknown>> = {
  read: async () => 'nothing sent',
  'art-on': () => tv.setArtMode(true),
  'art-off': () => tv.setArtMode(false),
  'ip-on': () => tv.ipControl('powerControl', { power: 'powerOn' }),
  'ip-off': () => tv.ipControl('powerControl', { power: 'powerOff' }),
  'ip-reboot': () => tv.ipControl('powerControl', { power: 'reboot' }),
  wol: () => (mac ? tv.wake(mac) : Promise.reject(new Error('no MAC address known'))),
  key: () => tv.key(argument ?? 'KEY_RETURN'),
  hold: () => tv.hold(argument ?? 'KEY_POWER', 3500),
  launch: () => tv.launch({ id: app(argument), type: 2 }),
  post: () => raw.appRequest(app(argument), 'POST'),
  input: () => tv.ipControl('inputSourceControl', { inputSource: argument ?? 'HDMI1' }),
  show: () => tv.selectArtwork(argument ?? '', true),
  mute: () => tv.setMuted(true),
  unmute: () => tv.setMuted(false),
  'app-on': () => controller(mac).setOn(true),
  // the Allow prompt through the state machine: a TV in standby is woken by IP Control first, as the prompt shows only
  // on a TV that is on; the token it hands out is kept
  'app-pair': () => controller(mac).pairAgain(),
  'app-on-art': () => controller(mac).turnOn('art'),
  'app-on-tv': () => controller(mac).turnOn('tv'),
  'app-art': () => controller(mac).setArtMode(true),
  'app-tv': () => controller(mac).setArtMode(false),
  'app-off': () => controller(mac).setOn(false),
  'app-launch': () => controller(mac).launchApp({ id: app(argument), type: 2 }),
  'app-burst': async () => {
    // app-burst art,tv,off,on,Browser,Netflix: fired at once on one controller, as quick presses in the widget arrive;
    // transitions run in order, so the screen should end on the last
    const burst = controller(mac);
    const goal = (name: string) =>
      (
        ({
          art: () => burst.setArtMode(true),
          tv: () => burst.setArtMode(false),
          off: () => burst.setOn(false),
          on: () => burst.setOn(true),
        }) as Record<string, () => Promise<void>>
      )[name] ?? (() => burst.launchApp({ id: app(name), type: 2 }));
    const started = Date.now();
    const results = await Promise.all(
      (argument ?? '').split(',').map((name) =>
        goal(name)().then(
          () => `${name} ok`,
          (error: unknown) => `${name} ${error instanceof Error ? error.message : String(error)}`,
        ),
      ),
    );
    return { results, seconds: (Date.now() - started) / 1000 };
  },
  'app-message': async () => {
    // app-message <seconds>[,<take down after seconds>[,<text>]]
    const [seconds = '10', after = '', ...words] = (argument ?? '10').split(',');
    const takeDown = after === '' ? undefined : Number(after);
    const started = Date.now();
    const messenger = controller(mac);
    const shown = await messenger.showMessage(
      words.join(',') || 'Test fra Homey',
      Number(seconds),
      true,
    );
    const up = Date.now() - started;
    if (takeDown !== undefined) {
      await sleep(takeDown * 1000);
      return { shown, upAfterMilliseconds: up, takenDown: await messenger.dismissMessage() };
    }
    await Promise.all(afterwards);
    return { shown, upAfterMilliseconds: up };
  },
};
const run = commands[command];
if (!run) throw new Error(`Unknown command ${command}. Known: ${Object.keys(commands).join(', ')}`);

// a command runs to its end, as the app's transitions take longer than a reading may
const sent = await run().catch((error: unknown) => `error: ${(error as Error).message}`);
if (command !== 'read') await sleep(SETTLE);

const device = await rest();
const reading = {
  at: new Date().toISOString(),
  command: argument ? `${command} ${argument}` : command,
  answer: sent ?? 'done',
  power: device ? (device['PowerState'] ?? '(none)') : 'no answer',
  art: await attempt(async () => (await raw.art('get_artmode_status'))['value']),
  artwork: await attempt(async () => (await raw.art('get_current_artwork'))['content_id']),
  artSettings: await attempt(() => tv.artSettings()),
  ipControl: await attempt(() => tv.ipControl('getTVStates')),
  muted: await attempt(() => tv.muted()),
  apps: Object.fromEntries(
    await Promise.all(
      Object.entries(APPS).map(async ([name, id]) => {
        const status = await attempt(() => raw.appRequest(id, 'GET'));
        return [
          name,
          typeof status === 'object'
            ? `running ${JSON.stringify(status['running'])}, visible ${JSON.stringify(status['visible'])}`
            : status,
        ] as const;
      }),
    ),
  ),
  device,
};

// what changed in the REST answer since the last reading, to find a field that tells one screen from another
const previous = (await readFile(log, 'utf8').catch(() => ''))
  .trim()
  .split('\n')
  .filter(Boolean)
  .pop();
const before = previous
  ? ((JSON.parse(previous) as { device: Record<string, unknown> | null }).device ?? {})
  : {};
const changed = Object.keys({ ...before, ...(device ?? {}) })
  .filter((key) => JSON.stringify(before[key]) !== JSON.stringify(device?.[key]))
  .map((key) => `${key}: ${JSON.stringify(before[key])} → ${JSON.stringify(device?.[key])}`);

await Promise.all(saving);
await appendFile(log, `${JSON.stringify(reading)}\n`);
console.log(JSON.stringify({ ...reading, device: undefined, restChanged: changed }, null, 2));
tv.close();
