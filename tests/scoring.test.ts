import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assignArrivalRanks,
  computePot,
  fastestCorrectLatency,
  questionPoints,
  splitPot,
} from '../src/core/scoring.ts';
import type { Submission } from '../src/core/types.ts';

function sub(playerId: string, observedAtMs: number, correct = true): Submission {
  const nanos = BigInt(Math.round(observedAtMs * 1_000_000));
  return {
    playerId,
    questionId: 'q1',
    targetId: `tgt_${playerId}`,
    binding: { kind: 'option', optionIndex: 0 },
    answer: 'A',
    latencyMs: observedAtMs,
    arrivalRank: 0,
    correct,
    amountSats: 1,
    settlement: {
      targetId: `tgt_${playerId}`,
      rail: 'mock',
      amountSats: 1,
      observedAt: nanos,
      observedAtIso: new Date(nanos > 0n ? Number(nanos / 1_000_000n) : 0).toISOString(),
      ref: `ref_${playerId}`,
    },
  };
}

test('arrival ranks follow payment arrival order', () => {
  const ranked = assignArrivalRanks([sub('c', 300), sub('a', 100), sub('b', 200)], 0);
  assert.deepEqual(
    ranked.map((s) => [s.playerId, s.arrivalRank]),
    [
      ['a', 1],
      ['b', 2],
      ['c', 3],
    ],
  );
});

test('arrivals inside the rail resolution share a rank instead of being invented an order', () => {
  // 100ms, 130ms, 400ms on a rail that can only resolve 50ms. The first two are
  // genuinely indistinguishable, so both are rank 1 — deciding between them would
  // be handing money to whoever the poll loop happened to enumerate first.
  const ranked = assignArrivalRanks([sub('a', 100), sub('b', 130), sub('c', 400)], 50);
  assert.deepEqual(
    ranked.map((s) => [s.playerId, s.arrivalRank]),
    [
      ['a', 1],
      ['b', 1],
      ['c', 3],
    ],
  );
});

test('rank groups restart from the group head, not from the previous arrival', () => {
  // A chain of 40ms steps on a 50ms rail must not collapse into one giant tie:
  // a and b tie, but c is 80ms after a and so is separable from it.
  const ranked = assignArrivalRanks([sub('a', 0), sub('b', 40), sub('c', 80)], 50);
  assert.deepEqual(
    ranked.map((s) => [s.playerId, s.arrivalRank]),
    [
      ['a', 1],
      ['b', 1],
      ['c', 3],
    ],
  );
});

test('ranking is deterministic for identical timestamps so replays agree', () => {
  const a = assignArrivalRanks([sub('z', 100), sub('a', 100)], 0).map((s) => s.playerId);
  const b = assignArrivalRanks([sub('a', 100), sub('z', 100)], 0).map((s) => s.playerId);
  assert.deepEqual(a, b);
});

test('speed points decay by half every half-life behind the leader', () => {
  const leader = questionPoints(sub('a', 100), 100);
  const oneHalfLife = questionPoints(sub('b', 1600), 100);
  const twoHalfLives = questionPoints(sub('c', 3100), 100);
  assert.equal(leader, 200);
  assert.ok(Math.abs(oneHalfLife - 150) < 0.01, `expected ~150, got ${oneHalfLife}`);
  assert.ok(Math.abs(twoHalfLives - 125) < 0.01, `expected ~125, got ${twoHalfLives}`);
});

test('wrong answers score zero, never negative', () => {
  assert.equal(questionPoints(sub('a', 100, false), 100), 0);
});

test('fastestCorrectLatency ignores wrong answers', () => {
  assert.equal(fastestCorrectLatency([sub('a', 50, false), sub('b', 300, true)]), 300);
  assert.equal(fastestCorrectLatency([sub('a', 50, false)]), null);
});

test('splitPot conserves every satoshi', () => {
  const winners = [
    { playerId: 'a', handle: 'alice', points: 317 },
    { playerId: 'b', handle: 'bob', points: 211 },
    { playerId: 'c', handle: 'carol', points: 97 },
  ];
  for (const pot of [1, 7, 100, 1001, 999_983]) {
    const out = splitPot(pot, winners, 'speed');
    const total = out.reduce((s, o) => s + o.amountSats, 0);
    assert.equal(total, pot, `pot ${pot} did not conserve: got ${total}`);
  }
});

test('equal split matches HQ, and the remainder is not silently dropped', () => {
  const winners = [
    { playerId: 'a', handle: 'alice', points: 999 },
    { playerId: 'b', handle: 'bob', points: 1 },
    { playerId: 'c', handle: 'carol', points: 1 },
  ];
  const out = splitPot(100, winners, 'equal');
  assert.equal(out.reduce((s, o) => s + o.amountSats, 0), 100);
  // 100 / 3 = 33 each, remainder 1 to the top scorer.
  assert.deepEqual(out.map((o) => o.amountSats).sort((x, y) => y - x), [34, 33, 33]);
});

test('winner-takes-all splits a genuine points tie rather than breaking it arbitrarily', () => {
  const out = splitPot(100, [
    { playerId: 'a', handle: 'alice', points: 200 },
    { playerId: 'b', handle: 'bob', points: 200 },
    { playerId: 'c', handle: 'carol', points: 50 },
  ], 'winner-takes-all');
  assert.equal(out.length, 2);
  assert.equal(out.reduce((s, o) => s + o.amountSats, 0), 100);
});

test('all-zero points falls back to an even split instead of dividing by zero', () => {
  const out = splitPot(90, [
    { playerId: 'a', handle: 'alice', points: 0 },
    { playerId: 'b', handle: 'bob', points: 0 },
  ], 'speed');
  assert.deepEqual(out.map((o) => o.amountSats), [45, 45]);
});

test('empty winner set pays nothing rather than throwing', () => {
  assert.deepEqual(splitPot(1000, [], 'speed'), []);
});

test('pot is antes plus submit fees plus rollover, less the rake', () => {
  const { potSats, rakeSats, grossSats } = computePot({
    anteSats: 100,
    seatedCount: 10,
    submissionCount: 84,
    submitFeeSats: 1,
    rake: 0.05,
    rolledInSats: 500,
  });
  assert.equal(grossSats, 1000 + 84 + 500);
  assert.equal(rakeSats, Math.floor(1584 * 0.05));
  assert.equal(potSats, 1584 - rakeSats);
});

test('a nonsense rake is clamped rather than producing a negative pot', () => {
  const high = computePot({
    anteSats: 100, seatedCount: 1, submissionCount: 0, submitFeeSats: 0, rake: 5, rolledInSats: 0,
  });
  assert.equal(high.potSats, 0);
  const negative = computePot({
    anteSats: 100, seatedCount: 1, submissionCount: 0, submitFeeSats: 0, rake: -3, rolledInSats: 0,
  });
  assert.equal(negative.potSats, 100);
});
