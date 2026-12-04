"""For a single mount that shows the whole picture (Flexible): the window's place on the screen, in screen
pixels of 3840 x 2160, and how much the picture is stretched across it.

The screen is found by brightness, the light mount against the dark frame, which moiré on the mount does
not upset. The picture's edges come from its yellow lines, every 480 pixels: with the whole picture shown,
the first line is at 480 and the last at 3360 across, 1920 down. Left and right, and top and bottom, are
averaged to take out the camera's tilt.

    .venv/bin/python tools/calibrate/whole.py <photo.jpg>
"""

import json
import sys

import numpy as np
from PIL import Image

im = np.asarray(Image.open(sys.argv[1]).convert('RGB')).astype(int)
H, W, _ = im.shape
r, g, b = im[..., 0], im[..., 1], im[..., 2]
light = im.mean(axis=2) > 170
yellow = (r > 150) & (g > 110) & (r - b > 45) & (g - b > 25)
red = (r > 170) & (g < 110) & (b < 120)


def extent(profile):
    lit = np.where(profile)[0]
    return lit.min(), lit.max()


# the screen: the outermost light pixels, along the middle third of the rows and the middle half of the columns
rows = [extent(light[y]) for y in range(H // 3, 2 * H // 3, 20)]
cols = [extent(light[:, x]) for x in range(W // 4, 3 * W // 4, 20)]
sx0, sx1 = np.median([a for a, _ in rows]), np.median([z for _, z in rows])
sy0, sy1 = np.median([a for a, _ in cols]), np.median([z for _, z in cols])

inner = yellow[int(sy0) + 20 : int(sy1) - 20, int(sx0) + 20 : int(sx1) - 20].astype(float)


def lines(profile, offset, length):
    """The centres of the yellow lines along one axis, as measure.py finds them."""
    smooth = np.convolve(profile, np.ones(5), 'same')
    found = []
    for i in range(2, len(smooth) - 2):
        if smooth[i] >= 0.25 * length and smooth[i] == smooth[max(0, i - 15) : i + 16].max():
            window = profile[max(0, i - 4) : i + 5]
            centre = (
                offset
                + (np.arange(max(0, i - 4), max(0, i - 4) + len(window)) * window).sum()
                / window.sum()
            )
            if found and centre - found[-1] < 6:
                found[-1] = (found[-1] + centre) / 2
            else:
                found.append(centre)
    return found


across = lines(inner.sum(axis=0), sx0 + 20, inner.shape[0])
down = lines(inner.sum(axis=1), sy0 + 20, inner.shape[1])
assert (len(across), len(down)) == (7, 4), (
    f'expected 7 and 4 lines, found {len(across)} and {len(down)}'
)
step_x, first_x = np.polyfit(np.arange(7), across, 1)
step_y, first_y = np.polyfit(np.arange(4), down, 1)
px0, px1 = first_x - step_x, first_x + 7 * step_x
py0, py1 = first_y - step_y, first_y + 3.5 * step_y

# only a whole picture: its red edge must lie where the lines put the picture's edges (a cropped one fails here)
middle_row, middle_col = red[int((sy0 + sy1) / 2)], red[:, int((sx0 + sx1) / 2)]
edges = [*extent(middle_row), *extent(middle_col)] if middle_row.any() and middle_col.any() else []
assert len(edges) == 4 and all(
    abs(found - edge) < 0.1 * step
    for found, edge, step in zip(edges, (px0, px1, py0, py1), (step_x, step_x, step_y, step_y))
), (
    f'the red edge is not at the picture edges {[round(e) for e in (px0, px1, py0, py1)]}: {edges}; is the whole picture shown?'
)

sw, sh = sx1 - sx0, sy1 - sy0
mx = ((px0 - sx0) + (sx1 - px1)) / 2 / sw * 3840
my = ((py0 - sy0) + (sy1 - py1)) / 2 / sh * 2160
print(
    json.dumps(
        {
            'screen_aspect': round(sw / sh, 3),
            'window': [round(mx), round(my), round(3840 - mx), round(2160 - my)],
            'window_aspect': round((3840 - 2 * mx) / (2160 - 2 * my), 3),
            'stretch': round((step_x / sw * 3840) / (step_y / sh * 2160), 3),
        }
    )
)
