// A message drawn as a full-HD picture, for a TV that has no way to overlay text.

import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

import { initWasm, Resvg } from '@resvg/resvg-wasm';

const WIDTH = 1920;
const HEIGHT = 1080;
const BACKGROUND = '#16181D';
const INK = '#F4F2EE';
const SIZES = [150, 124, 104, 88, 76]; // the largest that fits wins
const MAX_LINES = 4;
const TEXT_WIDTH = WIDTH * 0.8;
const NARROW = 0.56; // Inter's average advance, as a share of the font size
const WIDE = 1; // Hangul, kana and CJK ideographs are square
const FAMILIES = 'Inter, Noto Sans Arabic, Noto Sans KR';
const FONTS = ['Inter-Medium.ttf', 'NotoSansArabic-Medium.ttf', 'NotoSansKR-Medium.ttf'];

const isWide = (character: string) =>
  /[\u1100-\u11FF\u2E80-\u9FFF\uAC00-\uD7A3\uF900-\uFAFF\uFF00-\uFF60]/u.test(character);
const width = (text: string) =>
  Array.from(text).reduce((total, character) => total + (isWide(character) ? WIDE : NARROW), 0);

const escapeXml = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** A run of wide characters may break anywhere; a long word in a spaced script keeps its own line, whole. */
function pieces(word: string, perLine: number): string[] {
  if (width(word) <= perLine || !Array.from(word).some(isWide)) return [word];
  const out = [''];
  for (const character of word) {
    if (width(`${out.at(-1)}${character}`) > perLine) out.push('');
    out.push(`${out.pop() ?? ''}${character}`);
  }
  return out;
}

/** Lines no wider than `perLine` font sizes. */
function wrap(words: string[], perLine: number): string[] {
  const lines: string[] = [];
  for (const word of words.flatMap((part) => pieces(part, perLine))) {
    const last = lines.at(-1);
    if (last !== undefined && width(`${last} ${word}`) <= perLine)
      lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  return lines;
}

/**
 * The message as SVG, centred: at the largest size that fits three lines, else four, so longer messages
 * set smaller; beyond four lines at the smallest size it is cut short with an ellipsis.
 */
export function messageSvg(text: string): string {
  const words = text.trim().split(/\s+/).filter(Boolean);
  const at = (candidate: number) => wrap(words, TEXT_WIDTH / candidate);
  const smallest = SIZES.at(-1) ?? 76;
  const size =
    SIZES.find((candidate) => at(candidate).length <= 3) ??
    SIZES.find((candidate) => at(candidate).length <= MAX_LINES) ??
    smallest;
  let lines = at(size);
  if (lines.length > MAX_LINES) {
    lines = lines.slice(0, MAX_LINES);
    lines[MAX_LINES - 1] = `${lines[MAX_LINES - 1]}…`;
  }
  const leading = size * 1.25;
  const first = (HEIGHT - leading * (lines.length - 1)) / 2 + size * 0.35; // optically centred on the cap height
  const spans = lines
    .map(
      (line, index) =>
        `<tspan x="${WIDTH / 2}" y="${(first + index * leading).toFixed(1)}">${escapeXml(line)}</tspan>`,
    )
    .join('');
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">` +
    `<rect width="${WIDTH}" height="${HEIGHT}" fill="${BACKGROUND}"/>` +
    `<text font-family="${FAMILIES}" font-size="${size}" fill="${INK}" text-anchor="middle">${spans}</text></svg>`
  );
}

let ready: Promise<Uint8Array[]> | null = null;

/**
 * Resvg's WebAssembly and the bundled fonts, loaded once: Inter for Latin, Greek and Cyrillic, Noto Sans
 * for Arabic and Korean (see tools/fonts.py). WebAssembly runs on Homey, as a probe on a Homey Pro showed.
 */
function load(): Promise<Uint8Array[]> {
  ready ??= (async () => {
    const wasm = createRequire(import.meta.url).resolve('@resvg/resvg-wasm/index_bg.wasm');
    await initWasm(await readFile(wasm));
    return Promise.all(
      FONTS.map(
        async (font) =>
          new Uint8Array(await readFile(new URL(`../assets/fonts/${font}`, import.meta.url))),
      ),
    );
  })();
  return ready;
}

type Rendered = ReturnType<InstanceType<typeof Resvg>['render']>;

async function draw<T>(svg: string, take: (image: Rendered) => T): Promise<T> {
  const fontBuffers = await load();
  const resvg = new Resvg(svg, {
    font: { fontBuffers, defaultFontFamily: 'Inter', loadSystemFonts: false },
  });
  try {
    return take(resvg.render());
  } finally {
    resvg.free();
  }
}

/** The picture as a PNG file. */
export function drawPng(svg: string): Promise<Buffer> {
  return draw(svg, (image) => Buffer.from(image.asPng()));
}

/** The picture's RGBA pixels. */
export function drawImage(
  svg: string,
): Promise<{ width: number; height: number; pixels: Uint8Array }> {
  return draw(svg, (image) => ({
    width: image.width,
    height: image.height,
    pixels: new Uint8Array(image.pixels),
  }));
}
