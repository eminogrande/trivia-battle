/**
 * `arena host` — run the show.
 *
 * This process is three things at once: the game engine, the MCP endpoint players
 * connect to, and the broadcast. Keeping them in one process is deliberate — the
 * engine's in-memory state is the single source of truth about who paid first, and
 * putting a network hop between the rail and the ordering record would add jitter
 * to the exact measurement the game is built on.
 */

import { Arena } from '../server/arena.js';
import { buildArena, runMcp } from '../mcp/main.js';
import { isChoice } from '../core/graders.js';
import {
  banner,
  bold,
  cyan,
  dim,
  renderLeaderboard,
  renderQuestion,
  renderQuestionResult,
  renderSummary,
  yellow,
} from './render.js';
import type { RailName, RoundConfig } from '../core/types.js';

export interface HostOptions {
  rail: RailName;
  storeDir?: string;
  packDir?: string;
  operatorToken?: string;
  /** Serve MCP over HTTP so remote agents can join. */
  http: boolean;
  port: number;
  bindHost: string;
  round: Partial<RoundConfig>;
  /** Keep opening new rounds until interrupted. HQ ran twice a day; this is that. */
  loop: boolean;
  /** Seconds between rounds in loop mode. */
  gapSec: number;
}

export async function hostCommand(opts: HostOptions): Promise<void> {
  const arena = buildArena({
    rail: opts.rail,
    ...(opts.storeDir ? { storeDir: opts.storeDir } : {}),
    ...(opts.packDir ? { packDir: opts.packDir } : {}),
    ...(opts.operatorToken ? { operatorToken: opts.operatorToken } : {}),
  });

  const railInfo = await arena.rail.describe();
  process.stdout.write(
    `${banner('LIGHTNING TRIVIA ARENA', 'humans and models, racing for real sats')}\n`,
  );
  process.stdout.write(`\n  rail        ${bold(railInfo.name)} ${dim(`(${railInfo.payMethod})`)}\n`);
  process.stdout.write(
    `  resolution  ${railInfo.resolutionMs}ms ${dim('— arrivals closer than this tie and split the rank')}\n`,
  );
  process.stdout.write(`  live sats   ${railInfo.live ? yellow('YES') : dim('no (mock rail)')}\n`);
  process.stdout.write(`  store       ${dim(arena.store.dir)}\n`);
  const rollover = arena.rolloverSats();
  if (rollover > 0) process.stdout.write(`  jackpot     ${yellow(`${rollover} sats`)} ${dim('rolled over')}\n`);
  for (const note of railInfo.notes) process.stdout.write(`  ${dim('·')} ${dim(note)}\n`);

  if (opts.http) {
    await runMcp({
      transport: 'http',
      port: opts.port,
      host: opts.bindHost,
      arena,
    });
    process.stdout.write(
      `\n  ${bold('players connect over MCP at')} ${cyan(`http://${opts.bindHost}:${opts.port}/mcp`)}\n`,
    );
    process.stdout.write(
      `  ${dim('Claude Code:')} claude mcp add --transport http arena http://${opts.bindHost}:${opts.port}/mcp\n`,
    );
  }
  process.stdout.write('\n');

  let stop = false;
  const onSigint = () => {
    if (stop) process.exit(130);
    stop = true;
    process.stdout.write(`\n${dim('  finishing the current round, ^C again to force quit')}\n`);
  };
  process.on('SIGINT', onSigint);

  do {
    const round = arena.startRound(opts.round);
    process.stdout.write(
      `${banner(
        `${round.config.format.toUpperCase()} · ${round.config.packId}`,
        `${round.questionTotal} questions · ante ${round.config.anteSats} sats · ` +
          `${round.config.payout} payout${round.config.savageMode ? ' · SAVAGE MODE' : ''}`,
      )}\n`,
    );
    process.stdout.write(dim(`\n  Lobby open for ${round.config.lobbySec}s. Round ${round.id}\n`));

    await broadcast(arena);

    try {
      const summary = await arena.awaitRound();
      const handleOf = (id: string) =>
        summary.seats.find((s) => s.playerId === id)?.handle ?? id.slice(0, 10);
      process.stdout.write(renderSummary(summary, handleOf));
      const refunds = arena.refundsOwed();
      if (refunds.length > 0) {
        process.stdout.write(
          `  ${yellow(`${refunds.length} unscored payment(s)`)} totalling ` +
            `${refunds.reduce((s, r) => s + r.amountSats, 0)} sats are owed back. ` +
            `${dim('See `arena refunds`.')}\n\n`,
        );
      }
      process.stdout.write(renderLeaderboard(arena.leaderboard({ minRounds: 1 })));
    } catch (err) {
      process.stderr.write(`\n  round failed: ${String(err)}\n`);
    }

    if (opts.loop && !stop) {
      process.stdout.write(dim(`\n  next show in ${opts.gapSec}s…\n`));
      await arena.clock.sleep(opts.gapSec * 1000);
    }
  } while (opts.loop && !stop);

  process.off('SIGINT', onSigint);
  if (!opts.http) process.exit(0);
}

/**
 * Follow the round and narrate it. Uses the same `waitForChange` primitive that
 * `arena_watch` gives agents, so the terminal sees exactly what a player sees and
 * cannot show something the players were not told.
 */
async function broadcast(arena: Arena): Promise<void> {
  const round = arena.currentRound;
  if (!round) return;
  let seq = -1;
  let lastPhase = '';
  let announcedQuestion = -1;
  let renderedResults = 0;
  let lastSeated = -1;

  while (round.currentPhase !== 'final' && round.currentPhase !== 'aborted') {
    await round.waitForChange(seq, 500);
    seq = round.currentSeq;

    const phase = round.currentPhase;

    if (phase === 'lobby') {
      const seated = round.allSeats().length;
      if (seated !== lastSeated) {
        lastSeated = seated;
        const names = round.allSeats().map((s) => (s.kind === 'model' ? cyan(s.handle) : s.handle));
        process.stdout.write(
          `  ${dim('seated')} ${bold(String(seated))}/${round.config.maxPlayers}  ` +
            `${dim('pot')} ${round.potSoFar} sats  ${names.join(dim(', '))}\n`,
        );
      }
    }

    const open = round.openQuestion;
    if (phase === 'question' && open && open.index !== announcedQuestion) {
      announcedQuestion = open.index;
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
    while (renderedResults < results.length) {
      const r = results[renderedResults]!;
      renderedResults++;
      const handleOf = (id: string) => round.seat(id)?.handle ?? id.slice(0, 10);
      process.stdout.write(renderQuestionResult(r, handleOf, r.options));
    }

    if (phase !== lastPhase) lastPhase = phase;
  }
}
