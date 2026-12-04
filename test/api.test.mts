import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import api from '../api.mts';
import type { TvApp } from '../lib/SamsungTv.mts';

const youtube = { id: '111299001912', name: 'YouTube', type: 2 };

function setup() {
  const saved: TvApp[][] = [];
  const device = {
    getData: () => ({ id: 'tv-1' }),
    getName: () => 'Bedroom',
    controller: {
      remoteAppChoice: async () => ({ apps: [youtube], chosen: [], listed: true }),
      remoteAppsFor: (ids: readonly string[]) => (ids.includes(youtube.id) ? [youtube] : []),
    },
    setRemoteApps: async (apps: TvApp[]) => {
      saved.push(apps);
    },
  };
  const homey = { drivers: { getDriver: () => ({ getDevices: () => [device] }) } };
  return { homey: homey as never, saved };
}

describe("the Configure page's API", () => {
  it('lists the TVs', async () => {
    const { homey } = setup();
    assert.deepEqual(await api.getTvs({ homey }), [{ id: 'tv-1', name: 'Bedroom' }]);
  });

  it("offers a TV's apps", async () => {
    const { homey } = setup();
    assert.deepEqual(await api.getRemoteApps({ homey, params: { id: 'tv-1' } }), {
      apps: [youtube],
      chosen: [],
      listed: true,
    });
  });

  it('gives the apps chosen a button', async () => {
    const { homey, saved } = setup();
    await api.setRemoteApps({
      homey,
      params: { id: 'tv-1' },
      body: { ids: [youtube.id, 'made.up'] },
    });
    assert.deepEqual(saved, [[youtube]]);
  });

  it('refuses a TV it does not know, and a body without a list of ids', async () => {
    const { homey, saved } = setup();
    await assert.rejects(api.getRemoteApps({ homey, params: { id: 'tv-2' } }));
    await assert.rejects(
      api.setRemoteApps({ homey, params: { id: 'tv-1' }, body: { ids: 'all' } }),
    );
    await assert.rejects(api.setRemoteApps({ homey, params: { id: 'tv-1' }, body: { ids: [1] } }));
    assert.deepEqual(saved, []);
  });
});
