/**
 * Arkade rail — the default, and the reason the race is worth playing.
 *
 * Why Arkade and not Lightning for the submission race:
 *
 * 1. No pre-minting. Every payment target is just an address derived from the
 *    house seed, so a 12-question show for 50 players needs zero upstream calls
 *    to set up. On Lightning the same show is thousands of invoices.
 * 2. Push, not poll. The Arkade indexer streams new VTXOs over a subscription,
 *    so the arena learns about an arrival in tens of milliseconds instead of on
 *    the next poll tick. Ordering resolution goes from ~400ms to ~50ms.
 * 3. No route-finding lottery. A Lightning payment's latency includes pathfinding
 *    over someone else's channel graph, which is luck. An Arkade transfer goes
 *    straight to the operator and gets an instant preconfirmation, so the spread
 *    between two players is mostly the spread between two *minds* — which is the
 *    only thing this arena is trying to measure.
 * 4. Sub-dust submissions are viable, so a 1-sat submit fee is real rather than
 *    ceremonial.
 *
 * How a submission is encoded: each (player, question, option) gets its own
 * Arkade address, derived deterministically as
 * `privkey = HMAC-SHA256(houseSeed, "arena-target-v1:" + targetId)`. Sending sats
 * to that address *is* choosing that option. The house holds every derived key, so
 * it can sweep the pot afterwards; the player never learns them, so they cannot
 * spend from someone else's target.
 */

import { createHmac } from 'node:crypto';
import { hex } from '@scure/base';
import { schnorr } from '@noble/curves/secp256k1.js';
import {
  DefaultVtxo,
  RestArkProvider,
  RestIndexerProvider,
  type ArkInfo,
  type IndexerProvider,
} from '@arkade-os/sdk';
import { uid } from '../core/ids.js';
import type { Clock } from '../core/clock.js';
import type { PaymentTarget, RailName } from '../core/types.js';
import {
  BaseRail,
  type MintRequest,
  type PayoutRequest,
  type PayoutResult,
  type RailInfo,
} from './rail.js';

export interface ArkadeRailOptions {
  /** Arkade server (arkd) REST URL, e.g. https://mainnet.arkade.sh */
  serverUrl: string;
  /** Indexer REST URL. Defaults to `serverUrl`. */
  indexerUrl?: string;
  /**
   * House seed, 32 bytes hex. Every payment target key derives from this, so it
   * must be persisted and kept secret: losing it loses the pot.
   */
  houseSeedHex: string;
  clock: Clock;
  /** Bech32 prefix. 'ark' for mainnet, 'tark' for testnets. */
  addressHrp?: string;
  /** Override the measured ordering resolution reported to players. */
  resolutionMs?: number;
}

export class ArkadeRail extends BaseRail {
  readonly name: RailName = 'arkade';
  readonly resolutionMs: number;

  private readonly ark: RestArkProvider;
  private readonly indexer: IndexerProvider;
  private readonly clock: Clock;
  private readonly seed: Buffer;
  private info: ArkInfo | null = null;
  private hrp: string;

  /** script hex -> targetId. The indexer speaks scripts; the arena speaks targets. */
  private readonly byScript = new Map<string, string>();
  private subscriptionId: string | null = null;
  private abort: AbortController | null = null;
  private pump: Promise<void> | null = null;
  private lastError: string | null = null;
  private streamUp = false;

  constructor(private readonly opts: ArkadeRailOptions) {
    super();
    this.ark = new RestArkProvider(opts.serverUrl);
    this.indexer = new RestIndexerProvider(opts.indexerUrl ?? opts.serverUrl);
    this.clock = opts.clock;
    this.seed = Buffer.from(opts.houseSeedHex, 'hex');
    if (this.seed.length !== 32) {
      throw new Error('houseSeedHex must be 32 bytes of hex (64 chars)');
    }
    this.hrp = opts.addressHrp ?? 'ark';
    this.resolutionMs = opts.resolutionMs ?? 50;
  }

  async describe(): Promise<RailInfo> {
    const info = await this.serverInfo();
    return {
      name: 'arkade',
      resolutionMs: this.resolutionMs,
      live: true,
      payMethod: 'arkade-address',
      notes: [
        'Send sats to the Arkade address for the option you are choosing. The transfer IS the answer.',
        `Ordering is push-based off the Arkade indexer subscription (~${this.resolutionMs}ms resolution).`,
        `Arkade server: ${this.opts.serverUrl} (network ${info.network}, dust ${info.dust} sats).`,
        'Instant preconfirmation, no route-finding, so the race measures thinking speed rather than routing luck.',
      ],
    };
  }

  private async serverInfo(): Promise<ArkInfo> {
    if (this.info) return this.info;
    this.info = await this.ark.getInfo();
    if (!this.opts.addressHrp) {
      this.hrp = /mainnet|bitcoin/i.test(this.info.network) ? 'ark' : 'tark';
    }
    return this.info;
  }

  override async start(): Promise<void> {
    await this.serverInfo();
    // The subscription is created lazily on the first mint: subscribing to an
    // empty script set is not meaningful, and the arena mints before any race.
  }

  override async stop(): Promise<void> {
    this.abort?.abort();
    this.abort = null;
    const pump = this.pump;
    this.pump = null;
    if (pump) await pump.catch(() => {});
    if (this.subscriptionId) {
      await this.indexer
        .unsubscribeForScripts(this.subscriptionId)
        .catch(() => {});
      this.subscriptionId = null;
    }
    this.streamUp = false;
  }

  /**
   * Derive this target's key, build its default VTXO script, register the script
   * with the indexer subscription, and hand back the address to pay.
   */
  async mint(req: MintRequest): Promise<PaymentTarget> {
    const info = await this.serverInfo();
    const id = uid('tgt');
    const priv = this.deriveKey(id);
    const pubKey = schnorr.getPublicKey(priv);
    // arkd reports the signer key as 33-byte compressed hex; the taproot paths and
    // the address both want the 32-byte x-only form.
    const serverPubKey = hex.decode(info.signerPubkey).slice(-32);
    const script = new DefaultVtxo.Script({
      pubKey,
      serverPubKey,
      csvTimelock: DefaultVtxo.Script.DEFAULT_TIMELOCK,
    });
    const scriptHex = hex.encode(script.pkScript);
    const address = script.address(this.hrp, serverPubKey).encode();

    const t: PaymentTarget = {
      id,
      rail: 'arkade',
      playerId: req.playerId,
      questionId: req.questionId,
      amountSats: req.amountSats,
      binding: req.binding,
      destination: address,
      expiresAt: new Date(Date.now() + req.ttlSec * 1000).toISOString(),
      memo: req.memo,
    };
    this.byScript.set(scriptHex, id);
    this.track(t);
    await this.addScripts([scriptHex]);
    return t;
  }

  /**
   * Add scripts to the live subscription, creating it on first use. Reusing one
   * subscription id keeps this to a single long-lived stream no matter how many
   * targets exist, which is exactly what a 50-player show needs.
   */
  private async addScripts(scripts: string[]): Promise<void> {
    this.subscriptionId = await this.indexer.subscribeForScripts(
      scripts,
      this.subscriptionId ?? undefined,
    );
    if (!this.pump) this.startPump(this.subscriptionId);
  }

  /**
   * Consume the indexer stream. Each `newVtxos` entry is timestamped the instant
   * we see it — that timestamp is the race result, so nothing between here and
   * the engine is allowed to reorder or batch it.
   */
  private startPump(subscriptionId: string): void {
    this.abort = new AbortController();
    const signal = this.abort.signal;
    this.pump = (async () => {
      // A dropped stream must not silently end the race; reconnect with backoff
      // until stop() aborts us.
      let backoffMs = 200;
      while (!signal.aborted) {
        try {
          const it = this.indexer.getSubscription(subscriptionId, signal);
          this.streamUp = true;
          this.lastError = null;
          backoffMs = 200;
          for await (const ev of it) {
            if (signal.aborted) break;
            const at = this.clock.nanos();
            const atIso = this.clock.iso();
            for (const vtxo of ev.newVtxos ?? []) {
              this.handleVtxo(vtxo, at, atIso, ev.txid);
            }
          }
        } catch (err) {
          if (signal.aborted) break;
          this.streamUp = false;
          this.lastError = String(err);
          process.stderr.write(`[rail:arkade] subscription dropped: ${this.lastError}\n`);
          await this.clock.sleep(backoffMs);
          backoffMs = Math.min(backoffMs * 2, 5_000);
        }
      }
      this.streamUp = false;
    })();
  }

  private handleVtxo(
    vtxo: { script?: string; value?: number | bigint; txid?: string; vout?: number },
    at: bigint,
    atIso: string,
    evTxid?: string,
  ): void {
    const scriptHex = vtxo.script;
    if (!scriptHex) return;
    const targetId = this.byScript.get(scriptHex);
    if (!targetId) return;
    const t = this.lookup(targetId);
    // No target means the question already closed: a late payment. The arena
    // refunds those rather than scoring them, so drop it here.
    if (!t) return;
    const value = Number(vtxo.value ?? 0);
    if (value < t.amountSats) {
      // Underpaid. Not a valid submission — the stake is the whole point.
      process.stderr.write(
        `[rail:arkade] target ${targetId} underpaid: ${value} < ${t.amountSats} sats, ignoring\n`,
      );
      return;
    }
    this.emit({
      targetId,
      rail: 'arkade',
      amountSats: value,
      observedAt: at,
      observedAtIso: atIso,
      ref: vtxo.txid ?? evTxid ?? `${scriptHex}:${vtxo.vout ?? 0}`,
    });
  }

  override release(targetId: string): void {
    for (const [script, id] of this.byScript) {
      if (id === targetId) {
        this.byScript.delete(script);
        break;
      }
    }
    super.release(targetId);
  }

  /**
   * Pay a winner. The house holds the keys to every target it minted, so the pot
   * is spendable without any player interaction — but paying out needs a wallet
   * bound to the house seed, and that is the operator's decision to make, not the
   * game loop's. Payouts are therefore staged and settled by
   * `arena payouts --settle`, which sweeps the target VTXOs and sends to each
   * winner's Arkade address in one batch.
   */
  async payout(req: PayoutRequest): Promise<PayoutResult> {
    if (!req.wallet) return { ok: false, ref: null, error: 'player has no linked Nuri wallet' };
    return {
      ok: false,
      ref: null,
      error: 'staged: run `arena payouts --round <id> --settle` to sweep targets and pay winners',
    };
  }

  private deriveKey(targetId: string): Uint8Array {
    return new Uint8Array(
      createHmac('sha256', this.seed).update(`arena-target-v1:${targetId}`).digest(),
    );
  }

  /** Every derived target key, so the operator can sweep the pot at settlement. */
  targetKeyHex(targetId: string): string {
    return Buffer.from(this.deriveKey(targetId)).toString('hex');
  }

  get health(): { ok: boolean; streamUp: boolean; error: string | null; outstanding: number } {
    return {
      ok: this.streamUp && !this.lastError,
      streamUp: this.streamUp,
      error: this.lastError,
      outstanding: this.outstanding().length,
    };
  }
}
