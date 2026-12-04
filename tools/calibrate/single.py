"""For a single mount: the window's place on the screen, in screen pixels of 3840 x 2160, averaging the
two sides of each axis to take out the camera's tilt.

    .venv/bin/python tools/calibrate/single.py <photo.jpg>
"""

import json
import subprocess
import sys
from pathlib import Path

d = json.loads(
    subprocess.run(
        [sys.executable, '-I', str(Path(__file__).with_name('measure.py')), sys.argv[1]],
        capture_output=True,
        text=True,
        check=True,
    ).stdout
)
x0, y0, x1, y1 = d['screen']
w = d['windows'][0]
sw, sh = x1 - x0, y1 - y0
left, right = (w['x'][0] - x0) / sw, (x1 - w['x'][1]) / sw
top, bottom = (w['y'][0] - y0) / sh, (y1 - w['y'][1]) / sh
mx, my = (left + right) / 2 * 3840, (top + bottom) / 2 * 2160
print(
    f'screen aspect {sw / sh:.3f}; margins left {left:.4f} right {right:.4f} top {top:.4f} bottom {bottom:.4f}'
)
print(
    f'window {round(mx)}, {round(my)}, {round(3840 - mx)}, {round(2160 - my)}  ({round(3840 - 2 * mx)} x {round(2160 - 2 * my)}, aspect {(3840 - 2 * mx) / (2160 - 2 * my):.3f})'
)
