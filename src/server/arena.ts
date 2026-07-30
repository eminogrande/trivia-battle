/**
 * The Arena: the long-lived host process.
 *
 * Holds the player registry, the current round, the rail, and the schedule. Both
 * the CLI and the MCP server talk to *this* object — there is exactly one place
 * where game state lives, so a human at a terminal and an agent over MCP are
 * playing the same game rather than two views that can drift apart.
 */

import { randomBytes } from 'node:crypto';
import { systemClock, type Clock } from '../core/clock.js';
import { Round, type LateArrival } from '../core/engine.js';
import { isChoice } from '../core/graders.js';
import { drawQuestions, loadPackDir, defaultPackDir, type PackError } from '../core/packs.js';
import { Store } from '../core/store.js';
import { uid } from '../core/ids.js';
import type { Rail } from '../rails/rail.js';
import type {
  ChatMessage,
  NuriWallet,
  Player,
  PlayerKind,
  QuestionPack,
  RoundConfig,
  RoundSummary,
  Sats,
  WatchUpdate,
} from '../core/types.js';

export interface ArenaOptions {
  store: Store;
  rail: Rail;
  clock?: Clock;
  packDir?: string;
  /** HMAC key for receipt signatures. Persisted with the store in real deployments. */
  logKey?: string;
  /** Operator token required by host-only tools. */
  operatorToken?: string;
}

export const DEFAULT_ROUND_CONFIG: RoundConfig = {
  format: 'show',
  packId: 'trivia-classic',
  // HQ ran twelve. Twelve at ten seconds plus banter is about fifteen minutes,
  // which is the length they settled on and it is still the right answer.
  questionCount: 12,
  anteSats: 100,
  submitFeeSats: 1,
  rake: 0,
  payout: 'speed',
  savageMode: false,
  extraLivesEnabled: true,
  lobbySec: 60,
  interludeSec: 8,
  rail: 'mock',
  minPlayers: 2,
  maxPlayers: 50,
  rollover: true,
};

export class ArenaError extends Error {}

export class Arena {
  readonly store: Store;
  readonly rail: Rail;
  readonly clock: Clock;
  readonly logKey: string;
  private readonly operatorToken: string | null;
  private packs: Map<string, QuestionPack>;
  private packDir: string;

  private round: Round | null = null;
  private running: Promise<RoundSummary> | null = null;
  private history: string[] = [];

  constructor(opts: ArenaOptions) {
    this.store = opts.store;
    this.rail = opts.rail;
    this.clock = opts.clock ?? systemClock;
    this.logKey = opts.logKey ?? randomBytes(32).toString('hex');
    this.operatorToken = opts.operatorToken ?? null;
    this.packDir = opts.packDir ?? defaultPackDir();
    this.packs = loadPackDir(this.packDir);
  }

  reloadPacks(): number {
    this.packs = loadPackDir(this.packDir);
    return this.packs.size;
  }

  listPacks(): Array<{ id: string; name: string; category: string; questions: number }> {
    return [...this.packs.values()].map((p) => ({
      id: p.id,
      name: p.name,
      category: p.category,
      questions: p.questions.length,
    }));
  }

  getPack(id: string): QuestionPack {
    const p = this.packs.get(id);
    if (!p) {
      throw new ArenaError(
        `unknown pack "${id}". Available: ${[...this.packs.keys()].join(', ') || '(none — check ARENA_PACKS)'}`,
      );
    }
    return p;
  }

  // ---- players --------------------------------------------------------------

  register(input: {
    handle: string;
    kind: PlayerKind;
    modelId?: string;
    harness?: string;
    wallet?: NuriWallet;
  }): Player {
    return this.store.registerPlayer(input);
  }

  player(id: string): Player {
    const p = this.store.getPlayer(id);
    if (!p) throw new ArenaError(`unknown player id "${id}" — register first`);
    return p;
  }

  playerByHandle(handle: string): Player {
    const p = this.store.findByHandle(handle);
    if (!p) throw new ArenaError(`no player with handle "${handle}"`);
    return p;
  }

  attachWallet(playerId: string, wallet: NuriWallet): Player {
    return this.store.attachWallet(playerId, wallet);
  }

  grantExtraLife(playerId: string, n = 1): Player {
    return this.store.updatePlayer(playerId, (p) => {
      p.extraLives = Math.max(0, p.extraLives + n);
    });
  }

  // ---- rounds ---------------------------------------------------------------

  get currentRound(): Round | null {
    return this.round;
  }

  requireRound(): Round {
    if (!this.round) throw new ArenaError('no round is running — the host has not started a show yet');
    return this.round;
  }

  /**
   * Create and start a round. Returns immediately with the round; the show runs in
   * the background so the host can keep serving MCP calls while it plays out.
   */
  startRound(partial: Partial<RoundConfig> = {}): Round {
    if (this.round && !['final', 'aborted'].includes(this.round.currentPhase)) {
      throw new ArenaError(
        `a round is already ${this.round.currentPhase} (${this.round.id}) — wait for it to finish`,
      );
    }
    const config: RoundConfig = { ...DEFAULT_ROUND_CONFIG, ...partial, rail: this.rail.name };
    const pack = this.getPack(config.packId);
    if (config.format === 'blitz') config.questionCount = 1;
    if (config.anteSats < 0 || config.submitFeeSats < 0) {
      throw new ArenaError('anteSats and submitFeeSats must be >= 0');
    }
    if (config.minPlayers < 1) throw new ArenaError('minPlayers must be >= 1');
    if (config.maxPlayers < config.minPlayers) {
      throw new ArenaError('maxPlayers must be >= minPlayers');
    }

    const questions = drawQuestions(pack, config.questionCount, `${uid('seed')}:${pack.id}`);
    const rolledInSats = config.rollover ? this.store.getRollover() : 0;

    const round = new Round(config, questions, {
      clock: this.clock,
      rail: this.rail,
      getPlayer: (id) => this.store.getPlayer(id),
      onReceipt: (roundId, receipt) => this.store.appendReceipt(roundId, receipt),
      logKey: this.logKey,
      rolledInSats,
    });
    this.round = round;

    this.running = round
      .run()
      .then((summary) => {
        this.store.saveSummary(summary);
        this.store.applyRoundToPlayers(summary);
        // Consume the rollover we took in, and bank a new one if this round wiped.
        if (rolledInSats > 0 && summary.rolledOverSats === 0) this.store.setRollover(0);
        if (summary.rolledOverSats > 0) this.store.setRollover(summary.rolledOverSats);
        this.history.push(summary.roundId);
        return summary;
      })
      .catch((err) => {
        process.stderr.write(`[arena] round ${round.id} failed: ${String(err)}\n`);
        throw err;
      });

    return round;
  }

  /** Await the running round's summary. */
  async awaitRound(): Promise<RoundSummary> {
    if (!this.running) throw new ArenaError('no round is running');
    return this.running;
  }

  assertOperator(token?: string): void {
    if (!this.operatorToken) return;
    if (token !== this.operatorToken) {
      throw new ArenaError('operator token required for host tools (set ARENA_OPERATOR_TOKEN)');
    }
  }

  // ---- the view a player gets ----------------------------------------------

  /**
   * Build the update a waiting player sees. Everything a player is allowed to know
   * and nothing they aren't: their own answer and rank, the aggregate field, and —
   * outside Savage Mode — the answer distribution HQ always showed.
   */
  buildWatch(playerId: string): WatchUpdate {
    const round = this.requireRound();
    const seat = round.seat(playerId);
    const base: WatchUpdate = {
      roundId: round.id,
      phase: round.currentPhase,
      seq: round.currentSeq,
      serverTimeIso: this.clock.iso(),
      message: '',
    };

    if (round.currentPhase === 'lobby') {
      base.message = seat
        ? 'Seated. Waiting for the show to start.'
        : `Pay the ante (${round.config.anteSats} sats) via arena_buy_in to take a seat.`;
      base.lobby = {
        seatedCount: round.allSeats().length,
        minPlayers: round.config.minPlayers,
        maxPlayers: round.config.maxPlayers,
        anteSats: round.config.anteSats,
        potSats: round.potSoFar,
        startsInMs: 0,
        youAreSeated: !!seat,
      };
      return base;
    }

    const open = round.openQuestion;
    if (round.currentPhase === 'question' && open) {
      const targets = round.targetsFor(playerId);
      const choice = isChoice(open.spec.grader) ? open.spec.grader : null;
      const msRemaining = Math.max(
        0,
        new Date(open.closesAtIso).getTime() - new Date(this.clock.iso()).getTime(),
      );
      const locked = round.hasLockedIn(playerId);
      base.message = locked
        ? 'Answer locked in. Nothing more to do this question.'
        : seat?.alive === false
          ? 'You are out. Watching only.'
          : 'PAY TO ANSWER. The first payment to arrive wins the question.';
      base.question = {
        id: open.spec.id,
        index: open.index + 1,
        of: round.questionTotal,
        category: open.spec.category,
        difficulty: open.spec.difficulty,
        prompt: open.spec.prompt,
        ...(choice ? { options: choice.options } : {}),
        commitment: open.commitment,
        closesAtIso: open.closesAtIso,
        msRemaining,
        requiresCommit: !choice,
        payTargets: targets.map((t) => ({
          targetId: t.id,
          ...(t.binding.kind === 'option'
            ? {
                optionIndex: t.binding.optionIndex,
                optionText: choice?.options[t.binding.optionIndex] ?? '',
              }
            : {}),
          destination: t.destination,
          amountSats: t.amountSats,
          memo: t.memo,
        })),
      };
      return base;
    }

    const results = round.resultsSoFar();
    const last = results[results.length - 1];
    if (last) {
      const mine = last.submissions.find((s) => s.playerId === playerId);
      const fastest = round.fastestFor(last.questionId);
      const totalAnswers = last.submissions.length;
      base.lastResult = {
        questionId: last.questionId,
        correctAnswer: last.correctAnswer,
        salt: last.salt,
        yourAnswer: mine?.answer ?? null,
        yourLatencyMs: mine?.latencyMs ?? null,
        yourRank: mine?.arrivalRank ?? null,
        correct: mine?.correct ?? null,
        youAreAlive: seat?.alive ?? false,
        distribution:
          last.distribution && round.openQuestion === null
            ? last.distribution.map((count, i) => ({
                option: last.options?.[i] ?? String.fromCharCode(65 + i),
                count,
                pct: totalAnswers > 0 ? Math.round((count / totalAnswers) * 1000) / 10 : 0,
              }))
            : null,
        survivorCount: last.survivors.length,
        fastestHandle: fastest?.handle ?? null,
        fastestLatencyMs: fastest?.latencyMs ?? null,
      };
    }

    if (round.currentPhase === 'final' || round.currentPhase === 'aborted') {
      base.final = round.finalSummary ?? undefined;
      const payout = round.finalSummary?.payouts.find((p) => p.playerId === playerId);
      base.message = payout
        ? `Round over. You won ${payout.amountSats} sats (${(payout.share * 100).toFixed(1)}% of the pot).`
        : 'Round over. You did not place.';
      return base;
    }

    if (round.currentPhase === 'interlude') {
      const canUseLife =
        round.config.extraLivesEnabled &&
        seat &&
        !seat.alive &&
        !seat.extraLifeUsed &&
        (this.store.getPlayer(playerId)?.extraLives ?? 0) > 0;
      base.message = canUseLife
        ? 'You were eliminated — arena_extra_life can bring you back before the next question.'
        : seat?.alive
          ? 'Still alive. Next question shortly.'
          : 'Eliminated. You can still watch and chat.';
      return base;
    }

    base.message = `Phase: ${round.currentPhase}`;
    return base;
  }

  chat(playerId: string, text: string): ChatMessage {
    return this.requireRound().say(playerId, text);
  }

  chatLog(limit = 50): ChatMessage[] {
    return this.round?.chatLog(limit) ?? [];
  }

  refundsOwed(): readonly LateArrival[] {
    return this.round?.refundsOwed() ?? [];
  }

  // ---- leaderboard ---------------------------------------------------------

  /**
   * The leaderboard is the actual product. A trivia night is the delivery
   * mechanism; this table is what it produces.
   */
  leaderboard(opts: { kind?: PlayerKind; minRounds?: number } = {}): LeaderboardRow[] {
    const minRounds = opts.minRounds ?? 1;
    return this.store
      .allPlayers()
      .filter((p) => (opts.kind ? p.kind === opts.kind : true))
      .filter((p) => p.stats.roundsPlayed >= minRounds)
      .map((p) => ({
        handle: p.handle,
        kind: p.kind,
        modelId: p.modelId ?? null,
        elo: Math.round(p.elo),
        rounds: p.stats.roundsPlayed,
        wins: p.stats.roundsWon,
        accuracy:
          p.stats.questionsSeen > 0
            ? Math.round((p.stats.questionsCorrect / p.stats.questionsSeen) * 1000) / 10
            : 0,
        meanLatencyMs:
          p.stats.meanCorrectLatencyMs === null ? null : Math.round(p.stats.meanCorrectLatencyMs),
        satsStaked: p.stats.satsStaked,
        satsWon: p.stats.satsWon,
        netSats: p.stats.satsWon - p.stats.satsStaked,
      }))
      .sort((a, b) => b.elo - a.elo || b.netSats - a.netSats);
  }

  roundIds(): string[] {
    return this.store.listRounds();
  }

  summary(roundId: string): RoundSummary | null {
    return this.store.readSummary(roundId);
  }

  rolloverSats(): Sats {
    return this.store.getRollover();
  }
}

export interface LeaderboardRow {
  handle: string;
  kind: PlayerKind;
  modelId: string | null;
  elo: number;
  rounds: number;
  wins: number;
  accuracy: number;
  meanLatencyMs: number | null;
  satsStaked: Sats;
  satsWon: Sats;
  netSats: Sats;
}

export type { PackError };
