import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createActor, initialTransition, transition } from 'xstate';
import type { AnyStateNode } from 'xstate';

import { nextStep, PRESS_SETTLE, transitionMachine } from '../lib/states.mts';
import type { Goal, Step, TransitionIo, TvState } from '../lib/states.mts';

const YOUTUBE = { id: '111299001912', type: 2 };

const STATES = {
  off: { power: 'off', app: null },
  standby: { power: 'standby', app: null },
  art: { power: 'art', app: null },
  tv: { power: 'tv', app: null },
  youtube: { power: 'tv', app: YOUTUBE.id },
} satisfies Record<string, TvState>;

const GOALS = {
  awake: { to: 'awake' },
  art: { to: 'art' },
  tv: { to: 'tv' },
  standby: { to: 'standby' },
  youtube: { to: 'app', app: YOUTUBE },
} satisfies Record<string, Goal>;

describe('the way between states', () => {
  it('takes, from every state toward every goal, the step the Frame showed works', () => {
    const table = Object.fromEntries(
      Object.entries(STATES).map(([from, state]) => [
        from,
        Object.fromEntries(Object.entries(GOALS).map(([to, goal]) => [to, nextStep(state, goal)])),
      ]),
    );
    assert.deepEqual(table, {
      off: { awake: 'wake', art: 'wake', tv: 'wake', standby: null, youtube: 'wake' },
      standby: { awake: 'wake', art: 'wake', tv: 'wake', standby: null, youtube: 'wake' },
      art: { awake: null, art: null, tv: 'press power', standby: 'power off', youtube: 'launch' },
      tv: { awake: null, art: 'art on', tv: null, standby: 'power off', youtube: 'launch' },
      youtube: { awake: null, art: 'art on', tv: null, standby: 'power off', youtube: null },
    });
  });

  it('leaves a dark TV dark for a goal that does not wake it, as art off on a TV in standby', () => {
    assert.equal(nextStep(STATES.standby, { to: 'tv', wake: false }), null);
    assert.equal(nextStep(STATES.art, { to: 'tv', wake: false }), 'press power');
  });

  it('presses the power key only from art, as the press toggles', () => {
    for (const state of Object.values(STATES)) {
      for (const goal of Object.values(GOALS)) {
        if (nextStep(state, goal) === 'press power') assert.equal(state.power, 'art');
      }
    }
  });

  it('arrives at every goal from every state in at most three steps, following the steps the Frame showed', () => {
    // what each step leads to on the 2022 Frame, waking from a standby entered from art
    const after = (state: TvState, step: string, goal: Goal): TvState =>
      (
        ({
          wake: STATES.art,
          'art on': STATES.art,
          'press power': STATES.tv,
          'power off': STATES.standby,
          launch: goal.to === 'app' ? { power: 'tv', app: goal.app.id } : state,
        }) as Record<string, TvState>
      )[step] ?? state;
    for (const [from, start] of Object.entries(STATES)) {
      for (const [to, goal] of Object.entries(GOALS)) {
        let state: TvState = start;
        let steps = 0;
        for (let step = nextStep(state, goal); step; step = nextStep(state, goal)) {
          state = after(state, step, goal);
          steps += 1;
          assert.ok(steps <= 3, `${from} to ${to} does not arrive`);
        }
      }
    }
  });
});

const never = () => new Promise<never>(() => undefined);
const IDLE_IO: TransitionIo = {
  now: () => 0,
  sleep: never,
  read: never,
  take: never,
  restart: never,
  awaitRestart: never,
  translate: (key) => key,
};

/** Every state's path, for the states the machine can rest in: those without an eventless way on. */
function restingStates(node: AnyStateNode): string[] {
  const children = Object.values(node.states) as AnyStateNode[];
  if (children.length > 0) return children.flatMap(restingStates);
  return node.always?.length ? [] : [node.path.join('.')];
}

function valueOf(path: string): string | Record<string, string> {
  const [parent = '', child] = path.split('.');
  return child ? { [parent]: child } : parent;
}

describe('the transition machine', () => {
  it('only stores a goal asked for in any state a transition rests in, so no step under way is ever stopped', () => {
    const machine = transitionMachine(IDLE_IO);
    const states = restingStates(machine.root).filter((path) => path !== 'idle');
    assert.ok(states.length >= 12, `only ${states.length} states found`);
    const [initial] = initialTransition(machine);
    for (const path of states) {
      const at = machine.resolveState({
        value: valueOf(path),
        context: {
          ...initial.context,
          goal: { to: 'art' },
          reading: { power: 'tv', app: null },
          step: 'art on',
        },
      });
      const [after] = transition(machine, at, {
        type: 'goal',
        goal: { to: 'tv' },
        watched: false,
        waiter: { resolve: () => undefined, reject: () => undefined },
      });
      assert.deepEqual(after.value, at.value, path);
      assert.deepEqual(
        [after.context.goal, after.context.next?.goal],
        [{ to: 'art' }, { to: 'tv' }],
        path,
      );
    }
  });

  it('takes a goal asked for at rest at once, reading the TV first', () => {
    const machine = transitionMachine(IDLE_IO);
    const [initial] = initialTransition(machine);
    const [after] = transition(machine, initial, {
      type: 'goal',
      goal: { to: 'tv' },
      watched: false,
      waiter: { resolve: () => undefined, reject: () => undefined },
    });
    assert.deepEqual([after.value, after.context.goal], ['reading', { to: 'tv' }]);
  });

  it('tries a step that fails once more, then answers with its error', async () => {
    const taken: Step[] = [];
    const actor = createActor(
      transitionMachine({
        ...IDLE_IO,
        sleep: async () => undefined,
        read: async () => ({ power: 'art', app: null }),
        take: async (step) => {
          taken.push(step);
          throw new Error('the remote channel did not answer');
        },
      }),
    ).start();
    const reached = new Promise<void>((resolve, reject) => {
      actor.send({ type: 'goal', goal: { to: 'tv' }, watched: false, waiter: { resolve, reject } });
    });
    await assert.rejects(reached, /the remote channel did not answer/);
    assert.deepEqual(taken, ['press power', 'press power']);
  });
});

/**
 * A Frame as the 2022 one behaved on camera (docs/protocol.md, States as seen on screen): a wake returns once it is on,
 * into art if it went to standby from art; art, a press and an app show after a delay; the power key toggles.
 */
function simulatedFrame(seed: number, slowest: number) {
  let state = seed;
  const random = () => (state = (state * 16807) % 2147483647) / 2147483647;
  const world = {
    power: 'standby' as 'standby' | 'art' | 'tv',
    app: null as string | null,
    wakesInto: 'tv' as 'art' | 'tv',
    clock: 0,
  };
  const changes: { at: number; apply: () => void }[] = [];
  const goals: { at: number; send: () => void }[] = [];
  let busy = 0;
  const pass = (milliseconds: number) => {
    world.clock += milliseconds;
    changes.sort((a, b) => a.at - b.at);
    while (changes[0] && changes[0].at <= world.clock) changes.shift()?.apply();
    while (goals[0] && goals[0].at <= world.clock) goals.shift()?.send();
  };
  const later = (apply: () => void) =>
    changes.push({ at: world.clock + 200 + random() * (slowest - 200), apply });
  // one thing at a time: a step, a reading or a pause, never two at once
  const alone = async <T,>(run: () => T): Promise<T> => {
    await Promise.resolve();
    busy += 1;
    assert.equal(busy, 1, 'two requests at once');
    try {
      return run();
    } finally {
      busy -= 1;
    }
  };
  const io: TransitionIo = {
    now: () => world.clock,
    sleep: (milliseconds) =>
      alone(() => {
        pass(milliseconds);
      }),
    read: (goal) =>
      alone(() => {
        pass(100);
        if (world.power === 'standby') return { power: 'standby', app: null };
        if (goal.to === 'app')
          return {
            power: 'tv',
            app: world.power === 'tv' && world.app === goal.app.id ? goal.app.id : null,
          };
        return { power: goal.to === 'art' || goal.to === 'tv' ? world.power : 'tv', app: null };
      }),
    take: (step, goal) =>
      alone(() => {
        pass(50);
        if (step === 'wake') {
          pass(3000 + random() * 6000);
          world.power = world.wakesInto;
          world.app = null;
        } else if (step === 'art on') {
          later(() => {
            if (world.power === 'tv') world.power = 'art';
          });
        } else if (step === 'press power') {
          later(() => {
            if (world.power !== 'standby') world.power = world.power === 'art' ? 'tv' : 'art';
            world.app = null;
          });
        } else if (step === 'launch') {
          later(() => {
            if (world.power === 'standby' || goal.to !== 'app') return;
            world.power = 'tv';
            world.app = goal.app.id;
          });
        } else {
          world.wakesInto = world.power === 'art' ? 'art' : 'tv';
          world.power = 'standby';
          world.app = null;
        }
      }),
    restart: async () => true,
    awaitRestart: async () => undefined,
    translate: (key) => key,
  };
  return { world, goals, io, random, pass };
}

const BURST_GOALS: Goal[] = [
  { to: 'art' },
  { to: 'tv' },
  { to: 'standby' },
  { to: 'app', app: { id: '111299001912', type: 2 } },
  { to: 'app', app: { id: '3201907018807', type: 2 } },
];

describe('quick presses on a simulated Frame', () => {
  for (const slowest of [3000, 3900]) {
    it(`end where the last press asked, whatever came before and however fast, with steps showing within ${slowest} ms`, async () => {
      for (let seed = 1; seed <= 400; seed++) {
        const frame = simulatedFrame(seed, slowest);
        frame.world.power =
          (['standby', 'art', 'tv'] as const)[Math.floor(frame.random() * 3)] ?? 'standby';
        frame.world.wakesInto = frame.random() < 0.5 ? 'art' : 'tv';
        const actor = createActor(transitionMachine(frame.io)).start();
        const answers: Promise<void>[] = [];
        let last: Goal = { to: 'awake' };
        // two to six presses, some at once, some while a step is under way, some after one has arrived
        let at = 0;
        for (
          let press = 0, presses = 2 + Math.floor(frame.random() * 5);
          press < presses;
          press++
        ) {
          const goal = BURST_GOALS[Math.floor(frame.random() * BURST_GOALS.length)] ?? { to: 'tv' };
          at += frame.random() < 0.3 ? 0 : frame.random() * 6000;
          last = goal;
          frame.goals.push({
            at,
            send: () =>
              answers.push(
                new Promise((resolve, reject) => {
                  actor.send({ type: 'goal', goal, watched: false, waiter: { resolve, reject } });
                }),
              ),
          });
        }
        frame.pass(0);
        for (
          let turn = 0;
          turn < 10_000 && (frame.goals.length > 0 || !actor.getSnapshot().matches('idle'));
          turn++
        ) {
          await new Promise((resolve) => setImmediate(resolve));
          if (actor.getSnapshot().matches('idle')) frame.pass(PRESS_SETTLE);
        }
        await Promise.all(answers);
        const { power, app } = frame.world;
        const expected =
          last.to === 'app' ? `tv ${last.app.id}` : last.to === 'standby' ? 'standby' : last.to;
        assert.equal(last.to === 'app' ? `${power} ${app}` : power, expected, `seed ${seed}`);
        actor.stop();
      }
    });
  }
});
