"""Draws the app and driver icons and renders a preview.

    python3 -m venv .venv && .venv/bin/pip install pillow
    .venv/bin/python tools/icons.py

Writes assets/icon.svg and drivers/tv/assets/icon.svg, and art/build/icons-preview.png, which shows
both icons as Homey does: white on the brand colour, and the colour on white, large and small.
Rasterising uses macOS `sips`.
"""

import math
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
EDGE = 10  # the closest the ink may come to the canvas edge


def app_icon() -> str:
    """Samsung's wordmark, unchanged, over Lucide's cloud-off, as wide as the store's other Samsung app icons."""
    wordmark = (SOURCES / 'samsung-wordmark.svg').read_text()
    inner = wordmark[wordmark.index('<g ') : wordmark.rindex('</svg>')]
    cloud = ''.join(
        re.findall(r'<path d="[^"]+" />', (SOURCES / 'lucide' / 'cloud-off.svg').read_text())
    )
    # com.samsung.ir, com.samsung.smart and com.samsung.wam all show the wordmark 932 px wide on 960
    glyphs_width = 932  # Samsung's glyphs span 120 of its 130 viewBox units
    scale = glyphs_width / 120
    glyphs_height = 19 * scale
    stem = 31 * glyphs_width / 886  # the stem width measured at 886 px, scaled
    cloud_width = glyphs_width / 4
    k = cloud_width / 22  # Lucide's cloud-off spans 22 of its 24 units, stroke included
    gap = 168  # twice the first spacing, which read tight
    top = (CANVAS - (glyphs_height + gap + cloud_width)) / 2
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {CANVAS} {CANVAS}" width="{CANVAS}" height="{CANVAS}">
  <g transform="translate({CANVAS / 2 - 65 * scale:.3f} {top - 5 * scale:.3f}) scale({scale:.6f})">{inner}</g>
  <g transform="translate({CANVAS / 2 - 12 * k:.3f} {top + glyphs_height + gap - k:.3f}) scale({k:.4f})" fill="none" stroke="#000" stroke-width="{stem / k:.3f}" stroke-linecap="round" stroke-linejoin="round">{cloud}</g>
</svg>
'''


# The front face of Homey's own TV icon (node-homey-lib assets/device/icons/tv.svg): its corners,
# the back edge of its side, and the inset of its screen line, all on the 960 canvas.
HOMEY_TV_FACE = ((77.244, 70.015), (922.48, 164.14), (934.363, 714.25), (80.133, 798.055))
HOMEY_TV_BACK_EDGE = ((38.893, 81.085), (38.893, 773.608))
HOMEY_TV_SCREEN = ((117.67, 122.856), (881.6, 206.7), (891.845, 676.73), (122.975, 751.059))


def homography(corners):
    """The projective map from the unit square onto four corners, clockwise from the top left."""
    (x0, y0), (x1, y1), (x2, y2), (x3, y3) = corners
    dx1, dx2, dy1, dy2 = x1 - x2, x3 - x2, y1 - y2, y3 - y2
    sx, sy = x0 - x1 + x2 - x3, y0 - y1 + y2 - y3
    det = dx1 * dy2 - dx2 * dy1
    g = (sx * dy2 - dx2 * sy) / det
    h = (dx1 * sy - sx * dy1) / det
    a, b, c = x1 - x0 + g * x1, x3 - x0 + h * x3, x0
    d, e, f = y1 - y0 + g * y1, y3 - y0 + h * y3, y0

    def to_canvas(u: float, v: float) -> tuple[float, float]:
        w = g * u + h * v + 1
        return (a * u + b * v + c) / w, (d * u + e * v + f) / w

    def to_square(x: float, y: float) -> tuple[float, float]:
        # solve the 2x2 system the map gives for a known canvas point
        m = ((a - g * x, b - h * x), (d - g * y, e - h * y))
        r = (x - c, y - f)
        det2 = m[0][0] * m[1][1] - m[0][1] * m[1][0]
        return (r[0] * m[1][1] - m[0][1] * r[1]) / det2, (m[0][0] * r[1] - r[0] * m[1][0]) / det2

    return to_canvas, to_square


def driver_icon() -> str:
    """The Frame in the perspective of Homey's own TV icon: wall-hung, a picture in a matte, one cable."""
    face, to_square = homography(HOMEY_TV_FACE)
    # Homey's screen line, read back onto the face, sets the bezel's inset
    screen = [to_square(x, y) for x, y in HOMEY_TV_SCREEN]
    inset_u = (screen[0][0] + screen[3][0] + (1 - screen[1][0]) + (1 - screen[2][0])) / 4
    inset_v = (screen[0][1] + screen[1][1] + (1 - screen[2][1]) + (1 - screen[3][1])) / 4

    # the matted picture, as a share of the face: wider margins left and right, as on a 16:9 face
    pu0, pv0, pu1, pv1 = 0.23, 0.25, 0.77, 0.75

    def picture(u: float, v: float) -> tuple[float, float]:
        return face(pu0 + (pu1 - pu0) * u, pv0 + (pv1 - pv0) * v)

    def cubic(p0, p1, p2, p3, steps=32):
        return [
            tuple(
                (1 - t) ** 3 * a + 3 * (1 - t) ** 2 * t * b + 3 * (1 - t) * t**2 * c + t**3 * d
                for a, b, c, d in zip(p0, p1, p2, p3)
            )
            for t in (i / steps for i in range(steps + 1))
        ]

    hill = (
        cubic((0, 0.80), (0.18, 0.25), (0.40, 0.30), (0.53, 0.62))
        + cubic((0.53, 0.62), (0.66, 0.94), (0.85, 0.40), (1, 0.62))[1:]
    )
    aspect = 9 / 16 * (pu1 - pu0) / (pv1 - pv0)  # keeps the sun round on a 16:9 face
    sun = [
        (0.78 + 0.12 * aspect * math.cos(t), 0.30 + 0.12 * math.sin(t))
        for t in (2 * math.pi * i / 48 for i in range(48))
    ]

    def path(points, closed, weight):
        d = 'M' + ' L'.join(f'{x:.1f},{y:.1f}' for x, y in points) + (' Z' if closed else '')
        return f'<path d="{d}" stroke-width="{weight}"/>'

    (b_top, b_bottom) = HOMEY_TV_BACK_EDGE
    silhouette = [
        HOMEY_TV_FACE[0],
        HOMEY_TV_FACE[1],
        HOMEY_TV_FACE[2],
        HOMEY_TV_FACE[3],
        b_bottom,
        b_top,
    ]
    hang_x, hang_y = face(0.70, 1)
    cable = (
        f'<path d="M{hang_x:.1f},{hang_y + OUTER / 2:.1f} C{hang_x:.1f},{hang_y + 70:.1f} '
        f'{hang_x + 50:.1f},{hang_y + 60:.1f} {hang_x + 50:.1f},{hang_y + 125:.1f}" stroke-width="{INNER}"/>'
    )
    paths = [
        path(silhouette, True, OUTER),
        path([face(0, 0), face(0, 1)], False, INNER),  # the edge between side and front
        path(
            [
                face(inset_u, inset_v),
                face(1 - inset_u, inset_v),
                face(1 - inset_u, 1 - inset_v),
                face(inset_u, 1 - inset_v),
            ],
            True,
            INNER,
        ),
        path([picture(0, 0), picture(1, 0), picture(1, 1), picture(0, 1)], True, INNER),
        path([picture(u, v) for u, v in hill], False, INNER),
        path([picture(u, v) for u, v in sun], True, INNER),
        cable,
    ]
    body = '\n    '.join(paths)
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {CANVAS} {CANVAS}" width="{CANVAS}" height="{CANVAS}">
  <g fill="none" stroke="#000" stroke-linecap="round" stroke-linejoin="round">
    {body}
  </g>
</svg>
'''


def rasterise(svg: Path, size: int) -> Image.Image:
    png = (
        BUILD / f'{svg.parent.parent.name}-{svg.stem}-{size}.png'
    )  # both icons are called icon.svg
    subprocess.run(
        ['sips', '-s', 'format', 'png', '-z', str(size), str(size), str(svg), '--out', str(png)],
        check=True,
        capture_output=True,
    )
    return Image.open(png).convert('RGBA')


def centre_of_mass(svg: str, name: str) -> tuple[float, tuple[int, int, int, int]]:
    """The vertical centre of the drawing's ink, and its extent, on the canvas."""
    path = BUILD / f'{name}.measure.svg'
    path.write_text(svg)
    mask = rasterise(path, CANVAS).split()[3]
    total = weighted = 0
    for y in range(CANVAS):
        row = sum(1 for x in range(CANVAS) if mask.getpixel((x, y)) > 127)
        total += row
        weighted += row * (y + 0.5)
    return weighted / total, mask.point(lambda value: 255 if value > 127 else 0).getbbox()


def centre_weighted(svg: str, name: str) -> str:
    """Moves the whole drawing up or down so the centre of its ink sits on the canvas centre."""
    centre, (_, top, _, bottom) = centre_of_mass(svg, name)
    shift = CANVAS / 2 - centre
    shift = max(min(shift, CANVAS - EDGE - bottom), EDGE - top)  # never past the canvas edge
    opening = svg.index('>', svg.index('<svg')) + 1
    shifted = (
        svg[:opening]
        + f'\n<g transform="translate(0 {shift:.1f})">'
        + svg[opening : svg.rindex('</svg>')]
        + '</g>\n</svg>\n'
    )
    after, _ = centre_of_mass(shifted, name)
    print(
        f'{name}: ink centred at {centre:.0f} px, moved {shift:+.0f} px to {after:.0f} (canvas centre {CANVAS / 2:.0f})'
    )
    return shifted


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
    app = centre_weighted(app_icon(), 'app-icon')
    # the ISC licence asks for its notice in every copy, and docs/ does not ship with the app
    app = app.replace(
        '>',
        f'>\n<!-- The SAMSUNG wordmark as samsung.com serves it. The cloud is cloud-off from Lucide 1.87.0:\n{licence}\n-->',
        1,
    )
    targets = {
        ROOT / 'assets' / 'icon.svg': app,
        ROOT / 'drivers' / 'tv' / 'assets' / 'icon.svg': centre_weighted(
            driver_icon(), 'driver-icon'
        ),
    }
    for path, svg in targets.items():
        ElementTree.fromstring(
            svg
        )  # an icon that is not well-formed XML shows nothing in Homey; stop here instead
        path.write_text(svg)
    preview(list(targets))
    left, top, right, bottom = (
        rasterise(ROOT / 'assets' / 'icon.svg', CANVAS)
        .split()[3]
        .point(lambda value: 255 if value > 127 else 0)
        .getbbox()
    )
    print(
        f'app icon ink: {right - left} x {bottom - top} px, from x {left} to {right}, y {top} to {bottom}'
    )
    print(
        'wrote',
        *[str(path.relative_to(ROOT)) for path in targets],
        'and art/build/icons-preview.png',
    )


if __name__ == '__main__':
    main()
