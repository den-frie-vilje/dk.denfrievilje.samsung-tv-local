"""Draws the widgets' preview images, light and dark, in the language of basmilius/homey-flowbits' previews
(measured from its widgets/*/preview-*.png): 1024 x 1024, transparent, a card within a 64-pixel margin with
a 35-pixel radius and a 56-pixel inset, grey placeholder pills 41 pixels high, and one accent in Homey's blue.

Each widget is drawn to its own proportions: the rectangles below are its parts as the headless harness
measured them, in CSS pixels at 328 pixels of content width, scaled so that width fills the card.

    .venv/bin/python tools/widget_previews.py
"""

from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
SCALE = 4  # drawn large and reduced, for smooth corners
SIZE, MARGIN, RADIUS, INSET, PILL = 1024, 64, 35, 56, 41
WIDTH = 328  # the widgets' content width in the harness
K = (SIZE - 2 * MARGIN - 2 * INSET) / WIDTH
BLUE = (0, 130, 250)
MODES = {
    'light': {
        'card': (255, 255, 255),
        'bar': (234, 234, 241),
        'deep': (210, 210, 220),
        'ink': (255, 255, 255),
    },
    'dark': {
        'card': (31, 32, 41),
        'bar': (59, 61, 74),
        'deep': (84, 86, 102),
        'ink': (255, 255, 255),
    },
}


class Canvas:
    """A card of the widget's height, centred; every coordinate is in the widget's CSS pixels."""

    def __init__(self, colours, height: float) -> None:
        self.colours = colours
        self.image = Image.new('RGBA', (SIZE * SCALE, SIZE * SCALE), (0, 0, 0, 0))
        self.draw = ImageDraw.Draw(self.image)
        card = height * K + 2 * INSET
        self.top = (SIZE - card) / 2
        self.left = MARGIN + INSET
        self.raw_box(MARGIN, self.top, SIZE - MARGIN, self.top + card, RADIUS, colours['card'])
        self.top += INSET

    def raw_box(self, x0, y0, x1, y1, radius, fill=None, outline=None, width=0):
        s = SCALE
        self.draw.rounded_rectangle(
            [x0 * s, y0 * s, x1 * s, y1 * s],
            radius * s,
            fill=fill,
            outline=outline,
            width=round(width * s),
        )

    def box(self, x, y, w, h, radius, fill=None, outline=None, width=0):
        self.raw_box(
            self.left + x * K,
            self.top + y * K,
            self.left + (x + w) * K,
            self.top + (y + h) * K,
            radius * K,
            fill,
            outline,
            width,
        )

    def circle(self, cx, cy, r, fill):
        self.box(cx - r, cy - r, 2 * r, 2 * r, r, fill)

    def pill(self, x, cy, w, fill, height=PILL):
        """A placeholder for a line of text, Flowbits' 41 pixels high whatever the scale."""
        h = height / K
        self.box(x, cy - h / 2, w, h, h / 2, fill)

    def save(self, path: Path) -> None:
        self.image.resize((SIZE, SIZE), Image.LANCZOS).save(path)


def art(colours) -> Canvas:
    """The strip (add tile, then pieces, one ringed), the piece under a modern mount, the row of tools."""
    c = Canvas(colours, 298)
    bar, deep = colours['bar'], colours['deep']
    c.box(0, 0, 80, 45, 6, bar)
    c.box(37, 16.5, 6, 12, 1, deep)
    c.box(34, 19.5, 12, 6, 1, deep)
    for index in range(3):
        x = 88 + index * 88
        if index == 0:
            c.box(x - 4, -4, 88, 53, 9, outline=BLUE, width=5)
        # the strip runs on past the edge, as it scrolls
        c.box(x, 0, min(80, WIDTH - x), 45, 6, deep if index == 0 else bar)
    c.box(0, 57, 328, 185, 10, bar)
    c.box(328 * 0.082, 57 + 185 * 0.15, 328 * 0.836, 185 * 0.70, 2, deep)
    for x, w in ((0, 103), (107, 71)):
        c.circle(x + 18, 276, 10, bar)
        c.pill(x + 34, 276, w - 44, bar)
    for x in (236, 284):
        c.circle(x + 22, 276, 10, bar)
    return c


def message(colours) -> Canvas:
    """The text field, the switch that turns the TV on for it, how long, and the button that shows it."""
    c = Canvas(colours, 166)
    bar, deep, ink = colours['bar'], colours['deep'], colours['ink']
    c.box(0, 0, 328, 72, 6, bar)
    c.pill(12, 24, 150, deep)
    c.pill(12, 48, 100, deep)
    c.pill(0, 97, 120, bar)
    c.box(284, 84, 44, 26, 13, deep)
    c.circle(297, 97, 11, ink)
    c.pill(0, 144, 80, bar)
    c.box(253, 122, 75, 44, 6, BLUE)
    c.pill(268, 144, 45, ink, 24)
    return c


def remote(colours) -> Canvas:
    """The ladder with On checked, the app on screen and the volume, the side buttons and rockers beside the
    clickpad, and the apps, the one on screen lit."""
    c = Canvas(colours, 322)
    bar, deep, card, ink = colours['bar'], colours['deep'], colours['card'], colours['ink']
    c.box(0, 0, 328, 50, 25, bar)
    for index in range(3):
        x = 3 + index * 107
        c.box(x, 3, 107, 44, 22, BLUE if index == 2 else bar)
        c.pill(x + 27, 25, 53, ink if index == 2 else deep, 24)
    c.pill(0, 78, 110, bar)
    c.pill(292, 78, 36, bar)
    for y in (106, 158, 210):
        c.circle(24, y + 24, 24, bar)
    c.box(52, 106, 48, 152, 24, bar)
    c.box(104, 106, 48, 100, 24, bar)
    c.circle(128, 234, 24, bar)
    cx, cy = 180 + 74, 108 + 74
    c.circle(cx, cy, 74, bar)
    c.circle(cx, cy, 33, card)
    c.circle(cx, cy, 30, bar)
    for index in range(5):
        c.box(index * 56, 274, 48, 48, 6, BLUE if index == 0 else bar)
    return c


def main() -> None:
    for name, draw in {'art': art, 'message': message, 'remote': remote}.items():
        for mode, colours in MODES.items():
            draw(colours).save(ROOT / 'widgets' / name / f'preview-{mode}.png')
            print(f'widgets/{name}/preview-{mode}.png')


if __name__ == '__main__':
    main()
