"""Measures a photo of the Frame showing the calibration picture (picture.py) under a mount: the screen (where the light mount meets the frame), each
window (what is not mount inside the screen), and in each window the yellow grid lines, which fall every
480 pixels of the 3840 x 2160 calibration picture. From the lines it maps each window to the part of the
picture it shows, and the window to its place on the screen.

    .venv/bin/python tools/calibrate/measure.py <photo.jpg>
"""

import json
import sys

import numpy as np
from PIL import Image

im = np.asarray(Image.open(sys.argv[1]).convert('RGB')).astype(int)
H, W, _ = im.shape
r, g, b = im[..., 0], im[..., 1], im[..., 2]
mount = (b > 185) & (r > 135) & (b - r < 75) & (b >= g)
yellow = (r > 150) & (g > 110) & (r - b > 45) & (g - b > 25)


def runs(mask, minimum):
    out = []
    inside = False
    for i, v in enumerate(mask):
        if v and not inside:
            start = i
            inside = True
        if not v and inside:
            if i - start >= minimum:
                out.append((start, i - 1))
            inside = False
    if inside and len(mask) - start >= minimum:
        out.append((start, len(mask) - 1))
    return out


# the screen: the longest run of mostly-mount rows and columns
sy = max(runs(mount.mean(axis=1) > 0.35, 50), key=lambda r: r[1] - r[0])
sx = max(runs(mount.mean(axis=0) > 0.35, 50), key=lambda r: r[1] - r[0])
# extend to the mount's outer edge along the middle row and column
mid_y = (sy[0] + sy[1]) // 2
mid_x = (sx[0] + sx[1]) // 2
row = mount[mid_y]
col = mount[:, mid_x]
x0 = next(x for x in range(W) if row[x : x + 8].all())
x1 = next(x for x in range(W - 1, 0, -1) if row[x - 8 : x].all())
y0 = next(y for y in range(H) if col[y : y + 8].all())
y1 = next(y for y in range(H - 1, 0, -1) if col[y - 8 : y].all())
screen = (x0, y0, x1, y1)
inner = ~mount[y0:y1, x0:x1]
wins = runs(inner.mean(axis=0) > 0.2, 60)


def clusters(values, gap=4):
    values = sorted(values)
    out = []
    for v in values:
        if out and v - out[-1][-1] <= gap:
            out[-1].append(v)
        else:
            out.append([v])
    return [(round(sum(c) / len(c), 1), len(c)) for c in out]


result = {'photo': [W, H], 'screen': screen, 'windows': []}
for a, bx in wins:
    wx0, wx1 = x0 + a, x0 + bx
    ys = runs(inner[:, a + 5 : bx - 5].mean(axis=1) > 0.5, 60)
    wy0, wy1 = y0 + ys[0][0], y0 + ys[0][1]
    yw = yellow[wy0 + 3 : wy1 - 3, wx0 + 3 : wx1 - 3].astype(float)

    def peaks(profile, offset, length):
        smooth = np.convolve(profile, np.ones(5), 'same')
        out = []
        for i in range(2, len(smooth) - 2):
            if smooth[i] >= 0.25 * length and smooth[i] == smooth[max(0, i - 15) : i + 16].max():
                window = profile[max(0, i - 4) : i + 5]
                centre = (
                    np.arange(max(0, i - 4), max(0, i - 4) + len(window)) * window
                ).sum() / window.sum()
                out.append(round(offset + centre, 1))
        return out

    v = peaks(yw.sum(axis=0), wx0 + 3, yw.shape[0])
    h = peaks(yw.sum(axis=1), wy0 + 3, yw.shape[1])
    result['windows'].append({'x': [wx0, wx1], 'y': [wy0, wy1], 'vertical': v, 'horizontal': h})
print(json.dumps(result))
