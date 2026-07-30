/**
 * `npm run demo` — the mechanic in ten seconds.
 *
 * One hard math question, four players, winner takes the pot. This is the purest
 * form of what the arena does: nobody is eliminated, nobody accumulates points, the
 * only thing that happens is that four transactions race and the first correct one
 * takes everything.
 *
 * The player who thinks fastest is not necessarily the winner, and the player who is
 * right is not necessarily the winner either. You have to be both.
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { systemClock } from '../src/core/clock.js';
import { Store } from '../src/core/store.js';
import { MockRail } from '../src/rails/mock.js';
import { Arena } from '../src/server/arena.js';
import { answerCommitment } from '../src/core/ids.js';
import { banner, bold, cyan, dim, green, red, yellow } from '../src/cli/render.js';

interface Bot {
  handle: string;
  kind: 'human' | 'model';
  modelId?: string;
  /** Whether they get it right. The answer itself is read off the drawn question. */
  correct: boolean;
  /** How long they take to think, in ms. */
  thinkMs: number;
}

const BOTS: Bot[] = [
  { handle: 'haiku-sim', kind: 'model', modelId: 'sim-haiku', correct: false, thinkMs: 180 },
  { handle: 'sonnet-sim', kind: 'model', modelId: 'sim-sonnet', correct: true, thinkMs: 520 },
  { handle: 'opus-sim', kind: 'model', modelId: 'sim-opus', correct: true, thinkMs: 340 },
  { handle: 'human-pat', kind: 'human', correct: true, thinkMs: 4200 },
];

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'arena-blitz-'));
  const arena = new Arena({
    store: new Store({ dir }),
    rail: new MockRail({ clock: systemClock }),
    clock: systemClock,
    packDir: 'packs',
    logKey: 'demo',
  });
  const rail = arena.rail as MockRail;

  process.stdout.write(`${banner('BLITZ', 'one question · winner takes the pot')}\n`);
  process.stdout.write(
    dim(
      '\n  Four players ante 2,500 sats each. One free-form math question.\n' +
        '  The answer is a payment: whoever pays the target bound to the correct\n' +
        '  answer first takes all 10,000 sats.\n\n' +
        '  haiku-sim is fastest but wrong — and a wrong answer does not end the round.\n' +
        '  opus-sim is the first to actually solve it, which does.\n' +
        '  sonnet-sim and human-pat were right too, and never got to submit.\n\n',
    ),
  );

  const players = BOTS.map((b) =>
    arena.register({
      handle: b.handle,
      kind: b.kind,
      ...(b.modelId ? { modelId: b.modelId } : {}),
      harness: 'demo',
    }),
  );

  const round = arena.startRound({
    format: 'blitz',
    packId: 'math-blitz',
    anteSats: 2_500,
    submitFeeSats: 0,
    payout: 'winner-takes-all',
    lobbySec: 0.4,
    minPlayers: 2,
    rollover: false,
  });

  for (const p of players) {
    const t = await round.anteTarget(p.id);
    await rail.pay(t.id);
  }

  // Wait for the question, then let everyone race.
  for (let i = 0; i < 400 && !round.openQuestion; i++) await sleep(10);
  const q = round.openQuestion;
  if (!q) {
    process.stderr.write('the question never opened\n');
    process.exit(1);
  }

  process.stdout.write(`  ${bold('Q')} ${q.spec.prompt}\n`);
  process.stdout.write(dim(`  ${q.spec.timeLimitSec}s · free-form · commit, pay, reveal\n\n`));

  // Read the right answer off the question that was actually drawn, so the demo does
  // not quietly depend on which one the draw picked.
  if (q.spec.grader.kind !== 'numeric') throw new Error('expected a numeric question');
  const truth = q.spec.grader.value;

  const openedAt = Date.now();
  await Promise.all(
    players.map(async (p, i) => {
      const bot = BOTS[i]!;
      const answer = String(bot.correct ? truth : truth + 1);
      await sleep(bot.thinkMs);
      const nonce = `n-${bot.handle}`;
      const at = dim(`+${String(Date.now() - openedAt).padStart(5)}ms`);
      try {
        // commit → mints a target bound to this exact answer, and nothing else
        const target = await round.commit(p.id, answerCommitment(answer, nonce));
        // pay → the instant that decides the race
        await rail.pay(target.id);
        // reveal → proves what the payment stood for
        round.reveal(p.id, answer, nonce);
        process.stdout.write(
          `  ${at}  ${bot.handle.padEnd(12)} paid the target for ${bold(answer)}\n`,
        );
      } catch {
        // In blitz the question shuts the moment someone solves it, so a slower
        // player never gets to submit at all. That is the format working, not an error.
        process.stdout.write(
          `  ${at}  ${bot.handle.padEnd(12)} ${dim('too slow — the question was already solved')}\n`,
        );
      }
    }),
  );

  const summary = await arena.awaitRound();
  const result = summary.results[0]!;

  process.stdout.write(`\n  correct answer: ${green(bold(result.correctAnswer))}\n\n`);
  process.stdout.write(dim('  rank  handle        latency   answer  ok\n'));
  for (const s of [...result.submissions].sort((a, b) => a.arrivalRank - b.arrivalRank)) {
    const handle = summary.seats.find((x) => x.playerId === s.playerId)?.handle ?? s.playerId;
    process.stdout.write(
      `  ${String(s.arrivalRank).padStart(4)}  ${handle.padEnd(12)} ` +
        `${`${s.latencyMs.toFixed(0)}ms`.padStart(8)}  ${(s.answer ?? '—').padStart(6)}  ` +
        `${s.correct ? green('✓') : red('✗')}\n`,
    );
  }

  const winner = summary.payouts[0];
  process.stdout.write(
    `\n  ${yellow('WINNER')} ${bold(winner?.handle ?? '(nobody)')} ` +
      `${green(`${winner?.amountSats ?? 0} sats`)}\n\n`,
  );
  process.stdout.write(
    dim(
      `  haiku-sim arrived first and got nothing: being fast is worthless if you are wrong.\n` +
        `  sonnet-sim and human-pat knew the answer and never got to pay: in blitz the\n` +
        `  question closes the instant it is solved, so being right is worthless if you\n` +
        `  are slow. You have to be both.\n\n` +
        `  transcript ${summary.transcriptHash.slice(0, 16)}…\n\n`,
    ),
  );
  process.stdout.write(
    `  ${cyan('Try the full HQ-format show:')} ${bold('npm run demo:show')}\n\n`,
  );
  process.exit(0);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

main().catch((err) => {
  process.stderr.write(`demo failed: ${String(err)}\n`);
  process.exit(1);
});
