/**
 * Ranking, points, and prize splitting.
 *
 * HQ Trivia split the pot equally among everyone who got all 12 right, and that
 * is exactly what killed it: on a big night thousands of people survived and
 * winners posted screenshots of $0.02 payouts. The prize stopped feeling like a
 * prize, and the appointment-viewing habit that made the app work evaporated.
 * See docs/HQ-TRIVIA-RESEARCH.md.
 *
 * So `equal` is supported for authenticity but is not the default. The default is
 * `speed`: survivors split the pot in proportion to how fast they answered, which
 * keeps a full field from diluting the top prize into dust, and — more importantly
 * for a benchmark — turns a binary pass/fail into a continuous skill signal.
 */

import type { QuestionResult, Sats, SeatedPlayer, Submission } from './types.js';

/**
 * Assign arrival ranks, grouping arrivals the rail cannot distinguish.
 *
 * `resolutionMs` is the rail's honest timing floor. Two payments closer together
 * than that get the *same* rank, because claiming to know which came first would
 * be deciding who gets paid on the basis of noise. Ranks are competition-style:
 * a three-way tie for 1st is followed by 4th.
 */
export function assignArrivalRanks(subs: Submission[], resolutionMs: number): Submission[] {
  const sorted = [...subs].sort((a, b) => {
    const d = Number(a.settlement.observedAt - b.settlement.observedAt);
    if (d !== 0) return d;
    // Deterministic fallback so a replay of the same transcript ranks identically.
    return a.targetId < b.targetId ? -1 : a.targetId > b.targetId ? 1 : 0;
  });

  let groupStartIdx = 0;
  let groupRank = 1;
  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i]!;
    const groupHead = sorted[groupStartIdx]!;
    const gapMs =
      Number(cur.settlement.observedAt - groupHead.settlement.observedAt) / 1_000_000;
    if (i > 0 && gapMs > resolutionMs) {
      groupStartIdx = i;
      groupRank = i + 1;
    }
    cur.arrivalRank = groupRank;
  }
  return sorted;
}

/**
 * Points for one question.
 *
 * A correct answer is worth `base`. On top of that, speed pays: the fastest
 * correct answer earns the full `speedBonus`, and the bonus decays exponentially
 * with how far behind the leader you were, over a `halfLifeMs` scale. Exponential
 * rather than linear because the interesting differences between models cluster at
 * the fast end — linear decay would make 900ms and 1000ms look nearly identical
 * while flattening everything past a second into noise.
 *
 * Wrong answers score zero. They do not score negative: the ante and the submit
 * fee are already the cost of being wrong, and stacking a point penalty on top
 * would push agents toward not answering, which is the opposite of what a
 * race wants to reward.
 */
export interface PointsConfig {
  base: number;
  speedBonus: number;
  halfLifeMs: number;
}

export const DEFAULT_POINTS: PointsConfig = {
  base: 100,
  speedBonus: 100,
  halfLifeMs: 1_500,
};

export function questionPoints(
  sub: Submission,
  fastestCorrectLatencyMs: number | null,
  cfg: PointsConfig = DEFAULT_POINTS,
): number {
  if (!sub.correct) return 0;
  if (fastestCorrectLatencyMs === null) return cfg.base;
  const behind = Math.max(0, sub.latencyMs - fastestCorrectLatencyMs);
  const decay = Math.pow(0.5, behind / cfg.halfLifeMs);
  return cfg.base + cfg.speedBonus * decay;
}

export function fastestCorrectLatency(subs: Submission[]): number | null {
  const correct = subs.filter((s) => s.correct);
  if (correct.length === 0) return null;
  return Math.min(...correct.map((s) => s.latencyMs));
}

/** Apply one question's points to the seat records. */
export function applyQuestionPoints(
  seats: Map<string, SeatedPlayer>,
  result: QuestionResult,
  cfg: PointsConfig = DEFAULT_POINTS,
): void {
  const fastest = fastestCorrectLatency(result.submissions);
  for (const sub of result.submissions) {
    const seat = seats.get(sub.playerId);
    if (!seat) continue;
    seat.points += questionPoints(sub, fastest, cfg);
    if (sub.correct) seat.correctCount++;
  }
}

export interface SplitInput {
  playerId: string;
  handle: string;
  points: number;
}

export interface SplitOutput {
  playerId: string;
  handle: string;
  amountSats: Sats;
  share: number;
}

/**
 * Divide `potSats` among winners.
 *
 * Sats are integers, and integer division leaves a remainder that has to go
 * somewhere — dropping it would quietly shrink the pot every round. The remainder
 * goes to the highest-scoring winner (ties broken by handle for determinism), so
 * the books balance exactly: sum(payouts) === potSats, always.
 */
export function splitPot(
  potSats: Sats,
  winners: SplitInput[],
  mode: 'speed' | 'equal' | 'winner-takes-all',
): SplitOutput[] {
  if (winners.length === 0 || potSats <= 0) return [];

  const ordered = [...winners].sort(
    (a, b) => b.points - a.points || (a.handle < b.handle ? -1 : 1),
  );

  if (mode === 'winner-takes-all') {
    const top = ordered[0]!;
    // A genuine tie on points splits, rather than being broken by handle.
    const tied = ordered.filter((w) => w.points === top.points);
    return proportional(potSats, tied.map((w) => ({ ...w, points: 1 })));
  }

  if (mode === 'equal') {
    return proportional(potSats, ordered.map((w) => ({ ...w, points: 1 })));
  }

  const total = ordered.reduce((s, w) => s + w.points, 0);
  // Everyone at zero points (e.g. survived on extra lives alone) splits evenly
  // rather than triggering a divide-by-zero.
  if (total <= 0) return proportional(potSats, ordered.map((w) => ({ ...w, points: 1 })));
  return proportional(potSats, ordered);
}

function proportional(potSats: Sats, winners: SplitInput[]): SplitOutput[] {
  const total = winners.reduce((s, w) => s + w.points, 0);
  const out: SplitOutput[] = winners.map((w) => {
    const share = w.points / total;
    return {
      playerId: w.playerId,
      handle: w.handle,
      amountSats: Math.floor(potSats * share),
      share,
    };
  });
  const assigned = out.reduce((s, o) => s + o.amountSats, 0);
  const remainder = potSats - assigned;
  if (remainder > 0 && out.length > 0) out[0]!.amountSats += remainder;
  return out;
}

/** Pot = antes + submit fees, less the rake. */
export function computePot(input: {
  anteSats: Sats;
  seatedCount: number;
  submissionCount: number;
  submitFeeSats: Sats;
  rake: number;
  rolledInSats: Sats;
}): { potSats: Sats; rakeSats: Sats; grossSats: Sats } {
  const gross =
    input.anteSats * input.seatedCount +
    input.submitFeeSats * input.submissionCount +
    input.rolledInSats;
  const rakeSats = Math.floor(gross * clamp01(input.rake));
  return { potSats: gross - rakeSats, rakeSats, grossSats: gross };
}

function clamp01(n: number): number {
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
}
