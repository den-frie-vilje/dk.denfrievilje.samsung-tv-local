// The TV's states and the way between them, as the 2022 Frame showed them with its owner watching
// (docs/protocol.md, States as seen on screen). A Frame's states form a ladder: off (unpowered), standby, art, on
// (television); a TV without art mode skips the art step. The controller reads the state, takes the next step toward
// its goal, lets the TV settle, and reads again, until it arrives; capabilities, Flow cards and widgets
// all go through it.

import type { PowerState } from './protocol.mts';
import type { TvApp } from './SamsungTv.mts';

/**
 * What the TV shows, as far as it can be read. Dark art reads as art, and home reads as television: nothing
 * the TV reports tells them apart, and picture mode names are the owner's own settings.
 */
export interface TvState {
  readonly power: PowerState;
  /** On television: the app on screen, when it is the one asked about. */
  readonly app: string | null;
}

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
  if (goal.to === 'standby') return state.power === 'art' || state.power === 'tv' ? 'power off' : null;
  if (state.power === 'off' || state.power === 'standby') return goal.to === 'tv' && goal.wake === false ? null : 'wake';
  switch (goal.to) {
    case 'awake': return null;
    case 'art': return state.power === 'art' ? null : 'art on';
    case 'tv': return state.power === 'art' ? 'press power' : null;
    case 'app': return state.app === goal.app.id ? null : 'launch';
  }
}
