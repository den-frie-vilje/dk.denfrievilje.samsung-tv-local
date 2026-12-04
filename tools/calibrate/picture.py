"""Draws the calibration picture: 32 x 18 labelled cells of 120 pixels (A1 to AF18), a yellow line every
fourth cell (every 480 pixels) and a red edge. Shown on the Frame under a mount and photographed straight on,
its labels and lines tell where each mount's windows sit (tools/calibrate/measure.py, single.py).

    .venv/bin/python tools/calibrate/picture.py <out.jpg>
"""

import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent.parent
W, H, C = 3840, 2160, 120
font = ImageFont.truetype(str(ROOT / 'assets' / 'fonts' / 'Inter-Medium.ttf'), 40)
img = Image.new('RGB', (W, H), (60, 62, 66))
draw = ImageDraw.Draw(img)
letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
for cx in range(W // C):
    for cy in range(H // C):
        x, y = cx * C, cy * C
        draw.rectangle(
            [x, y, x + C - 1, y + C - 1], fill=(52, 54, 58) if (cx + cy) % 2 else (74, 76, 80)
        )
        name = letters[cx] if cx < 26 else 'A' + letters[cx - 26]
        draw.text(
            (x + C / 2, y + C / 2), f'{name}{cy + 1}', font=font, fill=(236, 236, 232), anchor='mm'
        )
for cx in range(0, W // C + 1, 4):
    draw.line([(cx * C, 0), (cx * C, H)], fill=(250, 200, 40), width=4)
for cy in range(0, H // C + 1, 4):
    draw.line([(0, cy * C), (W, cy * C)], fill=(250, 200, 40), width=4)
draw.rectangle([0, 0, W - 1, H - 1], outline=(230, 30, 40), width=16)
img.save(sys.argv[1], 'JPEG', quality=92)
