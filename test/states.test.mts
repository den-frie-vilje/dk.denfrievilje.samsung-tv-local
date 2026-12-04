import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { nextStep } from '../lib/states.mts';
import type { Goal, TvState } from '../lib/states.mts';

const YOUTUBE = { id: '111299001912', type: 2 };

const STATES: Record<string, TvState> = {
  off: { power: 'off', app: null },
  standby: { power: 'standby', app: null },
  art: { power: 'art', app: null },
  tv: { power: 'tv', app: null },
  youtube: { power: 'tv', app: YOUTUBE.id },
};

const GOALS: Record<string, Goal> = {
  awake: { to: 'awake' },
  art: { to: 'art' },
  tv: { to: 'tv' },
  standby: { to: 'standby' },
  youtube: { to: 'app', app: YOUTUBE },
};

describe('the way between states', () => {
  it('takes, from every state toward every goal, the step the Frame showed works', () => {
    const table = Object.fromEntries(Object.entries(STATES).map(([from, state]) => [from,
      Object.fromEntries(Object.entries(GOALS).map(([to, goal]) => [to, nextStep(state, goal)]))]));
    assert.deepEqual(table, {
      off: { awake: 'wake', art: 'wake', tv: 'wake', standby: null, youtube: 'wake' },
      standby: { awake: 'wake', art: 'wake', tv: 'wake', standby: null, youtube: 'wake' },
      art: { awake: null, art: null, tv: 'press power', standby: 'power off', youtube: 'launch' },
      tv: { awake: null, art: 'art on', tv: null, standby: 'power off', youtube: 'launch' },
      youtube: { awake: null, art: 'art on', tv: null, standby: 'power off', youtube: null },
    });
  });

  it('leaves a dark TV dark for a goal that does not wake it, as art off on a TV in standby', () => {
    assert.equal(nextStep(STATES['standby'] as TvState, { to: 'tv', wake: false }), null);
    assert.equal(nextStep(STATES['art'] as TvState, { to: 'tv', wake: false }), 'press power');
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
    const after = (state: TvState, step: string, goal: Goal): TvState => ({
      wake: STATES['art'], 'art on': STATES['art'], 'press power': STATES['tv'], 'power off': STATES['standby'],
      launch: goal.to === 'app' ? { power: 'tv', app: goal.app.id } : state,
    } as Record<string, TvState>)[step] ?? state;
    for (const [from, start] of Object.entries(STATES)) {
      for (const [to, goal] of Object.entries(GOALS)) {
        let state = start;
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
