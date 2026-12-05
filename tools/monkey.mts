// Drives one long-lived TvController (the state machine the app runs) against a real TV and checks, by the TV's own
// reports, that it reaches each goal and survives bursts of overlapping goals the way quick widget presses arrive.
// No camera, no sound. It leaves the TV in standby.
//
//   node tools/monkey.mts <address> [monkey rounds] [seed]

import { setTimeout as sleep } from 'node:timers/promises';
import { readFile, writeFile } from 'node:fs/promises';

import { derivePowerState } from '../lib/protocol.mts';
import { UNREADABLE_APPS } from '../lib/knownApps.mts';
import { drawPng, messageSvg } from '../lib/message.mts';
import { SamsungTv } from '../lib/SamsungTv.mts';
import { memoryHost, TvController } from '../lib/TvController.mts';

const address = process.argv[2] ?? '192.168.2.214';
const rounds = Number(process.argv[3] ?? '30');
let seed = Number(process.argv[4] ?? '1');
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const pick = <T,>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T;

const stateFile = new URL('../.tv.json', import.meta.url);
const saved = JSON.parse(await readFile(stateFile, 'utf8').catch(() => '{}')) as {
  token?: string;
  ipControlToken?: string;
};
const tv = new SamsungTv({
  address,
  token: saved.token ?? null,
  ipControlToken: saved.ipControlToken ?? null,
  name: 'Homey (test)',
});
tv.on('token', (token) => {
  saved.token = token;
  void writeFile(stateFile, JSON.stringify(saved, null, 2));
});

const info = (await tv.info()) as Record<string, unknown> | null;
const wifiMac = info?.['wifiMac'];
const mac = typeof wifiMac === 'string' && wifiMac !== '' ? wifiMac : null;
const host = memoryHost(
  ['onoff', 'remote_power', 'remote_art', 'art_mode', 'media_input'],
  mac ? { mac } : {},
);
const controller = new TvController(tv, host, {
  sleep: (ms) => sleep(ms).then(() => undefined),
  now: () => Date.now(),
  onArtworkChanged: () => undefined,
  translate: (key) => key,
  drawMessage: (text) => drawPng(messageSvg(text)),
  publish: () => Promise.reject(new Error('no media server in the monkey test')),
  later: () => undefined,
});

const APPS = {
  Netflix: '3201907018807',
  YouTube: '111299001912',
  DRTV: '3201901017732',
} as const;

interface Goal {
  readonly name: string;
  run(): Promise<void>;
  reached(now: { power: string; art: boolean; app: string | null }): Promise<boolean> | boolean;
}

// the ladder controls the widget sends: Screen on / art / off (lib/TvController.setScreen)
const screenGoals: Goal[] = [
  { name: 'on', run: () => controller.setScreen('on'), reached: (s) => s.power === 'tv' && !s.art },
  {
    name: 'art',
    run: () => controller.setScreen('art'),
    reached: (s) => s.power === 'tv' && s.art,
  },
  {
    name: 'off',
    run: () => controller.setScreen('off'),
    reached: (s) => s.power === 'standby' || s.power === 'off',
  },
  // art off leaves art for television on an on TV, and is meant to leave a dark TV dark
  {
    name: 'leave-art',
    run: () => controller.setArtMode(false),
    reached: (s) => s.power !== 'tv' || !s.art,
  },
];
const appGoals: Goal[] = Object.entries(APPS).map(([name, id]) => ({
  name,
  run: () => controller.launchApp({ id, type: 2 }),
  // some apps (DRTV) never report themselves on screen, so only that the TV is on television for those
  reached: async (s) =>
    s.power === 'tv' && !s.art && (UNREADABLE_APPS.has(id) || (await tv.appVisible(id)) === true),
}));
const goals = [...screenGoals, ...appGoals];
const goal = (name: string): Goal => {
  const found = goals.find((one) => one.name === name);
  if (!found) throw new Error(`unknown goal ${name}`);
  return found;
};

/**
 * The TV as it reports itself now: the same reads the state machine steers by. A heavy app can make the REST
 * endpoint miss a read though the TV is on, so an unreachable read is tried a few times before it counts.
 */
async function reality() {
  let power = derivePowerState(await tv.info(), null);
  for (let tries = 0; power === 'off' && tries < 3; tries++) {
    await sleep(1500);
    power = derivePowerState(await tv.info(), null);
  }
  if (power !== 'tv') return { power, art: false, app: null };
  const art = await tv.artMode().catch(() => false);
  return { power, art, app: null };
}

let failures = 0;
async function check(label: string, target: Goal): Promise<void> {
  await controller.poll();
  let now = await reality();
  let ok = await target.reached(now);
  if (!ok) {
    // the TV can lag a reading behind; give it one more look before calling it a failure
    await sleep(3000);
    now = await reality();
    ok = await target.reached(now);
  }
  if (!ok) failures += 1;
  console.log(
    `${ok ? 'ok  ' : 'FAIL'} ${label} -> ${target.name}: power=${now.power} art=${now.art}`,
  );
}

// Phase 1: from each resting state to each goal, one at a time.
const starts = ['off', 'art', 'on', 'Netflix'];
for (const start of starts) {
  for (const target of goals) {
    await goal(start)
      .run()
      .catch(() => undefined);
    await sleep(1500);
    await goal(target.name)
      .run()
      .catch((error: unknown) => {
        console.log(`  ${target.name} threw: ${String(error)}`);
      });
    await check(start, goal(target.name));
  }
}

// Phase 2: bursts of overlapping goals, as quick presses arrive; the TV should end on the last.
for (let round = 0; round < rounds; round++) {
  const count = 2 + Math.floor(random() * 4);
  const sequence: Goal[] = [];
  const firing: Promise<void>[] = [];
  for (let press = 0; press < count; press++) {
    const target = pick(goals);
    sequence.push(target);
    firing.push(target.run().catch(() => undefined));
    if (random() < 0.5) await sleep(random() * 900);
  }
  await Promise.allSettled(firing);
  await sleep(2000);
  const last = sequence[sequence.length - 1];
  if (last) await check(`burst[${sequence.map((g) => g.name).join(',')}]`, last);
}

await controller.setOn(false).catch(() => undefined);
controller.close();
console.log(
  `\n${failures === 0 ? 'ALL PASS' : `${failures} FAILURES`} over ${starts.length * goals.length + rounds} checks`,
);
process.exitCode = failures === 0 ? 0 : 1;
