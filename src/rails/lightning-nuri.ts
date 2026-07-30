/**
 * Lightning rail, backed by the house's Nuri wallet via connect.nuri.com.
 *
 * How submitting works: for every (player, answer option) the arena mints a
 * separate BOLT11 invoice during the lobby. Paying invoice "B" *is* answering B.
 * There is no separate answer message to forge, replay, or reorder, and a player
 * cannot change their mind after paying because a Lightning invoice settles once.
 *
 * Two properties of this rail you should know before staking real sats on it:
 *
 * - Invoice fan-out. One invoice per player per option per question. A 20-player,
 *   12-question show with 3 options is 720 invoices. They are minted concurrently
 *   during the lobby (that's what the lobby countdown is for), but the arena caps
 *   concurrency so it doesn't get itself rate-limited mid-mint.
 *
 * - Timing resolution. The arena learns about settlement by polling
 *   `lightning_receive_sync`, so its ordering resolution is the poll interval,
 *   and on top of that Lightning payment latency includes route-finding, which
 *   varies by payer through no skill of theirs. Arrivals inside one poll window
 *   are ranked as a tie and split the position. If you want the race decided by
 *   thinking speed rather than routing luck, use the Arkade rail.
 */

import { uid } from '../core/ids.js';
import type { Clock } from '../core/clock.js';
import type { PaymentTarget, RailName } from '../core/types.js';
import type { NuriWallet } from '../core/types.js';
import {
  extractSettledRows,
  invoiceOf,
  NuriClient,
  rowHash,
  type NuriPaymentRow,
} from './nuri-client.js';
import {
  BaseRail,
  type MintRequest,
  type PayoutRequest,
  type PayoutResult,
  type RailInfo,
} from './rail.js';

export interface LightningNuriRailOptions {
  /** The house wallet that receives antes and submit fees. */
  house: NuriWallet;
  clock: Clock;
  nuri?: NuriClient;
  /** Settlement poll interval. Also the rail's ordering resolution. */
  pollMs?: number;
  /** Max concurrent invoice mints, to stay friendly to the upstream. */
  mintConcurrency?: number;
}

export class LightningNuriRail extends BaseRail {
  readonly name: RailName = 'lightning';
  readonly resolutionMs: number;

  private readonly nuri: NuriClient;
  private readonly clock: Clock;
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  /** payment hash -> targetId, so a sync row can be attributed to a submission. */
  private readonly byHash = new Map<string, string>();
  private readonly seenHashes = new Set<string>();
  private mintQueue = 0;
  private lastPollError: string | null = null;

  constructor(private readonly opts: LightningNuriRailOptions) {
    super();
    this.nuri = opts.nuri ?? new NuriClient();
    this.clock = opts.clock;
    this.resolutionMs = opts.pollMs ?? 400;
  }

  async describe(): Promise<RailInfo> {
    return {
      name: 'lightning',
      resolutionMs: this.resolutionMs,
      live: true,
      payMethod: 'bolt11',
      notes: [
        'Pay the BOLT11 invoice for the option you are choosing. The payment IS the answer.',
        `Ordering resolution is ${this.resolutionMs}ms (settlement is polled); closer arrivals tie and split the rank.`,
        'Lightning latency includes route-finding, which is luck, not skill. Use the arkade rail for a tighter race.',
        'One invoice settles once: your first payment locks your answer in. No takebacks, same as HQ.',
      ],
    };
  }

  override async start(): Promise<void> {
    if (this.timer) return;
    const tick = async () => {
      await this.poll();
      if (this.timer) this.timer = setTimeout(tick, this.resolutionMs);
    };
    this.timer = setTimeout(tick, this.resolutionMs);
  }

  override async stop(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.nuri.close();
  }

  async mint(req: MintRequest): Promise<PaymentTarget> {
    while (this.mintQueue >= (this.opts.mintConcurrency ?? 6)) {
      await this.clock.sleep(25);
    }
    this.mintQueue++;
    try {
      const res = await this.nuri.receiveInvoice({
        credIdB64u: this.opts.house.credIdB64u,
        clientPublicKey33Hex: this.opts.house.clientPublicKey33Hex,
        amountSats: req.amountSats,
        memo: req.memo,
      });
      const bolt11 = invoiceOf(res);
      if (!bolt11) {
        throw new Error(`nuri returned no invoice for ${req.memo}: ${JSON.stringify(res).slice(0, 300)}`);
      }
      const hash = res.payment_hash ?? extractHashFromBolt11(bolt11);
      const t: PaymentTarget = {
        id: uid('tgt'),
        rail: 'lightning',
        playerId: req.playerId,
        questionId: req.questionId,
        amountSats: req.amountSats,
        binding: req.binding,
        destination: bolt11,
        ...(hash ? { paymentHash: hash } : {}),
        expiresAt: res.expires_at ?? new Date(Date.now() + req.ttlSec * 1000).toISOString(),
        memo: req.memo,
      };
      if (hash) this.byHash.set(hash, t.id);
      return this.track(t);
    } finally {
      this.mintQueue--;
    }
  }

  override release(targetId: string): void {
    const t = this.lookup(targetId);
    if (t?.paymentHash) this.byHash.delete(t.paymentHash);
    super.release(targetId);
  }

  /**
   * One settlement poll. Every row that is newly settled and maps to an
   * outstanding target becomes an arrival, timestamped now.
   *
   * All rows from a single poll share a timestamp on purpose: the rail genuinely
   * does not know their relative order, and inventing one would be a lie that
   * decides who gets paid.
   */
  private async poll(): Promise<void> {
    if (this.polling) return;
    if (this.outstanding().length === 0) return;
    this.polling = true;
    try {
      const sync = await this.nuri.receiveSync({
        credIdB64u: this.opts.house.credIdB64u,
        clientPublicKey33Hex: this.opts.house.clientPublicKey33Hex,
      });
      const at = this.clock.nanos();
      const atIso = this.clock.iso();
      for (const row of extractSettledRows(sync)) {
        const h = rowHash(row);
        if (!h || this.seenHashes.has(h)) continue;
        this.seenHashes.add(h);
        const targetId = this.byHash.get(h);
        if (!targetId) continue; // A payment we weren't racing (e.g. a top-up).
        const t = this.lookup(targetId);
        if (!t) continue; // Question already closed; treated as late, refunded by the arena.
        this.emit({
          targetId,
          rail: 'lightning',
          amountSats: amountOf(row) ?? t.amountSats,
          observedAt: at,
          observedAtIso: atIso,
          ref: h,
        });
      }
      this.lastPollError = null;
    } catch (err) {
      // A transient upstream failure must not kill the show. Surface it and retry
      // on the next tick; a question that closes with no arrivals is a wipeout,
      // and wipeouts roll the pot over rather than losing anyone's money.
      this.lastPollError = String(err);
      process.stderr.write(`[rail:lightning] sync failed: ${this.lastPollError}\n`);
    } finally {
      this.polling = false;
    }
  }

  get health(): { ok: boolean; error: string | null; outstanding: number } {
    return { ok: !this.lastPollError, error: this.lastPollError, outstanding: this.outstanding().length };
  }

  /**
   * Paying a winner out.
   *
   * The arena cannot silently spend from the house wallet: Nuri's send path is
   * `wallet_send_prepare` → passkey PRF assertion in the bridge browser →
   * `wallet_send_cosign` → `wallet_send_complete`, and the assertion needs a human
   * tap. That is a feature, not an obstacle — it means an automated game server
   * cannot drain the float. So payouts are *staged*: the arena records the amount
   * owed and the operator approves the batch with one passkey tap at the end of
   * the show. `arena payouts --settle` walks that flow.
   */
  async payout(req: PayoutRequest): Promise<PayoutResult> {
    if (!req.wallet) {
      return { ok: false, ref: null, error: 'player has no linked Nuri wallet' };
    }
    return {
      ok: false,
      ref: null,
      error:
        'staged: Nuri sends require a passkey cosign. Run `arena payouts --round <id> --settle` ' +
        'to approve the batch in the bridge browser.',
    };
  }
}

function amountOf(row: NuriPaymentRow): number | undefined {
  return row.amount_sats ?? row.amount;
}

/**
 * We prefer the payment_hash Nuri hands back. This is only a fallback for the
 * case where it does not, and it is deliberately conservative: a wrong hash means
 * a settled payment is never attributed, which the arena surfaces as a wipeout
 * rather than misattributing someone's answer.
 */
function extractHashFromBolt11(_bolt11: string): string | undefined {
  return undefined;
}
