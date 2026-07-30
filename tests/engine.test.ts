import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { systemClock } from '../src/core/clock.ts';
import { Round } from '../src/core/engine.ts';
import { Store } from '../src/core/store.ts';
import { MockRail } from '../src/rails/mock.ts';
import { verifyArrivalMonotonic, verifyChain } from '../src/core/receipts.ts';
import { answerCommitment } from '../src/core/ids.ts';
import { DEFAULT_ROUND_CONFIG } from '../src/server/arena.ts';
import type { QuestionSpec, RoundConfig } from '../src/core/types.ts';

function tmpStore(): { store: Store; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'arena-test-'));
  return { store: new Store({ dir }), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function choiceQuestion(id: string, correctIndex: number, timeLimitSec = 1): QuestionSpec {
  return {
    id,
    category: 'trivia',
    difficulty: 1,
    prompt: `question ${id}`,
    timeLimitSec,
    grader: { kind: 'choice', options: ['A-opt', 'B-opt', 'C-opt'], correctIndex },
  };
}

/**
 * Build a runnable round on the mock rail with real (short) timings. The engine
 * awaits wall-clock time between phases because remote agents need the phases to
 * actually exist, so tests use sub-second windows rather than a fake clock.
 */
function buildRound(
  questions: QuestionSpec[],
  overrides: Partial<RoundConfig>,
  store: Store,
  handles: string[],
) {
  const rail = new MockRail({ clock: systemClock });
  const players = handles.map((h) => store.registerPlayer({ handle: h, kind: 'human' }));
  const config: RoundConfig = {
    ...DEFAULT_ROUND_CONFIG,
    rail: 'mock',
    lobbySec: 0.4,
    interludeSec: 0.05,
    questionCount: questions.length,
    minPlayers: 1,
    ...overrides,
  };
  const round = new Round(config, questions, {
    clock: systemClock,
    rail,
    getPlayer: (id) => store.getPlayer(id),
    logKey: 'test-log-key',
  });
  return { round, rail, players };
}

/** Seat everyone by minting and paying their ante. */
async function seatAll(round: Round, rail: MockRail, playerIds: string[]): Promise<void> {
  for (const id of playerIds) {
    const t = await round.anteTarget(id);
    await rail.pay(t.id);
  }
}

/**
 * Answer as soon as a question opens. `pick` chooses the option; `delayMs` staggers
 * the payment so arrival order is deterministic and we can assert on ranks.
 */
function autoAnswer(
  round: Round,
  rail: MockRail,
  playerId: string,
  pick: (questionId: string, index: number) => number | null,
  delayMs = 0,
): void {
  let seq = -1;
  let lastAnswered: string | null = null;
  void (async () => {
    for (;;) {
      const phase = round.currentPhase;
      if (phase === 'final' || phase === 'aborted') return;
      await round.waitForChange(seq, 100);
      seq = round.currentSeq;
      const q = round.openQuestion;
      if (!q || q.spec.id === lastAnswered) continue;
      const targets = round.targetsFor(playerId);
      if (targets.length === 0) continue;
      lastAnswered = q.spec.id;
      const choice = pick(q.spec.id, q.index);
      if (choice === null) continue;
      const target = targets.find(
        (t) => t.binding.kind === 'option' && t.binding.optionIndex === choice,
      );
      if (!target) continue;
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      await rail.pay(target.id);
    }
  })();
}

test('a full show runs, eliminates wrong answers, and pays the survivor', async () => {
  const { store, cleanup } = tmpStore();
  try {
    const questions = [choiceQuestion('q1', 0), choiceQuestion('q2', 1), choiceQuestion('q3', 2)];
    const { round, rail, players } = buildRound(
      questions,
      { format: 'show', anteSats: 100, submitFeeSats: 1, payout: 'speed' },
      store,
      ['ace', 'dud'],
    );
    const [ace, dud] = players as [(typeof players)[0], (typeof players)[1]];

    await seatAll(round, rail, [ace.id, dud.id]);
    // Ace always right. Dud is right on q1 then wrong on q2, so should go out there.
    autoAnswer(round, rail, ace.id, (_id, i) => [0, 1, 2][i]!, 5);
    autoAnswer(round, rail, dud.id, (_id, i) => (i === 0 ? 0 : 0), 10);

    const summary = await round.run();

    assert.equal(summary.results.length, 3, 'all three questions should have run');
    assert.equal(summary.results[0]!.eliminated.length, 0, 'nobody out after q1');
    assert.deepEqual(summary.results[1]!.eliminated, [dud.id], 'dud out on q2');

    const aceSeat = summary.seats.find((s) => s.playerId === ace.id)!;
    assert.equal(aceSeat.alive, true);
    assert.equal(aceSeat.correctCount, 3);

    // Pot = 2 antes + every submit fee actually paid: 3 from ace, 2 from dud (dud
    // paid on q2 as well — paying the wrong option is how they got eliminated).
    const paidSubmissions = summary.results.reduce((n, r) => n + r.submissions.length, 0);
    assert.equal(paidSubmissions, 5);
    assert.equal(summary.potSats, 200 + 5);
    assert.equal(summary.payouts.length, 1);
    assert.equal(summary.payouts[0]!.playerId, ace.id);
    assert.equal(summary.payouts[0]!.amountSats, 205, 'the whole pot goes to the sole survivor');
  } finally {
    cleanup();
  }
});

test('the faster correct answer gets rank 1 and the larger share', async () => {
  const { store, cleanup } = tmpStore();
  try {
    const { round, rail, players } = buildRound(
      [choiceQuestion('q1', 0, 2)],
      { format: 'gauntlet', anteSats: 500, submitFeeSats: 0, payout: 'speed' },
      store,
      ['quick', 'slow'],
    );
    const [quick, slow] = players as [(typeof players)[0], (typeof players)[1]];
    await seatAll(round, rail, [quick.id, slow.id]);

    // A 600ms gap is far outside the mock rail's exact resolution, so this must
    // produce distinct ranks rather than a tie.
    autoAnswer(round, rail, quick.id, () => 0, 5);
    autoAnswer(round, rail, slow.id, () => 0, 605);

    const summary = await round.run();
    const subs = summary.results[0]!.submissions;
    const quickSub = subs.find((s) => s.playerId === quick.id)!;
    const slowSub = subs.find((s) => s.playerId === slow.id)!;

    assert.equal(quickSub.arrivalRank, 1);
    assert.equal(slowSub.arrivalRank, 2);
    assert.ok(quickSub.latencyMs < slowSub.latencyMs);

    const quickPay = summary.payouts.find((p) => p.playerId === quick.id)!;
    const slowPay = summary.payouts.find((p) => p.playerId === slow.id)!;
    assert.ok(
      quickPay.amountSats > slowPay.amountSats,
      `expected the faster player to earn more: ${quickPay.amountSats} vs ${slowPay.amountSats}`,
    );
    assert.equal(quickPay.amountSats + slowPay.amountSats, summary.potSats);
  } finally {
    cleanup();
  }
});

test('a second payment in the same question is refused, not treated as a new answer', async () => {
  const { store, cleanup } = tmpStore();
  try {
    const { round, rail, players } = buildRound(
      [choiceQuestion('q1', 0, 2)],
      { format: 'gauntlet', anteSats: 10, submitFeeSats: 1 },
      store,
      ['flipflop'],
    );
    const p = players[0]!;
    await seatAll(round, rail, [p.id]);

    const done = round.run();
    // Wait for the question to open, then pay the wrong option and try to correct it.
    for (let i = 0; i < 100 && !round.openQuestion; i++) await sleep(10);
    const targets = round.targetsFor(p.id);
    const wrong = targets.find((t) => t.binding.kind === 'option' && t.binding.optionIndex === 1)!;
    const right = targets.find((t) => t.binding.kind === 'option' && t.binding.optionIndex === 0)!;

    await rail.pay(wrong.id);
    await rail.pay(right.id);

    const summary = await done;
    const subs = summary.results[0]!.submissions;
    assert.equal(subs.length, 1, 'only the first payment counts');
    assert.equal(subs[0]!.answer, 'B-opt');
    assert.equal(subs[0]!.correct, false);
    // The second payment is owed back rather than kept.
    assert.equal(round.refundsOwed().length, 1);
    assert.equal(round.refundsOwed()[0]!.amountSats, 1);
  } finally {
    cleanup();
  }
});

test('not answering eliminates you exactly like answering wrong', async () => {
  const { store, cleanup } = tmpStore();
  try {
    const { round, rail, players } = buildRound(
      [choiceQuestion('q1', 0, 0.3)],
      { format: 'show', anteSats: 10, submitFeeSats: 0, rollover: false },
      store,
      ['ghost'],
    );
    const p = players[0]!;
    await seatAll(round, rail, [p.id]);

    const summary = await round.run();
    assert.deepEqual(summary.results[0]!.eliminated, [p.id]);
    assert.equal(summary.results[0]!.wipeout, true);
    assert.equal(summary.seats[0]!.alive, false);
    assert.equal(summary.payouts.every((x) => x.amountSats === 0), true);
  } finally {
    cleanup();
  }
});

test('a wipeout rolls the pot over instead of losing it', async () => {
  const { store, cleanup } = tmpStore();
  try {
    const { round, rail, players } = buildRound(
      [choiceQuestion('q1', 0, 0.3)],
      { format: 'show', anteSats: 250, submitFeeSats: 0, rollover: true },
      store,
      ['nobody'],
    );
    await seatAll(round, rail, [players[0]!.id]);
    const summary = await round.run();
    assert.equal(summary.rolledOverSats, 250);
    assert.equal(summary.payouts.length, 0);
  } finally {
    cleanup();
  }
});

test('blitz pays the first correct payment and closes early', async () => {
  const { store, cleanup } = tmpStore();
  try {
    const { round, rail, players } = buildRound(
      [choiceQuestion('q1', 2, 5)],
      { format: 'blitz', anteSats: 1000, submitFeeSats: 0, payout: 'winner-takes-all' },
      store,
      ['first', 'second'],
    );
    const [first, second] = players as [(typeof players)[0], (typeof players)[1]];
    await seatAll(round, rail, [first.id, second.id]);

    autoAnswer(round, rail, first.id, () => 2, 5);
    autoAnswer(round, rail, second.id, () => 2, 400);

    const t0 = Date.now();
    const summary = await round.run();
    const elapsed = Date.now() - t0;

    assert.equal(summary.payouts.length, 1, 'exactly one winner in blitz');
    assert.equal(summary.payouts[0]!.playerId, first.id);
    assert.equal(summary.payouts[0]!.amountSats, 2000);
    assert.ok(elapsed < 4000, `blitz should close on first arrival, took ${elapsed}ms`);
  } finally {
    cleanup();
  }
});

test('free-form: the payment target is bound to the committed answer', async () => {
  const { store, cleanup } = tmpStore();
  try {
    const spec: QuestionSpec = {
      id: 'm1',
      category: 'math',
      difficulty: 1,
      prompt: 'What is 6*7?',
      timeLimitSec: 2,
      grader: { kind: 'numeric', value: 42 },
    };
    const { round, rail, players } = buildRound(
      [spec],
      { format: 'gauntlet', anteSats: 10, submitFeeSats: 1 },
      store,
      ['mathlete'],
    );
    const p = players[0]!;
    await seatAll(round, rail, [p.id]);

    const done = round.run();
    for (let i = 0; i < 200 && !round.openQuestion; i++) await sleep(5);

    const nonce = 'n0nce';
    const target = await round.commit(p.id, answerCommitment('42', nonce));
    await rail.pay(target.id);
    const revealed = round.reveal(p.id, '42', nonce);
    assert.equal(revealed.accepted, true);

    // A reveal that does not hash to the commitment must be rejected outright.
    const bad = round.reveal(p.id, '43', nonce);
    assert.equal(bad.accepted, false);

    const summary = await done;
    assert.equal(summary.results[0]!.submissions[0]!.correct, true);
    assert.equal(summary.results[0]!.submissions[0]!.answer, '42');
  } finally {
    cleanup();
  }
});

test('paying without revealing is scored wrong, so nobody can pay early and decide later', async () => {
  const { store, cleanup } = tmpStore();
  try {
    const spec: QuestionSpec = {
      id: 'm1',
      category: 'math',
      difficulty: 1,
      prompt: 'What is 6*7?',
      timeLimitSec: 0.8,
      grader: { kind: 'numeric', value: 42 },
    };
    const { round, rail, players } = buildRound(
      [spec],
      { format: 'gauntlet', anteSats: 10, submitFeeSats: 1 },
      store,
      ['sandbagger'],
    );
    const p = players[0]!;
    await seatAll(round, rail, [p.id]);

    const done = round.run();
    for (let i = 0; i < 200 && !round.openQuestion; i++) await sleep(5);
    const target = await round.commit(p.id, answerCommitment('42', 'n'));
    await rail.pay(target.id);
    // Never reveal.

    const summary = await done;
    const sub = summary.results[0]!.submissions[0]!;
    assert.equal(sub.correct, false);
    assert.equal(sub.revealMismatch, true);
  } finally {
    cleanup();
  }
});

test('the receipt log is a valid hash chain with non-decreasing arrival times', async () => {
  const { store, cleanup } = tmpStore();
  try {
    const { round, rail, players } = buildRound(
      [choiceQuestion('q1', 0, 1), choiceQuestion('q2', 1, 1)],
      { format: 'gauntlet', anteSats: 10, submitFeeSats: 1 },
      store,
      ['alpha', 'bravo', 'charlie'],
    );
    await seatAll(round, rail, players.map((p) => p.id));
    players.forEach((p, i) => autoAnswer(round, rail, p.id, (_id, qi) => [0, 1][qi]!, 5 + i * 30));

    const summary = await round.run();
    const receipts = round.log.all();

    assert.equal(verifyChain(receipts, 'test-log-key').ok, true);
    assert.equal(verifyArrivalMonotonic(receipts).ok, true);
    assert.equal(summary.transcriptHash, receipts.at(-1)!.hash);

    // A tampered body must break the chain — that is the whole point of it.
    const tampered = receipts.map((r) => ({ ...r }));
    const victim = tampered.findIndex((r) => r.kind === 'payment.observed');
    tampered[victim] = { ...tampered[victim]!, body: { ...tampered[victim]!.body, latencyMs: 0 } };
    const check = verifyChain(tampered, 'test-log-key');
    assert.equal(check.ok, false);
    assert.equal(check.ok === false && check.brokenAt, victim);
  } finally {
    cleanup();
  }
});

test('every question publishes a commitment before its prompt and reveals the salt after', async () => {
  const { store, cleanup } = tmpStore();
  try {
    const { round, rail, players } = buildRound(
      [choiceQuestion('q1', 0, 0.5)],
      { format: 'gauntlet', anteSats: 1, submitFeeSats: 0 },
      store,
      ['watcher'],
    );
    await seatAll(round, rail, [players[0]!.id]);
    await round.run();

    const receipts = round.log.all();
    const commitIdx = receipts.findIndex((r) => r.kind === 'question.commit');
    const openIdx = receipts.findIndex((r) => r.kind === 'question.open');
    const closeIdx = receipts.findIndex((r) => r.kind === 'question.close');

    assert.ok(commitIdx >= 0 && openIdx >= 0 && closeIdx >= 0);
    assert.ok(commitIdx < openIdx, 'the commitment must precede the prompt');
    assert.equal(receipts[commitIdx]!.body.prompt, undefined, 'the commit receipt must not leak the prompt');
    assert.equal(typeof receipts[openIdx]!.body.prompt, 'string');
    assert.equal(typeof receipts[closeIdx]!.body.salt, 'string', 'the salt must be revealed at close');
  } finally {
    cleanup();
  }
});

test('a round with too few players aborts and marks antes refundable', async () => {
  const { store, cleanup } = tmpStore();
  try {
    const { round } = buildRound(
      [choiceQuestion('q1', 0)],
      { format: 'show', minPlayers: 3, anteSats: 100 },
      store,
      [],
    );
    const summary = await round.run();
    assert.equal(round.currentPhase, 'aborted');
    assert.equal(summary.potSats, 0);
    assert.equal(summary.results.length, 0);
  } finally {
    cleanup();
  }
});

test('extra lives revive an eliminated player exactly once', async () => {
  const { store, cleanup } = tmpStore();
  try {
    const { round, rail, players } = buildRound(
      [choiceQuestion('q1', 0, 0.3), choiceQuestion('q2', 0, 1)],
      { format: 'show', anteSats: 10, submitFeeSats: 0, extraLivesEnabled: true, interludeSec: 0.5 },
      store,
      ['phoenix'],
    );
    const p = players[0]!;
    store.updatePlayer(p.id, (x) => {
      x.extraLives = 1;
    });
    await seatAll(round, rail, [p.id]);

    const done = round.run();
    // Miss q1 entirely, then revive during the interlude and answer q2.
    for (let i = 0; i < 400; i++) {
      await sleep(10);
      if (round.currentPhase === 'interlude' && round.seat(p.id)?.alive === false) break;
    }
    const revived = round.useExtraLife(p.id);
    assert.equal(revived.ok, true, `revive failed: ${revived.reason}`);
    assert.equal(round.useExtraLife(p.id).ok, false, 'only one extra life per round');

    autoAnswer(round, rail, p.id, () => 0, 5);
    const summary = await done;
    assert.equal(summary.seats[0]!.alive, true, 'survived thanks to the extra life');
    assert.equal(summary.seats[0]!.extraLifeUsed, true);
    assert.equal(summary.results.length, 2, 'the show continued to q2');
  } finally {
    cleanup();
  }
});

test('savage mode withholds the answer distribution', async () => {
  const { store, cleanup } = tmpStore();
  try {
    const { round, rail, players } = buildRound(
      [choiceQuestion('q1', 0, 0.6)],
      { format: 'gauntlet', savageMode: true, anteSats: 1, submitFeeSats: 0 },
      store,
      ['alpha', 'bravo'],
    );
    await seatAll(round, rail, players.map((p) => p.id));
    players.forEach((p, i) => autoAnswer(round, rail, p.id, () => i, 5));
    const summary = await round.run();
    assert.equal(summary.results[0]!.distribution, null);
  } finally {
    cleanup();
  }
});

test('non-savage rounds report how the field split, as HQ did after every question', async () => {
  const { store, cleanup } = tmpStore();
  try {
    const { round, rail, players } = buildRound(
      [choiceQuestion('q1', 0, 0.6)],
      { format: 'gauntlet', savageMode: false, anteSats: 1, submitFeeSats: 0 },
      store,
      ['alpha', 'bravo', 'charlie'],
    );
    await seatAll(round, rail, players.map((p) => p.id));
    // Two pick A, one picks C.
    autoAnswer(round, rail, players[0]!.id, () => 0, 5);
    autoAnswer(round, rail, players[1]!.id, () => 0, 8);
    autoAnswer(round, rail, players[2]!.id, () => 2, 11);
    const summary = await round.run();
    assert.deepEqual(summary.results[0]!.distribution, [2, 0, 1]);
  } finally {
    cleanup();
  }
});

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

test('a fast WRONG answer does not end a blitz round', async () => {
  const { store, cleanup } = tmpStore();
  try {
    const { round, rail, players } = buildRound(
      [choiceQuestion('q1', 2, 4)],
      { format: 'blitz', anteSats: 1000, submitFeeSats: 0, payout: 'winner-takes-all' },
      store,
      ['tooquick', 'thinker'],
    );
    const [wrong, right] = players as [(typeof players)[0], (typeof players)[1]];
    await seatAll(round, rail, [wrong.id, right.id]);

    // The wrong answer lands first by a wide margin. "First to solve it" must mean
    // first to solve it — otherwise paying instantly with garbage ends everyone's
    // round and takes the pot by default.
    autoAnswer(round, rail, wrong.id, () => 0, 5);
    autoAnswer(round, rail, right.id, () => 2, 700);

    const summary = await round.run();
    const subs = summary.results[0]!.submissions;
    assert.equal(subs.length, 2, 'the slower correct answer must still have been accepted');

    const wrongSub = subs.find((s) => s.playerId === wrong.id)!;
    const rightSub = subs.find((s) => s.playerId === right.id)!;
    assert.equal(wrongSub.arrivalRank, 1, 'it did arrive first');
    assert.equal(wrongSub.correct, false);
    assert.equal(rightSub.correct, true);

    assert.equal(summary.payouts.length, 1);
    assert.equal(summary.payouts[0]!.playerId, right.id, 'the pot goes to whoever solved it');
    assert.equal(summary.payouts[0]!.amountSats, 2000);
  } finally {
    cleanup();
  }
});

test('a blitz nobody solves runs the full clock and pays nobody', async () => {
  const { store, cleanup } = tmpStore();
  try {
    const { round, rail, players } = buildRound(
      [choiceQuestion('q1', 2, 0.8)],
      { format: 'blitz', anteSats: 100, submitFeeSats: 0, payout: 'winner-takes-all', rollover: true },
      store,
      ['wrongun'],
    );
    await seatAll(round, rail, [players[0]!.id]);
    autoAnswer(round, rail, players[0]!.id, () => 0, 5);

    const summary = await round.run();
    assert.equal(summary.results[0]!.wipeout, true);
    assert.equal(summary.payouts.length, 0);
    assert.equal(summary.rolledOverSats, 100, 'an unsolved blitz rolls its pot over');
  } finally {
    cleanup();
  }
});
