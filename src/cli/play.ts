/**
 * `arena play` — a human at a terminal.
 *
 * Keystroke-to-answer: when a question opens, pressing A/B/C pays that option's
 * target immediately. On the mock rail that is one MCP call. On a live rail the
 * client prints the destination and the human pays from their Nuri wallet, which
 * is slower than an agent and honestly so — a human racing a model on payment
 * latency is the interesting part, not something to paper over.
 */

import { createInterface } from 'node:readline';
import { stdin, stdout } from 'node:process';
import { ArenaPlayerClient, ArenaToolError } from './mcp-player.js';
import { bold, cyan, dim, green, red, yellow } from './render.js';
import type { PlayerKind } from '../core/types.js';

export interface PlayOptions {
  url: string;
  handle?: string;
  kind: PlayerKind;
  modelId?: string;
  playerKey?: string;
  /** Answer at random. For exercising the race under load, not for winning. */
  auto: boolean;
}

export async function playCommand(opts: PlayOptions): Promise<void> {
  const client = new ArenaPlayerClient({ url: opts.url, timeoutMs: 90_000 });
  process.stdout.write(dim(`\n  connecting to ${opts.url}…\n`));
  await client.connect();

  const info = await client.info();
  const rail = (info.rail ?? {}) as { name?: string; payMethod?: string; resolutionMs?: number };
  process.stdout.write(
    `  ${green('connected')}  rail ${bold(String(rail.name))} ${dim(
      `(${rail.payMethod}, ${rail.resolutionMs}ms resolution)`,
    )}\n`,
  );

  if (opts.playerKey) {
    client.useKey(opts.playerKey, opts.handle ?? '');
    process.stdout.write(dim(`  using existing player_key\n`));
  } else {
    const handle = opts.handle ?? `guest-${Math.random().toString(36).slice(2, 7)}`;
    const key = await client.register({
      handle,
      kind: opts.kind,
      ...(opts.modelId ? { modelId: opts.modelId } : {}),
      harness: 'arena-cli',
    });
    process.stdout.write(
      `  registered as ${bold(handle)}\n  ${yellow('save your player_key:')} ${key}\n`,
    );
  }

  // Take a seat.
  try {
    const seat = await client.buyIn();
    if (seat.alreadySeated) {
      process.stdout.write(dim('  already seated\n'));
    } else if (rail.name === 'mock') {
      await client.pay(seat.targetId!);
      process.stdout.write(`  ${green('seated')} ${dim('(mock ante paid)')}\n`);
    } else {
      process.stdout.write(
        `\n  ${bold('Pay the ante to take your seat:')}\n` +
          `    ${cyan(String(seat.destination))}\n` +
          `    ${seat.amountSats} sats\n\n` +
          dim('  You are seated the moment it arrives.\n'),
      );
    }
  } catch (err) {
    process.stderr.write(red(`  buy-in failed: ${msg(err)}\n`));
  }

  const rl = createInterface({ input: stdin, output: stdout, terminal: stdin.isTTY });
  // Raw mode gives single-keypress answering, which is the difference between
  // racing and typing.
  const raw = stdin.isTTY && !opts.auto;
  if (raw) stdin.setRawMode(true);

  let pendingTargets: Array<{ targetId: string; optionIndex?: number; destination: string }> = [];
  let currentQuestionId: string | null = null;
  let answered = false;
  let quit = false;

  const answerByIndex = async (idx: number) => {
    if (answered || pendingTargets.length === 0) return;
    const t = pendingTargets.find((x) => x.optionIndex === idx);
    if (!t) return;
    answered = true;
    const label = String.fromCharCode(65 + idx);
    if (rail.name === 'mock') {
      const t0 = process.hrtime.bigint();
      try {
        await client.pay(t.targetId);
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        process.stdout.write(`\r  ${green('locked in')} ${bold(label)} ${dim(`(${ms.toFixed(0)}ms round trip)`)}\n`);
      } catch (err) {
        answered = false;
        process.stdout.write(`\r  ${red('failed')}: ${msg(err)}\n`);
      }
    } else {
      process.stdout.write(
        `\r  ${bold(label)} → pay now:\n    ${cyan(t.destination)}\n` +
          dim('    (arrival time is your rank)\n'),
      );
    }
  };

  if (raw) {
    stdin.on('data', (buf: Buffer) => {
      const ch = buf.toString('utf8');
      if (ch === '' || ch === 'q') {
        quit = true;
        if (raw) stdin.setRawMode(false);
        rl.close();
        return;
      }
      const idx = ch.toUpperCase().charCodeAt(0) - 65;
      if (idx >= 0 && idx < 8) void answerByIndex(idx);
    });
  }

  process.stdout.write(
    dim(raw ? '\n  Press A/B/C to answer. q to quit.\n' : '\n  Auto mode. ^C to quit.\n'),
  );

  let seq: number | undefined;
  while (!quit) {
    let update;
    try {
      update = await client.watch(seq, 25_000);
    } catch (err) {
      if (err instanceof ArenaToolError && /no round/.test(err.message)) {
        process.stdout.write(dim('  waiting for the host to start a round…\n'));
        await sleep(3000);
        continue;
      }
      process.stderr.write(red(`  watch failed: ${msg(err)}\n`));
      await sleep(2000);
      continue;
    }
    seq = update.seq;

    if (update.question && update.question.id !== currentQuestionId) {
      currentQuestionId = update.question.id;
      answered = false;
      pendingTargets = update.question.payTargets.map((t) => ({
        targetId: t.targetId,
        ...(t.optionIndex !== undefined ? { optionIndex: t.optionIndex } : {}),
        destination: t.destination,
      }));
      const q = update.question;
      process.stdout.write(
        `\n  ${bold(`Q${q.index}/${q.of}`)} ${q.prompt}\n` +
          (q.options ?? []).map((o, i) => `    ${bold(String.fromCharCode(65 + i))}) ${o}`).join('\n') +
          `\n  ${dim(`${(q.msRemaining / 1000).toFixed(0)}s`)}  `,
      );
      if (opts.auto && q.options) {
        // Random, so the field has noise in it — never mistake this for a player.
        const pick = Math.floor(Math.random() * q.options.length);
        setTimeout(() => void answerByIndex(pick), Math.random() * 800);
      }
      if (q.requiresCommit) {
        process.stdout.write(
          dim('\n  Free-form question. Terminal play does not support commit/reveal yet —\n') +
            dim('  use an agent over MCP (arena_commit → pay → arena_reveal) for these.\n'),
        );
      }
    }

    if (update.lastResult && update.lastResult.questionId === currentQuestionId) {
      const r = update.lastResult;
      const verdict =
        r.correct === true
          ? green(`✓ correct — rank ${r.yourRank}, ${r.yourLatencyMs?.toFixed(0)}ms`)
          : r.correct === false
            ? red('✗ wrong')
            : dim('— no answer');
      process.stdout.write(`\n  answer: ${bold(r.correctAnswer)}  ${verdict}\n`);
      if (r.distribution) {
        process.stdout.write(
          dim(`  field: ${r.distribution.map((d) => `${d.option} ${d.pct}%`).join('  ')}\n`),
        );
      }
      if (r.fastestHandle) {
        process.stdout.write(dim(`  fastest: ${r.fastestHandle} (${r.fastestLatencyMs?.toFixed(0)}ms)\n`));
      }
      process.stdout.write(
        r.youAreAlive
          ? dim(`  still in. ${r.survivorCount} left.\n`)
          : `  ${red('you are out.')} ${dim(`${r.survivorCount} left.`)}\n`,
      );
      currentQuestionId = null;
    }

    if (update.phase === 'final' || update.phase === 'aborted') {
      process.stdout.write(`\n  ${bold(update.message)}\n\n`);
      break;
    }
  }

  if (raw && stdin.isTTY) stdin.setRawMode(false);
  rl.close();
  await client.close();
  process.exit(0);
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
