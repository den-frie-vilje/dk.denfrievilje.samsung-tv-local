import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { drawImage, drawPng, messageSvg } from '../lib/message.mts';

/** How many pixels of the picture are lit: the text, as the background is near-black. */
async function ink(text: string): Promise<number> {
  const { pixels } = await drawImage(messageSvg(text));
  let lit = 0;
  for (let index = 0; index < pixels.length; index += 4) if ((pixels[index] ?? 0) > 128) lit += 1;
  return lit;
}

const lines = (svg: string) =>
  [...svg.matchAll(/<tspan[^>]*>([^<]*)<\/tspan>/g)].map((match) => match[1] ?? '');

describe('messageSvg', () => {
  it('draws a full-HD picture with the text centred', () => {
    const svg = messageSvg('Vasketøjet er færdigt');
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="1920" height="1080"/);
    assert.match(svg, /text-anchor="middle"/);
    assert.equal(lines(svg).join(' '), 'Vasketøjet er færdigt');
  });

  it('escapes text that would break the picture', () => {
    assert.equal(
      lines(messageSvg('Tom & <Jerry> "here"')).join(' '),
      'Tom &amp; &lt;Jerry&gt; &quot;here&quot;',
    );
  });

  it('wraps long text over several lines, and keeps it to four', () => {
    const text =
      'Postbuddet har lagt en pakke i carporten, og den skal ind inden det begynder at regne i aften, ' +
      'ellers bliver den våd og papiret går i opløsning';
    const lines = [...messageSvg(text).matchAll(/<tspan[^>]*>([^<]*)<\/tspan>/g)].map(
      (match) => match[1] ?? '',
    );
    assert.ok(lines.length > 1 && lines.length <= 4, `${lines.length} lines`);
    assert.ok(lines.at(-1)?.endsWith('…'));
  });

  it('sets short text larger than long text', () => {
    const size = (svg: string) => Number(/font-size="(\d+)"/.exec(svg)?.[1]);
    assert.ok(
      size(messageSvg('Godnat')) >
        size(messageSvg('Der er nogen ved hoveddøren, som gerne vil tale med dig')),
    );
  });

  it('keeps one long word whole rather than splitting it', () => {
    const lines = [
      ...messageSvg('Supercalifragilisticexpialidocious').matchAll(/<tspan[^>]*>([^<]*)</g),
    ];
    assert.equal(lines.length, 1);
  });
});

describe('scripts', () => {
  it('draws nothing for no text, so the count below measures the text', async () => {
    assert.equal(await ink(''), 0);
  });

  it('draws Latin, Greek and Cyrillic text with Inter', async () => {
    for (const text of ['Vasketøjet er færdigt', 'Η μπουγάδα τελείωσε', 'Стирка закончена'])
      assert.ok((await ink(text)) > 2000, text);
  });

  it('draws Arabic text', async () => {
    assert.ok((await ink('انتهى الغسيل')) > 2000);
  });

  it('draws Korean text', async () => {
    assert.ok((await ink('빨래가 끝났습니다')) > 2000);
  });

  it('keeps long messages inside the picture, Korean ones by the width of their wide characters', async () => {
    for (const text of [
      '현관에 누군가 있습니다 그리고 택배가 차고에 도착했으니 비가 오기 전에 안으로 들여놓으세요',
      'Der er nogen ved hoveddøren, og pakken fra posten står i carporten, så tag den ind før det regner',
      'يوجد شخص عند الباب الأمامي والطرد في المرآب فأدخله قبل أن تمطر',
    ]) {
      const { width, height, pixels } = await drawImage(messageSvg(text));
      let left = width;
      let right = 0;
      for (let y = 0; y < height; y += 2) {
        for (let x = 0; x < width; x += 1) {
          if ((pixels[(y * width + x) * 4] ?? 0) > 128) {
            left = Math.min(left, x);
            right = Math.max(right, x);
          }
        }
      }
      assert.ok(
        left >= width * 0.05 && right <= width * 0.95,
        `${text}: text spans ${left} to ${right}`,
      );
    }
  });

  it('breaks a long run of wide characters without spaces across lines', () => {
    const lines = [
      ...messageSvg('洗濯が終わりました洗濯が終わりました洗濯が終わりました').matchAll(
        /<tspan[^>]*>([^<]*)</g,
      ),
    ];
    assert.ok(lines.length > 1);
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
