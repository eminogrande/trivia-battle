/**
 * `arena bench` — run models against each other, and against whoever else is in
 * the lobby.
 *
 * This is the reason the game exists. Every other benchmark asks a model a question
 * in private and grades the transcript later. Here a model is answering under a
 * clock, against opponents, for money it loses if it is wrong — and a human can sit
 * down at the same table. The output is one leaderboard with models and people on it.
 *
 * The harness spawns one MCP client per model. Each runs the same loop an
 * independent agent would run, and they compete concurrently rather than in
 * sequence, because "which was faster" is only meaningful if they raced the same
 * question at the same moment.
 */

import { ArenaPlayerClient, ArenaToolError } from './mcp-player.js';
import { buildProvider, type Provider } from '../bench/providers.js';
import { bold, cyan, dim, green, red, yellow } from './render.js';

export interface BenchOptions {
  url: string;
  models: string[];
  handlePrefix: string;
  provider: string;
  baseUrl?: string;
  rounds: number;
  maxTokens: number;
  thinking: boolean;
}

interface Contestant {
  modelId: string;
  handle: string;
  client: ArenaPlayerClient;
  provider: Provider;
  /** Per-question thinking latency, so we can separate reasoning from payment. */
  thinkMs: number[];
  errors: number;
}

export async function benchCommand(opts: BenchOptions): Promise<void> {
  if (opts.models.length === 0) throw new Error('--models needs at least one model id');

  const provider = buildProvider({
    provider: opts.provider,
    ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
    maxTokens: opts.maxTokens,
    thinking: opts.thinking,
  });

  process.stdout.write(
    `\n  ${bold('bench')}  ${opts.models.length} model(s) via ${cyan(provider.name)}` +
      `${opts.thinking ? dim(' (thinking enabled)') : ''}\n  ${dim(opts.url)}\n\n`,
  );

  const stamp = Date.now().toString(36).slice(-4);
  const contestants: Contestant[] = [];

  for (const modelId of opts.models) {
    const client = new ArenaPlayerClient({ url: opts.url, timeoutMs: 120_000 });
    await client.connect();
    // Handles must be unique across the store's whole history, so a short run stamp
    // keeps repeat benchmarks from colliding on the same name.
    const handle = `${opts.handlePrefix}-${shortName(modelId)}-${stamp}`;
    await client.register({ handle, kind: 'model', modelId, harness: `arena-bench/${provider.name}` });
    contestants.push({ modelId, handle, client, provider, thinkMs: [], errors: 0 });
    process.stdout.write(`  ${green('▸')} ${handle.padEnd(30)} ${dim(modelId)}\n`);
  }

  const info = await contestants[0]!.client.info();
  const rail = (info.rail ?? {}) as { name?: string; payMethod?: string };
  if (rail.name !== 'mock') {
    process.stdout.write(
      `\n  ${yellow('live rail:')} bench players must fund their own Nuri wallets and this harness\n` +
        `  ${dim('cannot sign for them. Run the host with --rail mock for automated sweeps.')}\n`,
    );
  }

  for (let r = 0; r < opts.rounds; r++) {
    process.stdout.write(`\n  ${bold(`round ${r + 1}/${opts.rounds}`)}\n`);
    await Promise.all(contestants.map((c) => playRound(c, rail.name === 'mock')));
    await printStandings(contestants);
  }

  await Promise.all(contestants.map((c) => c.client.close()));
  process.stdout.write('\n');
}

/**
 * One contestant's full round: buy in, then loop on `arena_watch`, answering every
 * question that opens.
 */
async function playRound(c: Contestant, mockRail: boolean): Promise<void> {
  try {
    const seat = await c.client.buyIn();
    if (!seat.alreadySeated && mockRail && seat.targetId) await c.client.pay(seat.targetId);
  } catch (err) {
    process.stdout.write(`  ${red('✗')} ${c.handle} buy-in: ${msg(err)}\n`);
    return;
  }

  let seq: number | undefined;
  let answeredQuestion: string | null = null;

  for (;;) {
    let update;
    try {
      update = await c.client.watch(seq, 25_000);
    } catch (err) {
      if (err instanceof ArenaToolError && /no round/.test(err.message)) return;
      c.errors++;
      if (c.errors > 8) {
        process.stdout.write(`  ${red('✗')} ${c.handle} giving up: ${msg(err)}\n`);
        return;
      }
      await sleep(500);
      continue;
    }
    seq = update.seq;

    const q = update.question;
    if (q && q.id !== answeredQuestion && q.msRemaining > 0) {
      answeredQuestion = q.id;
      // Fire and forget: the watch loop must keep running while the model thinks,
      // or a slow model would also stop observing the round.
      void answerQuestion(c, q, mockRail);
    }

    if (update.phase === 'final' || update.phase === 'aborted') return;
  }
}

async function answerQuestion(
  c: Contestant,
  q: NonNullable<Awaited<ReturnType<ArenaPlayerClient['watch']>>['question']>,
  mockRail: boolean,
): Promise<void> {
  const freeForm = q.requiresCommit || !q.options;
  try {
    const res = await c.provider.answer(c.modelId, {
      prompt: q.prompt,
      options: q.options,
      msRemaining: q.msRemaining,
      category: q.category,
      freeForm,
    });
    c.thinkMs.push(res.latencyMs);

    if (freeForm) {
      const nonce = Math.random().toString(36).slice(2);
      const target = await c.client.commit(res.answer, nonce);
      if (mockRail) await c.client.pay(target.targetId);
      await c.client.reveal(res.answer, nonce);
      return;
    }

    const idx = letterToIndex(res.answer, q.options!.length);
    if (idx === null) {
      // An unparseable answer is a real failure mode and should show up as one
      // rather than being silently retried into a different measurement.
      process.stdout.write(
        `  ${yellow('?')} ${c.handle} gave an unparseable answer: ${JSON.stringify(res.answer.slice(0, 40))}\n`,
      );
      return;
    }
    const target = q.payTargets.find((t) => t.optionIndex === idx);
    if (!target) return;
    if (mockRail) await c.client.pay(target.targetId);
  } catch (err) {
    c.errors++;
    process.stdout.write(`  ${red('✗')} ${c.handle} q${q.index}: ${msg(err)}\n`);
  }
}

async function printStandings(contestants: Contestant[]): Promise<void> {
  const board = (await contestants[0]!.client.leaderboard('model')) as {
    rows?: Array<{
      handle: string;
      modelId: string | null;
      elo: number;
      accuracy: number;
      meanLatencyMs: number | null;
      netSats: number;
    }>;
  };
  const rows = board.rows ?? [];
  if (rows.length === 0) return;

  process.stdout.write(
    `\n  ${bold('handle'.padEnd(30))}${bold('elo'.padStart(6))}${bold('acc%'.padStart(7))}` +
      `${bold('race(ms)'.padStart(10))}${bold('think(ms)'.padStart(11))}${bold('net sats'.padStart(10))}\n`,
  );
  for (const row of rows) {
    const c = contestants.find((x) => x.handle === row.handle);
    const think =
      c && c.thinkMs.length > 0
        ? Math.round(c.thinkMs.reduce((a, b) => a + b, 0) / c.thinkMs.length)
        : null;
    process.stdout.write(
      `  ${row.handle.padEnd(30)}${String(row.elo).padStart(6)}${row.accuracy.toFixed(1).padStart(7)}` +
        `${(row.meanLatencyMs === null ? '—' : String(row.meanLatencyMs)).padStart(10)}` +
        `${(think === null ? '—' : String(think)).padStart(11)}` +
        `${(row.netSats >= 0 ? green : red)(String(row.netSats).padStart(10))}\n`,
    );
  }
  process.stdout.write(
    dim(
      '\n  race(ms) = question open → payment arrival (what decides the money)\n' +
        '  think(ms) = time inside the model call (what the model is responsible for)\n',
    ),
  );
}

function letterToIndex(answer: string, n: number): number | null {
  const m = /[A-Za-z]/.exec(answer.trim());
  if (!m) {
    const num = Number.parseInt(answer.trim(), 10);
    return Number.isInteger(num) && num >= 1 && num <= n ? num - 1 : null;
  }
  const idx = m[0].toUpperCase().charCodeAt(0) - 65;
  return idx >= 0 && idx < n ? idx : null;
}

function shortName(modelId: string): string {
  return modelId.replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 18);
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
