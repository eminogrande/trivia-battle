/**
 * Rail selection.
 *
 * Default is `arkade`, for the reasons in src/rails/arkade.ts: no invoice
 * pre-minting, push-based arrival notification, and no route-finding lottery
 * mixed into the measurement. `lightning` exists because everyone already has a
 * Lightning wallet, and `mock` because a benchmark sweep should not need sats.
 */

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Clock } from '../core/clock.js';
import type { NuriWallet, RailName } from '../core/types.js';
import { ArkadeRail } from './arkade.js';
import { LightningNuriRail } from './lightning-nuri.js';
import { MockRail } from './mock.js';
import { NuriClient } from './nuri-client.js';
import type { Rail } from './rail.js';

export { ArkadeRail } from './arkade.js';
export { LightningNuriRail } from './lightning-nuri.js';
export { MockRail } from './mock.js';
export { NuriClient } from './nuri-client.js';
export type { Rail, RailInfo, MintRequest, PayoutRequest, PayoutResult } from './rail.js';

export const DEFAULT_ARKADE_SERVER = 'https://mainnet.arkade.sh';

export interface BuildRailOptions {
  rail: RailName;
  clock: Clock;
  storeDir: string;
  /** Arkade server URL. Falls back to $ARKADE_SERVER_URL then the mainnet default. */
  arkadeServerUrl?: string;
  /** House Nuri wallet, required by the lightning rail. */
  houseWallet?: NuriWallet;
  nuri?: NuriClient;
  pollMs?: number;
}

export function buildRail(opts: BuildRailOptions): Rail {
  switch (opts.rail) {
    case 'mock':
      return new MockRail({ clock: opts.clock });

    case 'arkade': {
      const serverUrl =
        opts.arkadeServerUrl ?? process.env.ARKADE_SERVER_URL ?? DEFAULT_ARKADE_SERVER;
      return new ArkadeRail({
        serverUrl,
        houseSeedHex: loadOrCreateHouseSeed(opts.storeDir),
        clock: opts.clock,
      });
    }

    case 'lightning': {
      const house = opts.houseWallet ?? loadHouseWallet(opts.storeDir);
      if (!house) {
        throw new Error(
          'the lightning rail needs a house Nuri wallet. Run `arena house link` to create one ' +
            'at connect.nuri.com, or use --rail arkade.',
        );
      }
      return new LightningNuriRail({
        house,
        clock: opts.clock,
        ...(opts.nuri ? { nuri: opts.nuri } : {}),
        ...(opts.pollMs ? { pollMs: opts.pollMs } : {}),
      });
    }
  }
}

// ---- house key material ----------------------------------------------------
// The Arkade seed is the pot. It is written 0600 and never logged; losing it
// means losing every VTXO sent to a derived target, so `arena house seed
// --export` exists purely so an operator can back it up deliberately.

function houseSeedPath(storeDir: string): string {
  return join(storeDir, 'house-seed');
}

export function loadOrCreateHouseSeed(storeDir: string): string {
  const path = houseSeedPath(storeDir);
  if (existsSync(path)) {
    const seed = readFileSync(path, 'utf8').trim();
    if (!/^[0-9a-f]{64}$/.test(seed)) {
      throw new Error(`${path} is not 32 bytes of hex — refusing to guess, move it aside`);
    }
    return seed;
  }
  mkdirSync(dirname(path), { recursive: true });
  const seed = randomBytes(32).toString('hex');
  writeFileSync(path, `${seed}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  process.stderr.write(
    `[arena] generated a new Arkade house seed at ${path}. Back it up: it controls the pot.\n`,
  );
  return seed;
}

function houseWalletPath(storeDir: string): string {
  return join(storeDir, 'house-wallet.json');
}

export function loadHouseWallet(storeDir: string): NuriWallet | null {
  const path = houseWalletPath(storeDir);
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, 'utf8')) as NuriWallet;
}

export function saveHouseWallet(storeDir: string, wallet: NuriWallet): void {
  mkdirSync(dirname(houseWalletPath(storeDir)), { recursive: true });
  writeFileSync(houseWalletPath(storeDir), `${JSON.stringify(wallet, null, 2)}\n`, { mode: 0o600 });
}
