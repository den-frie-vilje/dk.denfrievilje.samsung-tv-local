import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { LAYOUT_MATTES } from '../lib/TvController.mts';
import { MOUNTS } from '../lib/mounts.mts';

describe('mount geometry', () => {
  it('gives each layout the windows its photos fill, one per photo', () => {
    assert.deepEqual(Object.fromEntries(LAYOUT_MATTES.map((type) => [type, MOUNTS[type]?.windows.length])),
      { panoramic: 1, triptych: 3, mix: 2, squares: 3 });
    for (const type of LAYOUT_MATTES) assert.equal(MOUNTS[type]?.picture, 'under', type);
  });

  it('keeps every window inside the screen, in fractions, left to right', () => {
    for (const [type, mount] of Object.entries(MOUNTS)) {
      let right = 0;
      for (const [x0, y0, x1, y1] of mount.windows) {
        assert.ok(x0 >= 0 && y0 >= 0 && x1 <= 1 && y1 <= 1 && x0 < x1 && y0 < y1, `${type} ${[x0, y0, x1, y1].join(' ')}`);
        assert.ok(x0 >= right, `${type} windows overlap`);
        right = x1;
      }
    }
  });

  it('places the measured triptych as three 2:3 portrait windows, symmetric about the middle', () => {
    const [left, middle, right] = MOUNTS['triptych']?.windows ?? [];
    for (const [x0, y0, x1, y1] of [left, middle, right] as [number, number, number, number][]) {
      assert.ok(Math.abs(((x1 - x0) * 3840) / ((y1 - y0) * 2160) - 2 / 3) < 0.02);
    }
    assert.ok(Math.abs((left?.[0] ?? 0) - (1 - (right?.[2] ?? 0))) < 0.005);
  });
});
