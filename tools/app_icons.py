"""Gives every known app a remote button of its own, with an icon: the app's logo from Simple Icons
where it has one, and otherwise a short word from the app's name in Inter, drawn as outlines.

    python3 -m venv .venv && .venv/bin/pip install fonttools uharfbuzz pillow
    .venv/bin/python tools/app_icons.py

Reads lib/knownApps.mts, and Simple Icons (CC0; fetched with npm pack into art/sources/simple-icons
when missing). Writes .homeycompose/capabilities/remote_app_<slug>.json, assets/capabilities/apps/<slug>.svg,
lib/appButtons.mts (each app id's button) and art/build/app-icons-preview.png. Homey gives a button no
icon of its own at runtime, so each app's icon needs a capability of its own.
"""

import json
import re
import subprocess
import tarfile
import unicodedata
from pathlib import Path
from xml.etree import ElementTree

import uharfbuzz as hb
from fontTools.pens.boundsPen import BoundsPen
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
SIMPLE_ICONS_VERSION = '16.39.0'
SIMPLE_ICONS = ROOT / 'art' / 'sources' / 'simple-icons'
FONT = ROOT / 'assets' / 'fonts' / 'Inter-Medium.ttf'
ICONS = ROOT / 'assets' / 'capabilities' / 'apps'
CAPABILITIES = ROOT / '.homeycompose' / 'capabilities'
BUILD = ROOT / 'art' / 'build'
LANGUAGES = ['en', 'nl', 'de', 'fr', 'it', 'sv', 'no', 'es', 'da', 'ru', 'pl', 'ko', 'ar']

# The logo drawn on its 24-unit square, with a margin that gives it the weight of the Material Symbols
# beside it on the button page, which fill about five sixths of theirs.
VIEWBOX = '-2.4 -2.4 28.8 28.8'

# Short forms where the rule in word() reads badly; the name is what the button's title says in full.
WORDS = {
    'Prime Video': 'prime',
    'Amazon Music': 'music',
    'Amazon Alexa': 'alexa',
    'Amazon Luna': 'luna',
    'Disney+': 'D+',
    'Discovery+': 'd+',
    'Hulu': 'hulu',
    'hayu': 'hayu',
    'Tubi Free Movies ＆ TV': 'tubi',
    'Samsung TV Plus': 'TV+',
    'Explore Google Assistant': 'G',
    'BBC iPlayer': 'iP',
    'Peacock TV': 'P',
    'RTL XL (nieuw)': 'RTL',
    'iWantTFC': 'TFC',
    'iQIYI': 'iQ',
    'CANAL+': 'C+',
    '7plus': '7+',
    '10 play': '10',
    '13 Now': '13',
    'ABC iview': 'ABC',
    'Love Nature 4K': 'LN',
    'YouTube TV': 'YTV',
    'Foxtel': 'FOX',
    'BritBox': 'Brit',
    'DRTV': 'DR',
    'TV 2 Play': 'TV 2',
    'Blockbuster': 'BB',
    'YouSee Play': 'YS',
    'Norlys Play': 'NOR',
    'Nordisk Film+': 'NF+',
    'NRK TV': 'NRK',
    'SVT Play': 'SVT',
    'TV4 Play': 'TV4',
    'Tele2 Play': 'T2',
    'Yle Areena': 'Yle',
    'MTV Katsomo': 'MTV',
    'MagentaTV': 'MAG',
    'NPO Start': 'NPO',
    'waipu.tv': 'waipu',
    'Ziggo GO': 'Ziggo',
    'RTVE Play': 'RTVE',
    'Atresplayer': 'A3',
    'Movistar Plus+': 'M+',
    'TVP VOD': 'TVP',
    'TVING': 'TVING',
    'wavve': 'wavve',
    'Shahid': 'SH',
    'STARZPLAY': 'STARZ',
}

# One-colour logos the broadcasters allow, derived from their own files (art/sources/logos/SOURCES.txt).
LOGO_FILES = {'DRTV': 'drtv.svg', 'TV 2 Play': 'tv2play.svg'}

# Logos that are wordmarks too wide to read at a button's size take their word instead.
WORD_NOT_LOGO = {'YouTube TV', 'Foxtel'}

# Samsung's own system apps are no brand; they take the Material Symbol for what they do (Apache-2.0,
# the same set and style as the other button icons).
MATERIAL_SYMBOLS_VERSION = '0.49.0'
SYMBOLS = {'Internet': 'language', 'Gallery': 'photo_library'}


def known_apps() -> dict[str, list[str]]:
    """App name to its ids, in the order lib/knownApps.mts lists them."""
    apps: dict[str, list[str]] = {}
    for app_id, name in re.findall(
        r'\{ id: "([^"]+)", name: "([^"]+)"', (ROOT / 'lib' / 'knownApps.mts').read_text()
    ):
        apps.setdefault(name, []).append(app_id)
    return apps


def slug(name: str) -> str:
    plain = (
        unicodedata.normalize('NFKD', name)
        .encode('ascii', 'ignore')
        .decode()
        .lower()
        .replace('+', ' plus')
    )
    return re.sub(r'[^a-z0-9]+', '_', plain).strip('_')


def simple_icons() -> dict[str, str]:
    """Lower-cased title or alias to the icon's path data."""
    package = SIMPLE_ICONS / 'package'
    if not package.exists():
        SIMPLE_ICONS.mkdir(parents=True, exist_ok=True)
        subprocess.run(
            ['npm', 'pack', f'simple-icons@{SIMPLE_ICONS_VERSION}', '--silent'],
            cwd=SIMPLE_ICONS,
            check=True,
        )
        with tarfile.open(SIMPLE_ICONS / f'simple-icons-{SIMPLE_ICONS_VERSION}.tgz') as archive:
            archive.extractall(SIMPLE_ICONS, filter='data')
    version = json.loads((package / 'package.json').read_text())['version']
    assert version == SIMPLE_ICONS_VERSION, (
        f'Simple Icons {version} in {package}, expected {SIMPLE_ICONS_VERSION}'
    )
    icons = {}
    for icon in json.loads((package / 'data' / 'simple-icons.json').read_text()):
        path = re.search(
            r' d="([^"]+)"', (package / 'icons' / f'{icon["slug"]}.svg').read_text()
        ).group(1)
        for title in [icon['title'], *(icon.get('aliases') or {}).get('aka', [])]:
            icons.setdefault(title.lower(), path)
    return icons


def word(name: str) -> str:
    """Two to four characters from the name: the initials of its words, or a short name as it is."""
    if name in WORDS:
        return WORDS[name]
    words = re.sub(r'\(.*?\)', '', name).replace('.', ' ').split()
    if len(words) == 1:
        single = words[0]
        capitals = re.findall(r'[A-Z0-9+]', single)
        if len(single) <= 4:
            return single
        return ''.join(capitals[:3]) if len(capitals) >= 2 else single[0].upper()
    return ''.join(part[0] for part in words[:3]).upper()


class Lettering:
    """Inter shaped by HarfBuzz, so pairs such as TV keep their kerning, and drawn as outline paths."""

    def __init__(self) -> None:
        self.font = TTFont(FONT)
        self.glyphs = self.font.getGlyphSet()
        self.order = self.font.getGlyphOrder()
        self.cap_height = self.font['OS/2'].sCapHeight
        blob = hb.Blob.from_file_path(str(FONT))
        self.shaper = hb.Font(hb.Face(blob))

    def svg(self, text: str) -> str:
        buffer = hb.Buffer()
        buffer.add_str(text)
        buffer.guess_segment_properties()
        hb.shape(self.shaper, buffer, {'kern': True, 'liga': True})
        placed, pen_x = [], 0
        for info, position in zip(buffer.glyph_infos, buffer.glyph_positions):
            placed.append(
                (self.order[info.codepoint], pen_x + position.x_offset, position.y_offset)
            )
            pen_x += position.x_advance
        bounds = BoundsPen(self.glyphs)
        for glyph, x, y in placed:
            self.glyphs[glyph].draw(TransformPen(bounds, (1, 0, 0, 1, x, y)))
        left, bottom, right, top = bounds.bounds
        # shorter words letter larger; every word fits 22 of the 24 units across
        height = {1: 16, 2: 13, 3: 11, 4: 9}.get(len(text.replace(' ', '')), 8)
        scale = min(height / self.cap_height, 22 / (right - left))
        dx = 12 - (left + right) / 2 * scale
        dy = 12 + (bottom + top) / 2 * scale
        path = SVGPathPen(self.glyphs, ntos=lambda value: f'{value:.3f}'.rstrip('0').rstrip('.'))
        for glyph, x, y in placed:
            self.glyphs[glyph].draw(
                TransformPen(path, (scale, 0, 0, -scale, dx + x * scale, dy - y * scale))
            )
        return path.getCommands()


def material_symbol(symbol: str) -> str:
    url = f'https://unpkg.com/@material-symbols/svg-600@{MATERIAL_SYMBOLS_VERSION}/rounded/{symbol}-fill.svg'
    svg = subprocess.run(
        ['curl', '-sfL', '--max-time', '20', url], check=True, capture_output=True, text=True
    ).stdout
    ElementTree.fromstring(svg)
    return svg


def logo_file(name: str) -> str:
    """A derived logo from art/sources/logos, its proportions kept, centred in the 24-unit square."""
    source = (ROOT / 'art' / 'sources' / 'logos' / LOGO_FILES[name]).read_text()
    x, y, width, height = (
        float(value) for value in re.search(r'viewBox="([^"]+)"', source).group(1).split()
    )
    scale = 24 / max(width, height)
    dx, dy = (24 - width * scale) / 2 - x * scale, (24 - height * scale) / 2 - y * scale
    paths = ''.join(re.findall(r'<path [^>]+/>', source))
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{VIEWBOX}"><title>{name}</title>'
        f'<g transform="translate({dx:.3f} {dy:.3f}) scale({scale:.6f})">{paths}</g></svg>\n'
    )
    ElementTree.fromstring(svg)
    return svg


def icon_svg(path: str, title: str) -> str:
    svg = f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{VIEWBOX}"><title>{title}</title><path d="{path}"/></svg>\n'
    ElementTree.fromstring(svg)  # an icon that is not well-formed XML shows nothing in Homey
    return svg


def preview(buttons: list[tuple[str, str, str]]) -> None:
    """Every icon as Homey's button page shows it, dark on light, with its name and where it came from."""
    columns, cell = 8, 150
    rows = -(-len(buttons) // columns)
    sheet = Image.new('RGB', (columns * cell, rows * cell), (244, 242, 238))
    draw = ImageDraw.Draw(sheet)
    BUILD.mkdir(parents=True, exist_ok=True)
    for index, (name, capability, source) in enumerate(buttons):
        png = BUILD / 'app-icons' / f'{capability}.png'
        png.parent.mkdir(exist_ok=True)
        subprocess.run(
            [
                'sips',
                '-s',
                'format',
                'png',
                '-z',
                '96',
                '96',
                str(ICONS / f'{capability.removeprefix("remote_app_")}.svg'),
                '--out',
                str(png),
            ],
            check=True,
            capture_output=True,
        )
        mask = Image.open(png).convert('RGBA').split()[3].resize((64, 64), Image.LANCZOS)
        x, y = index % columns * cell, index // columns * cell
        sheet.paste((24, 24, 24), (x + 43, y + 20, x + 107, y + 84), mask)
        draw.text((x + 8, y + 100), name[:22], fill=(24, 24, 24))
        draw.text((x + 8, y + 116), source, fill=(140, 140, 140))
    sheet.save(BUILD / 'app-icons-preview.png')


def main() -> None:
    template = json.loads((CAPABILITIES / 'remote_app.json').read_text())
    logos = simple_icons()
    lettering = Lettering()
    ICONS.mkdir(parents=True, exist_ok=True)
    for old in ICONS.glob('*.svg'):
        old.unlink()
    for old in CAPABILITIES.glob('remote_app_*.json'):
        old.unlink()
    buttons, by_id = [], {}
    for name, ids in known_apps().items():
        key = slug(name)
        capability = f'remote_app_{key}'
        logo = None if name in WORD_NOT_LOGO else logos.get(name.lower())
        if name in LOGO_FILES:
            svg, source = logo_file(name), 'logo, derived'
        elif name in SYMBOLS:
            svg, source = material_symbol(SYMBOLS[name]), f'Material Symbols: {SYMBOLS[name]}'
        else:
            path, source = (
                (logo, 'Simple Icons')
                if logo
                else (lettering.svg(word(name)), f'word: {word(name)}')
            )
            svg = icon_svg(path, name.replace('&', '&amp;'))
        (ICONS / f'{key}.svg').write_text(svg)
        definition = {
            **template,
            'title': {language: name for language in LANGUAGES},
            'icon': f'/assets/capabilities/apps/{key}.svg',
        }
        (CAPABILITIES / f'{capability}.json').write_text(
            json.dumps(definition, ensure_ascii=False, indent=2) + '\n'
        )
        buttons.append((name, capability, source))
        by_id.update({app_id: capability for app_id in ids})
    # an id the source gives to two apps keeps the shared button, titled with the name the TV reports
    claims = [app_id for ids in known_apps().values() for app_id in ids]
    for app_id in sorted({app_id for app_id in claims if claims.count(app_id) > 1}):
        print(f'{app_id} is listed for more than one app; it keeps the shared button')
        del by_id[app_id]
    lines = '\n'.join(
        f'  {json.dumps(app_id)}: {json.dumps(capability)},' for app_id, capability in by_id.items()
    )
    buttons_module = ROOT / 'lib' / 'appButtons.mts'
    buttons_module.write_text(
        '// Generated by tools/app_icons.py from lib/knownApps.mts.\n\n'
        "/** Each known app id's remote button: the capability that opens the app. */\n"
        f'export const APP_BUTTONS: Readonly<Record<string, string>> = {{\n{lines}\n}};\n'
    )
    # the repository's formatter has the last word on generated code, as on written code
    subprocess.run(['npx', 'prettier', '--write', str(buttons_module)], check=True, cwd=ROOT)
    preview(buttons)
    print(
        f'{len(buttons)} buttons, {sum(1 for button in buttons if button[2] == "Simple Icons")} with a logo'
    )


if __name__ == '__main__':
    main()
