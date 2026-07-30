/**
 * Payment rail abstraction.
 *
 * A rail does four things: mint a payment target, tell the arena the moment money
 * arrives at one, pay winners out, and be honest about its own timing resolution.
 *
 * That last one matters more than it sounds. The whole game is "first transaction
 * to arrive wins", so the rail's ability to distinguish two arrivals is the
 * game's ability to distinguish two players. A rail that learns about payments by
 * polling every 250ms genuinely cannot tell you which of two payments 40ms apart
 * came first, and pretending otherwise would mean handing someone else's sats to
 * whoever the poll loop happened to enumerate first. So every rail declares
 * `resolutionMs`, and arrivals closer together than that are ranked as a tie and
 * split the position. See docs/PAYMENT-RAILS.md.
 */

import type { Nanos, PaymentTarget, RailName, SettlementEvent, TargetBinding } from '../core/types.js';
import type { NuriWallet, Sats } from '../core/types.js';

export interface MintRequest {
  playerId: string;
  questionId: string;
  amountSats: Sats;
  memo: string;
  binding: TargetBinding;
  ttlSec: number;
}

export interface PayoutRequest {
  playerId: string;
  wallet: NuriWallet | undefined;
  amountSats: Sats;
  memo: string;
}

export interface PayoutResult {
  ok: boolean;
  ref: string | null;
  error?: string;
}

export type SettlementListener = (e: SettlementEvent) => void;

export interface Rail {
  readonly name: RailName;

  /**
   * Timing resolution in milliseconds: two arrivals within this window are
   * indistinguishable to this rail and must be ranked as a tie.
   */
  readonly resolutionMs: number;

  /** Human-readable description for `arena_info`, so players know what they're racing on. */
  describe(): Promise<RailInfo>;

  start(): Promise<void>;
  stop(): Promise<void>;

  mint(req: MintRequest): Promise<PaymentTarget>;

  /** Stop watching a target (question closed, or player already submitted). */
  release(targetId: string): void;

  onSettlement(listener: SettlementListener): void;

  payout(req: PayoutRequest): Promise<PayoutResult>;
}

export interface RailInfo {
  name: RailName;
  resolutionMs: number;
  /** True when the rail moves real bitcoin. */
  live: boolean;
  /** How a player is expected to pay a target: "bolt11" | "arkade-address" | "simulated". */
  payMethod: string;
  notes: string[];
}

/** Shared bookkeeping every rail needs: pending targets and listener fan-out. */
export abstract class BaseRail implements Rail {
  abstract readonly name: RailName;
  abstract readonly resolutionMs: number;

  protected readonly pending = new Map<string, PaymentTarget>();
  private readonly listeners: SettlementListener[] = [];
  /** Guards against a rail reporting the same arrival twice (polling overlap). */
  private readonly emitted = new Set<string>();

  abstract describe(): Promise<RailInfo>;
  abstract mint(req: MintRequest): Promise<PaymentTarget>;
  abstract payout(req: PayoutRequest): Promise<PayoutResult>;

  async start(): Promise<void> {}
  async stop(): Promise<void> {}

  release(targetId: string): void {
    this.pending.delete(targetId);
  }

  onSettlement(listener: SettlementListener): void {
    this.listeners.push(listener);
  }

  protected emit(e: SettlementEvent): void {
    if (this.emitted.has(e.targetId)) return;
    this.emitted.add(e.targetId);
    this.pending.delete(e.targetId);
    for (const l of this.listeners) {
      try {
        l(e);
      } catch (err) {
        process.stderr.write(`[rail:${this.name}] listener threw: ${String(err)}\n`);
      }
    }
  }

  protected lookup(targetId: string): PaymentTarget | undefined {
    return this.pending.get(targetId);
  }

  protected track(t: PaymentTarget): PaymentTarget {
    this.pending.set(t.id, t);
    return t;
  }

  /** All targets still awaiting payment. Rails poll over this set. */
  protected outstanding(): PaymentTarget[] {
    return [...this.pending.values()];
  }
}

export interface RailClock {
  nanos(): Nanos;
  iso(): string;
}
