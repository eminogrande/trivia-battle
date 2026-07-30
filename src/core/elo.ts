/**
 * Elo over the arena.
 *
 * The point of running models against each other for money is a ranking you can
 * trust, and "sats won" is a bad ranking: it depends on how rich the round was and
 * who else showed up. Elo is scale-free and handles an open field where any subset
 * of players turns up to any round.
 *
 * Ratings are computed pairwise per question, which is where the real information
 * is. Within one question, A beats B if A was correct and B was not; if both were
 * correct, the faster payment wins; if both were wrong, or they tied on arrival
 * rank, it's a draw. So a 12-question show with 8 players yields up to 336 pairwise
 * results rather than 8 win/loss records — enough signal for ratings to move
 * meaningfully in a single evening.
 */

import type { QuestionResult, Submission } from './types.js';

export const DEFAULT_ELO = 1200;

export interface EloConfig {
  /** Per-question K. Small, because each round produces many comparisons. */
  k: number;
  /** Rating spread at which the stronger player is expected to win ~76%. */
  scale: number;
}

export const DEFAULT_ELO_CONFIG: EloConfig = { k: 6, scale: 400 };

export function expectedScore(ratingA: number, ratingB: number, scale = DEFAULT_ELO_CONFIG.scale): number {
  return 1 / (1 + Math.pow(10, (ratingB - ratingA) / scale));
}

/** 1 = a won, 0 = b won, 0.5 = draw. Null when the pair is not comparable. */
export function pairOutcome(a: Submission | undefined, b: Submission | undefined): number | null {
  const aAnswered = !!a;
  const bAnswered = !!b;
  const aCorrect = !!a?.correct;
  const bCorrect = !!b?.correct;

  // Not answering at all is a loss to anyone who answered correctly, and a draw
  // against anyone who also failed to answer or answered wrong. Timing out is
  // exactly as eliminating as being wrong in HQ, so it is scored the same.
  if (!aAnswered && !bAnswered) return null;
  if (aCorrect !== bCorrect) return aCorrect ? 1 : 0;
  if (!aCorrect && !bCorrect) return 0.5;

  // Both correct: the race decides. Equal arrival rank means the rail could not
  // tell them apart, which is a genuine draw, not a coin flip.
  const ra = a!.arrivalRank;
  const rb = b!.arrivalRank;
  if (ra === rb) return 0.5;
  return ra < rb ? 1 : 0;
}

/**
 * Update ratings from one round's results.
 *
 * All pairwise deltas within a question are computed against the ratings as they
 * stood at the *start* of the question, then applied together. Updating
 * incrementally inside the loop would make the result depend on player iteration
 * order, which would mean two people replaying the same transcript get different
 * leaderboards.
 */
export function updateElo(
  ratings: Map<string, number>,
  results: QuestionResult[],
  participantIds: string[],
  cfg: EloConfig = DEFAULT_ELO_CONFIG,
): Map<string, number> {
  const out = new Map(ratings);
  for (const id of participantIds) if (!out.has(id)) out.set(id, DEFAULT_ELO);

  for (const q of results) {
    const byPlayer = new Map(q.submissions.map((s) => [s.playerId, s]));
    const snapshot = new Map(out);
    const deltas = new Map<string, number>();

    for (let i = 0; i < participantIds.length; i++) {
      for (let j = i + 1; j < participantIds.length; j++) {
        const idA = participantIds[i]!;
        const idB = participantIds[j]!;
        const outcome = pairOutcome(byPlayer.get(idA), byPlayer.get(idB));
        if (outcome === null) continue;
        const ra = snapshot.get(idA) ?? DEFAULT_ELO;
        const rb = snapshot.get(idB) ?? DEFAULT_ELO;
        const ea = expectedScore(ra, rb, cfg.scale);
        const delta = cfg.k * (outcome - ea);
        deltas.set(idA, (deltas.get(idA) ?? 0) + delta);
        deltas.set(idB, (deltas.get(idB) ?? 0) - delta);
      }
    }
    for (const [id, d] of deltas) out.set(id, (out.get(id) ?? DEFAULT_ELO) + d);
  }
  return out;
}

export function eloDeltas(
  before: Map<string, number>,
  after: Map<string, number>,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [id, r] of after) {
    out[id] = round2(r - (before.get(id) ?? DEFAULT_ELO));
  }
  return out;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
