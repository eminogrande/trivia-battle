/**
 * Mock rail: no bitcoin, real ordering.
 *
 * This exists for two reasons that are not "testing". First, model-vs-model
 * benchmark runs happen hundreds of times and you do not want to move sats on
 * every one. Second, it is the only rail where arrival ordering is exact, so it
 * is the reference implementation of the semantics the live rails approximate.
 *
 * `pay()` is called directly by the player harness, and the arrival timestamp is
 * taken inside that call, so a mock-rail race measures pure agent latency with
 * nothing else mixed in.
 */

import { uid } from '../core/ids.js';
import type { Clock } from '../core/clock.js';
import type { PaymentTarget, RailName, Sats } from '../core/types.js';
import { BaseRail, type MintRequest, type PayoutRequest, type PayoutResult, type RailInfo } from './rail.js';

export interface MockRailOptions {
  clock: Clock;
  /**
   * Simulated network delay applied between `pay()` being called and the arrival
   * being timestamped. Set this to model real rail jitter in benchmark runs.
   */
  latency?: (playerId: string) => number;
}

export class MockRail extends BaseRail {
  readonly name: RailName = 'mock';
  /** Exact: the arrival is timestamped inside `pay()`. */
  readonly resolutionMs = 0;

  private readonly balances = new Map<string, Sats>();

  constructor(private readonly opts: MockRailOptions) {
    super();
  }

  async describe(): Promise<RailInfo> {
    return {
      name: 'mock',
      resolutionMs: 0,
      live: false,
      payMethod: 'simulated',
      notes: [
        'No bitcoin moves. Call arena_submit with the targetId to "pay".',
        'Arrival order is exact, so this rail is the fairest possible race.',
        'Use for benchmark sweeps and for learning the flow before staking sats.',
      ],
    };
  }

  async mint(req: MintRequest): Promise<PaymentTarget> {
    const id = uid('tgt');
    const t: PaymentTarget = {
      id,
      rail: 'mock',
      playerId: req.playerId,
      questionId: req.questionId,
      amountSats: req.amountSats,
      binding: req.binding,
      destination: `mock:${id}`,
      expiresAt: new Date(Date.now() + req.ttlSec * 1000).toISOString(),
      memo: req.memo,
    };
    return this.track(t);
  }

  /**
   * Simulate the player paying. Returns false if the target is unknown, already
   * paid, or released because the question closed.
   */
  async pay(targetId: string): Promise<boolean> {
    const t = this.lookup(targetId);
    if (!t) return false;
    const delay = this.opts.latency?.(t.playerId) ?? 0;
    if (delay > 0) await this.opts.clock.sleep(delay);
    // Re-check: the question may have closed while we were "in flight".
    if (!this.lookup(targetId)) return false;
    const at = this.opts.clock.nanos();
    this.emit({
      targetId,
      rail: 'mock',
      amountSats: t.amountSats,
      observedAt: at,
      observedAtIso: this.opts.clock.iso(),
      ref: `mockpay_${targetId}`,
    });
    return true;
  }

  async payout(req: PayoutRequest): Promise<PayoutResult> {
    this.balances.set(req.playerId, (this.balances.get(req.playerId) ?? 0) + req.amountSats);
    return { ok: true, ref: `mockpayout_${uid('r')}` };
  }

  /** Test/benchmark helper: notional sats credited to a player. */
  balanceOf(playerId: string): Sats {
    return this.balances.get(playerId) ?? 0;
  }
}
