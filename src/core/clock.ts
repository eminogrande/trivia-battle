/**
 * The race clock.
 *
 * Wall-clock time is not usable for ordering sub-second payment arrivals: it can
 * step backwards under NTP correction, and two arrivals inside the same
 * millisecond are indistinguishable. Everything that decides who won uses a
 * monotonic nanosecond counter, anchored once to wall time so transcripts stay
 * human-readable.
 */

import { hrtime } from 'node:process';

const WALL_EPOCH_MS = Date.now();
const MONO_EPOCH_NS = hrtime.bigint();

/** Monotonic nanoseconds. Strictly increasing across the process lifetime. */
export function nowNanos(): bigint {
  return hrtime.bigint() - MONO_EPOCH_NS;
}

/** Convert a monotonic reading to an ISO wall-clock string for transcripts. */
export function nanosToIso(n: bigint): string {
  const ms = WALL_EPOCH_MS + Number(n / 1_000_000n);
  return new Date(ms).toISOString();
}

export function nanosToMs(n: bigint): number {
  return Number(n) / 1_000_000;
}

/** Elapsed milliseconds between two monotonic readings, fractional. */
export function elapsedMs(from: bigint, to: bigint): number {
  return Number(to - from) / 1_000_000;
}

export function nowIso(): string {
  return new Date().toISOString();
}

/**
 * A clock the tests can drive by hand. Production uses the real one; the engine
 * only ever talks to this interface so a whole 12-question show can be simulated
 * in a millisecond.
 */
export interface Clock {
  nanos(): bigint;
  iso(): string;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  nanos: nowNanos,
  iso: nowIso,
  sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)),
};

export class ManualClock implements Clock {
  private ns: bigint;
  private readonly wallEpochMs: number;
  private timers: Array<{ at: bigint; resolve: () => void }> = [];

  constructor(startIso = '2026-01-01T00:00:00.000Z') {
    this.ns = 0n;
    this.wallEpochMs = new Date(startIso).getTime();
  }

  nanos(): bigint {
    return this.ns;
  }

  iso(): string {
    return new Date(this.wallEpochMs + Number(this.ns / 1_000_000n)).toISOString();
  }

  /** Advance the clock, releasing any sleepers whose deadline has passed. */
  advance(ms: number): void {
    this.ns += BigInt(Math.round(ms * 1_000_000));
    const due = this.timers.filter((t) => t.at <= this.ns);
    this.timers = this.timers.filter((t) => t.at > this.ns);
    for (const t of due) t.resolve();
  }

  /** Advance by a sub-millisecond amount, for testing tight arrival ordering. */
  advanceNanos(ns: bigint): void {
    this.ns += ns;
  }

  sleep(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    const at = this.ns + BigInt(Math.round(ms * 1_000_000));
    return new Promise<void>((resolve) => {
      this.timers.push({ at, resolve });
    });
  }
}
