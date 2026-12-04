import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Uploads } from '../lib/uploads.mts';

const id = '0123456789abcdef0123456789abcdef';
const jpeg = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.from('rest of the photo'),
]);
const parts = [jpeg.subarray(0, 6).toString('base64'), jpeg.subarray(6).toString('base64')];

describe('photo uploads in parts', () => {
  it('gives the whole photo once every part is in, in any order', () => {
    const uploads = new Uploads(() => 0);
    assert.equal(uploads.add({ upload: id, index: 1, count: 2, data: parts[1] }), null);
    assert.deepEqual(uploads.add({ upload: id, index: 0, count: 2, data: parts[0] }), jpeg);
  });

  it('refuses parts that do not fit: a bad id, index or count, or data that is not base64', () => {
    const uploads = new Uploads(() => 0);
    for (const part of [
      { upload: '../etc', index: 0, count: 1, data: parts[0] },
      { upload: id, index: 2, count: 2, data: parts[0] },
      { upload: id, index: 0, count: 0, data: parts[0] },
      { upload: id, index: 0, count: 1000, data: parts[0] },
      { upload: id, index: 0, count: 1, data: 'not base64!' },
      { upload: id, index: 0, count: 1, data: 42 },
    ])
      assert.throws(() => uploads.add(part), JSON.stringify(part));
  });

  it('refuses a file that is not a JPEG', () => {
    const uploads = new Uploads(() => 0);
    assert.throws(
      () =>
        uploads.add({
          upload: id,
          index: 0,
          count: 1,
          data: Buffer.from('<svg/>').toString('base64'),
        }),
      /JPEG/,
    );
  });

  it('refuses a photo larger than the limit', () => {
    const uploads = new Uploads(() => 0, 10);
    assert.throws(
      () => uploads.add({ upload: id, index: 0, count: 1, data: jpeg.toString('base64') }),
      /large/,
    );
  });

  it('forgets an upload whose parts stopped coming', () => {
    let now = 0;
    const uploads = new Uploads(() => now);
    uploads.add({ upload: id, index: 0, count: 2, data: parts[0] });
    now += 10 * 60_000;
    assert.equal(uploads.add({ upload: id, index: 1, count: 2, data: parts[1] }), null);
  });
});
