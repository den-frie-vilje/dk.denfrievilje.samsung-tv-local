// What a person reads when something fails, in a widget, a Flow or on the device's page: the app's own messages as
// they are, and anything else, the TV's, the network's or a check's own wording, as one plain line in their language.

import { readFileSync } from 'node:fs';

import type Homey from 'homey/lib/Homey.js';

function keys(value: unknown, prefix = ''): string[] {
  if (typeof value === 'string') return [prefix];
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) =>
    keys(child, prefix ? `${prefix}.${key}` : key),
  );
}

/** Every text the app has, by key: a message is the app's own when it is one of them in the person's language. */
const TEXTS = keys(
  JSON.parse(readFileSync(new URL('../locales/en.json', import.meta.url), 'utf8')),
);

/** The error as a person should read it; `translate` is Homey's `__`. */
export function plainError(error: unknown, translate: (key: string) => string): Error {
  const message = error instanceof Error ? error.message : String(error);
  if (TEXTS.some((key) => translate(key) === message))
    return error instanceof Error ? error : new Error(message);
  return new Error(translate('error.no_answer'));
}

/** A widget's routes, each failing with an error a person can read. */
export function plainRoutes<
  Routes extends Record<string, (request: { homey: Homey }) => Promise<unknown>>,
>(routes: Routes): Routes {
  return Object.fromEntries(
    Object.entries(routes).map(([name, route]) => [
      name,
      async (request: { homey: Homey }) => {
        try {
          return await route(request);
        } catch (error) {
          throw plainError(error, (key) => request.homey.__(key));
        }
      },
    ]),
  ) as Routes;
}
