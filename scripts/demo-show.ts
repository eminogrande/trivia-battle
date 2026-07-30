/**
 * `npm run demo:show` — a whole HQ-format show in one process, no setup.
 *
 * Six simulated players with different answer accuracy and different payment
 * latency, on the mock rail. The point is to see the two axes the arena measures
 * pull against each other: the sharpest player is not always the one who gets paid,
 * because being right is only half of it.
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { systemClock } from '../src/core/clock.js';
import { isChoice } from '../src/core/graders.js';
import { Store } from '../src/core/store.js';
import { MockRail } from '../src/rails/mock.js';
import { Arena } from '../src/server/arena.js';
import {
  banner,
  bold,
  cyan,
  dim,
  renderLeaderboard,
  renderQuestion,
  renderQuestionResult,
  renderSummary,
} from '../src/cli/render.js';

interface Bot {
  handle: string;
  kind: 'human' | 'model';
  modelId?: string;
  /** Chance of picking the correct option. */
  accuracy: number;
  /** Payment latency in ms: [min, max]. */
  latency: [number, number];
}

const BOTS: Bot[] = [
  { handle: 'opus-sim', kind: 'model', modelId: 'sim-opus', accuracy: 0.95, latency: [700, 1100] },
  { handle: 'sonnet-sim', kind: 'model', modelId: 'sim-sonnet', accuracy: 0.85, latency: [320, 520] },
  { handle: 'haiku-sim', kind: 'model', modelId: 'sim-haiku', accuracy: 0.62, latency: [120, 260] },
  { handle: 'quizhead', kind: 'human', accuracy: 0.9, latency: [1600, 3200] },
  { handle: 'thumbs', kind: 'human', accuracy: 0.7, latency: [900, 2100] },
  { handle: 'guesser', kind: 'human', accuracy: 0.34, latency: [400, 900] },
];

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'arena-demo-'));
  const store = new Store({ dir });
  const rail = new MockRail({ clock: systemClock });
  const arena = new Arena({ store, rail, clock: systemClock, packDir: 'packs', logKey: 'demo' });

  process.stdout.write(
    `${banner('LIGHTNING TRIVIA ARENA — DEMO', 'mock rail, no sats move, real mechanics')}\n`,
  );
  process.stdout.write(
    dim(
      `\n  Six players: three simulated models, three simulated humans.\n` +
        `  The models answer faster; the best human answers more accurately.\n` +
        `  Watch what that does to the payout.\n\n`,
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
    format: 'show',
    packId: 'trivia-classic',
    questionCount: 8,
    anteSats: 500,
    submitFeeSats: 1,
    payout: 'speed',
    lobbySec: 0.5,
    interludeSec: 0.6,
    minPlayers: 2,
    maxPlayers: 10,
  });

  process.stdout.write(
    `  ${bold('show')} · ${round.questionTotal} questions · ante ${round.config.anteSats} sats · ` +
      `${round.config.payout} payout\n`,
  );

  // Everyone antes up.
  for (const p of players) {
    const t = await round.anteTarget(p.id);
    await rail.pay(t.id);
  }
  process.stdout.write(dim(`  ${players.length} seated · pot ${round.potSoFar} sats\n`));

  // Each bot runs its own answer loop, exactly as a remote agent would.
  for (const [i, p] of players.entries()) {
    const bot = BOTS[i]!;
    void (async () => {
      let seq = -1;
      let last: string | null = null;
      for (;;) {
        if (round.currentPhase === 'final' || round.currentPhase === 'aborted') return;
        await round.waitForChange(seq, 200);
        seq = round.currentSeq;
        const q = round.openQuestion;
        if (!q || q.spec.id === last) continue;
        const targets = round.targetsFor(p.id);
        if (targets.length === 0 || !isChoice(q.spec.grader)) continue;
        last = q.spec.id;

        const n = q.spec.grader.options.length;
        const correct = q.spec.grader.correctIndex;
        // Harder questions get answered right less often, which is what makes the
        // back half of an HQ show thin the field.
        const acc = bot.accuracy * (1 - (q.spec.difficulty - 1) * 0.09);
        const pick =
          Math.random() < acc ? correct : (correct + 1 + Math.floor(Math.random() * (n - 1))) % n;
        const target = targets.find(
          (t) => t.binding.kind === 'option' && t.binding.optionIndex === pick,
        );
        if (!target) continue;
        const [lo, hi] = bot.latency;
        await sleep(lo + Math.random() * (hi - lo));
        await rail.pay(target.id);
      }
    })();
  }

  // Narrate.
  void (async () => {
    let seq = -1;
    let announced = -1;
    let rendered = 0;
    while (round.currentPhase !== 'final' && round.currentPhase !== 'aborted') {
      await round.waitForChange(seq, 250);
      seq = round.currentSeq;
      const open = round.openQuestion;
      if (open && open.index !== announced) {
        announced = open.index;
        process.stdout.write(
          renderQuestion({
            index: open.index + 1,
            of: round.questionTotal,
            prompt: open.spec.prompt,
            options: isChoice(open.spec.grader) ? open.spec.grader.options : undefined,
            timeLimitSec: open.spec.timeLimitSec,
            difficulty: open.spec.difficulty,
          }),
        );
      }
      const results = round.resultsSoFar();
      while (rendered < results.length) {
        const r = results[rendered]!;
        rendered++;
        process.stdout.write(
          renderQuestionResult(r, (id) => round.seat(id)?.handle ?? id, r.options),
        );
      }
    }
  })();

  const summary = await arena.awaitRound();
  process.stdout.write(
    renderSummary(summary, (id) => summary.seats.find((s) => s.playerId === id)?.handle ?? id),
  );
  process.stdout.write(renderLeaderboard(arena.leaderboard({ minRounds: 0 })));
  process.stdout.write(
    dim(
      `  Transcript and receipts: ${dir}/rounds/${summary.roundId}/\n` +
        `  Verify it with: ARENA_HOME=${dir} npx tsx src/cli/index.ts verify ${summary.roundId} --pack trivia-classic\n\n`,
    ),
  );
  process.stdout.write(
    `  ${cyan('Next:')} host a real one — ${bold('npx tsx src/cli/index.ts host --http --rail mock')}\n` +
      `  then point an agent at ${cyan('http://127.0.0.1:8787/mcp')}\n\n`,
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
