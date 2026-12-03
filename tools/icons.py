"""Draws the app and driver icons, converts their strokes to filled outlines, and renders a preview.

    python3 -m venv .venv && .venv/bin/pip install picosvg pillow
    .venv/bin/python tools/icons.py

Writes assets/icon.svg and drivers/tv/assets/icon.svg, and art/build/icons-preview.png, which shows
both icons as Homey does: white on the brand colour, and the colour on white, large and small.
Rasterising uses macOS `sips`.
"""

import re
import subprocess
from pathlib import Path
from xml.etree import ElementTree

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
SOURCES = ROOT / 'art' / 'sources'
BUILD = ROOT / 'art' / 'build'
BRAND = (0x14, 0x28, 0xA0, 255)  # Samsung blue, as samsung.com's own stylesheet uses it
CANVAS = 960

# Athom's handmade icons draw a 40 px outline and 20 px detail lines (measured on their 960 canvas).
OUTER, INNER = 40, 20


def app_icon() -> str:
    """Samsung's wordmark, unchanged, over Lucide's cloud-off at the wordmark's stem weight."""
    wordmark = (SOURCES / 'samsung-wordmark.svg').read_text()
    inner = wordmark[wordmark.index('<g '):wordmark.rindex('</svg>')]
    cloud = ''.join(re.findall(r'<path d="[^"]+" />', (SOURCES / 'lucide' / 'cloud-off.svg').read_text()))
    stem = 31                    # the wordmark's stem width on the canvas, measured
    k = stem / 2                 # Lucide draws with stroke 2 on a 24-unit grid
    scale = CANVAS / 130         # Samsung's 130-unit viewBox across the canvas, its own margin kept
    glyphs, cloud_height, gap = 19 * scale, 22 * k, 100
    top = (CANVAS - (glyphs + gap + cloud_height)) / 2
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {CANVAS} {CANVAS}" width="{CANVAS}" height="{CANVAS}">
  <g transform="translate(0 {top - 5 * scale:.3f}) scale({scale:.6f})">{inner}</g>
  <g transform="translate({CANVAS / 2 - 12 * k:.3f} {top + glyphs + gap - k:.3f}) scale({k})" fill="none" stroke="#000" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">{cloud}</g>
</svg>
'''


def driver_icon() -> str:
    """The Frame: its outer outline exactly 16:9, its depth shown on the left as in Athom's frame icon."""
    width = 860
    height = width * 9 / 16
    cable_drop = 230
    left = (CANVAS - width) / 2 + 23
    top = (CANVAS - (height + cable_drop)) / 2
    x0, y0, x1, y1 = left + OUTER / 2, top + OUTER / 2, left + width - OUTER / 2, top + height - OUTER / 2

    def rect(a: float, b: float, c: float, d: float) -> str:
        return f'M{a:.1f},{b:.1f} H{c:.1f} V{d:.1f} H{a:.1f} Z'

    depth = 46
    side = f'M{x0:.1f},{y0:.1f} L{x0 - depth:.1f},{y0 + 14:.1f} L{x0 - depth:.1f},{y1 - 14:.1f} L{x0:.1f},{y1:.1f} Z'
    bezel = 52
    px0, py0, px1, py1 = x0 + 190, y0 + 115, x1 - 190, y1 - 115
    w, h = px1 - px0, py1 - py0

    def at(u: float, v: float) -> str:
        return f'{px0 + w * u:.1f},{py0 + h * v:.1f}'

    hill = f'M{at(0, 0.80)} C{at(0.18, 0.25)} {at(0.40, 0.30)} {at(0.53, 0.62)} S{at(0.85, 0.40)} {at(1, 0.62)}'
    cx = x0 + (x1 - x0) * 0.72
    cable = f'M{cx:.1f},{y1 + OUTER / 2:.1f} C{cx:.1f},{y1 + 130:.1f} {cx + 70:.1f},{y1 + 110:.1f} {cx + 70:.1f},{y1 + cable_drop - 20:.1f}'
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {CANVAS} {CANVAS}" width="{CANVAS}" height="{CANVAS}">
  <g fill="none" stroke="#000" stroke-linecap="round" stroke-linejoin="round">
    <path d="{side}" stroke-width="{OUTER}"/>
    <path d="{rect(x0, y0, x1, y1)}" stroke-width="{OUTER}"/>
    <path d="{rect(x0 + bezel, y0 + bezel, x1 - bezel, y1 - bezel)}" stroke-width="{INNER}"/>
    <path d="{rect(px0, py0, px1, py1)}" stroke-width="{INNER}"/>
    <path d="{hill}" stroke-width="{INNER}"/>
    <circle cx="{px0 + w * 0.78:.1f}" cy="{py0 + h * 0.30:.1f}" r="30" stroke-width="{INNER}"/>
    <path d="{cable}" stroke-width="{INNER}"/>
  </g>
</svg>
'''


def filled(stroked: str, name: str) -> str:
    """Strokes become filled outlines with picosvg, as Athom's own icons are drawn."""
    source = BUILD / f'{name}.stroked.svg'
    source.write_text(stroked)
    picosvg = Path(__import__('sys').executable).with_name('picosvg')
    return subprocess.run([str(picosvg), str(source)], check=True, capture_output=True, text=True).stdout


def rasterise(svg: Path, size: int) -> Image.Image:
    png = BUILD / f'{svg.parent.parent.name}-{svg.stem}-{size}.png'  # both icons are called icon.svg
    subprocess.run(['sips', '-s', 'format', 'png', '-z', str(size), str(size), str(svg), '--out', str(png)],
                   check=True, capture_output=True)
    return Image.open(png).convert('RGBA')


def preview(icons: list[Path]) -> None:
    def tile(icon: Path, size: int, foreground: tuple, background: tuple) -> Image.Image:
        mask = rasterise(icon, CANVAS).split()[3].resize((size, size), Image.LANCZOS)
        out = Image.new('RGBA', (size, size), background)
        out.paste(Image.new('RGBA', (size, size), foreground), (0, 0), mask)
        return out

    white = (255, 255, 255, 255)
    sheet = Image.new('RGBA', (1040, 560), (244, 242, 238, 255))
    for column, icon in enumerate(icons):
        x = 20 + column * 520
        for row, (foreground, background) in enumerate([(white, BRAND), (BRAND, white)]):
            y = 20 + row * 260
            sheet.paste(tile(icon, 240, foreground, background), (x, y))
            sheet.paste(tile(icon, 64, foreground, background), (x + 260, y))
            sheet.paste(tile(icon, 32, foreground, background), (x + 260, y + 80))
    sheet.save(BUILD / 'icons-preview.png')


def main() -> None:
    BUILD.mkdir(parents=True, exist_ok=True)
    # the ISC licence covers cloud-off; the file's second part is for Feather-derived icons, which it is not
    licence = (SOURCES / 'lucide' / 'LICENSE').read_text().split('\n---\n')[0].strip()
    app = filled(app_icon(), 'app-icon')
    # the ISC licence asks for its notice in every copy, and docs/ does not ship with the app
    app = app.replace('>', f'>\n<!-- The SAMSUNG wordmark as samsung.com serves it. The cloud is cloud-off from Lucide 1.87.0:\n{licence}\n-->', 1)
    targets = {ROOT / 'assets' / 'icon.svg': app, ROOT / 'drivers' / 'tv' / 'assets' / 'icon.svg': filled(driver_icon(), 'driver-icon')}
    for path, svg in targets.items():
        ElementTree.fromstring(svg)  # an icon that is not well-formed XML shows nothing in Homey; stop here instead
        path.write_text(svg)
    preview(list(targets))
    print('wrote', *[str(path.relative_to(ROOT)) for path in targets], 'and art/build/icons-preview.png')


if __name__ == '__main__':
    main()
