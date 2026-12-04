import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

const read = (path: string) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const view = await read('.homeycompose/drivers/pair/permissions/index.html');
const driver = await read('drivers/tv/driver.mts');
const manifest = JSON.parse(await read('drivers/tv/driver.compose.json')) as {
  pair?: { id: string; $template?: string }[];
  repair?: { id: string; $template?: string }[];
};
const english = JSON.parse(await read('locales/en.json')) as Record<string, unknown>;

const lookup = (key: string) => key.split('.').reduce<unknown>((value, part) => (value as Record<string, unknown> | undefined)?.[part], english);

describe('the permission screen', () => {
  it('is the same screen when adding a TV and when repairing one', async () => {
    assert.deepEqual(manifest.repair, [{ id: 'permissions', $template: 'permissions' }]);
    assert.deepEqual(manifest.pair?.map((step) => step.id), ['list_devices', 'permissions', 'add_devices']);
    assert.equal(manifest.pair?.[1]?.$template, 'permissions');
    assert.equal(await read('.homeycompose/drivers/repair/permissions/index.html'), view);
  });

  it('only uses texts that exist in the locale files', () => {
    const keys = [...view.matchAll(/(?:__\('|data-i18n=")([a-z_.]+)/g)].map((match) => match[1] ?? '');
    assert.ok(keys.length >= 6, `only ${keys.length} texts found`);
    for (const key of keys) assert.equal(typeof lookup(key), 'string', `no text for ${key}`);
  });

  it('only calls handlers the driver registers', () => {
    const events = [...view.matchAll(/Homey\.emit\('([a-z_]+)'/g)].map((match) => match[1] ?? '');
    assert.ok(events.length >= 3, `only ${events.length} calls found`);
    for (const event of events) assert.ok(driver.includes(`setHandler('${event}'`), `the driver has no handler for ${event}`);
  });

  it('tells people in the unavailable messages to use Repair', () => {
    assert.match(String(lookup('pair.repair_needed')), /Repair/);
    assert.match(String(lookup('error.ip_control_not_paired')), /Repair/);
  });
});
