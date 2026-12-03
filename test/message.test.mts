import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { drawPng, messageSvg } from '../lib/message.mts';

const lines = (svg: string) => [...svg.matchAll(/<tspan[^>]*>([^<]*)<\/tspan>/g)].map((match) => match[1] ?? '');

describe('messageSvg', () => {
  it('draws a full-HD picture with the text centred', () => {
    const svg = messageSvg('Vasketøjet er færdigt');
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="1920" height="1080"/);
    assert.match(svg, /text-anchor="middle"/);
    assert.equal(lines(svg).join(' '), 'Vasketøjet er færdigt');
  });

  it('escapes text that would break the picture', () => {
    assert.equal(lines(messageSvg('Tom & <Jerry> "here"')).join(' '), 'Tom &amp; &lt;Jerry&gt; &quot;here&quot;');
  });

  it('wraps long text over several lines, and keeps it to four', () => {
    const text = 'Postbuddet har lagt en pakke i carporten, og den skal ind inden det begynder at regne i aften, '
      + 'ellers bliver den våd og papiret går i opløsning';
    const lines = [...messageSvg(text).matchAll(/<tspan[^>]*>([^<]*)<\/tspan>/g)].map((match) => match[1] ?? '');
    assert.ok(lines.length > 1 && lines.length <= 4, `${lines.length} lines`);
    assert.ok(lines.at(-1)?.endsWith('…'));
  });

  it('sets short text larger than long text', () => {
    const size = (svg: string) => Number(/font-size="(\d+)"/.exec(svg)?.[1]);
    assert.ok(size(messageSvg('Godnat')) > size(messageSvg('Der er nogen ved hoveddøren, som gerne vil tale med dig')));
  });

  it('keeps one long word whole rather than splitting it', () => {
    const lines = [...messageSvg('Supercalifragilisticexpialidocious').matchAll(/<tspan[^>]*>([^<]*)</g)];
    assert.equal(lines.length, 1);
  });
});

describe('drawPng', () => {
  it('draws the picture as a PNG with the bundled font', async () => {
    const png = await drawPng(messageSvg('Vasketøjet er færdigt'));
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.equal(png.readUInt32BE(16), 1920);
    assert.equal(png.readUInt32BE(20), 1080);
  });
});
