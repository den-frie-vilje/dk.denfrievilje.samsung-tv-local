import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { MediaServer } from '../lib/MediaServer.mts';

describe('MediaServer', () => {
  let now = 0;
  const server = new MediaServer({ address: async () => '127.0.0.1', now: () => now });

  before(() => server.start());
  after(() => {
    server.close();
  });

  it('serves what it publishes at a random address with a file extension', async () => {
    const url = await server.publish(Buffer.from('png bytes'), 'image/png', 'png', 60_000);
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/media\/[0-9a-f]{32}\.png$/);
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'image/png');
    assert.equal(Buffer.from(await response.arrayBuffer()).toString(), 'png bytes');
  });

  it('answers HEAD, as TV renderers ask before they fetch', async () => {
    const url = await server.publish(Buffer.from('12345'), 'image/png', 'png', 60_000);
    const response = await fetch(url, { method: 'HEAD' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-length'), '5');
  });

  it('knows nothing it did not publish', async () => {
    const url = await server.publish(Buffer.from('x'), 'image/png', 'png', 60_000);
    assert.equal((await fetch(url.replace(/[0-9a-f]{32}/, '0'.repeat(32)))).status, 404);
    assert.equal((await fetch(new URL('/', url))).status, 404);
  });

  it('forgets what it published once its time is up', async () => {
    const url = await server.publish(Buffer.from('x'), 'image/png', 'png', 1000);
    now += 1001;
    assert.equal((await fetch(url)).status, 404);
  });

  it('only reads', async () => {
    const url = await server.publish(Buffer.from('x'), 'image/png', 'png', 60_000);
    assert.equal((await fetch(url, { method: 'POST' })).status, 405);
  });
});
