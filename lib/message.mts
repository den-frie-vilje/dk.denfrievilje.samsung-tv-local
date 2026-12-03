// A message drawn as a full-HD picture, for a TV that has no way to overlay text.

import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

import { initWasm, Resvg } from '@resvg/resvg-wasm';

const WIDTH = 1920;
const HEIGHT = 1080;
const BACKGROUND = '#16181D';
const INK = '#F4F2EE';
const SIZES = [150, 124, 104, 88, 76];   // the largest that fits wins
const MAX_LINES = 4;
const TEXT_WIDTH = WIDTH * 0.8;
const CHARACTER_WIDTH = 0.56;             // Inter's average advance, as a share of its size

const escapeXml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function wrap(words: string[], perLine: number): string[] {
  const lines: string[] = [];
  for (const word of words) {
    const last = lines.at(-1);
    if (last !== undefined && `${last} ${word}`.length <= perLine) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);   // a word longer than a line keeps its own line, whole
  }
  return lines;
}

/**
 * The message as SVG, centred: at the largest size that fits three lines, else four, so longer messages
 * set smaller; beyond four lines at the smallest size it is cut short with an ellipsis.
 */
export function messageSvg(text: string): string {
  const words = text.trim().split(/\s+/).filter(Boolean);
  const at = (candidate: number) => wrap(words, Math.floor(TEXT_WIDTH / (candidate * CHARACTER_WIDTH)));
  const smallest = SIZES.at(-1) ?? 76;
  const size = SIZES.find((candidate) => at(candidate).length <= 3)
    ?? SIZES.find((candidate) => at(candidate).length <= MAX_LINES)
    ?? smallest;
  let lines = at(size);
  if (lines.length > MAX_LINES) {
    lines = lines.slice(0, MAX_LINES);
    lines[MAX_LINES - 1] = `${lines[MAX_LINES - 1]}…`;
  }
  const leading = size * 1.25;
  const first = (HEIGHT - leading * (lines.length - 1)) / 2 + size * 0.35;   // optically centred on the cap height
  const spans = lines.map((line, index) =>
    `<tspan x="${WIDTH / 2}" y="${(first + index * leading).toFixed(1)}">${escapeXml(line)}</tspan>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">`
    + `<rect width="${WIDTH}" height="${HEIGHT}" fill="${BACKGROUND}"/>`
    + `<text font-family="Inter" font-size="${size}" fill="${INK}" text-anchor="middle">${spans}</text></svg>`;
}

let ready: Promise<Uint8Array> | null = null;

/** resvg's WebAssembly and the bundled Inter, loaded once; WebAssembly runs on Homey, as a probe on a Homey Pro showed. */
function load(): Promise<Uint8Array> {
  ready ??= (async () => {
    const wasm = createRequire(import.meta.url).resolve('@resvg/resvg-wasm/index_bg.wasm');
    await initWasm(await readFile(wasm));
    return new Uint8Array(await readFile(new URL('../assets/fonts/Inter-Medium.ttf', import.meta.url)));
  })();
  return ready;
}

export async function drawPng(svg: string): Promise<Buffer> {
  const font = await load();
  const resvg = new Resvg(svg, { font: { fontBuffers: [font], defaultFontFamily: 'Inter', loadSystemFonts: false } });
  try {
    return Buffer.from(resvg.render().asPng());
  } finally {
    resvg.free();
  }
}
