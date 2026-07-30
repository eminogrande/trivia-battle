#!/usr/bin/env node
/**
 * `arena` — the CLI.
 *
 * Two audiences. The host runs `arena host` to put a show on. Everyone else either
 * plays through their own agent over MCP, or plays from a terminal with
 * `arena play`, which is itself an MCP client — so the terminal path exercises
 * exactly the same tools an agent uses, and a bug in the MCP surface cannot hide
 * behind a privileged local shortcut.
 */

import { Command, Option } from 'commander';
import { verifyArrivalMonotonic, verifyChain } from '../core/receipts.js';
import { verifyQuestionCommitment } from '../core/packs.js';
import { Store, defaultStoreDir } from '../core/store.js';
import { loadOrCreateHouseSeed, saveHouseWallet, NuriClient } from '../rails/index.js';
import { buildArena, runMcp } from '../mcp/main.js';
import { hostCommand } from './host.js';
import { playCommand } from './play.js';
import { benchCommand } from './bench.js';
import { bold, cyan, dim, green, red, renderLeaderboard, renderSubmissionTable, yellow } from './render.js';
import type { NuriWallet, PlayerKind, RailName } from '../core/types.js';

const program = new Command();

program
  .name('arena')
  .description(
    'Bitcoin trivia battle on Arkade + Lightning. Humans and AI models race to answer; the answer\n' +
      'IS the payment, and the first transaction to arrive wins.',
  )
  .version('0.1.0')
  .addOption(
    new Option('--store <dir>', 'arena data directory')
      .default(defaultStoreDir())
      .env('ARENA_HOME'),
  );

const railOption = new Option('--rail <name>', 'payment rail for the race')
  .choices(['arkade', 'lightning', 'mock'])
  .default('mock')
  .env('ARENA_RAIL');

// ---- host ------------------------------------------------------------------

program
  .command('host')
  .description('Run a show: game engine + MCP endpoint + live broadcast in this terminal')
  .addOption(railOption)
  .option('--format <f>', 'show | blitz | gauntlet', 'show')
  .option('--pack <id>', 'question pack id', 'trivia-classic')
  .option('--questions <n>', 'how many questions', (v) => parseInt(v, 10))
  .option('--ante <sats>', 'buy-in per player, in sats', (v) => parseInt(v, 10))
  .option('--submit-fee <sats>', 'cost per answer submission, in sats', (v) => parseInt(v, 10))
  .option('--payout <mode>', 'speed | equal | winner-takes-all', 'speed')
  .option('--savage', 'Savage Mode: hide the answer distribution')
  .option('--no-extra-lives', 'disable extra lives')
  .option('--lobby <sec>', 'lobby length in seconds', (v) => parseInt(v, 10))
  .option('--interlude <sec>', 'seconds between questions', (v) => parseInt(v, 10))
  .option('--min-players <n>', 'minimum seated players to start', (v) => parseInt(v, 10))
  .option('--max-players <n>', 'seat cap', (v) => parseInt(v, 10))
  .option('--rake <fraction>', 'house cut, 0..1', (v) => parseFloat(v))
  .option('--no-rollover', 'refund instead of rolling the pot over on a wipeout')
  .option('--http', 'serve MCP over HTTP so remote agents can join', false)
  .option('--port <n>', 'HTTP port', (v) => parseInt(v, 10), 8787)
  .option('--bind <host>', 'HTTP bind address', '127.0.0.1')
  .option('--loop', 'keep running shows until interrupted', false)
  .option('--gap <sec>', 'seconds between shows in loop mode', (v) => parseInt(v, 10), 30)
  .option('--packs <dir>', 'question pack directory')
  .option('--operator-token <t>', 'require this token for host-only MCP tools')
  .action(async (o) => {
    const globals = program.opts<{ store: string }>();
    await hostCommand({
      rail: o.rail as RailName,
      storeDir: globals.store,
      ...(o.packs ? { packDir: o.packs } : {}),
      ...(o.operatorToken ? { operatorToken: o.operatorToken } : {}),
      http: !!o.http,
      port: o.port,
      bindHost: o.bind,
      loop: !!o.loop,
      gapSec: o.gap,
      round: {
        format: o.format,
        packId: o.pack,
        ...(o.questions !== undefined ? { questionCount: o.questions } : {}),
        ...(o.ante !== undefined ? { anteSats: o.ante } : {}),
        ...(o.submitFee !== undefined ? { submitFeeSats: o.submitFee } : {}),
        payout: o.payout,
        ...(o.savage ? { savageMode: true } : {}),
        extraLivesEnabled: o.extraLives !== false,
        ...(o.lobby !== undefined ? { lobbySec: o.lobby } : {}),
        ...(o.interlude !== undefined ? { interludeSec: o.interlude } : {}),
        ...(o.minPlayers !== undefined ? { minPlayers: o.minPlayers } : {}),
        ...(o.maxPlayers !== undefined ? { maxPlayers: o.maxPlayers } : {}),
        ...(o.rake !== undefined ? { rake: o.rake } : {}),
        rollover: o.rollover !== false,
      },
    });
  });

// ---- serve (MCP only) ------------------------------------------------------

program
  .command('serve')
  .description('Run only the MCP endpoint (no broadcast). Use --stdio for local MCP clients.')
  .addOption(railOption)
  .option('--stdio', 'speak MCP over stdio instead of HTTP', false)
  .option('--port <n>', 'HTTP port', (v) => parseInt(v, 10), 8787)
  .option('--bind <host>', 'HTTP bind address', '127.0.0.1')
  .option('--packs <dir>', 'question pack directory')
  .option('--operator-token <t>', 'require this token for host-only tools')
  .action(async (o) => {
    const globals = program.opts<{ store: string }>();
    await runMcp({
      transport: o.stdio ? 'stdio' : 'http',
      port: o.port,
      host: o.bind,
      rail: o.rail as RailName,
      storeDir: globals.store,
      ...(o.packs ? { packDir: o.packs } : {}),
      ...(o.operatorToken ? { operatorToken: o.operatorToken } : {}),
    });
  });

// ---- play ------------------------------------------------------------------

program
  .command('play')
  .description('Play from this terminal (an MCP client under the hood)')
  .argument('[url]', 'arena MCP URL', 'http://127.0.0.1:8787/mcp')
  .option('--handle <name>', 'your handle (registers on first use)')
  .option('--kind <k>', 'human | model | agent', 'human')
  .option('--model-id <id>', 'model identifier, required for --kind model')
  .option('--key <player_key>', 'reuse an existing player_key instead of registering')
  .option('--auto', 'answer automatically at random — for load-testing the race, not for winning', false)
  .action(async (url, o) => {
    await playCommand({
      url,
      ...(o.handle ? { handle: o.handle } : {}),
      kind: o.kind as PlayerKind,
      ...(o.modelId ? { modelId: o.modelId } : {}),
      ...(o.key ? { playerKey: o.key } : {}),
      auto: !!o.auto,
    });
  });

// ---- bench -----------------------------------------------------------------

program
  .command('bench')
  .description('Run models against each other (and against humans already in the lobby)')
  .argument('[url]', 'arena MCP URL', 'http://127.0.0.1:8787/mcp')
  .requiredOption(
    '--models <list>',
    'comma-separated model ids, e.g. claude-opus-5,claude-sonnet-5',
  )
  .option('--handle-prefix <p>', 'handle prefix for the bench players', 'bench')
  .option('--provider <p>', 'anthropic | openai-compatible | echo', 'anthropic')
  .option('--base-url <url>', 'API base URL for openai-compatible providers')
  .option('--rounds <n>', 'how many rounds to play', (v) => parseInt(v, 10), 1)
  .option('--max-tokens <n>', 'per-answer token budget', (v) => parseInt(v, 10), 512)
  .option('--thinking', 'let the models think before answering (slower, usually better)', false)
  .action(async (url, o) => {
    await benchCommand({
      url,
      models: String(o.models)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      handlePrefix: o.handlePrefix,
      provider: o.provider,
      ...(o.baseUrl ? { baseUrl: o.baseUrl } : {}),
      rounds: o.rounds,
      maxTokens: o.maxTokens,
      thinking: !!o.thinking,
    });
  });

// ---- inspection ------------------------------------------------------------

program
  .command('leaderboard')
  .description('Elo, accuracy, latency and net sats for every player')
  .option('--kind <k>', 'filter: human | model | agent')
  .option('--min-rounds <n>', 'minimum rounds played', (v) => parseInt(v, 10), 1)
  .action((o) => {
    const globals = program.opts<{ store: string }>();
    const arena = buildArena({ rail: 'mock', storeDir: globals.store });
    process.stdout.write(
      renderLeaderboard(
        arena.leaderboard({
          ...(o.kind ? { kind: o.kind as PlayerKind } : {}),
          minRounds: o.minRounds,
        }),
      ),
    );
  });

program
  .command('rounds')
  .description('List finished rounds')
  .action(() => {
    const globals = program.opts<{ store: string }>();
    const store = new Store({ dir: globals.store });
    const ids = store.listRounds();
    if (ids.length === 0) {
      process.stdout.write(dim('\n  No finished rounds.\n\n'));
      return;
    }
    process.stdout.write('\n');
    for (const id of ids) {
      const s = store.readSummary(id);
      if (!s) continue;
      const winners = s.payouts.filter((p) => p.amountSats > 0);
      process.stdout.write(
        `  ${bold(id)}  ${dim(s.endedAt)}  ${s.config.format}/${s.config.packId}  ` +
          `pot ${s.potSats} sats  ${
            winners.length > 0
              ? green(winners.map((w) => `${w.handle} ${w.amountSats}`).join(', '))
              : yellow('wipeout')
          }\n`,
      );
    }
    process.stdout.write('\n');
  });

program
  .command('round')
  .description('Show one round in detail')
  .argument('<roundId>')
  .action((roundId: string) => {
    const globals = program.opts<{ store: string }>();
    const store = new Store({ dir: globals.store });
    const s = store.readSummary(roundId);
    if (!s) {
      process.stderr.write(red(`no such round: ${roundId}\n`));
      process.exitCode = 1;
      return;
    }
    const handleOf = (id: string) => s.seats.find((x) => x.playerId === id)?.handle ?? id.slice(0, 10);
    process.stdout.write(`\n  ${bold(s.roundId)}  ${dim(`${s.startedAt} → ${s.endedAt}`)}\n`);
    process.stdout.write(
      `  ${s.config.format} · ${s.config.packId} · rail ${s.config.rail} · pot ${s.potSats} sats\n\n`,
    );
    for (const r of s.results) {
      process.stdout.write(`  ${bold(`Q${r.index + 1}`)} ${r.prompt}\n`);
      process.stdout.write(`    ${green('answer')}: ${r.correctAnswer}\n`);
      if (r.submissions.length > 0) process.stdout.write(`${renderSubmissionTable(r.submissions, handleOf)}\n`);
      if (r.eliminated.length > 0) {
        process.stdout.write(`    ${red('out')}: ${r.eliminated.map(handleOf).join(', ')}\n`);
      }
      process.stdout.write('\n');
    }
    for (const p of s.payouts) {
      process.stdout.write(
        `  ${p.handle.padEnd(18)} ${green(String(p.amountSats).padStart(8))} sats  ${dim(p.reason)}\n`,
      );
    }
    process.stdout.write(`\n  ${dim(`transcript ${s.transcriptHash}`)}\n\n`);
  });

program
  .command('verify')
  .description('Independently verify a round transcript: hash chain, arrival ordering, commitments')
  .argument('<roundId>')
  .option('--pack <id>', 'also re-derive each question commitment from this pack')
  .action((roundId: string, o: { pack?: string }) => {
    const globals = program.opts<{ store: string }>();
    const arena = buildArena({ rail: 'mock', storeDir: globals.store });
    const receipts = arena.store.readReceipts(roundId);
    if (receipts.length === 0) {
      process.stderr.write(red(`no receipts for ${roundId}\n`));
      process.exitCode = 1;
      return;
    }
    const chain = verifyChain(receipts, arena.logKey);
    const monotonic = verifyArrivalMonotonic(receipts);
    const summary = arena.summary(roundId);
    const head = receipts.at(-1)?.hash ?? null;

    process.stdout.write(`\n  ${bold(roundId)}  ${receipts.length} receipts\n\n`);
    line('hash chain intact', chain.ok, chain.ok ? '' : `broken at #${chain.brokenAt}: ${chain.reason}`);
    line(
      'arrival times never move backwards',
      monotonic.ok,
      monotonic.ok ? '' : `broken at #${monotonic.brokenAt}: ${monotonic.reason}`,
    );
    if (summary) {
      line('summary hash matches log head', summary.transcriptHash === head, '');
    }

    // Commitment re-derivation needs the question spec, which only lives in the
    // pack. Without it we can confirm a commitment was published and a salt
    // revealed, but not that they match — so be explicit about which check ran.
    if (o.pack) {
      const pack = arena.getPack(o.pack);
      let checked = 0;
      let bad = 0;
      for (const r of summary?.results ?? []) {
        const spec = pack.questions.find((q) => q.id === r.questionId);
        if (!spec) continue;
        checked++;
        if (!verifyQuestionCommitment(spec, r.salt, r.commitment)) bad++;
      }
      line(
        `question commitments re-derived (${checked} of ${summary?.results.length ?? 0})`,
        bad === 0 && checked > 0,
        bad > 0 ? `${bad} did not match` : checked === 0 ? 'no questions matched this pack' : '',
      );
    } else {
      process.stdout.write(
        `  ${dim('·')} ${dim('pass --pack <id> to also re-derive question commitments from the pack')}\n`,
      );
    }
    process.stdout.write('\n');
  });

program
  .command('packs')
  .description('List question packs')
  .option('--packs <dir>', 'pack directory')
  .action((o: { packs?: string }) => {
    const globals = program.opts<{ store: string }>();
    const arena = buildArena({
      rail: 'mock',
      storeDir: globals.store,
      ...(o.packs ? { packDir: o.packs } : {}),
    });
    process.stdout.write('\n');
    for (const p of arena.listPacks()) {
      process.stdout.write(
        `  ${bold(p.id.padEnd(18))} ${p.category.padEnd(8)} ${String(p.questions).padStart(3)} questions  ${dim(p.name)}\n`,
      );
    }
    process.stdout.write('\n');
  });

program
  .command('refunds')
  .description('Unscored payments owed back from the current round')
  .action(() => {
    process.stdout.write(
      dim(
        '\n  Refunds are tracked per running round in the host process.\n' +
          '  Ask the host via the MCP tool `arena_host_refunds`, or read the round transcript:\n' +
          '  payments with no matching question.close submission entry were not scored.\n\n',
      ),
    );
  });

// ---- house -----------------------------------------------------------------

const house = program.command('house').description('House wallet and key material');

house
  .command('seed')
  .description('Show the Arkade house seed path, or export it for backup')
  .option('--export', 'print the seed to stdout — it controls the pot, so redirect carefully', false)
  .action((o: { export: boolean }) => {
    const globals = program.opts<{ store: string }>();
    const seed = loadOrCreateHouseSeed(globals.store);
    if (o.export) {
      process.stdout.write(`${seed}\n`);
      return;
    }
    process.stdout.write(
      `\n  Arkade house seed lives at ${bold(`${globals.store}/house-seed`)} (mode 0600).\n` +
        `  ${yellow('Back it up.')} Every payment target derives from it; losing it loses the pot.\n` +
        `  ${dim('arena house seed --export > backup.txt')}\n\n`,
    );
  });

house
  .command('link')
  .description('Link the house Nuri wallet, needed by the lightning rail')
  .action(async () => {
    const globals = program.opts<{ store: string }>();
    const nuri = new NuriClient();
    process.stdout.write(dim('\n  starting a connect.nuri.com session…\n'));
    const start = await nuri.walletCreateStart({});
    if (!start.approval_url || !start.session_id) {
      process.stderr.write(red(`  connect.nuri.com did not return an approval URL\n`));
      process.exitCode = 1;
      return;
    }
    process.stdout.write(
      `\n  Open this and approve with your passkey:\n\n    ${cyan(start.approval_url)}\n\n`,
    );
    process.stdout.write(dim('  waiting'));
    const deadline = Date.now() + 15 * 60_000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 3000));
      process.stdout.write(dim('.'));
      const res = await nuri.walletCreateResult(start.session_id);
      const status = String(res.status ?? '').toLowerCase();
      if (status === 'approved' && res.cred_id_b64u && res.client_public_key_33_hex) {
        const wallet: NuriWallet = {
          credIdB64u: res.cred_id_b64u,
          clientPublicKey33Hex: res.client_public_key_33_hex,
          ...(res.user_eoa || res.eoa ? { eoa: String(res.user_eoa ?? res.eoa) } : {}),
          ...(res.lightning_address ? { lightningAddress: String(res.lightning_address) } : {}),
          linkedAt: new Date().toISOString(),
        };
        saveHouseWallet(globals.store, wallet);
        process.stdout.write(
          `\n\n  ${green('linked')}. Saved to ${globals.store}/house-wallet.json\n` +
            `  ${dim(`eoa ${wallet.eoa ?? '(none returned)'}`)}\n\n`,
        );
        await nuri.close();
        return;
      }
      if (status === 'expired') break;
    }
    process.stderr.write(red('\n\n  approval did not complete in time\n\n'));
    await nuri.close();
    process.exitCode = 1;
  });

function line(label: string, ok: boolean, detail: string): void {
  process.stdout.write(`  ${ok ? green('✓') : red('✗')} ${label}${detail ? dim(`  ${detail}`) : ''}\n`);
}

program.parseAsync(process.argv).catch((err) => {
  process.stderr.write(red(`\n${err instanceof Error ? err.message : String(err)}\n\n`));
  process.exit(1);
});
