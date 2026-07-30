/**
 * End-to-end over real MCP.
 *
 * Everything here goes through the streamable HTTP transport with real MCP clients,
 * because the MCP surface *is* the product — a passing engine test proves nothing
 * about whether an agent can actually play. This is the test that would have caught
 * a tool that returns a question without the payment targets attached, which would
 * make a ten-second question unwinnable over the network.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { systemClock } from '../src/core/clock.ts';
import { Store } from '../src/core/store.ts';
import { MockRail } from '../src/rails/mock.ts';
import { Arena } from '../src/server/arena.ts';
import { buildMcpServer } from '../src/mcp/server.ts';
import { ArenaPlayerClient, ArenaToolError } from '../src/cli/mcp-player.ts';

interface Harness {
  arena: Arena;
  url: string;
  close: () => Promise<void>;
}

async function startArena(opts: { operatorToken?: string } = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'arena-mcp-'));
  const store = new Store({ dir });
  const rail = new MockRail({ clock: systemClock });
  const arena = new Arena({
    store,
    rail,
    clock: systemClock,
    packDir: 'packs',
    logKey: 'mcp-test-log-key',
    ...(opts.operatorToken ? { operatorToken: opts.operatorToken } : {}),
  });

  const transports: StreamableHTTPServerTransport[] = [];
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const http: Server = createServer(async (req, res) => {
    if (!req.url?.startsWith('/mcp')) {
      res.writeHead(404).end();
      return;
    }
    const sid = req.headers['mcp-session-id'] as string | undefined;
    let transport = sid ? sessions.get(sid) : undefined;
    if (!transport) {
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          sessions.set(id, transport!);
        },
        onsessionclosed: (id) => {
          sessions.delete(id);
        },
      });
      transports.push(transport);
      await buildMcpServer({ arena }).connect(transport);
    }
    await transport.handleRequest(req, res);
  });
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  const port = (http.address() as { port: number }).port;

  return {
    arena,
    url: `http://127.0.0.1:${port}/mcp`,
    close: async () => {
      for (const t of transports) await t.close().catch(() => {});
      await new Promise<void>((r) => http.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function connectPlayer(url: string, handle: string, kind: 'human' | 'model' = 'human') {
  const c = new ArenaPlayerClient({ url, timeoutMs: 60_000 });
  await c.connect();
  await c.register({
    handle,
    kind,
    ...(kind === 'model' ? { modelId: `test-${handle}` } : {}),
  });
  return c;
}

test('arena_info works before anything exists and advertises the rail honestly', async () => {
  const h = await startArena();
  try {
    const c = new ArenaPlayerClient({ url: h.url });
    await c.connect();
    const info = (await c.info()) as {
      rail?: { name?: string; resolutionMs?: number; live?: boolean };
      round?: unknown;
      packs?: unknown[];
      howItWorks?: string[];
    };
    assert.equal(info.rail?.name, 'mock');
    assert.equal(info.rail?.live, false);
    assert.equal(info.round, null, 'no round yet');
    assert.ok((info.packs?.length ?? 0) >= 3);
    assert.ok(info.howItWorks!.some((s) => /payment/i.test(s)));
    await c.close();
  } finally {
    await h.close();
  }
});

test('an unregistered or forged player_key is refused everywhere', async () => {
  const h = await startArena();
  try {
    h.arena.startRound({ lobbySec: 5, minPlayers: 1, questionCount: 1, packId: 'trivia-classic' });
    const c = new ArenaPlayerClient({ url: h.url });
    await c.connect();
    c.useKey('plr_fake.deadbeefdeadbeefdeadbeefdeadbeef');
    await assert.rejects(() => c.buyIn(), ArenaToolError);
    await assert.rejects(() => c.watch(), ArenaToolError);
    await c.close();
  } finally {
    await h.close();
  }
});

test('duplicate handles are refused, and a model must declare its model_id', async () => {
  const h = await startArena();
  try {
    const a = await connectPlayer(h.url, 'taken');
    const b = new ArenaPlayerClient({ url: h.url });
    await b.connect();
    await assert.rejects(() => b.register({ handle: 'taken', kind: 'human' }), ArenaToolError);
    // kind=model with no modelId is the one registration mistake that would quietly
    // ruin the benchmark, so it must be a hard error.
    await assert.rejects(() => b.register({ handle: 'nameless', kind: 'model' }), ArenaToolError);
    await a.close();
    await b.close();
  } finally {
    await h.close();
  }
});

test('a full show is playable end to end over MCP, and the payment decides the winner', async () => {
  const h = await startArena();
  try {
    const fast = await connectPlayer(h.url, 'fastagent', 'model');
    const slow = await connectPlayer(h.url, 'slowagent', 'model');

    h.arena.startRound({
      format: 'gauntlet',
      packId: 'trivia-classic',
      questionCount: 2,
      anteSats: 100,
      submitFeeSats: 1,
      lobbySec: 1,
      interludeSec: 0.2,
      minPlayers: 2,
      payout: 'speed',
    });

    // Both buy in and pay the ante.
    for (const c of [fast, slow]) {
      const seat = await c.buyIn();
      assert.ok(seat.targetId, 'buy_in must return a payable target');
      await c.pay(seat.targetId!);
    }

    // Both answer every question correctly; `fast` pays immediately, `slow` waits.
    const play = async (c: ArenaPlayerClient, delayMs: number) => {
      let seq: number | undefined;
      let answered = new Set<string>();
      for (;;) {
        const u = await c.watch(seq, 5_000);
        seq = u.seq;
        const q = u.question;
        if (q && !answered.has(q.id) && q.payTargets.length > 0) {
          answered.add(q.id);
          // The correct option must be discoverable from the payload alone — an
          // agent has nothing else to go on.
          assert.ok(q.options && q.options.length > 0, 'a choice question must ship its options');
          assert.equal(
            q.payTargets.length,
            q.options!.length,
            'there must be exactly one payment target per option',
          );
          const idx = correctIndexFor(h.arena, q.id);
          const t = q.payTargets.find((x) => x.optionIndex === idx)!;
          if (delayMs) await sleep(delayMs);
          await c.pay(t.targetId).catch(() => {});
        }
        if (u.phase === 'final' || u.phase === 'aborted') return;
      }
    };

    await Promise.all([play(fast, 0), play(slow, 400)]);
    const summary = await h.arena.awaitRound();

    assert.equal(summary.results.length, 2);
    for (const r of summary.results) {
      assert.equal(r.submissions.length, 2, 'both players submitted');
      assert.ok(r.submissions.every((s) => s.correct), 'both answered correctly');
      const fastSub = r.submissions.find((s) => handleOf(summary, s.playerId) === 'fastagent')!;
      const slowSub = r.submissions.find((s) => handleOf(summary, s.playerId) === 'slowagent')!;
      assert.equal(fastSub.arrivalRank, 1, 'the earlier payment takes rank 1');
      assert.equal(slowSub.arrivalRank, 2);
    }

    const fastPay = summary.payouts.find((p) => p.handle === 'fastagent')!;
    const slowPay = summary.payouts.find((p) => p.handle === 'slowagent')!;
    assert.ok(fastPay.amountSats > slowPay.amountSats, 'speed payout favours the faster payer');
    assert.equal(fastPay.amountSats + slowPay.amountSats, summary.potSats);

    await fast.close();
    await slow.close();
  } finally {
    await h.close();
  }
});

test('arena_watch blocks rather than busy-returning, and wakes when the question opens', async () => {
  const h = await startArena();
  try {
    const c = await connectPlayer(h.url, 'waiter');
    h.arena.startRound({
      format: 'gauntlet',
      questionCount: 1,
      packId: 'trivia-classic',
      anteSats: 1,
      submitFeeSats: 0,
      lobbySec: 1.2,
      minPlayers: 1,
    });
    const seat = await c.buyIn();
    await c.pay(seat.targetId!);

    const first = await c.watch(undefined, 5_000);
    assert.equal(first.phase, 'lobby');

    // A watch issued during the lobby must return promptly once the question opens,
    // and must carry the question with it — not merely say "something changed".
    const t0 = Date.now();
    let update = first;
    while (!update.question && Date.now() - t0 < 6_000) {
      update = await c.watch(update.seq, 5_000);
    }
    assert.ok(update.question, 'never saw a question open');
    assert.ok(update.question!.msRemaining > 0, 'the question should still be open on arrival');
    assert.ok(
      update.question!.payTargets.length > 0,
      'the targets must arrive with the question, or the race is already lost',
    );
    await c.close();
  } finally {
    await h.close();
  }
});

test('a free-form question is answerable via commit → pay → reveal', async () => {
  const h = await startArena();
  try {
    const c = await connectPlayer(h.url, 'mathbot', 'model');
    h.arena.startRound({
      format: 'gauntlet',
      packId: 'math-blitz',
      questionCount: 1,
      anteSats: 10,
      submitFeeSats: 1,
      lobbySec: 0.8,
      minPlayers: 1,
    });
    const seat = await c.buyIn();
    await c.pay(seat.targetId!);

    let seq: number | undefined;
    let done = false;
    for (;;) {
      const u = await c.watch(seq, 5_000);
      seq = u.seq;
      if (u.question && !done) {
        done = true;
        assert.equal(u.question.requiresCommit, true, 'a numeric question needs a commitment');
        assert.equal(u.question.payTargets.length, 0, 'nothing to pay until you commit');
        const answer = String(correctNumericFor(h.arena, u.question.id));
        const nonce = 'test-nonce';
        const target = await c.commit(answer, nonce);
        await c.pay(target.targetId);
        await c.reveal(answer, nonce);
      }
      if (u.phase === 'final' || u.phase === 'aborted') break;
    }

    const summary = await h.arena.awaitRound();
    const sub = summary.results[0]!.submissions[0]!;
    assert.equal(sub.correct, true);
    assert.equal(sub.binding.kind, 'commitment');
    await c.close();
  } finally {
    await h.close();
  }
});

test('arena_pay is refused on a live rail so nobody can fake an arrival', async () => {
  // The mock rail is the only one where a tool call can stand in for money. Proving
  // the guard exists matters: without it, arena_pay would be a free win on mainnet.
  const dir = mkdtempSync(join(tmpdir(), 'arena-live-'));
  try {
    const { ArkadeRail } = await import('../src/rails/arkade.ts');
    const rail = new ArkadeRail({
      serverUrl: 'http://127.0.0.1:1', // never contacted by this test
      houseSeedHex: 'ab'.repeat(32),
      clock: systemClock,
    });
    const arena = new Arena({
      store: new Store({ dir }),
      rail,
      clock: systemClock,
      packDir: 'packs',
      logKey: 'k',
    });
    const server = buildMcpServer({ arena });
    // Call the tool directly rather than over HTTP: we only care about the guard.
    const player = arena.register({ handle: 'sneaky', kind: 'human' });
    const { issuePlayerKey } = await import('../src/mcp/auth.ts');
    const key = issuePlayerKey(player.id, arena.logKey);

    const res = await (
      server.server as unknown as {
        _requestHandlers: Map<string, (req: unknown, extra: unknown) => Promise<unknown>>;
      }
    )._requestHandlers.get('tools/call')!(
      { method: 'tools/call', params: { name: 'arena_pay', arguments: { player_key: key, target_id: 'tgt_x' } } },
      { signal: new AbortController().signal, requestId: 1, sendNotification: async () => {}, sendRequest: async () => ({}) },
    );
    const text = JSON.stringify(res);
    assert.match(text, /arkade rail/, `expected a live-rail refusal, got ${text}`);
    assert.match(text, /"isError":true/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('host tools require the operator token when one is configured', async () => {
  const h = await startArena({ operatorToken: 'sekret' });
  try {
    const c = await connectPlayer(h.url, 'randomer');
    await assert.rejects(
      () => c.call('arena_host_start', { format: 'blitz', pack_id: 'trivia-classic' }),
      ArenaToolError,
    );
    const okRes = await c.call<{ roundId: string }>('arena_host_start', {
      operator_token: 'sekret',
      format: 'blitz',
      pack_id: 'trivia-classic',
      lobby_sec: 1,
      min_players: 1,
    });
    assert.match(okRes.roundId, /^rnd_/);
    await c.close();
  } finally {
    await h.close();
  }
});

test('a finished round verifies, and the leaderboard separates models from humans', async () => {
  const h = await startArena();
  try {
    const model = await connectPlayer(h.url, 'modelplayer', 'model');
    const human = await connectPlayer(h.url, 'humanplayer', 'human');

    h.arena.startRound({
      format: 'gauntlet',
      packId: 'trivia-classic',
      questionCount: 1,
      anteSats: 50,
      submitFeeSats: 0,
      lobbySec: 0.8,
      interludeSec: 0.1,
      minPlayers: 2,
    });

    for (const c of [model, human]) {
      const seat = await c.buyIn();
      await c.pay(seat.targetId!);
    }

    const answer = async (c: ArenaPlayerClient, correct: boolean) => {
      let seq: number | undefined;
      let did = false;
      for (;;) {
        const u = await c.watch(seq, 5_000);
        seq = u.seq;
        if (u.question && !did && u.question.payTargets.length > 0) {
          did = true;
          const right = correctIndexFor(h.arena, u.question.id);
          const pick = correct ? right : (right + 1) % u.question.options!.length;
          const t = u.question.payTargets.find((x) => x.optionIndex === pick)!;
          await c.pay(t.targetId).catch(() => {});
        }
        if (u.phase === 'final' || u.phase === 'aborted') return;
      }
    };
    await Promise.all([answer(model, true), answer(human, false)]);
    const summary = await h.arena.awaitRound();

    // Verify through the MCP tool, the way a suspicious player would.
    const verdict = await model.call<{ verdict: string; hashChain: { ok: boolean } }>('arena_verify', {
      round_id: summary.roundId,
    });
    assert.equal(verdict.hashChain.ok, true);
    assert.match(verdict.verdict, /intact/);

    const models = await model.call<{ rows: Array<{ handle: string; modelId: string | null }> }>(
      'arena_leaderboard',
      { kind: 'model', min_rounds: 0 },
    );
    assert.ok(models.rows.some((r) => r.handle === 'modelplayer'));
    assert.ok(!models.rows.some((r) => r.handle === 'humanplayer'), 'kind filter must exclude humans');
    assert.equal(models.rows.find((r) => r.handle === 'modelplayer')!.modelId, 'test-modelplayer');

    // The model got it right and the human did not, so Elo must have separated them.
    assert.ok(summary.eloDeltas[findId(summary, 'modelplayer')]! > 0);
    assert.ok(summary.eloDeltas[findId(summary, 'humanplayer')]! < 0);

    await model.close();
    await human.close();
  } finally {
    await h.close();
  }
});

test('two rounds cannot run at once', async () => {
  const h = await startArena();
  try {
    h.arena.startRound({ lobbySec: 3, minPlayers: 1, questionCount: 1, packId: 'trivia-classic' });
    assert.throws(
      () => h.arena.startRound({ lobbySec: 3, minPlayers: 1, questionCount: 1, packId: 'trivia-classic' }),
      /already/,
    );
  } finally {
    await h.close();
  }
});

test('an unknown pack id fails with the available ids listed', async () => {
  const h = await startArena();
  try {
    assert.throws(() => h.arena.startRound({ packId: 'does-not-exist' }), /trivia-classic/);
  } finally {
    await h.close();
  }
});

// ---- helpers ---------------------------------------------------------------

function correctIndexFor(arena: Arena, questionId: string): number {
  for (const pack of ['trivia-classic', 'math-blitz', 'code-sprint']) {
    const q = arena.getPack(pack).questions.find((x) => x.id === questionId);
    if (q && q.grader.kind === 'choice') return q.grader.correctIndex;
  }
  throw new Error(`no choice question ${questionId}`);
}

function correctNumericFor(arena: Arena, questionId: string): number {
  const q = arena.getPack('math-blitz').questions.find((x) => x.id === questionId);
  if (!q || q.grader.kind !== 'numeric') throw new Error(`no numeric question ${questionId}`);
  return q.grader.value;
}

function handleOf(summary: { seats: Array<{ playerId: string; handle: string }> }, id: string): string {
  return summary.seats.find((s) => s.playerId === id)?.handle ?? id;
}

function findId(summary: { seats: Array<{ playerId: string; handle: string }> }, handle: string): string {
  return summary.seats.find((s) => s.handle === handle)!.playerId;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
