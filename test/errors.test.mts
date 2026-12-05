import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { plainError, plainRoutes } from '../lib/errors.mts';

// as Homey's __ with the English locale; any key it does not know comes back as the key
const english: Record<string, string> = {
  'error.no_answer': "That didn't reach the TV. Try again.",
  'art.art_silent': 'Art mode isn’t responding.',
};
const translate = (key: string) => english[key] ?? key;

describe('errors people read', () => {
  it("pass the app's own messages as they are", () => {
    assert.equal(
      plainError(new Error('Art mode isn’t responding.'), translate).message,
      'Art mode isn’t responding.',
    );
    assert.equal(plainError(new Error('message.tv_off'), (key) => key).message, 'message.tv_off');
  });

  it("turn the TV's, the network's and a check's own wording into one plain line", () => {
    for (const technical of [
      'The TV refused SetVolume.',
      'connect EHOSTUNREACH 192.168.2.214:8001',
      'The photo must be a JPEG.',
      'IP Control is not paired with this TV.',
    ]) {
      assert.equal(
        plainError(new Error(technical), translate).message,
        "That didn't reach the TV. Try again.",
        technical,
      );
    }
    assert.equal(
      plainError('a string thrown', translate).message,
      "That didn't reach the TV. Try again.",
    );
  });

  it("answer a widget's routes with plain errors, and pass their results through", async () => {
    interface Request {
      homey: { __: (key: string) => string };
    }
    const homey = { __: translate } as never;
    const routes = plainRoutes({
      // a route that answers in the app's own words, and one that fails in the TV's
      async works({ homey }: Request) {
        return homey.__('art.art_silent');
      },
      async fails({ homey }: Request) {
        throw new Error(homey.__('The TV closed the connection.'));
      },
    });
    assert.equal(await routes.works({ homey }), 'Art mode isn’t responding.');
    await assert.rejects(routes.fails({ homey }), {
      message: "That didn't reach the TV. Try again.",
    });
  });
});
