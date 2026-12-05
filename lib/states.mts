// The TV's states and the way between them, as the 2022 Frame showed them with its owner watching
// (docs/protocol.md, States as seen on screen). A Frame's states form a ladder: off (unpowered), standby, art, on
// (television); a TV without art mode skips the art step. The controller reads the state, takes the next step toward
// its goal, lets the TV settle, and reads again, until it arrives; capabilities, Flow cards and widgets
// all go through it.

import { assign, fromPromise, setup } from 'xstate';

import { UNREADABLE_APPS } from './knownApps.mts';
import type { PowerState } from './protocol.mts';
import type { TvApp } from './SamsungTv.mts';

/** Readings that answer, before a transition gives up; the longest way is three steps. */
export const TRANSITION_ROUNDS = 8;
/** How long the TV takes to show a step, and a press, after which a Frame may also drop to standby. */
export const SETTLE = 2000;
/**
 *
 */
export const PRESS_SETTLE = 4000;
/** How often a wake, and a step that takes, is looked for. */
export const LOOK_EVERY = 500;
/** A Frame just woken can take a while to open its art channel; only silence longer than this counts as hung. */
export const ART_START_WITHIN = 30_000;

/**
 * What the TV shows, as far as it can be read. Dark art reads as art, and home reads as television: nothing
 * the TV reports tells them apart, and picture mode names are the owner's own settings.
 */
export interface TvState {
  readonly power: PowerState;
  /** On television: the app on screen, when it is the one asked about. */
  readonly app: string | null;
}

/**
 *
 */
export type Goal =
  /** Whatever the TV wakes into, art or television: only for showing the Allow prompt. */
  | { readonly to: 'awake' }
  | { readonly to: 'art' }
  /** Television; with `wake: false`, a TV that is off or in standby is left dark, as art off asks. */
  | { readonly to: 'tv'; readonly wake?: false }
  | { readonly to: 'standby' }
  | { readonly to: 'app'; readonly app: Pick<TvApp, 'id' | 'type'> };

/**
 * - `wake`: IP Control power on, or Wake-on-LAN; the TV wakes into art if it went to standby from art,
 *   otherwise into the input it last showed.
 * - `art on`: the art channel's request, which reaches art from home, an app or an input.
 * - `press power`: a short press of the power key, which goes from art to the input; it toggles, so it is
 *   only ever the step from art.
 * - `launch`: a REST POST to the app, from art, home, an input or another app.
 * - `power off`: IP Control power off, or a held power key.
 */
export type Step = 'wake' | 'art on' | 'press power' | 'launch' | 'power off';

/** The next step from a state toward a goal, or null when the TV is there. */
export function nextStep(state: TvState, goal: Goal): Step | null {
  if (goal.to === 'standby')
    return state.power === 'art' || state.power === 'tv' ? 'power off' : null;
  if (state.power === 'off' || state.power === 'standby')
    return goal.to === 'tv' && goal.wake === false ? null : 'wake';
  switch (goal.to) {
    case 'awake':
      return null;
    case 'art':
      return state.power === 'art' ? null : 'art on';
    case 'tv':
      return state.power === 'art' ? 'press power' : null;
    case 'app':
      return state.app === goal.app.id ? null : 'launch';
  }
}

// --- The transition machine: the ladder's steps, and the moments between them, as states ---

/** A press waiting for its goal to be reached, or to fail. */
export interface Waiter {
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

/** What a transition asks of the TV: the controller gives it the TV, the tests a scripted one. */
export interface TransitionIo {
  now(): number;
  sleep(milliseconds: number): Promise<void>;
  /** The state as far as the goal needs it; null while the art channel cannot say whether a Frame shows art. */
  read(goal: Goal): Promise<TvState | null>;
  /** Takes a step; a wake returns once the TV answers on, and throws when it does not wake. */
  take(step: Step, goal: Goal): Promise<void>;
  /** Restarts the TV by IP Control; false when IP Control cannot. */
  restart(): Promise<boolean>;
  /** Waits for a restarting TV to leave the network and to come back to it. */
  awaitRestart(): Promise<void>;
  translate(key: string): string;
}

/** `watched`: whether the TV showed television when last read, or null when it has not been read yet. */
export interface TransitionEvent {
  type: 'goal';
  goal: Goal;
  watched: boolean | null;
  waiter: Waiter;
}

interface TransitionContext {
  /** The goal under way, and the presses waiting for it. */
  goal: Goal | null;
  waiters: Waiter[];
  /**
   * Whether someone may be watching: the goal's first reading decides, television yes, dark or art no; until a reading
   * answers, what the TV showed when last read, and a TV not read yet counts as watched.
   */
  watched: boolean | null;
  /** The newest goal asked while another is under way; it takes over between steps, never within one. */
  next: { goal: Goal; watched: boolean | null; waiters: Waiter[] } | null;
  reading: TvState | null;
  step: Step | null;
  /** Readings that answered, readings in a row that the art channel left unanswered, and what was tried. */
  rounds: number;
  silent: number;
  restarted: boolean;
  retried: boolean;
  /** Launches of the app asked for: one that has not shown after two is not opening. */
  launches: number;
  wokeAt: number;
  /** When the power key was last pressed: the press toggles, so it never goes twice within its settle, across goals too. */
  pressedAt: number;
  /** How long a step has been looked for. */
  looked: number;
  error: unknown;
}

function goalOf(context: TransitionContext): Goal {
  if (!context.goal) throw new Error('no goal under way');
  return context.goal;
}

function stepFrom(context: TransitionContext): Step | null {
  return context.reading ? nextStep(context.reading, goalOf(context)) : null;
}

/**
 * Moves the TV to the newest goal asked for: it reads the TV, takes the step `nextStep` names, waits for the step to
 * show, and reads again, until the TV arrives. A goal asked for meanwhile is only stored; it takes over after a
 * reading, before the next step, as a request or a key press already sent cannot be taken back.
 */
export function transitionMachine(io: TransitionIo) {
  return setup({
    types: { context: {} as TransitionContext, events: {} as TransitionEvent },
    actors: {
      read: fromPromise<TvState | null, Goal>(({ input }) => io.read(input)),
      take: fromPromise<undefined, { step: Step; goal: Goal }>(async ({ input }) => {
        await io.take(input.step, input.goal);
      }),
      pause: fromPromise<undefined, number>(async ({ input }) => {
        await io.sleep(input);
      }),
      restart: fromPromise<boolean>(() => io.restart()),
      awaitRestart: fromPromise<undefined>(async () => {
        await io.awaitRestart();
      }),
    },
    guards: {
      asked: ({ context }) => context.next !== null,
      roundsUsed: ({ context }) => context.rounds >= TRANSITION_ROUNDS,
      there: ({ context }) => stepFrom(context) === null,
      step: ({ context }, params: { step: Step }) => stepFrom(context) === params.step,
      // a press may not have shown yet: the press toggles, so it never goes twice within its settle
      pressShowing: ({ context }) =>
        stepFrom(context) === 'press power' && io.now() - context.pressedAt < 2 * PRESS_SETTLE,
      // a native app's launch, and that of an app that never says it is on screen, cannot be read back: it goes once
      launchNotReadBack: ({ context }) =>
        context.goal?.to === 'app' &&
        (context.goal.app.type !== 2 || UNREADABLE_APPS.has(context.goal.app.id)),
      // an app that has not shown after a second launch is not opening: said within seconds, not after every round
      launchedTwice: ({ context }) => stepFrom(context) === 'launch' && context.launches >= 2,
      retried: ({ context }) => context.retried,
      // the art channel does not answer a Frame that is on: when that lasts, its art service has hung, which only a
      // restart has cleared (docs/protocol.md, Art service); only a Frame nobody watches is restarted, and once
      silenceFinal: ({ context }) =>
        context.silent >= 2 && (context.watched !== false || context.restarted),
      // only an art goal needs the art channel; reaching television does not, so a silent channel fails art alone
      silenceFinalArt: ({ context }) =>
        context.silent >= 2 &&
        (context.watched !== false || context.restarted) &&
        context.goal?.to === 'art',
      // a Frame just woken is given half a minute first
      restartDue: ({ context }) =>
        context.silent >= 2 && io.now() - context.wokeAt >= ART_START_WITHIN,
    },
    actions: {
      ask: assign({
        next: ({ context, event }) => ({
          goal: event.goal,
          watched: event.watched,
          waiters: [...(context.next?.waiters ?? []), event.waiter],
        }),
      }),
      // the presses of a goal that was replaced are answered when the newer one is
      takeOver: assign(({ context }) => ({
        goal: context.next?.goal ?? null,
        watched: context.next?.watched ?? null,
        waiters: [...context.waiters, ...(context.next?.waiters ?? [])],
        next: null,
        reading: null,
        step: null,
        rounds: 0,
        silent: 0,
        restarted: false,
        retried: false,
        launches: 0,
        wokeAt: io.now(),
        error: null,
      })),
      // art off leaves a TV that was dark when asked dark; one that drops to standby on leaving art is woken again
      counted: assign(({ context }) => ({
        silent: 0,
        rounds: context.rounds + 1,
        watched:
          context.rounds === 0 && context.reading
            ? context.reading.power === 'tv'
            : context.watched,
        goal:
          context.goal?.to === 'tv' &&
          context.reading &&
          context.reading.power !== 'off' &&
          context.reading.power !== 'standby'
            ? ({ to: 'tv' } as const)
            : context.goal,
      })),
      silence: assign({ silent: ({ context }) => context.silent + 1 }),
      begin: assign((_, params: { step: Step }) => ({ step: params.step })),
      woke: assign({ wokeAt: () => io.now() }),
      pressed: assign({ pressedAt: () => io.now() }),
      retry: assign({ retried: true }),
      restarted: assign({ restarted: true, silent: 0 }),
      fail: assign((_, params: { key: string }) => ({
        error: new Error(io.translate(params.key)),
      })),
      notReached: assign(({ context }) => ({
        error: new Error(
          io.translate(
            context.goal?.to === 'app' ? 'error.app_not_opened' : 'error.art_mode_not_reached',
          ),
        ),
      })),
      resolve: ({ context }) => {
        for (const waiter of context.waiters) waiter.resolve();
      },
      reject: ({ context }) => {
        for (const waiter of context.waiters) waiter.reject(context.error);
      },
      forget: assign({ goal: null, waiters: [], reading: null, step: null, error: null }),
    },
  }).createMachine({
    id: 'transition',
    context: {
      goal: null,
      waiters: [],
      watched: null,
      next: null,
      reading: null,
      step: null,
      rounds: 0,
      silent: 0,
      restarted: false,
      retried: false,
      launches: 0,
      wokeAt: 0,
      pressedAt: -Infinity,
      looked: 0,
      error: null,
    },
    // a goal only waits here, whatever state the transition is in: no step under way is ever stopped
    on: { goal: { actions: 'ask' } },
    initial: 'idle',
    states: {
      idle: {
        always: { guard: 'asked', target: 'looking', actions: 'takeOver' },
      },
      // between steps: give up after too many, or let a newer goal take over, before reading the TV
      looking: {
        always: [
          { guard: 'roundsUsed', target: 'failed', actions: 'notReached' },
          { guard: 'asked', target: 'reading', actions: 'takeOver' },
          { target: 'reading' },
        ],
      },
      reading: {
        invoke: {
          src: 'read',
          input: ({ context }) => goalOf(context),
          onDone: [
            {
              guard: ({ event }) => event.output === null,
              target: 'artSilent',
              actions: 'silence',
            },
            {
              target: 'choosing',
              actions: [assign({ reading: ({ event }) => event.output }), 'counted'],
            },
          ],
          onError: { target: 'failed', actions: assign({ error: ({ event }) => event.error }) },
        },
      },
      // the reading decides: arrived, a newer goal, or the step `nextStep` names
      choosing: {
        always: [
          { guard: 'there', target: 'arrived' },
          { guard: 'asked', target: 'reading', actions: 'takeOver' },
          { guard: 'launchedTwice', target: 'failed', actions: 'notReached' },
          { guard: 'pressShowing', target: 'awaitingPress' },
          {
            guard: { type: 'step', params: { step: 'wake' } },
            target: 'waking',
            actions: { type: 'begin', params: { step: 'wake' } },
          },
          {
            guard: { type: 'step', params: { step: 'art on' } },
            target: 'enteringArt',
            actions: { type: 'begin', params: { step: 'art on' } },
          },
          {
            guard: { type: 'step', params: { step: 'press power' } },
            target: 'leavingArt',
            actions: { type: 'begin', params: { step: 'press power' } },
          },
          {
            guard: { type: 'step', params: { step: 'launch' } },
            target: 'launching',
            actions: { type: 'begin', params: { step: 'launch' } },
          },
          {
            guard: { type: 'step', params: { step: 'power off' } },
            target: 'poweringOff',
            actions: { type: 'begin', params: { step: 'power off' } },
          },
          { target: 'failed', actions: 'notReached' },
        ],
      },
      // IP Control power on or Wake-on-LAN; a TV that will not wake is the answer, so its error ends the transition
      waking: {
        invoke: {
          src: 'take',
          input: ({ context }) => ({ step: 'wake' as const, goal: goalOf(context) }),
          onDone: { target: 'looking', actions: 'woke' },
          onError: { target: 'failed', actions: assign({ error: ({ event }) => event.error }) },
        },
      },
      enteringArt: {
        invoke: {
          src: 'take',
          input: ({ context }) => ({ step: 'art on' as const, goal: goalOf(context) }),
          onDone: 'settling',
          onError: { target: 'stepFailed', actions: assign({ error: ({ event }) => event.error }) },
        },
      },
      // the power key's short press, only ever from art, as it toggles
      leavingArt: {
        invoke: {
          src: 'take',
          input: ({ context }) => ({ step: 'press power' as const, goal: goalOf(context) }),
          onDone: { target: 'awaitingPress', actions: 'pressed' },
          onError: { target: 'stepFailed', actions: assign({ error: ({ event }) => event.error }) },
        },
      },
      launching: {
        invoke: {
          src: 'take',
          input: ({ context }) => ({ step: 'launch' as const, goal: goalOf(context) }),
          onDone: [
            { guard: 'launchNotReadBack', target: 'arrived' },
            {
              target: 'settling',
              actions: assign({ launches: ({ context }) => context.launches + 1 }),
            },
          ],
          onError: { target: 'stepFailed', actions: assign({ error: ({ event }) => event.error }) },
        },
      },
      // a power off cannot be read back: it goes once
      poweringOff: {
        invoke: {
          src: 'take',
          input: ({ context }) => ({ step: 'power off' as const, goal: goalOf(context) }),
          onDone: 'arrived',
          onError: { target: 'stepFailed', actions: assign({ error: ({ event }) => event.error }) },
        },
      },
      // a press shows within its settle; then the TV is read again
      awaitingPress: {
        invoke: { src: 'pause', input: PRESS_SETTLE, onDone: 'looking' },
      },
      // art and an app show within a second or two: looked for every half second rather than waited out
      settling: {
        entry: assign({ looked: 0 }),
        initial: 'waiting',
        states: {
          waiting: {
            invoke: {
              src: 'pause',
              input: LOOK_EVERY,
              onDone: {
                target: 'checking',
                actions: assign({ looked: ({ context }) => context.looked + LOOK_EVERY }),
              },
            },
          },
          checking: {
            invoke: {
              src: 'read',
              input: ({ context }) => goalOf(context),
              onDone: [
                {
                  guard: ({ context, event }) =>
                    event.output !== null &&
                    nextStep(event.output, goalOf(context)) === context.step &&
                    context.looked < 2 * SETTLE,
                  target: 'waiting',
                },
                { target: '#transition.looking' },
              ],
              onError: {
                target: '#transition.failed',
                actions: assign({ error: ({ event }) => event.error }),
              },
            },
          },
        },
      },
      // a key or request that did not get through, as the remote channel just after a wake (seen on a 2022 Frame), is
      // tried again once the TV has been read again; once, as a TV that asks Allow for every new connection would only ask again
      stepFailed: {
        always: [
          { guard: 'retried', target: 'failed' },
          { target: 'retrying', actions: 'retry' },
        ],
      },
      retrying: {
        invoke: { src: 'pause', input: SETTLE, onDone: 'looking' },
      },
      artSilent: {
        always: [
          {
            guard: 'silenceFinalArt',
            target: 'failed',
            actions: { type: 'fail', params: { key: 'art.art_silent' } },
          },
          // a television goal reaches best effort once the channel is given up on, rather than failing on it
          { guard: 'silenceFinal', target: 'arrived' },
          { guard: 'restartDue', target: 'restarting' },
          { target: 'silentPause' },
        ],
      },
      silentPause: {
        invoke: { src: 'pause', input: PRESS_SETTLE, onDone: 'looking' },
      },
      restarting: {
        initial: 'asking',
        states: {
          asking: {
            invoke: {
              src: 'restart',
              onDone: [
                {
                  guard: ({ event }) => !event.output,
                  target: '#transition.failed',
                  actions: { type: 'fail', params: { key: 'art.art_silent' } },
                },
                { target: 'returning', actions: 'restarted' },
              ],
            },
          },
          returning: {
            invoke: {
              src: 'awaitRestart',
              onDone: { target: '#transition.looking', actions: 'woke' },
              onError: {
                target: '#transition.failed',
                actions: assign({ error: ({ event }) => event.error }),
              },
            },
          },
        },
      },
      // a newer goal goes on from here, answering the presses of this one when it arrives
      arrived: {
        always: [
          { guard: 'asked', target: 'reading', actions: 'takeOver' },
          { target: 'idle', actions: ['resolve', 'forget'] },
        ],
      },
      failed: {
        always: [
          { guard: 'asked', target: 'reading', actions: ['reject', 'forget', 'takeOver'] },
          { target: 'idle', actions: ['reject', 'forget'] },
        ],
      },
    },
  });
}
