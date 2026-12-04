import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, it } from 'node:test';

const device = await readFile(new URL('../drivers/tv/device.mts', import.meta.url), 'utf8');

describe('retired capabilities', () => {
  it('stay defined while devices may carry them, or Homey refuses every change to those devices', async () => {
    const retired =
      /for \(const retired of \[([^\]]*)\]\)/
        .exec(device)?.[1]
        ?.match(/'([a-z_]+)'/g)
        ?.map((id) => id.slice(1, -1)) ?? [];
    assert.ok(retired.length > 0, 'no retired capabilities found in device.mts');
    for (const id of retired) {
      await assert.doesNotReject(
        readFile(new URL(`../.homeycompose/capabilities/${id}.json`, import.meta.url)),
        `${id} has no definition`,
      );
    }
  });
});

describe('app buttons', () => {
  it('give every known app a button that Homey knows, with an icon the app ships', async () => {
    const { KNOWN_APPS } = await import('../lib/knownApps.mts');
    const { APP_BUTTONS } = await import('../lib/appButtons.mts');
    const claimed = (id: string) => KNOWN_APPS.filter((app) => app.id === id).length;
    for (const app of KNOWN_APPS) {
      const button = APP_BUTTONS[app.id];
      // an id the source gives to two apps keeps the shared button, titled with the name the TV reports
      if (claimed(app.id) > 1) {
        assert.equal(button, undefined, `${app.id} is listed for more than one app`);
        continue;
      }
      assert.ok(button, `${app.name} (${app.id}) has no button`);
      const definition = JSON.parse(
        await readFile(
          new URL(`../.homeycompose/capabilities/${button}.json`, import.meta.url),
          'utf8',
        ),
      ) as { icon: string; title: { en: string } };
      assert.equal(definition.title.en, app.name);
      await assert.doesNotReject(
        readFile(new URL(`..${definition.icon}`, import.meta.url)),
        `${button} has no icon`,
      );
    }
  });
});
