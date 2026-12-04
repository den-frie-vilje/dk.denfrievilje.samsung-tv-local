"""Derives the message fonts the app ships from the Noto sources in art/sources/fonts.

    python3 -m venv .venv && .venv/bin/pip install fonttools
    .venv/bin/python tools/fonts.py

Inter Medium covers Latin, Greek and Cyrillic. Arabic and Korean, two of Homey's languages, come from
Noto Sans at the same weight (500), each cut to its own script plus punctuation so the app stays small.
All three fonts are under the SIL Open Font License; the licence texts ship beside them.
"""

import urllib.request
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

ROOT = Path(__file__).resolve().parent.parent
SOURCES = ROOT / 'art' / 'sources' / 'fonts'
TARGET = ROOT / 'assets' / 'fonts'

PUNCTUATION = [(0x0020, 0x007E), (0x00A0, 0x00BF), (0x2000, 0x206F)]
FONTS = {
    'NotoSansArabic-Medium.ttf': (
        'NotoSansArabic-Variable.ttf',
        {'wght': 500, 'wdth': 100},
        [(0x0600, 0x06FF), (0x0750, 0x077F), (0xFB50, 0xFDFF), (0xFE70, 0xFEFF)],
    ),
    'NotoSansKR-Medium.ttf': (
        'NotoSansKR-Variable.ttf',
        {'wght': 500},
        [(0x1100, 0x11FF), (0x3130, 0x318F), (0xAC00, 0xD7A3), (0x3000, 0x303F), (0xFF00, 0xFFEF)],
    ),
}


# Google Fonts' variable sources; fetched when missing, as they are too large to keep in git
DOWNLOADS = {
    'NotoSansArabic-Variable.ttf': 'https://raw.githubusercontent.com/google/fonts/main/ofl/notosansarabic/NotoSansArabic%5Bwdth,wght%5D.ttf',
    'NotoSansKR-Variable.ttf': 'https://raw.githubusercontent.com/google/fonts/main/ofl/notosanskr/NotoSansKR%5Bwght%5D.ttf',
    'Noto-OFL.txt': 'https://raw.githubusercontent.com/google/fonts/main/ofl/notosansarabic/OFL.txt',
}


def main() -> None:
    SOURCES.mkdir(parents=True, exist_ok=True)
    for name, url in DOWNLOADS.items():
        if not (SOURCES / name).exists():
            urllib.request.urlretrieve(url, SOURCES / name)
    for target, (source, axes, ranges) in FONTS.items():
        font = instancer.instantiateVariableFont(TTFont(SOURCES / source), axes)
        options = subset.Options()
        options.layout_features = ['*']  # keep Arabic joining and Korean shaping
        options.name_IDs = ['*']
        subsetter = subset.Subsetter(options)
        subsetter.populate(
            unicodes=[code for start, end in ranges + PUNCTUATION for code in range(start, end + 1)]
        )
        subsetter.subset(font)
        font.save(TARGET / target)
        print(f'{target}: {(TARGET / target).stat().st_size // 1024} KB')
    (TARGET / 'Noto-LICENSE.txt').write_text((SOURCES / 'Noto-OFL.txt').read_text())


if __name__ == '__main__':
    main()
