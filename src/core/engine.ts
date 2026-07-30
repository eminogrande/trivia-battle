/**
 * The round engine: one show, start to settlement.
 *
 * Shape of a round, borrowed straight from HQ Trivia and then adapted for money
 * that moves as part of the answer:
 *
 *   lobby → (question → interlude)×N → settling → final
 *
 * Two things are load-bearing and worth stating up front.
 *
 * First, the arena never decides who answered first. The rail does, by reporting
 * when money arrived, and the engine only sorts what it is handed. There is no
 * code path where a request's processing order can influence a result.
 *
 * Second, the next question's payment targets are minted during the *interlude*,
 * not when the question opens. HQ used its interludes for host banter; we use them
 * for invoice minting. It matters because minting is the one slow step in the loop,
 * and doing it at open time would hand an advantage to whoever the mint loop
 * happened to reach first.
 */

import { commitQuestion } from './packs.js';
import { answerCommitment, salt as randomSalt, uid } from './ids.js';
import { correctAnswerText, grade, isChoice } from './graders.js';
import { ReceiptLog } from './receipts.js';
import {
  applyQuestionPoints,
  assignArrivalRanks,
  computePot,
  DEFAULT_POINTS,
  fastestCorrectLatency,
  splitPot,
  type PointsConfig,
} from './scoring.js';
import { eloDeltas, updateElo } from './elo.js';
import { elapsedMs, type Clock } from './clock.js';
import type { Rail } from '../rails/rail.js';
import type {
  ChatMessage,
  OpenQuestion,
  PaymentTarget,
  Payout,
  Player,
  QuestionResult,
  QuestionSpec,
  RoundConfig,
  RoundPhase,
  RoundSummary,
  Sats,
  SeatedPlayer,
  SettlementEvent,
  Submission,
  TargetBinding,
} from './types.js';

export interface RoundDeps {
  clock: Clock;
  rail: Rail;
  /** Resolve a player record, for wallet lookups and Elo seeding. */
  getPlayer: (id: string) => Player | undefined;
  /** Called for every receipt so the caller can persist as the round runs. */
  onReceipt?: (roundId: string, receipt: ReturnType<ReceiptLog['append']>) => void;
  logKey?: string;
  points?: PointsConfig;
  /** Sats carried in from a previous wipeout. */
  rolledInSats?: Sats;
}

/** A payment that arrived after its question closed. Owed a refund, not a score. */
export interface LateArrival {
  targetId: string;
  playerId: string;
  questionId: string;
  amountSats: Sats;
  lateByMs: number;
  ref: string;
}

export class RoundError extends Error {}

export class Round {
  readonly id: string;
  readonly config: RoundConfig;
  readonly log: ReceiptLog;

  private phase: RoundPhase = 'lobby';
  private seq = 0;
  private readonly waiters: Array<() => void> = [];

  private readonly seats = new Map<string, SeatedPlayer>();
  /** Ante targets by player, minted on request during the lobby. */
  private readonly anteTargets = new Map<string, PaymentTarget>();
  private readonly settledAntes = new Set<string>();

  private readonly questions: QuestionSpec[];
  private questionIndex = -1;
  private open: OpenQuestion | null = null;
  /** Arrivals for the currently open question, in the order the rail reported them. */
  private arrivals: SettlementEvent[] = [];
  /** playerId -> targetId, so a second payment from the same player is ignored. */
  private lockedIn = new Map<string, string>();
  /** Free-form commitments for the open question: playerId -> {hash, target}. */
  private commitments = new Map<string, { answerSha256: string; target: PaymentTarget }>();
  /**
   * Blitz only: set once a *correct* answer has arrived, which is what ends the
   * question. A fast wrong answer must not end it — "first to solve it" means first
   * to solve it, not first to pay.
   */
  private blitzSolved = false;
  /** Revealed answers for the open question. */
  private reveals = new Map<string, { answer: string; nonce: string }>();

  private readonly results: QuestionResult[] = [];
  private readonly lateArrivals: LateArrival[] = [];
  private readonly chat: ChatMessage[] = [];
  /** Pre-minted targets for the question after the current one. */
  private nextTargets: Map<string, PaymentTarget[]> | null = null;
  private nextTargetsForQuestionId: string | null = null;

  private startedAt: string;
  private summary: RoundSummary | null = null;
  private aborted = false;

  constructor(config: RoundConfig, questions: QuestionSpec[], private readonly deps: RoundDeps) {
    if (questions.length === 0) throw new RoundError('a round needs at least one question');
    if (config.format === 'blitz' && questions.length !== 1) {
      throw new RoundError('blitz rounds are exactly one question');
    }
    this.id = uid('rnd');
    this.config = config;
    this.questions = questions;
    this.log = new ReceiptLog(deps.logKey ?? 'arena-dev-log-key');
    this.startedAt = deps.clock.iso();
    this.receipt('round.open', {
      roundId: this.id,
      config: config as unknown as Record<string, unknown>,
      questionCount: questions.length,
      railResolutionMs: deps.rail.resolutionMs,
    });
    deps.rail.onSettlement((e) => this.onSettlement(e));
  }

  // ---- observable state -----------------------------------------------------

  get currentPhase(): RoundPhase {
    return this.phase;
  }

  get currentSeq(): number {
    return this.seq;
  }

  get openQuestion(): OpenQuestion | null {
    return this.open;
  }

  get questionTotal(): number {
    return this.questions.length;
  }

  get finalSummary(): RoundSummary | null {
    return this.summary;
  }

  get potSoFar(): Sats {
    return computePot({
      anteSats: this.config.anteSats,
      seatedCount: this.seats.size,
      submissionCount: this.results.reduce((n, r) => n + r.submissions.length, 0),
      submitFeeSats: this.config.submitFeeSats,
      rake: this.config.rake,
      rolledInSats: this.deps.rolledInSats ?? 0,
    }).potSats;
  }

  seat(playerId: string): SeatedPlayer | undefined {
    return this.seats.get(playerId);
  }

  allSeats(): SeatedPlayer[] {
    return [...this.seats.values()];
  }

  aliveSeats(): SeatedPlayer[] {
    return this.allSeats().filter((s) => s.alive);
  }

  /**
   * Seats that are out but could come back this interlude by spending an extra
   * life. They matter in two places: the show must not end while someone can still
   * revive, and their next-question targets must be minted in advance — a player
   * who revives and then finds they have nothing to pay has been cheated out of
   * the life they spent.
   */
  revivableSeats(): SeatedPlayer[] {
    if (!this.config.extraLivesEnabled) return [];
    return this.allSeats().filter(
      (s) =>
        !s.alive &&
        !s.extraLifeUsed &&
        (this.deps.getPlayer(s.playerId)?.extraLives ?? 0) > 0,
    );
  }

  /** Everyone who might answer the next question: still standing, or able to revive. */
  private eligibleForNextQuestion(): SeatedPlayer[] {
    if (this.config.format !== 'show') return this.allSeats();
    const seen = new Set<string>();
    return [...this.aliveSeats(), ...this.revivableSeats()].filter((s) => {
      if (seen.has(s.playerId)) return false;
      seen.add(s.playerId);
      return true;
    });
  }

  resultsSoFar(): readonly QuestionResult[] {
    return this.results;
  }

  refundsOwed(): readonly LateArrival[] {
    return this.lateArrivals;
  }

  chatLog(limit = 50): ChatMessage[] {
    return this.chat.slice(-limit);
  }

  /** Bump the state sequence and wake everyone blocked in `arena_watch`. */
  private bump(): void {
    this.seq++;
    const waiters = this.waiters.splice(0);
    for (const w of waiters) w();
  }

  /**
   * Resolve as soon as the round's state sequence moves past `sinceSeq`, or after
   * `timeoutMs`. This is how a blocking MCP `arena_watch` gets a question the
   * instant it opens instead of on the next poll.
   */
  async waitForChange(sinceSeq: number, timeoutMs: number): Promise<void> {
    if (this.seq > sinceSeq) return;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      this.waiters.push(finish);
      void this.deps.clock.sleep(timeoutMs).then(finish);
    });
  }

  // ---- lobby ----------------------------------------------------------------

  /**
   * Hand a player the ante target they must pay to take a seat. Idempotent: asking
   * twice returns the same target, because minting a second one would let a player
   * pay twice and stake sats for one seat.
   */
  async anteTarget(playerId: string): Promise<PaymentTarget> {
    if (this.phase !== 'lobby') throw new RoundError(`lobby is closed (phase: ${this.phase})`);
    const existing = this.anteTargets.get(playerId);
    if (existing) return existing;
    if (this.seats.size + this.anteTargets.size > this.config.maxPlayers) {
      throw new RoundError(`round is full (${this.config.maxPlayers} seats)`);
    }
    const t = await this.deps.rail.mint({
      playerId,
      questionId: '@ante',
      amountSats: this.config.anteSats,
      memo: `arena ${this.id} ante`,
      binding: { kind: 'option', optionIndex: -1 },
      ttlSec: Math.max(this.config.lobbySec * 2, 600),
    });
    this.anteTargets.set(playerId, t);
    return t;
  }

  private seatPlayer(playerId: string, anteTargetId: string): void {
    if (this.seats.has(playerId)) return;
    const player = this.deps.getPlayer(playerId);
    const seat: SeatedPlayer = {
      playerId,
      handle: player?.handle ?? playerId,
      kind: player?.kind ?? 'agent',
      ...(player?.modelId ? { modelId: player.modelId } : {}),
      anteTargetId,
      seatedAt: this.deps.clock.iso(),
      alive: true,
      extraLifeUsed: false,
      points: 0,
      correctCount: 0,
    };
    this.seats.set(playerId, seat);
    this.settledAntes.add(playerId);
    this.receipt('player.seated', {
      playerId,
      handle: seat.handle,
      kind: seat.kind,
      modelId: seat.modelId ?? null,
      anteTargetId,
      anteSats: this.config.anteSats,
    });
    this.bump();
  }

  isSeated(playerId: string): boolean {
    return this.seats.has(playerId);
  }

  // ---- the show loop --------------------------------------------------------

  /**
   * Run the whole round. Resolves with the summary once payouts are computed.
   *
   * The loop is intentionally linear and awaits real time between phases: players
   * are remote agents whose only handle on the round is `arena_watch`, so the
   * phases have to actually last long enough to be observed.
   */
  async run(): Promise<RoundSummary> {
    await this.deps.rail.start();
    try {
      await this.runLobby();
      if (this.aborted) return this.abortSummary('aborted before start');
      if (this.seats.size < this.config.minPlayers) {
        return this.abortSummary(
          `not enough players: ${this.seats.size} seated, ${this.config.minPlayers} required`,
        );
      }

      // Mint question 1's targets while the lobby drains.
      await this.premintFor(0);

      for (let i = 0; i < this.questions.length; i++) {
        if (this.aborted) break;
        await this.openQuestionAt(i);
        await this.awaitQuestionWindow();
        const result = await this.closeQuestion();
        this.results.push(result);

        const isLast = i === this.questions.length - 1;
        if (isLast) {
          this.setPhase('interlude');
          this.bump();
          break;
        }

        this.setPhase('interlude');
        this.bump();
        // Banter time, and mint time. Both happen even when the field has been
        // wiped out, because the interlude is exactly when an extra life gets spent
        // and the revived player needs targets waiting for them.
        await Promise.all([
          this.deps.clock.sleep(this.config.interludeSec * 1000),
          this.premintFor(i + 1),
        ]);

        // Only now is a wipeout final: the interlude has been and gone, so anyone
        // holding an extra life has had their chance to use it.
        if (this.config.format === 'show' && this.aliveSeats().length === 0) break;
      }

      return await this.settle();
    } finally {
      await this.deps.rail.stop().catch(() => {});
    }
  }

  private async runLobby(): Promise<void> {
    this.setPhase('lobby');
    this.bump();
    // Round to whole nanoseconds: a fractional lobbySec is legitimate (tests and
    // fast benchmark sweeps use sub-second lobbies) and BigInt() rejects it.
    const endAt =
      this.deps.clock.nanos() + BigInt(Math.round(this.config.lobbySec * 1_000_000_000));
    // Poll in slices rather than one long sleep so a full lobby can start early —
    // HQ's countdown was fixed, but nothing is gained by making a full field wait.
    while (!this.aborted && this.deps.clock.nanos() < endAt) {
      if (this.seats.size >= this.config.maxPlayers) break;
      await this.deps.clock.sleep(Math.min(250, this.config.lobbySec * 1000));
      if (this.seats.size >= this.config.maxPlayers) break;
    }
  }

  /** Mint every seated player's targets for question `index`, concurrently. */
  private async premintFor(index: number): Promise<void> {
    const spec = this.questions[index];
    if (!spec) return;
    if (!isChoice(spec.grader)) {
      // Free-form: the target is bound to the answer hash, so it can only be minted
      // once the player commits. Nothing to pre-mint.
      this.nextTargets = new Map();
      this.nextTargetsForQuestionId = spec.id;
      return;
    }
    const options = spec.grader.options;
    const eligible = this.eligibleForNextQuestion();
    const minted = new Map<string, PaymentTarget[]>();

    await Promise.all(
      eligible.map(async (seat) => {
        const targets = await Promise.all(
          options.map((_, optionIndex) =>
            this.deps.rail.mint({
              playerId: seat.playerId,
              questionId: spec.id,
              amountSats: this.config.submitFeeSats,
              memo: `arena ${this.id} q${index + 1} ${String.fromCharCode(65 + optionIndex)}`,
              binding: { kind: 'option', optionIndex },
              ttlSec: Math.max(spec.timeLimitSec * 6, 120),
            }),
          ),
        );
        minted.set(seat.playerId, targets);
        for (const t of targets) {
          this.receipt('target.mint', {
            targetId: t.id,
            playerId: seat.playerId,
            questionId: spec.id,
            binding: t.binding as unknown as Record<string, unknown>,
            amountSats: t.amountSats,
            rail: t.rail,
            // The destination is the invoice/address itself. Logging it makes the
            // transcript independently checkable against the rail.
            destination: t.destination,
          });
        }
      }),
    );
    this.nextTargets = minted;
    this.nextTargetsForQuestionId = spec.id;
  }

  private async openQuestionAt(index: number): Promise<void> {
    const spec = this.questions[index]!;
    const salt = randomSalt();
    const commitment = commitQuestion(spec, salt);

    // The commitment goes out before the prompt does, so the record shows the
    // question was fixed before anyone saw it.
    this.receipt('question.commit', { questionId: spec.id, index, commitment });

    if (this.nextTargetsForQuestionId !== spec.id || !this.nextTargets) {
      await this.premintFor(index);
    }

    const openedAt = this.deps.clock.nanos();
    const closesAt = new Date(
      new Date(this.deps.clock.iso()).getTime() + spec.timeLimitSec * 1000,
    ).toISOString();

    this.open = {
      spec,
      index,
      commitment,
      salt,
      openedAt,
      openedAtIso: this.deps.clock.iso(),
      closesAtIso: closesAt,
      targets: this.nextTargets ?? new Map(),
    };
    this.nextTargets = null;
    this.nextTargetsForQuestionId = null;
    this.arrivals = [];
    this.lockedIn = new Map();
    this.commitments = new Map();
    this.reveals = new Map();
    this.blitzSolved = false;
    this.questionIndex = index;

    this.receipt('question.open', {
      questionId: spec.id,
      index,
      category: spec.category,
      difficulty: spec.difficulty,
      timeLimitSec: spec.timeLimitSec,
      // The prompt is in the clear here: the commitment above already froze it.
      prompt: spec.prompt,
      options: isChoice(spec.grader) ? spec.grader.options : null,
      eligible: (this.config.format === 'show' ? this.aliveSeats() : this.allSeats()).map(
        (s) => s.playerId,
      ),
      // Recorded separately so the transcript shows a revived player was always
      // entitled to answer, rather than looking like a late addition.
      mintedFor: [...this.open.targets.keys()],
    });
    this.setPhase('question');
    this.bump();
  }

  private async awaitQuestionWindow(): Promise<void> {
    const q = this.open;
    if (!q) return;
    const deadline = q.openedAt + BigInt(Math.round(q.spec.timeLimitSec * 1000)) * 1_000_000n;
    const eligible = this.config.format === 'show' ? this.aliveSeats() : this.allSeats();

    while (!this.aborted && this.deps.clock.nanos() < deadline) {
      // Blitz is first-correct-takes-all, so the question ends when someone has
      // actually solved it — not merely when someone has paid. A player who pays a
      // wrong answer in 80ms does not get to end everyone else's round.
      if (this.config.format === 'blitz' && this.blitzSolved) {
        // Give the rest of the rail's resolution window a chance to land, so a
        // genuine photo-finish is scored as the tie it is rather than as a loss
        // for whoever the stream yielded second.
        await this.deps.clock.sleep(this.deps.rail.resolutionMs);
        break;
      }
      // Everyone still in has locked an answer: no point burning the clock.
      if (this.lockedIn.size >= eligible.length && eligible.length > 0) {
        await this.deps.clock.sleep(this.deps.rail.resolutionMs);
        break;
      }
      const remainMs = Number(deadline - this.deps.clock.nanos()) / 1_000_000;
      await this.deps.clock.sleep(Math.max(1, Math.min(50, remainMs)));
    }
  }

  // ---- submissions ----------------------------------------------------------

  /**
   * A payment arrived. This is the only place a submission can be created, and it
   * runs synchronously off the rail's callback so nothing between the rail and the
   * ordering record can introduce delay.
   */
  private onSettlement(e: SettlementEvent): void {
    // Ante settlement during the lobby.
    for (const [playerId, t] of this.anteTargets) {
      if (t.id === e.targetId) {
        if (!this.settledAntes.has(playerId)) this.seatPlayer(playerId, t.id);
        return;
      }
    }

    const q = this.open;
    if (!q || this.phase !== 'question') {
      // Late: the window shut before the money landed. Owed a refund; the arena
      // will not score it, because scoring it would mean the deadline was fiction.
      this.recordLate(e);
      return;
    }

    const target = this.findTarget(q, e.targetId);
    if (!target) {
      this.recordLate(e);
      return;
    }
    // First payment locks the answer in. HQ had no takebacks and neither does this;
    // a second payment from the same player in the same question is a refund case.
    if (this.lockedIn.has(target.playerId)) {
      this.recordLate(e, 'duplicate submission');
      return;
    }
    const seat = this.seats.get(target.playerId);
    if (!seat) {
      this.recordLate(e, 'not seated');
      return;
    }
    if (this.config.format === 'show' && !seat.alive) {
      this.recordLate(e, 'already eliminated');
      return;
    }

    this.lockedIn.set(target.playerId, target.id);
    this.arrivals.push(e);
    this.receipt(
      'payment.observed',
      {
        targetId: e.targetId,
        playerId: target.playerId,
        questionId: q.spec.id,
        binding: target.binding as unknown as Record<string, unknown>,
        amountSats: e.amountSats,
        rail: e.rail,
        ref: e.ref,
        latencyMs: round3(elapsedMs(q.openedAt, e.observedAt)),
      },
      e.observedAt,
      e.observedAtIso,
    );
    this.bump();

    // Blitz needs to know *now* whether the question has been solved, so grade this
    // one arrival immediately rather than waiting for close. Fire-and-forget: the
    // rail callback must not block, and the authoritative grading still happens in
    // closeQuestion for every submission.
    if (this.config.format === 'blitz' && !this.blitzSolved) {
      void this.gradeArrivalForBlitz(q, target);
    }
  }

  private async gradeArrivalForBlitz(q: OpenQuestion, target: PaymentTarget): Promise<void> {
    try {
      const { answer } = this.resolveAnswer(q, target);
      // A free-form answer may not be revealed yet. The reveal will not retrigger
      // this, so fall back to the window expiring — which is correct, because an
      // unrevealed payment is not a solution.
      if (answer === null) return;
      const res = await grade(q.spec.grader, answer);
      if (res.correct && this.open === q) {
        this.blitzSolved = true;
        this.bump();
      }
    } catch (err) {
      process.stderr.write(`[round ${this.id}] blitz pre-grade failed: ${String(err)}\n`);
    }
  }

  private recordLate(e: SettlementEvent, why = 'after close'): void {
    const q = this.open;
    const target = q ? this.findTarget(q, e.targetId) : undefined;
    const lastResult = this.results[this.results.length - 1];
    this.lateArrivals.push({
      targetId: e.targetId,
      playerId: target?.playerId ?? 'unknown',
      questionId: target?.questionId ?? lastResult?.questionId ?? 'unknown',
      amountSats: e.amountSats,
      lateByMs: q ? round3(elapsedMs(q.openedAt, e.observedAt)) : 0,
      ref: e.ref,
    });
    process.stderr.write(
      `[round ${this.id}] unscored payment ${e.targetId} (${why}), ${e.amountSats} sats owed back\n`,
    );
  }

  private findTarget(q: OpenQuestion, targetId: string): PaymentTarget | undefined {
    for (const list of q.targets.values()) {
      const hit = list.find((t) => t.id === targetId);
      if (hit) return hit;
    }
    for (const c of this.commitments.values()) {
      if (c.target.id === targetId) return c.target;
    }
    return undefined;
  }

  /** Targets a player can pay right now, for the open question. */
  targetsFor(playerId: string): PaymentTarget[] {
    const q = this.open;
    if (!q) return [];
    const pre = q.targets.get(playerId);
    if (pre?.length) return pre;
    const committed = this.commitments.get(playerId);
    return committed ? [committed.target] : [];
  }

  hasLockedIn(playerId: string): boolean {
    return this.lockedIn.has(playerId);
  }

  /**
   * Free-form questions: commit to an answer hash, receive the target bound to it.
   *
   * Binding the target to the hash is what keeps a free-form question honest. The
   * player cannot pay first and decide the answer afterwards, because the money went
   * to an address that only exists for that one answer.
   */
  async commit(playerId: string, answerSha256: string): Promise<PaymentTarget> {
    const q = this.open;
    if (!q || this.phase !== 'question') throw new RoundError('no question is open');
    if (isChoice(q.spec.grader)) {
      throw new RoundError('this question has pre-minted option targets — pay one of those instead');
    }
    if (!/^[0-9a-f]{64}$/.test(answerSha256)) {
      throw new RoundError('answerSha256 must be 64 lowercase hex chars');
    }
    const seat = this.seats.get(playerId);
    if (!seat) throw new RoundError('not seated in this round');
    if (this.config.format === 'show' && !seat.alive) throw new RoundError('already eliminated');
    const existing = this.commitments.get(playerId);
    if (existing) {
      if (existing.answerSha256 !== answerSha256) {
        throw new RoundError('already committed to a different answer this question');
      }
      return existing.target;
    }
    const binding: TargetBinding = { kind: 'commitment', answerSha256 };
    const target = await this.deps.rail.mint({
      playerId,
      questionId: q.spec.id,
      amountSats: this.config.submitFeeSats,
      memo: `arena ${this.id} q${q.index + 1} commit ${answerSha256.slice(0, 12)}`,
      binding,
      ttlSec: Math.max(q.spec.timeLimitSec * 6, 120),
    });
    this.commitments.set(playerId, { answerSha256, target });
    this.receipt('target.mint', {
      targetId: target.id,
      playerId,
      questionId: q.spec.id,
      binding: binding as unknown as Record<string, unknown>,
      amountSats: target.amountSats,
      rail: target.rail,
      destination: target.destination,
    });
    return target;
  }

  /**
   * Reveal a committed answer. Can be called any time before the question closes;
   * a missing or mismatched reveal is scored as wrong, since the payment proved
   * *when* but only the reveal proves *what*.
   */
  reveal(playerId: string, answer: string, nonce: string): { accepted: boolean; reason?: string } {
    const q = this.open;
    if (!q || this.phase !== 'question') return { accepted: false, reason: 'no question is open' };
    const c = this.commitments.get(playerId);
    if (!c) return { accepted: false, reason: 'nothing committed this question' };
    const expect = answerCommitment(answer, nonce);
    if (expect !== c.answerSha256) {
      return { accepted: false, reason: 'answer+nonce do not hash to your commitment' };
    }
    this.reveals.set(playerId, { answer, nonce });
    this.receipt('answer.reveal', {
      playerId,
      questionId: q.spec.id,
      answerSha256: c.answerSha256,
      answer,
    });
    // On a free-form blitz the payment landed before the answer was known, so the
    // arrival-time grade came back null. The reveal is the first moment the arena can
    // tell whether the question has been solved.
    if (this.config.format === 'blitz' && !this.blitzSolved && this.lockedIn.has(playerId)) {
      void this.gradeArrivalForBlitz(q, c.target);
    }
    return { accepted: true };
  }

  /** Spend an extra life to survive the question just closed. HQ's referral perk. */
  useExtraLife(playerId: string): { ok: boolean; reason?: string } {
    if (!this.config.extraLivesEnabled) return { ok: false, reason: 'extra lives are off this round' };
    if (this.phase !== 'interlude') return { ok: false, reason: 'only usable between questions' };
    const seat = this.seats.get(playerId);
    if (!seat) return { ok: false, reason: 'not seated' };
    if (seat.alive) return { ok: false, reason: 'you are still alive' };
    if (seat.extraLifeUsed) return { ok: false, reason: 'one extra life per round' };
    const player = this.deps.getPlayer(playerId);
    if (!player || player.extraLives <= 0) return { ok: false, reason: 'no extra lives held' };

    seat.alive = true;
    seat.extraLifeUsed = true;
    delete seat.eliminatedOnQuestion;
    const lastResult = this.results[this.results.length - 1];
    if (lastResult) {
      lastResult.eliminated = lastResult.eliminated.filter((id) => id !== playerId);
      if (!lastResult.survivors.includes(playerId)) lastResult.survivors.push(playerId);
    }
    this.receipt('extralife.used', { playerId, questionId: lastResult?.questionId ?? null });
    this.bump();
    return { ok: true };
  }

  say(playerId: string, text: string): ChatMessage {
    const seat = this.seats.get(playerId);
    const player = this.deps.getPlayer(playerId);
    const msg: ChatMessage = {
      at: this.deps.clock.iso(),
      handle: seat?.handle ?? player?.handle ?? 'anon',
      kind: seat?.kind ?? player?.kind ?? 'agent',
      alive: seat?.alive ?? false,
      text: text.slice(0, 280),
    };
    this.chat.push(msg);
    if (this.chat.length > 500) this.chat.splice(0, this.chat.length - 500);
    this.bump();
    return msg;
  }

  // ---- closing a question ---------------------------------------------------

  private async closeQuestion(): Promise<QuestionResult> {
    const q = this.open;
    if (!q) throw new RoundError('no question to close');
    const closedAt = this.deps.clock.nanos();

    // Freeze the arrival set before grading. Anything the rail reports from here
    // is late by definition.
    const arrivals = this.arrivals;
    this.arrivals = [];
    this.setPhase('interlude');

    const submissions: Submission[] = [];
    for (const e of arrivals) {
      const target = this.findTarget(q, e.targetId);
      if (!target) continue;
      const { answer, revealMismatch } = this.resolveAnswer(q, target);
      const sub: Submission = {
        playerId: target.playerId,
        questionId: q.spec.id,
        targetId: target.id,
        binding: target.binding,
        answer,
        latencyMs: round3(elapsedMs(q.openedAt, e.observedAt)),
        arrivalRank: 0,
        correct: null,
        amountSats: e.amountSats,
        settlement: e,
        ...(revealMismatch ? { revealMismatch: true } : {}),
      };
      submissions.push(sub);
    }

    // Ordering, honestly: arrivals the rail cannot separate share a rank.
    const ranked = assignArrivalRanks(submissions, this.deps.rail.resolutionMs);

    for (const sub of ranked) {
      if (sub.answer === null) {
        sub.correct = false;
        continue;
      }
      const res = await grade(q.spec.grader, sub.answer);
      sub.correct = res.correct;
    }

    const eligible = this.config.format === 'show' ? this.aliveSeats() : this.allSeats();
    const answeredIds = new Set(ranked.map((s) => s.playerId));
    const eliminated: string[] = [];

    if (this.config.format === 'show') {
      for (const seat of eligible) {
        const sub = ranked.find((s) => s.playerId === seat.playerId);
        // Wrong answer or no answer at all: out. HQ treated a timeout and a wrong
        // answer identically, and so does this.
        if (!sub || !sub.correct) {
          seat.alive = false;
          seat.eliminatedOnQuestion = q.spec.id;
          eliminated.push(seat.playerId);
          this.receipt('player.eliminated', {
            playerId: seat.playerId,
            questionId: q.spec.id,
            reason: sub ? 'wrong answer' : 'no answer',
          });
        }
      }
    }

    applyQuestionPoints(this.seats, {
      questionId: q.spec.id,
      index: q.index,
      prompt: q.spec.prompt,
      correctAnswer: correctAnswerText(q.spec.grader),
      options: isChoice(q.spec.grader) ? q.spec.grader.options : null,
      commitment: q.commitment,
      salt: q.salt,
      submissions: ranked,
      distribution: null,
      eliminated,
      survivors: [],
      wipeout: false,
    }, this.deps.points ?? DEFAULT_POINTS);

    const distribution = this.config.savageMode ? null : this.buildDistribution(q, ranked);
    const survivors =
      this.config.format === 'show'
        ? this.aliveSeats().map((s) => s.playerId)
        : this.allSeats().map((s) => s.playerId);

    const result: QuestionResult = {
      questionId: q.spec.id,
      index: q.index,
      prompt: q.spec.prompt,
      correctAnswer: correctAnswerText(q.spec.grader),
      options: isChoice(q.spec.grader) ? q.spec.grader.options : null,
      commitment: q.commitment,
      salt: q.salt,
      submissions: ranked,
      distribution,
      eliminated,
      survivors,
      wipeout: ranked.every((s) => !s.correct),
    };

    this.receipt(
      'question.close',
      {
        questionId: q.spec.id,
        index: q.index,
        // Revealing the salt here is what makes the earlier commitment meaningful.
        salt: q.salt,
        commitment: q.commitment,
        correctAnswer: result.correctAnswer,
        submissions: ranked.map((s) => ({
          playerId: s.playerId,
          answer: s.answer,
          correct: s.correct,
          latencyMs: s.latencyMs,
          arrivalRank: s.arrivalRank,
          ref: s.settlement.ref,
        })),
        noAnswer: eligible.filter((s) => !answeredIds.has(s.playerId)).map((s) => s.playerId),
        eliminated,
        survivorCount: survivors.length,
      },
      closedAt,
    );

    // Hold the targets open briefly so genuinely late money is captured as a
    // refund rather than vanishing into the rail.
    const graceMs = Math.max(this.deps.rail.resolutionMs * 4, 250);
    void this.deps.clock.sleep(graceMs).then(() => {
      for (const list of q.targets.values()) for (const t of list) this.deps.rail.release(t.id);
      for (const c of this.commitments.values()) this.deps.rail.release(c.target.id);
    });

    this.open = null;
    this.bump();
    return result;
  }

  private resolveAnswer(
    q: OpenQuestion,
    target: PaymentTarget,
  ): { answer: string | null; revealMismatch?: boolean } {
    if (target.binding.kind === 'option') {
      if (!isChoice(q.spec.grader)) return { answer: null };
      const text = q.spec.grader.options[target.binding.optionIndex];
      return { answer: text ?? null };
    }
    const revealed = this.reveals.get(target.playerId);
    if (!revealed) {
      // Paid but never revealed: they proved they were fast without proving they
      // were right. Scored wrong, stake kept — otherwise a player could pay early
      // on every question and only reveal when they liked the odds.
      return { answer: null, revealMismatch: true };
    }
    return { answer: revealed.answer };
  }

  private buildDistribution(q: OpenQuestion, subs: Submission[]): number[] | null {
    if (!isChoice(q.spec.grader)) return null;
    const counts = new Array(q.spec.grader.options.length).fill(0) as number[];
    for (const s of subs) {
      if (s.binding.kind === 'option' && counts[s.binding.optionIndex] !== undefined) {
        counts[s.binding.optionIndex]!++;
      }
    }
    return counts;
  }

  // ---- settlement -----------------------------------------------------------

  private async settle(): Promise<RoundSummary> {
    this.setPhase('settling');
    this.bump();

    const submissionCount = this.results.reduce((n, r) => n + r.submissions.length, 0);
    const { potSats, rakeSats } = computePot({
      anteSats: this.config.anteSats,
      seatedCount: this.seats.size,
      submissionCount,
      submitFeeSats: this.config.submitFeeSats,
      rake: this.config.rake,
      rolledInSats: this.deps.rolledInSats ?? 0,
    });

    const winners = this.determineWinners();
    let payouts: Payout[] = [];
    let rolledOverSats = 0;

    if (winners.length === 0) {
      // Nobody cleared it. HQ's answer was to roll the prize into the next show,
      // and that jackpot ratchet is a large part of why people showed up.
      if (this.config.rollover) {
        rolledOverSats = potSats;
      } else {
        payouts = this.allSeats().map((s) => ({
          playerId: s.playerId,
          handle: s.handle,
          amountSats: 0,
          share: 0,
          reason: 'wipeout, no rollover configured — antes refundable by the operator',
          ref: null,
        }));
      }
    } else {
      const split = splitPot(
        potSats,
        winners.map((w) => ({ playerId: w.playerId, handle: w.handle, points: w.points })),
        this.config.payout,
      );
      payouts = await Promise.all(
        split.map(async (s) => {
          const player = this.deps.getPlayer(s.playerId);
          const res = await this.deps.rail.payout({
            playerId: s.playerId,
            wallet: player?.wallet,
            amountSats: s.amountSats,
            memo: `arena ${this.id} payout`,
          });
          const payout: Payout = {
            playerId: s.playerId,
            handle: s.handle,
            amountSats: s.amountSats,
            share: s.share,
            reason: res.ok ? 'paid' : (res.error ?? 'payout failed'),
            ref: res.ref,
          };
          this.receipt('payout', {
            playerId: s.playerId,
            amountSats: s.amountSats,
            share: s.share,
            ok: res.ok,
            ref: res.ref,
            note: res.error ?? null,
          });
          return payout;
        }),
      );
    }

    const participantIds = this.allSeats().map((s) => s.playerId);
    const before = new Map(
      participantIds.map((id) => [id, this.deps.getPlayer(id)?.elo ?? 1200] as const),
    );
    const after = updateElo(before, this.results, participantIds);

    const summary: RoundSummary = {
      roundId: this.id,
      config: this.config,
      startedAt: this.startedAt,
      endedAt: this.deps.clock.iso(),
      potSats,
      rakeSats,
      rolledOverSats,
      seats: this.allSeats(),
      results: this.results,
      payouts,
      transcriptHash: '',
      eloDeltas: eloDeltas(before, after),
    };

    this.receipt('round.final', {
      roundId: this.id,
      potSats,
      rakeSats,
      rolledOverSats,
      winners: payouts.map((p) => ({ handle: p.handle, amountSats: p.amountSats })),
      refundsOwed: this.lateArrivals.length,
      eloDeltas: summary.eloDeltas,
    });
    // The head hash after the final receipt commits to every event in the round.
    summary.transcriptHash = this.log.transcriptHash;

    this.summary = summary;
    this.setPhase('final');
    this.bump();
    return summary;
  }

  /**
   * Who gets paid.
   *
   * `show`: everyone still standing after the last question, as in HQ.
   * `blitz`: the fastest correct answer, ties included.
   * `gauntlet`: everyone who got at least one right, weighted by points.
   */
  private determineWinners(): Array<{ playerId: string; handle: string; points: number }> {
    if (this.config.format === 'show') {
      return this.aliveSeats().map((s) => ({
        playerId: s.playerId,
        handle: s.handle,
        points: s.points,
      }));
    }
    if (this.config.format === 'blitz') {
      const subs = this.results[0]?.submissions ?? [];
      const correct = subs.filter((s) => s.correct);
      if (correct.length === 0) return [];
      const bestRank = Math.min(...correct.map((s) => s.arrivalRank));
      return correct
        .filter((s) => s.arrivalRank === bestRank)
        .map((s) => {
          const seat = this.seats.get(s.playerId);
          return { playerId: s.playerId, handle: seat?.handle ?? s.playerId, points: 1 };
        });
    }
    return this.allSeats()
      .filter((s) => s.correctCount > 0)
      .map((s) => ({ playerId: s.playerId, handle: s.handle, points: s.points }));
  }

  abort(reason: string): void {
    this.aborted = true;
    this.receipt('round.final', { roundId: this.id, aborted: true, reason });
    this.setPhase('aborted');
    this.bump();
  }

  private abortSummary(reason: string): RoundSummary {
    const summary: RoundSummary = {
      roundId: this.id,
      config: this.config,
      startedAt: this.startedAt,
      endedAt: this.deps.clock.iso(),
      potSats: 0,
      rakeSats: 0,
      // Antes already paid are owed back; the operator settles them from the
      // refund list rather than the arena silently keeping them.
      rolledOverSats: 0,
      seats: this.allSeats(),
      results: this.results,
      payouts: this.allSeats().map((s) => ({
        playerId: s.playerId,
        handle: s.handle,
        amountSats: this.config.anteSats,
        share: 0,
        reason: `round aborted (${reason}) — ante refundable`,
        ref: null,
      })),
      transcriptHash: '',
      eloDeltas: {},
    };
    this.receipt('round.final', { roundId: this.id, aborted: true, reason });
    summary.transcriptHash = this.log.transcriptHash;
    this.summary = summary;
    this.setPhase('aborted');
    this.bump();
    return summary;
  }

  // ---- plumbing -------------------------------------------------------------

  private setPhase(p: RoundPhase): void {
    this.phase = p;
  }

  private receipt(
    kind: Parameters<ReceiptLog['append']>[0],
    body: Record<string, unknown>,
    atNanos?: bigint,
    atIso?: string,
  ): void {
    const at = atNanos ?? this.deps.clock.nanos();
    const iso = atIso ?? this.deps.clock.iso();
    const r = this.log.append(kind, body, at, iso);
    this.deps.onReceipt?.(this.id, r);
  }

  /** Fastest correct latency for a question, for the post-question reveal. */
  fastestFor(questionId: string): { handle: string; latencyMs: number } | null {
    const result = this.results.find((r) => r.questionId === questionId);
    if (!result) return null;
    const fastest = fastestCorrectLatency(result.submissions);
    if (fastest === null) return null;
    const sub = result.submissions.find((s) => s.correct && s.latencyMs === fastest);
    if (!sub) return null;
    return { handle: this.seats.get(sub.playerId)?.handle ?? sub.playerId, latencyMs: fastest };
  }
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
