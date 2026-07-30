/**
 * Persistence: append-only JSONL plus a small JSON registry.
 *
 * Deliberately not a database. Rounds are append-only history that a third party
 * should be able to re-verify, and JSONL is the format every analysis tool and
 * every agent can already read. Player records mutate (Elo, extra lives), so those
 * live in one small JSON file rewritten atomically.
 */

import { existsSync, mkdirSync, appendFileSync, readFileSync, writeFileSync, renameSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DEFAULT_ELO } from './elo.js';
import { stringify } from './json.js';
import { nowIso } from './clock.js';
import { uid } from './ids.js';
import type { Receipt } from './receipts.js';
import type { NuriWallet, Player, PlayerKind, RoundSummary } from './types.js';

export interface StoreOptions {
  dir?: string;
}

export function defaultStoreDir(): string {
  return resolve(process.env.ARENA_HOME ?? '.arena');
}

interface PlayerFile {
  version: 1;
  players: Player[];
}

export class Store {
  readonly dir: string;
  private players = new Map<string, Player>();
  private byHandle = new Map<string, string>();

  constructor(opts: StoreOptions = {}) {
    this.dir = opts.dir ?? defaultStoreDir();
    mkdirSync(this.dir, { recursive: true });
    mkdirSync(join(this.dir, 'rounds'), { recursive: true });
    this.loadPlayers();
  }

  // ---- players --------------------------------------------------------------

  private get playersPath(): string {
    return join(this.dir, 'players.json');
  }

  private loadPlayers(): void {
    if (!existsSync(this.playersPath)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.playersPath, 'utf8')) as PlayerFile;
      for (const p of parsed.players ?? []) {
        this.players.set(p.id, p);
        this.byHandle.set(p.handle.toLowerCase(), p.id);
      }
    } catch (e) {
      // A corrupt registry must not take the arena down, but it also must not be
      // silently overwritten — that would erase everyone's rating.
      throw new Error(
        `${this.playersPath} is corrupt (${String(e)}). Move it aside to start fresh; ` +
          'the arena will not overwrite player history automatically.',
      );
    }
  }

  /** Atomic: write a temp file then rename, so a crash mid-write can't truncate. */
  private savePlayers(): void {
    const tmp = `${this.playersPath}.${process.pid}.tmp`;
    const body: PlayerFile = { version: 1, players: [...this.players.values()] };
    writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, 'utf8');
    renameSync(tmp, this.playersPath);
  }

  getPlayer(id: string): Player | undefined {
    return this.players.get(id);
  }

  findByHandle(handle: string): Player | undefined {
    const id = this.byHandle.get(handle.toLowerCase());
    return id ? this.players.get(id) : undefined;
  }

  allPlayers(): Player[] {
    return [...this.players.values()];
  }

  registerPlayer(input: {
    handle: string;
    kind: PlayerKind;
    modelId?: string;
    harness?: string;
    wallet?: NuriWallet;
  }): Player {
    const handle = input.handle.trim();
    if (!/^[A-Za-z0-9_.-]{2,32}$/.test(handle)) {
      throw new Error('handle must be 2-32 chars of letters, digits, _ . or -');
    }
    const existing = this.findByHandle(handle);
    if (existing) throw new Error(`handle "${handle}" is taken`);
    if (input.kind === 'model' && !input.modelId) {
      throw new Error('kind "model" requires modelId — it is the column the benchmark ranks on');
    }
    const player: Player = {
      id: uid('plr'),
      handle,
      kind: input.kind,
      ...(input.modelId ? { modelId: input.modelId } : {}),
      ...(input.harness ? { harness: input.harness } : {}),
      ...(input.wallet ? { wallet: input.wallet } : {}),
      createdAt: nowIso(),
      extraLives: 0,
      elo: DEFAULT_ELO,
      stats: {
        roundsPlayed: 0,
        roundsWon: 0,
        questionsSeen: 0,
        questionsCorrect: 0,
        satsStaked: 0,
        satsWon: 0,
        meanCorrectLatencyMs: null,
      },
    };
    this.players.set(player.id, player);
    this.byHandle.set(handle.toLowerCase(), player.id);
    this.savePlayers();
    return player;
  }

  updatePlayer(id: string, patch: (p: Player) => void): Player {
    const p = this.players.get(id);
    if (!p) throw new Error(`unknown player ${id}`);
    patch(p);
    this.savePlayers();
    return p;
  }

  attachWallet(id: string, wallet: NuriWallet): Player {
    return this.updatePlayer(id, (p) => {
      p.wallet = wallet;
    });
  }

  // ---- rounds ---------------------------------------------------------------

  private roundDir(roundId: string): string {
    return join(this.dir, 'rounds', roundId);
  }

  appendReceipt(roundId: string, r: Receipt): void {
    const path = join(this.roundDir(roundId), 'receipts.jsonl');
    mkdirSync(dirname(path), { recursive: true });
    appendFileSync(path, `${stringify(r)}\n`, 'utf8');
  }

  readReceipts(roundId: string): Receipt[] {
    const path = join(this.roundDir(roundId), 'receipts.jsonl');
    if (!existsSync(path)) return [];
    return readFileSync(path, 'utf8')
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as Receipt);
  }

  saveSummary(summary: RoundSummary): void {
    const path = join(this.roundDir(summary.roundId), 'summary.json');
    mkdirSync(dirname(path), { recursive: true });
    // Arrival timestamps are bigints; stringify() renders them as decimal strings
    // so the transcript survives a JSON round trip without losing precision.
    writeFileSync(path, `${stringify(summary, 2)}\n`, 'utf8');
    appendFileSync(
      join(this.dir, 'rounds.jsonl'),
      `${JSON.stringify({
        roundId: summary.roundId,
        endedAt: summary.endedAt,
        format: summary.config.format,
        packId: summary.config.packId,
        rail: summary.config.rail,
        potSats: summary.potSats,
        seats: summary.seats.length,
        transcriptHash: summary.transcriptHash,
      })}\n`,
      'utf8',
    );
  }

  readSummary(roundId: string): RoundSummary | null {
    const path = join(this.roundDir(roundId), 'summary.json');
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, 'utf8')) as RoundSummary;
  }

  listRounds(): string[] {
    const dir = join(this.dir, 'rounds');
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((d) => existsSync(join(dir, d, 'summary.json')));
  }

  /**
   * Fold a finished round into lifetime player stats. Called once at settlement;
   * the round summary on disk stays the source of truth if these ever drift.
   */
  applyRoundToPlayers(summary: RoundSummary): void {
    const payoutByPlayer = new Map(summary.payouts.map((p) => [p.playerId, p.amountSats]));
    const topPayout = Math.max(0, ...summary.payouts.map((p) => p.amountSats));

    for (const seat of summary.seats) {
      const p = this.players.get(seat.playerId);
      if (!p) continue;
      const subs = summary.results.flatMap((r) =>
        r.submissions.filter((s) => s.playerId === seat.playerId),
      );
      const correct = subs.filter((s) => s.correct);
      const staked =
        summary.config.anteSats + subs.reduce((sum, s) => sum + s.amountSats, 0);

      p.stats.roundsPlayed++;
      p.stats.questionsSeen += summary.results.filter((r) =>
        r.survivors.includes(seat.playerId) || r.submissions.some((s) => s.playerId === seat.playerId),
      ).length;
      p.stats.questionsCorrect += correct.length;
      p.stats.satsStaked += staked;
      const won = payoutByPlayer.get(seat.playerId) ?? 0;
      p.stats.satsWon += won;
      if (won > 0 && won === topPayout) p.stats.roundsWon++;

      if (correct.length > 0) {
        const meanThisRound =
          correct.reduce((s, x) => s + x.latencyMs, 0) / correct.length;
        p.stats.meanCorrectLatencyMs =
          p.stats.meanCorrectLatencyMs === null
            ? meanThisRound
            : // Running mean weighted by rounds played, so one fast round doesn't
              // dominate a long history.
              (p.stats.meanCorrectLatencyMs * (p.stats.roundsPlayed - 1) + meanThisRound) /
              p.stats.roundsPlayed;
      }

      const delta = summary.eloDeltas[seat.playerId];
      if (typeof delta === 'number') p.elo = Math.round((p.elo + delta) * 100) / 100;
    }
    this.savePlayers();
  }

  // ---- rollover pot ---------------------------------------------------------
  // HQ's jackpot dynamic: a wipeout rolls the pot into the next show, which is
  // what turns a quiet Tuesday into an event.

  private get rolloverPath(): string {
    return join(this.dir, 'rollover.json');
  }

  getRollover(): number {
    if (!existsSync(this.rolloverPath)) return 0;
    try {
      const j = JSON.parse(readFileSync(this.rolloverPath, 'utf8')) as { sats?: number };
      return typeof j.sats === 'number' && j.sats >= 0 ? j.sats : 0;
    } catch {
      return 0;
    }
  }

  setRollover(sats: number): void {
    writeFileSync(this.rolloverPath, `${JSON.stringify({ sats, at: nowIso() })}\n`, 'utf8');
  }
}
