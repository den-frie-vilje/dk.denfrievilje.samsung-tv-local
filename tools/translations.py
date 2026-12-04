"""Exports the app's texts for translation, and applies translations back, in all of Homey's languages.

    python3 tools/translations.py export <folder>          writes <folder>/strings.json
    python3 tools/translations.py apply <folder> <lang>...  reads <folder>/out/<lang>.json

strings.json is a list of {en, da, where}; a translation is a list of the same length, in the same order.
Applying checks each translation first: same placeholders ([[name]], !{{a|b}}, __name__), no empty text,
and real characters rather than escapes. Files are written as UTF-8 with every character as itself.
"""

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LANGUAGES = [
    'en',
    'nl',
    'de',
    'fr',
    'it',
    'sv',
    'no',
    'es',
    'da',
    'ru',
    'pl',
    'ko',
    'ar',
]  # Homey's, in its docs' order
README = 'README.txt'


def manifests() -> list[Path]:
    return sorted([*ROOT.glob('.homeycompose/**/*.json'), *ROOT.glob('drivers/**/*.compose.json')])


def translation_objects(value, found):
    """Every {"en": ...} object in a manifest."""
    if isinstance(value, dict):
        if isinstance(value.get('en'), str):
            found.append(value)
        else:
            for child in value.values():
                translation_objects(child, found)
    elif isinstance(value, list):
        for child in value:
            translation_objects(child, found)
    return found


def flat(value, prefix=''):
    out = {}
    for key, child in value.items():
        if isinstance(child, dict):
            out.update(flat(child, f'{prefix}{key}.'))
        else:
            out[f'{prefix}{key}'] = child
    return out


def unflat(pairs):
    out = {}
    for path, text in pairs.items():
        node = out
        *parents, last = path.split('.')
        for part in parents:
            node = node.setdefault(part, {})
        node[last] = text
    return out


def write_json(path: Path, value) -> None:
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')


def export(folder: Path) -> None:
    texts: dict[str, dict] = {}
    for path in manifests():
        for item in translation_objects(json.loads(path.read_text(encoding='utf-8')), []):
            texts.setdefault(item['en'], {'da': item.get('da'), 'where': []})['where'].append(
                str(path.relative_to(ROOT))
            )
    english = flat(json.loads((ROOT / 'locales' / 'en.json').read_text(encoding='utf-8')))
    danish = flat(json.loads((ROOT / 'locales' / 'da.json').read_text(encoding='utf-8')))
    for key, text in english.items():
        texts.setdefault(text, {'da': danish.get(key), 'where': []})['where'].append(
            f'locales:{key}'
        )
    readme = (ROOT / README).read_text(encoding='utf-8').strip()
    texts[readme] = {
        'da': (ROOT / 'README.da.txt').read_text(encoding='utf-8').strip(),
        'where': ['README.txt (store readme, plain text)'],
    }
    folder.mkdir(parents=True, exist_ok=True)
    write_json(
        folder / 'strings.json',
        [{'en': en, 'da': entry['da'], 'where': entry['where'][:3]} for en, entry in texts.items()],
    )
    print(f'{len(texts)} texts written to {folder / "strings.json"}')


PLACEHOLDERS = re.compile(r'\[\[[a-z_]+\]\]|__[a-z_]+__')


def check(english: str, translated: str) -> list[str]:
    problems = []
    if not isinstance(translated, str) or not translated.strip():
        return ['empty']
    if sorted(PLACEHOLDERS.findall(english)) != sorted(PLACEHOLDERS.findall(translated)):
        problems.append(
            f'placeholders {sorted(PLACEHOLDERS.findall(english))} became {sorted(PLACEHOLDERS.findall(translated))}'
        )
    if (
        english.count('!{{') != translated.count('!{{')
        or re.search(r'!\{\{[^|}]+\|[^}]+\}\}', translated) is None
        and '!{{' in english
    ):
        problems.append('the !{{a|b}} construct is missing or malformed')
    if re.search(r'\\u[0-9a-fA-F]{4}', translated):
        problems.append('contains an escape instead of the character')
    return problems


def apply(folder: Path, languages: list[str]) -> None:
    strings = json.loads((folder / 'strings.json').read_text(encoding='utf-8'))
    tables = {}
    failed = False
    for language in languages:
        translated = json.loads((folder / 'out' / f'{language}.json').read_text(encoding='utf-8'))
        if len(translated) != len(strings):
            print(f'{language}: {len(translated)} texts for {len(strings)}')
            failed = True
            continue
        for index, (item, text) in enumerate(zip(strings, translated)):
            for problem in check(item['en'], text):
                print(f'{language} #{index}: {problem}: {item["en"][:60]!r} -> {str(text)[:60]!r}')
                failed = True
        tables[language] = {item['en']: text for item, text in zip(strings, translated)}
    if failed:
        sys.exit('nothing applied')

    for path in manifests():
        manifest = json.loads(path.read_text(encoding='utf-8'))
        for item in translation_objects(manifest, []):
            for language, table in tables.items():
                item[language] = table[item['en']]
            # keep Homey's language order, so diffs stay readable
            ordered = {language: item[language] for language in LANGUAGES if language in item}
            item.clear()
            item.update(ordered)
        write_json(path, manifest)

    english = flat(json.loads((ROOT / 'locales' / 'en.json').read_text(encoding='utf-8')))
    readme = (ROOT / README).read_text(encoding='utf-8').strip()
    for language, table in tables.items():
        write_json(
            ROOT / 'locales' / f'{language}.json',
            unflat({key: table[text] for key, text in english.items()}),
        )
        (ROOT / f'README.{language}.txt').write_text(table[readme] + '\n', encoding='utf-8')
    print('applied', ', '.join(tables))


if __name__ == '__main__':
    command, folder, *rest = sys.argv[1:]
    {'export': lambda: export(Path(folder)), 'apply': lambda: apply(Path(folder), rest)}[command]()
