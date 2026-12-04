import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

const LANGUAGES = ['en', 'nl', 'de', 'fr', 'it', 'sv', 'no', 'es', 'da', 'ru', 'pl', 'ko', 'ar'];
const root = new URL('../', import.meta.url);

async function jsonFiles(folder: string): Promise<string[]> {
  const entries = await readdir(new URL(folder, root), { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => `${entry.parentPath}/${entry.name}`);
}

/** Every `{ "en": … }` object under a value, with the path that leads to it. */
function translationObjects(
  value: unknown,
  path: string,
): { path: string; object: Record<string, unknown> }[] {
  if (value === null || typeof value !== 'object') return [];
  const object = value as Record<string, unknown>;
  if (typeof object['en'] === 'string') return [{ path, object }];
  return Object.entries(object).flatMap(([key, child]) =>
    translationObjects(child, `${path}.${key}`),
  );
}

function keys(value: unknown, path = ''): string[] {
  if (value === null || typeof value !== 'object') return [path];
  return Object.entries(value).flatMap(([key, child]) => keys(child, `${path}.${key}`));
}

describe('translations', () => {
  it('gives every manifest text in every language', async () => {
    const files = [...(await jsonFiles('.homeycompose')), ...(await jsonFiles('drivers'))];
    let inspected = 0;
    for (const file of files) {
      const found = translationObjects(JSON.parse(await readFile(file, 'utf8')), '');
      inspected += found.length;
      for (const { path, object } of found) {
        for (const language of LANGUAGES) {
          assert.equal(typeof object[language], 'string', `${file}${path} has no ${language}`);
        }
      }
    }
    assert.ok(inspected > 100, `only ${inspected} texts inspected`);
  });

  it('names Repair as Homey itself does in each language (my.homey.app locale chunks)', async () => {
    const homeyRepair: Record<string, string> = {
      en: 'Repair',
      nl: 'Repareren',
      de: 'Reparieren',
      fr: 'Réparer',
      it: 'Ripara',
      sv: 'Reparera',
      no: 'Reparer',
      es: 'Reparar',
      da: 'Reparer',
      ru: 'Исправить',
      pl: 'Napraw',
      ko: '수리',
      ar: 'إصلاح',
    };
    for (const language of LANGUAGES) {
      const locale = JSON.parse(
        await readFile(new URL(`locales/${language}.json`, root), 'utf8'),
      ) as Record<string, Record<string, string>>;
      for (const text of [
        locale['pair']?.['repair_needed'],
        locale['error']?.['ip_control_not_paired'],
      ]) {
        assert.ok(text?.includes(homeyRepair[language] ?? '?'), `${language}: ${text}`);
      }
    }
  });

  it('ships a store readme in every language', async () => {
    for (const language of LANGUAGES.filter((code) => code !== 'en')) {
      const readme = await readFile(new URL(`README.${language}.txt`, root), 'utf8');
      assert.ok(
        readme.trim().split(/\n\s*\n/).length <= 2 && !/https?:|[#*]/.test(readme),
        language,
      );
    }
  });

  it('has the same keys in every locale file', async () => {
    const english = keys(JSON.parse(await readFile(new URL('locales/en.json', root), 'utf8')));
    assert.ok(english.length > 5);
    for (const language of LANGUAGES) {
      const locale = keys(
        JSON.parse(await readFile(new URL(`locales/${language}.json`, root), 'utf8')),
      );
      assert.deepEqual(locale, english, `locales/${language}.json`);
    }
  });
});
