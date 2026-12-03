import Homey from 'homey';

import { actions, autocompletes, conditions } from '../../lib/flows.mts';
import { SamsungTv } from '../../lib/SamsungTv.mts';
import { pairingDevice } from '../../lib/TvController.mts';
import type TvDevice from './device.mts';

interface CardArguments {
  readonly device: TvDevice;
  readonly [name: string]: unknown;
}

interface ManifestCard {
  readonly id: string;
  readonly args?: readonly { readonly name: string; readonly type: string }[];
}

export default class TvDriver extends Homey.Driver {

  override async onInit(): Promise<void> {
    const { flow } = this.homey;
    for (const [id, run] of Object.entries(actions)) {
      flow.getActionCard(id).registerRunListener((args: CardArguments) => run(args.device, args));
    }
    for (const [id, test] of Object.entries(conditions)) {
      flow.getConditionCard(id).registerRunListener((args: CardArguments) => test(args.device, args));
    }
    // the composed manifest knows which cards carry which autocomplete arguments
    const manifest = this.homey.manifest.flow as { actions?: ManifestCard[]; conditions?: ManifestCard[] } | undefined;
    const cards = [
      ...(manifest?.actions ?? []).map((card) => ({ card, flowCard: () => flow.getActionCard(card.id) })),
      ...(manifest?.conditions ?? []).map((card) => ({ card, flowCard: () => flow.getConditionCard(card.id) })),
    ];
    for (const { card, flowCard } of cards) {
      for (const argument of card.args ?? []) {
        const complete = argument.type === 'autocomplete' ? autocompletes[argument.name] : undefined;
        if (complete) {
          flowCard().registerArgumentAutocompleteListener(argument.name, (query: string, args: CardArguments) => complete(args.device, query));
        }
      }
    }
  }

  /** Lists the TVs Homey discovered, each with the capabilities that TV supports. TVs that are off are left out. */
  override async onPairListDevices(): Promise<object[]> {
    const results = Object.values(this.getDiscoveryStrategy()?.getDiscoveryResults() ?? {}) as Homey.DiscoveryResultMDNSSD[];
    const devices = await Promise.all(results.map(async (result) => {
      try {
        const features = await new SamsungTv({ address: result.address, token: null }).detectFeatures();
        const mac = await this.homey.arp.getMAC(result.address).catch(() => null);
        return pairingDevice(result.id, result.address, features, mac);
      } catch (error) {
        this.log(`Skipping ${result.address}:`, error);
        return null;
      }
    }));
    return devices.filter((device) => device !== null);
  }

}
