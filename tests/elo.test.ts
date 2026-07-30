import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_ELO, eloDeltas, expectedScore, pairOutcome, updateElo } from '../src/core/elo.ts';
import { issuePlayerKey, verifyPlayerKey } from '../src/mcp/auth.ts';
import { canonicalJson, answerCommitment } from '../src/core/ids.ts';
import type { QuestionResult, Submission } from '../src/core/types.ts';

function sub(playerId: string, rank: number, correct: boolean): Submission {
  return {
    playerId,
    questionId: 'q1',
    targetId: `t_${playerId}`,
    binding: { kind: 'option', optionIndex: 0 },
    answer: 'A',
    latencyMs: rank * 100,
    arrivalRank: rank,
    correct,
    amountSats: 1,
    settlement: {
      targetId: `t_${playerId}`,
      rail: 'mock',
      amountSats: 1,
      observedAt: BigInt(rank) * 100_000_000n,
      observedAtIso: '2026-01-01T00:00:00.000Z',
      ref: `r_${playerId}`,
    },
  };
}

function result(submissions: Submission[]): QuestionResult {
  return {
    questionId: 'q1',
    index: 0,
    prompt: 'p',
    correctAnswer: 'A',
    options: ['A', 'B', 'C'],
    commitment: 'c',
    salt: 's',
    submissions,
    distribution: null,
    eliminated: [],
    survivors: [],
    wipeout: submissions.every((s) => !s.correct),
  };
}

test('equal ratings expect an even result', () => {
  assert.equal(expectedScore(1200, 1200), 0.5);
  assert.ok(expectedScore(1400, 1200) > 0.75);
  assert.ok(expectedScore(1000, 1200) < 0.25);
});

test('correctness outranks speed', () => {
  // A slow correct answer beats a fast wrong one. Getting it right is the point;
  // speed only separates players who both got it right.
  assert.equal(pairOutcome(sub('a', 9, true), sub('b', 1, false)), 1);
  assert.equal(pairOutcome(sub('a', 1, false), sub('b', 9, true)), 0);
});

test('among correct answers the earlier arrival wins', () => {
  assert.equal(pairOutcome(sub('a', 1, true), sub('b', 2, true)), 1);
  assert.equal(pairOutcome(sub('a', 3, true), sub('b', 2, true)), 0);
});

test('a shared arrival rank is a draw, not a coin flip', () => {
  // Both paid inside the rail's resolution window. The rail cannot separate them,
  // so neither can the rating.
  assert.equal(pairOutcome(sub('a', 1, true), sub('b', 1, true)), 0.5);
});

test('both wrong is a draw, and a no-show loses to a correct answer', () => {
  assert.equal(pairOutcome(sub('a', 1, false), sub('b', 2, false)), 0.5);
  assert.equal(pairOutcome(undefined, sub('b', 1, true)), 0);
  assert.equal(pairOutcome(sub('a', 1, true), undefined), 1);
  // Neither answered: no information, so no rating movement.
  assert.equal(pairOutcome(undefined, undefined), null);
});

test('a timeout costs the same as a wrong answer', () => {
  const wrong = pairOutcome(sub('a', 1, true), sub('b', 2, false));
  const absent = pairOutcome(sub('a', 1, true), undefined);
  assert.equal(wrong, absent);
});

test('winning against equals raises your rating and lowers theirs, symmetrically', () => {
  const before = new Map([
    ['a', DEFAULT_ELO],
    ['b', DEFAULT_ELO],
  ]);
  const after = updateElo(before, [result([sub('a', 1, true), sub('b', 1, false)])], ['a', 'b']);
  const da = after.get('a')! - DEFAULT_ELO;
  const db = after.get('b')! - DEFAULT_ELO;
  assert.ok(da > 0, 'the winner gains');
  assert.ok(db < 0, 'the loser drops');
  assert.ok(Math.abs(da + db) < 1e-9, 'ratings are zero-sum between a pair');
});

test('beating a much weaker player barely moves the needle', () => {
  const strongBeatsWeak = updateElo(
    new Map([
      ['strong', 1800],
      ['weak', 1000],
    ]),
    [result([sub('strong', 1, true), sub('weak', 1, false)])],
    ['strong', 'weak'],
  );
  const evenMatch = updateElo(
    new Map([
      ['strong', 1200],
      ['weak', 1200],
    ]),
    [result([sub('strong', 1, true), sub('weak', 1, false)])],
    ['strong', 'weak'],
  );
  assert.ok(
    strongBeatsWeak.get('strong')! - 1800 < evenMatch.get('strong')! - 1200,
    'an expected win should be worth less than an even one',
  );
});

test('ratings do not depend on the order players are listed', () => {
  const results = [result([sub('a', 1, true), sub('b', 2, true), sub('c', 3, false)])];
  const forward = updateElo(new Map(), results, ['a', 'b', 'c']);
  const backward = updateElo(new Map(), results, ['c', 'b', 'a']);
  for (const id of ['a', 'b', 'c']) {
    assert.ok(
      Math.abs(forward.get(id)! - backward.get(id)!) < 1e-9,
      `${id} moved differently depending on iteration order`,
    );
  }
});

test('a whole field of draws leaves every rating untouched', () => {
  const results = [result([sub('a', 1, true), sub('b', 1, true), sub('c', 1, true)])];
  const after = updateElo(new Map(), results, ['a', 'b', 'c']);
  for (const id of ['a', 'b', 'c']) {
    assert.ok(Math.abs(after.get(id)! - DEFAULT_ELO) < 1e-9);
  }
});

test('eloDeltas reports movement against the starting ratings', () => {
  const before = new Map([['a', 1200]]);
  const after = new Map([['a', 1206.789]]);
  assert.deepEqual(eloDeltas(before, after), { a: 6.79 });
});

// ---- player keys ------------------------------------------------------------

test('a player key round-trips and is rejected under any tampering', () => {
  const key = issuePlayerKey('plr_abc123', 'log-key');
  assert.equal(verifyPlayerKey(key, 'log-key'), 'plr_abc123');
  // Wrong signing key: a different arena cannot mint keys for this one.
  assert.equal(verifyPlayerKey(key, 'other-key'), null);
  // Claiming someone else's id with your own MAC must fail.
  const [, mac] = key.split('.');
  assert.equal(verifyPlayerKey(`plr_victim.${mac}`, 'log-key'), null);
  assert.equal(verifyPlayerKey('no-dot', 'log-key'), null);
  assert.equal(verifyPlayerKey('', 'log-key'), null);
  assert.equal(verifyPlayerKey('.abc', 'log-key'), null);
});

// ---- canonical JSON --------------------------------------------------------

test('canonical JSON is stable under key reordering, so commitments agree', () => {
  const a = canonicalJson({ b: 1, a: { d: 2, c: [3, 4] } });
  const b = canonicalJson({ a: { c: [3, 4], d: 2 }, b: 1 });
  assert.equal(a, b);
  assert.equal(a, '{"a":{"c":[3,4],"d":2},"b":1}');
});

test('canonical JSON drops undefined but keeps null, and array order is preserved', () => {
  assert.equal(canonicalJson({ a: undefined, b: null }), '{"b":null}');
  assert.equal(canonicalJson([3, 1, 2]), '[3,1,2]');
});

test('answer commitments are nonce-bound, so the same answer hashes differently', () => {
  assert.notEqual(answerCommitment('42', 'n1'), answerCommitment('42', 'n2'));
  // Whitespace is trimmed, so a trailing newline does not void a correct answer.
  assert.equal(answerCommitment('42', 'n'), answerCommitment('  42\n', 'n'));
  assert.match(answerCommitment('42', 'n'), /^[0-9a-f]{64}$/);
});
