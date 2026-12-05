import { setTimeout as sleep } from 'node:timers/promises';

import Homey from 'homey';

import { plainError } from '../../lib/errors.mts';
import { actions, autocompletes, conditions } from '../../lib/flows.mts';
import { featuresFromInfo, SamsungTv } from '../../lib/SamsungTv.mts';
import type { Features, TvApp } from '../../lib/SamsungTv.mts';
import {
  capabilitiesFor,
  memoryHost,
  pairingDevice,
  remoteAppButtons,
  TvController,
} from '../../lib/TvController.mts';
import TvDevice from './device.mts';

interface CardArguments {
  readonly device: TvDevice;
  readonly [name: string]: unknown;
}

interface ManifestCard {
  readonly id: string;
  readonly args?: readonly { readonly name: string; readonly type: string }[];
}

/** Samsung TVs: finds them on the network, adds them with the TV's permission, and runs their Flow cards. */
export default class TvDriver extends Homey.Driver {
  /** Runs each Flow card through its handler, and fills its autocomplete lists. */
  override async onInit(): Promise<void> {
    const { flow } = this.homey;
    // a card that fails says so in words a person reads, not in the TV's own
    const plainly = (error: unknown): never => {
      throw plainError(error, (key) => this.homey.__(key));
    };
    for (const [id, run] of Object.entries(actions)) {
      flow
        .getActionCard(id)
        .registerRunListener((args: CardArguments) => run(args.device, args).catch(plainly));
    }
    for (const [id, test] of Object.entries(conditions)) {
      flow
        .getConditionCard(id)
        .registerRunListener((args: CardArguments) => test(args.device, args).catch(plainly));
    }
    // the composed manifest knows which cards carry which autocomplete arguments
    const manifest = this.homey.manifest.flow as
      { actions?: ManifestCard[]; conditions?: ManifestCard[] } | undefined;
    const cards = [
      ...(manifest?.actions ?? []).map((card) => ({
        card,
        flowCard: () => flow.getActionCard(card.id),
      })),
      ...(manifest?.conditions ?? []).map((card) => ({
        card,
        flowCard: () => flow.getConditionCard(card.id),
      })),
    ];
    for (const { card, flowCard } of cards) {
      for (const argument of card.args ?? []) {
        const complete =
          argument.type === 'autocomplete' ? autocompletes[argument.name] : undefined;
        if (complete) {
          flowCard().registerArgumentAutocompleteListener(
            argument.name,
            (query: string, args: CardArguments) => complete(args.device, query),
          );
        }
      }
    }
  }

  /** The TVs Homey discovered over mDNS. Their capabilities are settled on the permission screen, where the TV is on. */
  private async listTvs(): Promise<PairingCandidate[]> {
    const results = Object.values(
      this.getDiscoveryStrategy()?.getDiscoveryResults() ?? {},
    ) as Homey.DiscoveryResultMDNSSD[];
    const devices = await Promise.all(
      results.map(async (result) => {
        const info = await new SamsungTv({ address: result.address, token: null }).info();
        if (!info) return null;
        const mac = await this.homey.arp.getMAC(result.address).catch(() => null);
        return pairingDevice(result.id, result.address, featuresFromInfo(info), mac);
      }),
    );
    return devices.filter((device) => device !== null);
  }

  /**
   * Adding a TV: pick it in the list, give the permissions, add it.
   * The TV picked arrives through list_devices_selection, as in basmilius/homey-apple src/apple-tv/pairing.ts.
   */
  override async onPair(session: Homey.Driver.PairSession): Promise<void> {
    let candidate: PairingCandidate | null = null;
    let controller: TvController | null = null;
    const translate = (key: string) => this.homey.__(key);

    session.setHandler('list_devices', async () => this.listTvs());
    session.setHandler('list_devices_selection', async (devices: PairingCandidate[]) => {
      controller?.close();
      candidate = devices[0] ?? null;
      controller = candidate ? candidateController(candidate, translate) : null;
    });
    session.setHandler('disconnect', async () => controller?.close());

    let features: Features | null = null;
    registerPermissionHandlers(session, 'adding', async () => {
      if (!candidate || !controller) throw new Error(translate('pair.no_tv_picked'));
      // read on the TV itself while it is on; kept in place, as the pairing controller reads the same list
      features = await controller.detectFeatures().catch(() => features);
      const apps = (candidate.store as { remoteApps?: TvApp[] }).remoteApps ?? [];
      if (features) candidate.capabilities.splice(0, Infinity, ...capabilitiesFor(features, apps));
      return {
        controller,
        device: { ...candidate, capabilitiesOptions: remoteAppButtons(apps).capabilitiesOptions },
      };
    });

    // the apps that get a button on the remote page, the same chooser as on the app's Configure page
    session.setHandler('remote_apps', async () => {
      if (!controller) throw new Error(translate('pair.no_tv_picked'));
      return controller.remoteAppChoice();
    });
    session.setHandler('add_remote_app', async (address: unknown) => {
      if (!controller) throw new Error(translate('pair.no_tv_picked'));
      return controller.addApp(typeof address === 'string' ? address : '');
    });
    session.setHandler('set_remote_apps', async (ids: string[]) => {
      if (candidate && controller)
        (candidate.store as { remoteApps?: TvApp[] }).remoteApps = controller.remoteAppsFor(ids);
    });
  }

  /** Repair: the same permission screen, for a TV that is already a Homey device. */
  override async onRepair(session: Homey.Driver.PairSession, device: Homey.Device): Promise<void> {
    if (!(device instanceof TvDevice)) throw new Error('Not a Samsung TV.');
    const tv = device;
    registerPermissionHandlers(session, 'repair', async () => {
      await tv.adoptDetectedCapabilities();
      return { controller: tv.controller, device: null };
    });
  }
}

type PairingCandidate = ReturnType<typeof pairingDevice>;

interface PermissionTarget {
  readonly controller: TvController;
  /** While adding a TV, the device Homey is about to add, with its permissions in its store. */
  readonly device: PairingCandidate | null;
}

/** A controller for a TV that is not a Homey device yet; its permissions land in the candidate's store. */
function candidateController(
  candidate: PairingCandidate,
  translate: (key: string) => string,
): TvController {
  const store = candidate.store as Record<string, unknown>;
  const tv = new SamsungTv({
    address: candidate.store.address,
    token: null,
    secure: candidate.store.secure,
  });
  return new TvController(tv, memoryHost(candidate.capabilities, store), {
    sleep: (milliseconds) => sleep(milliseconds),
    now: () => Date.now(),
    onArtworkChanged: () => undefined,
    translate,
    // a TV that is not a Homey device yet shows no messages
    drawMessage: () => Promise.reject(new Error('Not paired.')),
    publish: () => Promise.reject(new Error('Not paired.')),
    later: () => undefined,
  });
}

/**
 * The handlers behind the permission screen (.homeycompose/drivers/pair/permissions), the same code
 * when adding a TV and under Repair. `target` gives the TV being worked on, with its features read again.
 */
function registerPermissionHandlers(
  session: Homey.Driver.PairSession,
  mode: 'adding' | 'repair',
  target: () => Promise<PermissionTarget>,
): void {
  const status = async () => {
    const { controller, device } = await target();
    return { mode, pairing: controller.pairing, device };
  };
  const current = async () => (await target()).controller;
  session.setHandler('permissions_status', status);
  session.setHandler('allow_tv', async () => {
    await (await current()).pairAgain();
    return status();
  });
  session.setHandler('allow_ip_control', async () => {
    await (await current()).pairIpControl();
    return status();
  });
}
