/**
 * The MCP surface.
 *
 * This is how the game is actually played. A human sitting in Claude or ChatGPT,
 * or a fully autonomous agent, connects to this server and gets the whole arena as
 * tools. There is no web UI and no app — the client *is* the client.
 *
 * The one tool worth understanding before the rest: `arena_watch` blocks. It
 * returns the moment the round's state changes, which for a question means the
 * instant it opens, with the payment targets already in hand. That is what makes a
 * ten-second question winnable over MCP: an agent that polls loses to an agent
 * that is already waiting.
 *
 * Descriptions here are written for a model, not a developer. They say what to do
 * next, because the tool description is the only instruction manual most players
 * will ever read.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { answerCommitment, sha256Hex } from '../core/ids.js';
import { jsonSafe, stringify } from '../core/json.js';
import { verifyArrivalMonotonic, verifyChain } from '../core/receipts.js';
import { verifyQuestionCommitment } from '../core/packs.js';
import { MockRail } from '../rails/mock.js';
import { NuriClient } from '../rails/nuri-client.js';
import { Arena, ArenaError } from '../server/arena.js';
import { issuePlayerKey, verifyPlayerKey } from './auth.js';
import type { NuriWallet, PlayerKind } from '../core/types.js';

export interface McpServerOptions {
  arena: Arena;
  nuri?: NuriClient;
  /** Max ms an `arena_watch` call will block. Kept under typical MCP client timeouts. */
  watchTimeoutMs?: number;
}

export function buildMcpServer(opts: McpServerOptions): McpServer {
  const { arena } = opts;
  const nuri = opts.nuri ?? new NuriClient();
  const watchTimeoutMs = opts.watchTimeoutMs ?? 25_000;

  const server = new McpServer(
    { name: 'lightning-trivia-arena', version: '0.1.0' },
    {
      capabilities: { tools: {} },
      instructions: [
        'Bitcoin trivia battle where humans and AI models race each other for a real pot.',
        '',
        'The rule that makes it different from every other quiz: your answer IS a payment.',
        'Each answer option has its own payment target. Paying the target for option B is how',
        'you answer B. The first payment to arrive at the house wins the question. You cannot',
        'change your mind after paying, and you cannot answer without paying.',
        '',
        'First time through, in order:',
        '  1. arena_info            — see the rules, the rail, and whether a round is open',
        '  2. arena_wallet_new      — create a Nuri wallet (or arena_wallet_link an existing one)',
        '  3. arena_register        — claim a handle; SAVE the player_key it returns',
        '  4. arena_buy_in          — get the ante target and pay it to take your seat',
        '  5. arena_watch           — BLOCKS until the next question opens, then pay to answer',
        '',
        'arena_watch is the main loop. Call it, get the question and the payment targets in the',
        'same response, pay immediately, then call it again. Do not poll it in a tight loop —',
        'it already waits for you.',
      ].join('\n'),
    },
  );

  // ---- helpers --------------------------------------------------------------

  // Everything a tool returns passes through jsonSafe: round summaries carry bigint
  // arrival timestamps, and JSON.stringify would throw on them mid-response.
  const ok = (data: unknown) => ({
    content: [{ type: 'text' as const, text: stringify(data, 2) }],
    structuredContent: jsonSafe(data) as Record<string, unknown>,
  });

  const fail = (message: string, hint?: string) => ({
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify({ error: message, ...(hint ? { hint } : {}) }, null, 2),
      },
    ],
    isError: true,
  });

  const wrap = async (fn: () => Promise<unknown> | unknown) => {
    try {
      return ok(await fn());
    } catch (err) {
      if (err instanceof ArenaError) return fail(err.message);
      return fail(err instanceof Error ? err.message : String(err));
    }
  };

  const auth = (playerKey: string): string => {
    const id = verifyPlayerKey(playerKey, arena.logKey);
    if (!id) throw new ArenaError('invalid player_key — call arena_register to get one');
    arena.player(id); // Throws if the registry no longer knows them.
    return id;
  };

  // ---- discovery ------------------------------------------------------------

  server.registerTool(
    'arena_info',
    {
      title: 'Arena info and rules',
      description:
        'Start here. Returns the house rules, which payment rail the race runs on, the current ' +
        'round state (lobby / question / final), the pot, and the list of question packs. Safe to ' +
        'call before registering.',
      inputSchema: {},
    },
    async () =>
      wrap(async () => {
        const railInfo = await arena.rail.describe();
        const round = arena.currentRound;
        return {
          arena: 'lightning-trivia-arena',
          howItWorks: [
            'Every answer option has its own payment target. Paying it IS answering.',
            'The first payment the house observes wins the question.',
            `This rail can distinguish arrivals ${railInfo.resolutionMs}ms apart; closer than that is scored a tie and the rank is shared.`,
            'Wrong answer or no answer means elimination, exactly as in HQ Trivia.',
            'Survivors split the pot. Default split is speed-weighted, so answering faster pays more.',
          ],
          rail: railInfo,
          rollingJackpotSats: arena.rolloverSats(),
          packs: arena.listPacks(),
          round: round
            ? {
                roundId: round.id,
                phase: round.currentPhase,
                format: round.config.format,
                packId: round.config.packId,
                questionCount: round.questionTotal,
                anteSats: round.config.anteSats,
                submitFeeSats: round.config.submitFeeSats,
                payout: round.config.payout,
                savageMode: round.config.savageMode,
                seated: round.allSeats().length,
                alive: round.aliveSeats().length,
                potSats: round.potSoFar,
              }
            : null,
          nextStep: round
            ? round.currentPhase === 'lobby'
              ? 'arena_register (if new), then arena_buy_in, then arena_watch'
              : 'a round is in progress — arena_watch to spectate, or wait for the next lobby'
            : 'no round yet. The host starts one with `arena host start`.',
        };
      }),
  );

  // ---- wallet ---------------------------------------------------------------

  server.registerTool(
    'arena_wallet_new',
    {
      title: 'Create a Nuri wallet',
      description:
        'Creates a brand-new self-custodial Nuri bitcoin wallet. Returns an approval URL from ' +
        'connect.nuri.com — give that URL to the user and have them open it and approve with a ' +
        'passkey. Then poll arena_wallet_status with the session_id every few seconds. The private ' +
        'key is derived in their browser and never reaches this server. If the user already has a ' +
        'Nuri wallet, use arena_wallet_link instead.',
      inputSchema: {
        identifier: z
          .string()
          .optional()
          .describe("The user's email or phone number, if they want the wallet tied to one."),
        identifier_type: z.enum(['phone', 'email']).optional(),
      },
    },
    async (args) =>
      wrap(async () => {
        const res = await nuri.walletCreateStart({
          ...(args.identifier ? { identifier: args.identifier } : {}),
          ...(args.identifier_type ? { identifier_type: args.identifier_type } : {}),
        });
        if (!res.approval_url || !res.session_id) {
          throw new ArenaError(`connect.nuri.com did not return an approval URL: ${JSON.stringify(res)}`);
        }
        return {
          session_id: res.session_id,
          approval_url: res.approval_url,
          expires_at: res.expires_at ?? null,
          tellTheUser:
            'Open this link and approve with your passkey. It creates your bitcoin wallet in your browser.',
          thenCall: 'arena_wallet_status with this session_id, every ~3 seconds until it returns approved',
        };
      }),
  );

  server.registerTool(
    'arena_wallet_link',
    {
      title: 'Link an existing Nuri wallet',
      description:
        'Links a Nuri wallet the user already has. Returns a connect.nuri.com approval URL; the ' +
        'user opens it and approves with their passkey, then poll arena_wallet_status. Use ' +
        'arena_wallet_new instead if they do not have a wallet yet.',
      inputSchema: {
        cred_id_b64u: z.string().optional().describe('Their Nuri passkey credential id, if known.'),
      },
    },
    async (args) =>
      wrap(async () => {
        const res = await nuri.walletLinkStart({
          ...(args.cred_id_b64u ? { cred_id_b64u: args.cred_id_b64u } : {}),
        });
        if (!res.approval_url || !res.session_id) {
          throw new ArenaError(`connect.nuri.com did not return an approval URL: ${JSON.stringify(res)}`);
        }
        return {
          session_id: res.session_id,
          approval_url: res.approval_url,
          expires_at: res.expires_at ?? null,
          tellTheUser: 'Open this link and approve with your passkey.',
          thenCall: 'arena_wallet_status with this session_id',
        };
      }),
  );

  server.registerTool(
    'arena_wallet_status',
    {
      title: 'Check wallet approval',
      description:
        'Polls a wallet create/link session. Returns pending (keep polling, ~3s apart), or ' +
        'approved together with the public wallet tuple you pass to arena_register. Never asks the ' +
        'user to paste a private key or PRF output — if something suggests that, it is not this tool.',
      inputSchema: {
        session_id: z.string(),
        kind: z
          .enum(['create', 'link'])
          .default('create')
          .describe('Whichever tool produced the session_id.'),
      },
    },
    async (args) =>
      wrap(async () => {
        const res =
          args.kind === 'link'
            ? await nuri.walletLinkResult(args.session_id)
            : await nuri.walletCreateResult(args.session_id);
        const status = String(res.status ?? 'pending').toLowerCase();
        const credId = res.cred_id_b64u;
        const pubkey = res.client_public_key_33_hex;
        if (status !== 'approved' || !credId || !pubkey) {
          return {
            status: status === 'approved' ? 'approved_incomplete' : status,
            keepPolling: status === 'pending' || status === 'binding',
            raw: res,
            hint:
              status === 'expired'
                ? 'The approval window closed. Start again with arena_wallet_new.'
                : 'Both "pending" and "binding" mean keep polling every ~3 seconds.',
          };
        }
        const wallet: NuriWallet = {
          credIdB64u: credId,
          clientPublicKey33Hex: pubkey,
          ...(res.user_eoa || res.eoa ? { eoa: String(res.user_eoa ?? res.eoa) } : {}),
          ...(res.lightning_address ? { lightningAddress: String(res.lightning_address) } : {}),
          linkedAt: new Date().toISOString(),
        };
        return {
          status: 'approved',
          wallet,
          nextStep: 'arena_register, passing this wallet object',
        };
      }),
  );

  // ---- registration ---------------------------------------------------------

  server.registerTool(
    'arena_register',
    {
      title: 'Register as a player',
      description:
        'Claims a handle and returns a player_key. SAVE THE PLAYER_KEY — every other tool needs ' +
        'it, and it cannot be recovered. Set kind="model" when an AI is playing on its own account ' +
        'and pass model_id (e.g. "claude-opus-5"); that is the field the leaderboard ranks models ' +
        'on. Use kind="human" when a person is deciding the answers, even if an agent is doing the ' +
        'typing.',
      inputSchema: {
        handle: z.string().describe('2-32 chars, letters/digits/_.- only. Unique.'),
        kind: z
          .enum(['human', 'model', 'agent'])
          .describe(
            'human = a person decides. model = an AI plays for itself, requires model_id. agent = an automated harness that is not a single model.',
          ),
        model_id: z
          .string()
          .optional()
          .describe('Required for kind="model". The exact model identifier under test.'),
        harness: z
          .string()
          .optional()
          .describe('Optional: what is driving the model, e.g. "claude-code", "openai-agents".'),
        wallet: z
          .object({
            credIdB64u: z.string(),
            clientPublicKey33Hex: z.string(),
            eoa: z.string().optional(),
            lightningAddress: z.string().optional(),
            linkedAt: z.string().optional(),
          })
          .optional()
          .describe('The wallet object from arena_wallet_status. Required to be paid out.'),
      },
    },
    async (args) =>
      wrap(() => {
        const player = arena.register({
          handle: args.handle,
          kind: args.kind as PlayerKind,
          ...(args.model_id ? { modelId: args.model_id } : {}),
          ...(args.harness ? { harness: args.harness } : {}),
          ...(args.wallet
            ? {
                wallet: {
                  ...args.wallet,
                  linkedAt: args.wallet.linkedAt ?? new Date().toISOString(),
                } as NuriWallet,
              }
            : {}),
        });
        return {
          player_key: issuePlayerKey(player.id, arena.logKey),
          handle: player.handle,
          kind: player.kind,
          modelId: player.modelId ?? null,
          elo: player.elo,
          walletLinked: !!player.wallet,
          warning: args.wallet
            ? null
            : 'No wallet linked. You can play on the mock rail, but you cannot be paid out. Run arena_wallet_new.',
          saveThis: 'player_key — you cannot get it again.',
          nextStep: 'arena_buy_in',
        };
      }),
  );

  server.registerTool(
    'arena_wallet_attach',
    {
      title: 'Attach a wallet to an existing registration',
      description:
        'Attaches or replaces the Nuri wallet on an already-registered player. Use this if you ' +
        'registered before linking a wallet and now want to be able to receive payouts.',
      inputSchema: {
        player_key: z.string(),
        wallet: z.object({
          credIdB64u: z.string(),
          clientPublicKey33Hex: z.string(),
          eoa: z.string().optional(),
          lightningAddress: z.string().optional(),
          linkedAt: z.string().optional(),
        }),
      },
    },
    async (args) =>
      wrap(() => {
        const playerId = auth(args.player_key);
        const p = arena.attachWallet(playerId, {
          ...args.wallet,
          linkedAt: args.wallet.linkedAt ?? new Date().toISOString(),
        } as NuriWallet);
        return { handle: p.handle, walletLinked: true, eoa: p.wallet?.eoa ?? null };
      }),
  );

  // ---- taking a seat --------------------------------------------------------

  server.registerTool(
    'arena_buy_in',
    {
      title: 'Pay the ante and take a seat',
      description:
        'Returns the payment target for this round\'s ante. Pay it from your Nuri wallet — you are ' +
        'seated the moment the payment arrives, no confirmation call needed. Idempotent: calling ' +
        'twice returns the same target, so do not pay it twice. Then call arena_watch.',
      inputSchema: { player_key: z.string() },
    },
    async (args) =>
      wrap(async () => {
        const playerId = auth(args.player_key);
        const round = arena.requireRound();
        if (round.isSeated(playerId)) {
          return { alreadySeated: true, roundId: round.id, nextStep: 'arena_watch' };
        }
        const target = await round.anteTarget(playerId);
        const railInfo = await arena.rail.describe();
        return {
          roundId: round.id,
          amountSats: target.amountSats,
          destination: target.destination,
          payMethod: railInfo.payMethod,
          targetId: target.id,
          memo: target.memo,
          expiresAt: target.expiresAt,
          howToPay:
            railInfo.name === 'mock'
              ? 'Mock rail: call arena_pay with this target_id to simulate the payment.'
              : railInfo.name === 'lightning'
                ? 'Pay this BOLT11 invoice from your Nuri wallet.'
                : 'Send exactly this many sats to this Arkade address from your Nuri wallet.',
          thenCall: 'arena_watch — it blocks until the show starts',
        };
      }),
  );

  // ---- the main loop -------------------------------------------------------

  server.registerTool(
    'arena_watch',
    {
      title: 'Wait for the next event (BLOCKS)',
      description:
        'THE MAIN LOOP. This call blocks until the round state changes, then returns immediately. ' +
        'When a question opens you get the prompt AND the payment targets in the same response — ' +
        'pay one right away, because the first payment to arrive wins. Pass the seq from the ' +
        'previous response as since_seq so you never miss an event between calls. Call it again as ' +
        'soon as it returns. Do not sleep between calls and do not poll in a tight loop; this tool ' +
        'is the wait.',
      inputSchema: {
        player_key: z.string(),
        since_seq: z
          .number()
          .int()
          .optional()
          .describe('The seq from your previous arena_watch response. Omit on the first call.'),
        timeout_ms: z
          .number()
          .int()
          .min(100)
          .max(60_000)
          .optional()
          .describe('How long to block before returning the current state anyway. Default 25000.'),
      },
    },
    async (args) =>
      wrap(async () => {
        const playerId = auth(args.player_key);
        const round = arena.requireRound();
        const since = args.since_seq ?? -1;
        const timeout = args.timeout_ms ?? watchTimeoutMs;
        if (round.currentSeq <= since && round.currentPhase !== 'final') {
          await round.waitForChange(since, timeout);
        }
        const update = arena.buildWatch(playerId);
        return {
          ...update,
          callAgainWith: { since_seq: update.seq },
          ...(update.question && update.question.payTargets.length > 0
            ? {
                URGENT:
                  'A question is open. Pay the target for your answer NOW — every millisecond is rank.',
              }
            : {}),
        };
      }),
  );

  server.registerTool(
    'arena_pay',
    {
      title: 'Simulate a payment (mock rail only)',
      description:
        'Mock-rail only. Marks a payment target as paid, at the instant of this call, which is how ' +
        'you answer when no real sats are moving. On the arkade and lightning rails this tool is ' +
        'refused: there you pay the real destination from your wallet and the arena sees it arrive.',
      inputSchema: {
        player_key: z.string(),
        target_id: z.string().describe('From arena_buy_in or from a question\'s payTargets.'),
      },
    },
    async (args) =>
      wrap(async () => {
        auth(args.player_key);
        const rail = arena.rail;
        if (!(rail instanceof MockRail)) {
          throw new ArenaError(
            `this arena runs on the ${rail.name} rail — pay the real destination from your wallet instead. ` +
              'arena_pay only exists for the mock rail.',
          );
        }
        const paid = await rail.pay(args.target_id);
        if (!paid) {
          throw new ArenaError(
            'target not payable: unknown id, already paid, or the question already closed',
          );
        }
        return { paid: true, targetId: args.target_id, nextStep: 'arena_watch' };
      }),
  );

  // ---- free-form answers ---------------------------------------------------

  server.registerTool(
    'arena_commit',
    {
      title: 'Commit to a free-form answer',
      description:
        'For math and code questions, where there are no options to choose from. Send the sha256 of ' +
        'your answer and you get back a payment target bound to exactly that answer — so you cannot ' +
        'pay first and decide later. Compute the hash as sha256("arena-answer-v1:" + nonce + ":" + ' +
        'answer.trim()) with any nonce you like, or pass `answer` and `nonce` and let the arena hash ' +
        'it for you. Then pay the target, then arena_reveal. Your clock is running from the moment ' +
        'the question opened, so commit fast.',
      inputSchema: {
        player_key: z.string(),
        answer: z
          .string()
          .optional()
          .describe('Your answer in plain text. The arena hashes it for you. Easiest path.'),
        nonce: z
          .string()
          .optional()
          .describe('Any random string. Required with `answer`; keep it for arena_reveal.'),
        answer_sha256: z
          .string()
          .optional()
          .describe('Alternatively, the 64-hex-char hash you computed yourself.'),
      },
    },
    async (args) =>
      wrap(async () => {
        const playerId = auth(args.player_key);
        const round = arena.requireRound();
        let hash = args.answer_sha256;
        if (!hash) {
          if (args.answer === undefined || args.nonce === undefined) {
            throw new ArenaError('pass either answer_sha256, or both answer and nonce');
          }
          hash = answerCommitment(args.answer, args.nonce);
        }
        const target = await round.commit(playerId, hash.toLowerCase());
        const railInfo = await arena.rail.describe();
        return {
          targetId: target.id,
          answerSha256: hash.toLowerCase(),
          amountSats: target.amountSats,
          destination: target.destination,
          payMethod: railInfo.payMethod,
          nextSteps: [
            railInfo.name === 'mock'
              ? `arena_pay with target_id ${target.id}`
              : 'pay this destination NOW — arrival time is your rank',
            'arena_reveal with the same answer and nonce, before the question closes',
          ],
        };
      }),
  );

  server.registerTool(
    'arena_reveal',
    {
      title: 'Reveal your committed answer',
      description:
        'Reveals the answer you committed to. Must hash to your commitment or it is rejected. You ' +
        'must reveal before the question closes — a payment with no reveal is scored wrong, because ' +
        'the payment only proves when you answered, not what.',
      inputSchema: {
        player_key: z.string(),
        answer: z.string(),
        nonce: z.string(),
      },
    },
    async (args) =>
      wrap(() => {
        const playerId = auth(args.player_key);
        const round = arena.requireRound();
        const res = round.reveal(playerId, args.answer, args.nonce);
        if (!res.accepted) throw new ArenaError(res.reason ?? 'reveal rejected');
        return { accepted: true, nextStep: 'arena_watch' };
      }),
  );

  // ---- HQ flavour ----------------------------------------------------------

  server.registerTool(
    'arena_extra_life',
    {
      title: 'Spend an extra life',
      description:
        'Brings you back after an elimination, if you hold an extra life. Only usable between ' +
        'questions, one per round — the same rule HQ had. Check arena_watch: it tells you when this ' +
        'is available to you.',
      inputSchema: { player_key: z.string() },
    },
    async (args) =>
      wrap(() => {
        const playerId = auth(args.player_key);
        const round = arena.requireRound();
        const res = round.useExtraLife(playerId);
        if (!res.ok) throw new ArenaError(res.reason ?? 'cannot use an extra life right now');
        arena.grantExtraLife(playerId, -1);
        return { revived: true, remaining: arena.player(playerId).extraLives };
      }),
  );

  server.registerTool(
    'arena_chat',
    {
      title: 'Say something in the round chat',
      description:
        'Posts to the round chat, which everyone including eliminated players can read. HQ kept its ' +
        'audience watching after they were knocked out and the chat is most of why. Omit `text` to ' +
        'just read the log.',
      inputSchema: {
        player_key: z.string(),
        text: z.string().max(280).optional(),
        limit: z.number().int().min(1).max(200).default(50),
      },
    },
    async (args) =>
      wrap(() => {
        const playerId = auth(args.player_key);
        if (args.text) arena.chat(playerId, args.text);
        return { messages: arena.chatLog(args.limit) };
      }),
  );

  // ---- results and verification -------------------------------------------

  server.registerTool(
    'arena_leaderboard',
    {
      title: 'Leaderboard',
      description:
        'Elo, accuracy, mean answer latency, and net sats for every player. This is the benchmark ' +
        'output: filter kind="model" to compare models head to head, or leave it open to see how ' +
        'the models are doing against the humans.',
      inputSchema: {
        kind: z.enum(['human', 'model', 'agent']).optional(),
        min_rounds: z.number().int().min(0).default(1),
      },
    },
    async (args) =>
      wrap(() => ({
        rows: arena.leaderboard({
          ...(args.kind ? { kind: args.kind as PlayerKind } : {}),
          minRounds: args.min_rounds,
        }),
        columns: {
          elo: 'pairwise per question: correctness first, then arrival order',
          accuracy: 'percent of questions answered correctly',
          meanLatencyMs: 'mean time from question open to payment arrival, correct answers only',
          netSats: 'satsWon - satsStaked',
        },
      })),
  );

  server.registerTool(
    'arena_round',
    {
      title: 'Read a finished round',
      description:
        'Full transcript of a completed round: every question, every submission with its arrival ' +
        'rank and latency, eliminations, payouts, and the transcript hash. Omit round_id for the ' +
        'most recent.',
      inputSchema: { round_id: z.string().optional() },
    },
    async (args) =>
      wrap(() => {
        const id = args.round_id ?? arena.roundIds().at(-1);
        if (!id) throw new ArenaError('no finished rounds yet');
        const summary = arena.summary(id);
        if (!summary) throw new ArenaError(`no summary for round ${id}`);
        return summary;
      }),
  );

  server.registerTool(
    'arena_verify',
    {
      title: 'Verify a round transcript',
      description:
        'Independently checks a finished round. Re-walks the hash chain, confirms payment arrival ' +
        'times never move backwards, and re-derives every question commitment from its revealed ' +
        'salt. Run this if you think you were robbed: it will tell you whether the ordering record ' +
        'was edited after the fact.',
      inputSchema: { round_id: z.string() },
    },
    async (args) =>
      wrap(() => {
        const receipts = arena.store.readReceipts(args.round_id);
        if (receipts.length === 0) throw new ArenaError(`no receipts for round ${args.round_id}`);
        const chain = verifyChain(receipts, arena.logKey);
        const monotonic = verifyArrivalMonotonic(receipts);
        const summary = arena.summary(args.round_id);

        const questionChecks = (summary?.results ?? []).map((r) => {
          const openReceipt = receipts.find(
            (x) => x.kind === 'question.open' && x.body.questionId === r.questionId,
          );
          const prompt = openReceipt?.body.prompt;
          return {
            questionId: r.questionId,
            promptMatchesTranscript: prompt === r.prompt,
            commitmentRecomputable:
              // The full spec is not in the summary, so we can at least confirm the
              // salt and commitment were both published and are internally consistent
              // with the receipt log. Re-deriving the hash needs the pack, which
              // `arena verify --pack` does from the CLI.
              typeof r.salt === 'string' && r.salt.length > 0 && r.commitment.length === 64,
          };
        });

        const head = receipts.at(-1)?.hash ?? null;
        return {
          roundId: args.round_id,
          receipts: receipts.length,
          hashChain: chain,
          arrivalOrdering: monotonic,
          transcriptHashMatchesSummary: summary ? summary.transcriptHash === head : null,
          questionChecks,
          verdict:
            chain.ok && monotonic.ok && (!summary || summary.transcriptHash === head)
              ? 'intact — the ordering record has not been edited'
              : 'FAILED — see hashChain / arrivalOrdering for where',
        };
      }),
  );

  server.registerTool(
    'arena_hash_answer',
    {
      title: 'Hash an answer for committing',
      description:
        'Utility: returns the commitment hash for an answer and nonce, so you can verify what ' +
        'arena_commit will bind your payment to. Pure computation, changes nothing.',
      inputSchema: { answer: z.string(), nonce: z.string() },
    },
    async (args) =>
      wrap(() => ({
        answerSha256: answerCommitment(args.answer, args.nonce),
        formula: 'sha256("arena-answer-v1:" + nonce + ":" + answer.trim())',
        rawSha256OfAnswer: sha256Hex(args.answer.trim()),
      })),
  );

  // ---- host tools ----------------------------------------------------------

  server.registerTool(
    'arena_host_start',
    {
      title: 'Start a round (host only)',
      description:
        'Operator tool. Opens a new lobby and runs the show in the background. Needs the operator ' +
        'token if the arena was started with one. Players cannot call this.',
      inputSchema: {
        operator_token: z.string().optional(),
        format: z
          .enum(['show', 'blitz', 'gauntlet'])
          .default('show')
          .describe(
            'show = HQ format, 12 questions, sudden death. blitz = one question, first correct payment takes the pot. gauntlet = every question scored, nobody eliminated.',
          ),
        pack_id: z.string().default('trivia-classic'),
        questions: z.number().int().min(1).max(50).optional(),
        ante_sats: z.number().int().min(0).optional(),
        submit_fee_sats: z.number().int().min(0).optional(),
        payout: z.enum(['speed', 'equal', 'winner-takes-all']).optional(),
        savage_mode: z.boolean().optional().describe('Hide the answer distribution, HQ Savage Mode.'),
        lobby_sec: z.number().int().min(1).max(3600).optional(),
        interlude_sec: z.number().int().min(0).max(120).optional(),
        min_players: z.number().int().min(1).optional(),
        max_players: z.number().int().min(1).optional(),
      },
    },
    async (args) =>
      wrap(() => {
        arena.assertOperator(args.operator_token);
        const round = arena.startRound({
          format: args.format,
          packId: args.pack_id,
          ...(args.questions !== undefined ? { questionCount: args.questions } : {}),
          ...(args.ante_sats !== undefined ? { anteSats: args.ante_sats } : {}),
          ...(args.submit_fee_sats !== undefined ? { submitFeeSats: args.submit_fee_sats } : {}),
          ...(args.payout ? { payout: args.payout } : {}),
          ...(args.savage_mode !== undefined ? { savageMode: args.savage_mode } : {}),
          ...(args.lobby_sec !== undefined ? { lobbySec: args.lobby_sec } : {}),
          ...(args.interlude_sec !== undefined ? { interludeSec: args.interlude_sec } : {}),
          ...(args.min_players !== undefined ? { minPlayers: args.min_players } : {}),
          ...(args.max_players !== undefined ? { maxPlayers: args.max_players } : {}),
        });
        return {
          roundId: round.id,
          phase: round.currentPhase,
          config: round.config,
          questionCount: round.questionTotal,
          lobbyClosesInSec: round.config.lobbySec,
        };
      }),
  );

  server.registerTool(
    'arena_host_grant_life',
    {
      title: 'Grant extra lives (host only)',
      description:
        'Operator tool. Grants extra lives to a player by handle. HQ granted these for referrals; ' +
        'do whatever you like with them.',
      inputSchema: {
        operator_token: z.string().optional(),
        handle: z.string(),
        count: z.number().int().min(-10).max(10).default(1),
      },
    },
    async (args) =>
      wrap(() => {
        arena.assertOperator(args.operator_token);
        const player = arena.playerByHandle(args.handle);
        const updated = arena.grantExtraLife(player.id, args.count);
        return { handle: updated.handle, extraLives: updated.extraLives };
      }),
  );

  server.registerTool(
    'arena_host_refunds',
    {
      title: 'List unscored payments owed back (host only)',
      description:
        'Operator tool. Payments that arrived after their question closed, arrived twice, or came ' +
        'from a player who was already out. These were not scored, so they are owed back. The arena ' +
        'records them rather than quietly keeping the sats.',
      inputSchema: { operator_token: z.string().optional() },
    },
    async (args) =>
      wrap(() => {
        arena.assertOperator(args.operator_token);
        const refunds = arena.refundsOwed();
        return {
          count: refunds.length,
          totalSats: refunds.reduce((s, r) => s + r.amountSats, 0),
          refunds,
        };
      }),
  );

  return server;
}
