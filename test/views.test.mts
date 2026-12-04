import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

const read = (path: string) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');
const permissions = await read('.homeycompose/drivers/pair/permissions/index.html');
const appsView = await read('.homeycompose/drivers/pair/remote_apps/index.html');
const chooser = await read('.homeycompose/drivers/pair/remote_apps/assets/remote-apps.js');
const configure = await read('settings/index.html');
const views = { permissions, appsView, chooser, configure };
const driver = await read('drivers/tv/driver.mts');
const api = await read('api.mts');
const manifest = JSON.parse(await read('drivers/tv/driver.compose.json')) as {
  pair?: { id: string; $template?: string }[];
  repair?: { id: string; $template?: string }[];
};
const app = JSON.parse(await read('.homeycompose/app.json')) as { api?: Record<string, { method: string; path: string }> };
const english = JSON.parse(await read('locales/en.json')) as Record<string, unknown>;

const lookup = (key: string) => key.split('.').reduce<unknown>((value, part) => (value as Record<string, unknown> | undefined)?.[part], english);

describe('the views', () => {
  it('ask for the permissions when adding a TV and under Repair, and for the app buttons only when adding one', async () => {
    assert.deepEqual(manifest.pair?.map((step) => step.id), ['list_devices', 'permissions', 'remote_apps', 'add_devices']);
    assert.deepEqual(manifest.pair?.slice(1, 3).map((step) => step.$template), ['permissions', 'remote_apps']);
    assert.deepEqual(manifest.repair, [{ id: 'permissions', $template: 'permissions' }]);
    assert.equal(await read('.homeycompose/drivers/repair/permissions/index.html'), permissions);
    assert.doesNotMatch(permissions, /remote_apps|['"]apps\./);
    const repair = driver.slice(driver.indexOf('onRepair('), driver.indexOf('\n  }\n', driver.indexOf('onRepair(')));
    assert.doesNotMatch(repair, /remote_apps|RemoteApp/);
  });

  it('show the same app chooser when adding a TV and on the Configure page', async () => {
    assert.match(appsView, /'\{\{assets\}\}\/remote-apps\.js'/);
    assert.match(configure, /<script src="remote-apps\.js"><\/script>/);
    assert.equal(await read('settings/remote-apps.js'), chooser);
  });

  it('only use texts that exist in the locale files', () => {
    for (const [name, view] of Object.entries(views)) {
      const keys = [...view.matchAll(/(?:__\('|data-i18n="|translate\(')([a-z_.]+)/g)].map((match) => match[1] ?? '');
      assert.ok(keys.length >= 2, `${name}: only ${keys.length} texts found`);
      for (const key of keys) assert.equal(typeof lookup(key), 'string', `${name}: no text for ${key}`);
    }
  });

  it('only call handlers the driver registers', () => {
    const events = [...`${permissions}${appsView}`.matchAll(/Homey\.emit\('([a-z_]+)'/g)].map((match) => match[1] ?? '');
    assert.ok(events.length >= 5, `only ${events.length} calls found`);
    for (const event of events) assert.ok(driver.includes(`setHandler('${event}'`), `the driver has no handler for ${event}`);
  });

  it('only call routes the app declares, each implemented in api.mts', () => {
    const routes = Object.entries(app.api ?? {});
    assert.deepEqual(routes.map(([, route]) => `${route.method} ${route.path}`), ['GET /tvs', 'GET /tvs/:id/apps', 'PUT /tvs/:id/apps']);
    for (const [name] of routes) assert.match(api, new RegExp(`async ${name}\\(`), `api.mts has no ${name}`);
    const calls = [...configure.matchAll(/api\('(GET|PUT)', '(\/tvs[^']*)'/g)].map((match) => `${match[1]} ${match[2]}`);
    assert.deepEqual(calls.sort(), ['GET /tvs', 'GET /tvs/', 'PUT /tvs/']);
  });

  // the classes of Homey's style library (apps.developer.homey.app/advanced/custom-views/html-and-css-styling)
  it("use only classes from Homey's style library", () => {
    const library = /^homey-(header|title|subtitle|form|form-(fieldset|legend|group|label|checkbox-set|checkbox-set-title|checkbox|checkbox-input|checkbox-checkmark|checkbox-text)|button-(primary|secondary|danger|transparent)(-(full|shadow|small))*)$/;
    for (const [name, view] of Object.entries(views)) {
      const classes = [...view.matchAll(/class(?:Name)?\s*=\s*['"]([^'"]+)['"]/g)].flatMap((match) => (match[1] ?? '').split(/\s+/));
      const homey = classes.filter((used) => used.startsWith('homey-'));
      assert.ok(homey.length >= 3, `${name}: only ${homey.length} of Homey's classes found`);
      for (const used of homey) assert.match(used, library, `${name} uses ${used}`);
    }
  });

  it("point from the TV's settings to the Configure page, in Homey's own word for it in every language", async () => {
    // Homey's label for an app's settings page, app.configure in the my.homey.app locale bundles
    const configure: Record<string, string> = {
      en: 'Configure', nl: 'Configureren', de: 'Konfigurieren', fr: 'Configurer', it: 'Configura', sv: 'Konfigurera',
      no: 'Konfigurer', es: 'Configurar', da: 'Konfigurer', ru: 'Настроить', pl: 'Skonfiguruj', ko: '구성', ar: 'تكوين',
    };
    const settings = JSON.parse(await read('drivers/tv/driver.settings.compose.json')) as { id: string; type: string; hint: Record<string, string> }[];
    const pointer = settings.find((setting) => setting.id === 'remote_apps');
    assert.equal(pointer?.type, 'label');
    for (const [language, word] of Object.entries(configure)) assert.ok(pointer.hint[language]?.includes(word), `${language}: ${pointer.hint[language]}`);
  });

  it('tell people in the unavailable messages to use Repair', () => {
    assert.match(String(lookup('pair.repair_needed')), /Repair/);
    assert.match(String(lookup('error.ip_control_not_paired')), /Repair/);
  });
});
