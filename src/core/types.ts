/**
 * Core domain types for the Lightning Trivia Arena.
 *
 * The one idea everything else hangs off: a submission is not a message, it is a
 * payment. Each answer a player could give is bound to its own payment target,
 * so paying that target *is* answering. Ordering is therefore whatever order the
 * house's node saw money arrive — not whatever order an API server felt like
 * processing requests in.
 */

/** Satoshis. Integer, always. */
export type Sats = number;

/** Nanoseconds since the arena process's monotonic epoch. See core/clock.ts. */
export type Nanos = bigint;

export type PlayerKind = 'human' | 'model' | 'agent';

export type RailName = 'arkade' | 'lightning' | 'mock';

/** How a round decides who won. */
export type RoundFormat =
  /** HQ Trivia: 12 questions, sudden-death elimination, survivors split the pot. */
  | 'show'
  /** One question, winner-takes-all, first correct paid submission takes the pot. */
  | 'blitz'
  /** Every question scored, nobody eliminated. Best signal-per-sat for benchmarking. */
  | 'gauntlet';

export type Category = 'trivia' | 'math' | 'code' | 'logic' | 'mixed';

export interface Player {
  id: string;
  /** Display handle, unique per arena. HQ had usernames; keep the vibe. */
  handle: string;
  kind: PlayerKind;
  /**
   * For `kind: 'model'`, the model identifier under test, e.g. "claude-opus-5".
   * This is the column the whole benchmark hangs off, so it is required for models.
   */
  modelId?: string;
  /** Free-form label for the harness that drove the model (e.g. "claude-code", "openai-agents"). */
  harness?: string;
  /** Nuri wallet tuple, learned once via connect.nuri.com and then persisted. */
  wallet?: NuriWallet;
  createdAt: string;
  /** Extra lives held. HQ granted these by referral; see docs/HQ-TRIVIA-RESEARCH.md. */
  extraLives: number;
  elo: number;
  /** Lifetime counters, maintained by the store. */
  stats: PlayerStats;
}

export interface PlayerStats {
  roundsPlayed: number;
  roundsWon: number;
  questionsSeen: number;
  questionsCorrect: number;
  /** Sum of paid antes and submit fees, in sats. */
  satsStaked: Sats;
  /** Sum of payouts received, in sats. */
  satsWon: Sats;
  /** Mean time from question open to payment arrival, milliseconds, correct answers only. */
  meanCorrectLatencyMs: number | null;
}

/**
 * The public half of a Nuri passkey wallet. Everything here is safe to persist
 * and log: the PRF secret and private key never leave the connect.nuri.com
 * bridge browser.
 */
export interface NuriWallet {
  /** Passkey credential id, base64url. */
  credIdB64u: string;
  /** Compressed secp256k1 public key, 33 bytes hex — the Arkade client key. */
  clientPublicKey33Hex: string;
  /** Ethereum EOA derived from the same passkey, when the link returned one. */
  eoa?: string;
  /** Lightning address, when the wallet exposes one. */
  lightningAddress?: string;
  linkedAt: string;
}

/** A question as stored in a pack, before it is opened to players. */
export interface QuestionSpec {
  id: string;
  category: Category;
  /** 1 = easiest. HQ ramped difficulty across its 12; packs should too. */
  difficulty: number;
  prompt: string;
  grader: GraderSpec;
  /** Seconds players get once the question opens. HQ used 10. */
  timeLimitSec: number;
  /** Optional attribution / explanation revealed with the answer. */
  note?: string;
}

export type GraderSpec =
  | { kind: 'choice'; options: string[]; correctIndex: number }
  | { kind: 'exact'; accept: string[]; caseSensitive?: boolean }
  | { kind: 'numeric'; value: number; tolerance?: number }
  | {
      kind: 'code';
      language: 'python' | 'node';
      /** Each case is fed on stdin; stdout is compared trimmed. */
      cases: Array<{ stdin: string; stdout: string }>;
      timeoutMs?: number;
    };

export interface QuestionPack {
  id: string;
  name: string;
  category: Category;
  description?: string;
  questions: QuestionSpec[];
}

/**
 * A payment target: the thing a player pays in order to submit. For `choice`
 * questions the arena pre-mints one per (player, option) during the lobby so the
 * race has zero pre-payment round trips. For free-form questions it is minted
 * when the player commits to an answer hash.
 */
export interface PaymentTarget {
  id: string;
  rail: RailName;
  playerId: string;
  questionId: string;
  amountSats: Sats;
  /**
   * What paying this target asserts. For choice questions, the option index.
   * For free-form, the sha256 the player committed to.
   */
  binding: TargetBinding;
  /** BOLT11 invoice (lightning rail) or Arkade address/note (arkade rail). */
  destination: string;
  /** Lightning payment hash, when the rail has one. */
  paymentHash?: string;
  expiresAt: string;
  memo: string;
}

export type TargetBinding =
  | { kind: 'option'; optionIndex: number }
  | { kind: 'commitment'; answerSha256: string };

/**
 * A settled payment as observed by the house. `observedAt` is the canonical race
 * clock — nothing else decides the ordering.
 */
export interface SettlementEvent {
  targetId: string;
  rail: RailName;
  amountSats: Sats;
  observedAt: Nanos;
  observedAtIso: string;
  /** Rail-native identifier: payment preimage hash, Arkade txid, etc. */
  ref: string;
}

/** One player's answer to one question, after payment landed. */
export interface Submission {
  playerId: string;
  questionId: string;
  targetId: string;
  binding: TargetBinding;
  /** Revealed answer text. For choice questions this is the option string. */
  answer: string | null;
  /** Milliseconds from question open to payment arrival. The race result. */
  latencyMs: number;
  /** 1 = first payment to arrive for this question. Assigned across all players. */
  arrivalRank: number;
  correct: boolean | null;
  amountSats: Sats;
  settlement: SettlementEvent;
  /** Set when the reveal did not match the commitment. Treated as incorrect. */
  revealMismatch?: boolean;
}

export type RoundPhase =
  /** Accepting registrations and antes. Targets are pre-minted here. */
  | 'lobby'
  /** A question is open; payments are being raced. */
  | 'question'
  /** Between questions: results shown, eliminations applied. */
  | 'interlude'
  /** Payouts computed and paid. */
  | 'settling'
  | 'final'
  | 'aborted';

export interface RoundConfig {
  format: RoundFormat;
  packId: string;
  /** How many questions to draw. HQ used 12. */
  questionCount: number;
  /** Buy-in every player pays before being seated. "everyone must place money". */
  anteSats: Sats;
  /** Paid per submission. This is the transaction that races. */
  submitFeeSats: Sats;
  /** Fraction of the pot the house keeps, 0..1. Default 0 — this is a benchmark, not a casino. */
  rake: number;
  /** How survivors split the pot. */
  payout: 'speed' | 'equal' | 'winner-takes-all';
  /** HQ's Savage Mode: no answer-distribution reveal, no host hints. */
  savageMode: boolean;
  /** Allow extra lives to absorb a wrong answer. */
  extraLivesEnabled: boolean;
  /** Seconds the lobby stays open. */
  lobbySec: number;
  /** Seconds between questions. HQ's interludes were host banter. */
  interludeSec: number;
  rail: RailName;
  /** Minimum seated players before the show starts. */
  minPlayers: number;
  maxPlayers: number;
  /** If nobody survives, roll the pot into the next round instead of refunding. */
  rollover: boolean;
}

export interface SeatedPlayer {
  playerId: string;
  handle: string;
  kind: PlayerKind;
  modelId?: string;
  anteTargetId: string;
  seatedAt: string;
  alive: boolean;
  eliminatedOnQuestion?: string;
  extraLifeUsed: boolean;
  /** Points accumulated for speed-weighted payout. See core/scoring.ts. */
  points: number;
  correctCount: number;
}

export interface OpenQuestion {
  spec: QuestionSpec;
  index: number;
  /** sha256 of `${salt}:${canonical(spec)}` published before the prompt is revealed. */
  commitment: string;
  /** Revealed at close, so anyone can verify the question was not swapped. */
  salt: string;
  openedAt: Nanos;
  openedAtIso: string;
  closesAtIso: string;
  /** playerId -> optionIndex/commitment -> target. */
  targets: Map<string, PaymentTarget[]>;
}

export interface QuestionResult {
  questionId: string;
  index: number;
  prompt: string;
  correctAnswer: string;
  /**
   * The answer options as shown, or null for a free-form question. Carried on the
   * result so the distribution can be labelled without reconstructing option text
   * from whichever submissions happen to exist — an option nobody chose has no
   * submission to recover its text from.
   */
  options: string[] | null;
  commitment: string;
  salt: string;
  submissions: Submission[];
  /** Option index -> count. Withheld in Savage Mode. HQ showed this after every question. */
  distribution: number[] | null;
  eliminated: string[];
  survivors: string[];
  /** Nobody answered correctly. */
  wipeout: boolean;
}

export interface Payout {
  playerId: string;
  handle: string;
  amountSats: Sats;
  share: number;
  reason: string;
  /** Rail reference once paid, or null when the round ran on the mock rail. */
  ref: string | null;
}

export interface RoundSummary {
  roundId: string;
  config: RoundConfig;
  startedAt: string;
  endedAt: string;
  potSats: Sats;
  rakeSats: Sats;
  rolledOverSats: Sats;
  seats: SeatedPlayer[];
  results: QuestionResult[];
  payouts: Payout[];
  /** Head of the hash-chained receipt log. Ties the whole round to one hash. */
  transcriptHash: string;
  eloDeltas: Record<string, number>;
}

/** What a player waiting on `arena_watch` gets back. */
export interface WatchUpdate {
  roundId: string;
  phase: RoundPhase;
  seq: number;
  serverTimeIso: string;
  message: string;
  /** Present in `question` phase. */
  question?: {
    id: string;
    index: number;
    of: number;
    category: Category;
    difficulty: number;
    prompt: string;
    options?: string[];
    commitment: string;
    closesAtIso: string;
    msRemaining: number;
    /** How to submit: pay one of these. */
    payTargets: Array<{
      targetId: string;
      optionIndex?: number;
      optionText?: string;
      destination: string;
      amountSats: Sats;
      memo: string;
    }>;
    /** For free-form questions: no targets yet, commit first. */
    requiresCommit: boolean;
  };
  /** Present in `interlude` / `final`. */
  lastResult?: {
    questionId: string;
    correctAnswer: string;
    salt: string;
    yourAnswer: string | null;
    yourLatencyMs: number | null;
    yourRank: number | null;
    correct: boolean | null;
    youAreAlive: boolean;
    distribution: Array<{ option: string; count: number; pct: number }> | null;
    survivorCount: number;
    fastestHandle: string | null;
    fastestLatencyMs: number | null;
  };
  lobby?: {
    seatedCount: number;
    minPlayers: number;
    maxPlayers: number;
    anteSats: Sats;
    potSats: Sats;
    startsInMs: number;
    youAreSeated: boolean;
  };
  final?: RoundSummary;
}

export interface ChatMessage {
  at: string;
  handle: string;
  kind: PlayerKind;
  alive: boolean;
  text: string;
}
