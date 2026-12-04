// Drives a real TV with the client, to check the protocol against the set itself.
//   node tools/tv.mts <address> <command> [arguments]
// Tokens are kept in .tv.json, which git ignores.

import { readFile, writeFile } from 'node:fs/promises';

import { SamsungTv } from '../lib/SamsungTv.mts';

const [address, command = 'info', ...rest] = process.argv.slice(2);
if (!address) throw new Error('Usage: node tools/tv.mts <address> <command> [arguments]');

const stateFile = new URL('../.tv.json', import.meta.url);
const state = JSON.parse(await readFile(stateFile, 'utf8').catch(() => '{}')) as {
  token?: string;
  ipControlToken?: string;
};
const save = () => writeFile(stateFile, JSON.stringify(state, null, 2));

const tv = new SamsungTv({
  address,
  token: state.token ?? null,
  ipControlToken: state.ipControlToken ?? null,
  name: 'Homey (test)',
});
tv.on('token', (token) => {
  state.token = token;
  void save();
});

const json = (text: string | undefined) =>
  text ? (JSON.parse(text) as Record<string, unknown>) : {};

const commands: Record<string, () => Promise<unknown>> = {
  info: () => tv.info(),
  features: () => tv.detectFeatures(),
  pair: () => tv.pair(),
  key: () => tv.key(rest[0] ?? 'KEY_HOME'),
  keys: () => tv.keys(rest.join(' ')),
  hold: () => tv.hold(rest[0] ?? 'KEY_POWER', Number(rest[1] ?? 3500)),
  apps: () => tv.apps(),
  volume: async () => ({ volume: await tv.volume(), muted: await tv.muted() }),
  art: () => tv.art(rest[0] ?? 'api_version', json(rest[1]), 15_000),
  'art-mode': () => tv.artMode(),
  'art-settings': () => tv.artSettings(),
  artworks: () => tv.artworks(rest[0] ?? null),
  current: () => tv.currentArtwork(),
  thumbnail: async () => {
    const file = await tv.thumbnail(rest[0] ?? '');
    await writeFile(rest[1] ?? 'thumbnail.jpg', file.data);
    return file.header;
  },
  upload: async () =>
    tv.upload(await readFile(rest[0] ?? ''), {
      fileType: (rest[0] ?? '').endsWith('.png') ? 'png' : 'jpg',
    }),
  'pair-ip': async () => {
    state.ipControlToken = await tv.pairIpControl();
    await save();
    return 'paired';
  },
  ip: () => tv.ipControl(rest[0] ?? 'getTVStates', json(rest[1])),
  play: () => tv.playUrl(rest[0] ?? '', { mimeType: rest[1] ?? 'video/mp4', title: 'Test' }),
  stop: () => tv.stopPlayback(),
  transport: () => tv.transportState(),
  media: () => tv.currentMediaUrl(),
  listen: () =>
    new Promise(() => {
      tv.on('art', (message) => {
        console.log(JSON.stringify(message.body));
      });
      void tv.artMode().then((on) => {
        console.log('art mode', on);
      });
    }),
};

const run = commands[command];
if (!run) throw new Error(`Unknown command ${command}. Known: ${Object.keys(commands).join(', ')}`);
try {
  console.log(JSON.stringify(await run(), null, 2));
} finally {
  if (command !== 'listen') tv.close();
}
