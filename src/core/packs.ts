/**
 * Question packs.
 *
 * A pack is a JSON file of questions plus graders. The arena draws from it in
 * difficulty order, which is HQ's shape: the first questions are gimmes so the
 * whole audience clears them and feels part of it, and the back half is where the
 * field actually thins.
 */

import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, resolve, extname } from 'node:path';
import { canonicalJson, sha256Hex } from './ids.js';
import type { QuestionPack, QuestionSpec } from './types.js';

export class PackError extends Error {}

export function loadPackFile(path: string): QuestionPack {
  const raw = readFileSync(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new PackError(`${path}: not valid JSON: ${String(e)}`);
  }
  return validatePack(parsed, path);
}

export function loadPackDir(dir: string): Map<string, QuestionPack> {
  const out = new Map<string, QuestionPack>();
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return out;
  for (const f of readdirSync(dir)) {
    if (extname(f) !== '.json') continue;
    const pack = loadPackFile(join(dir, f));
    if (out.has(pack.id)) throw new PackError(`duplicate pack id "${pack.id}" in ${dir}`);
    out.set(pack.id, pack);
  }
  return out;
}

export function defaultPackDir(): string {
  return resolve(process.env.ARENA_PACKS ?? 'packs');
}

/**
 * Validate hard and fail loudly. A malformed grader is not a cosmetic problem: a
 * `correctIndex` pointing past the end of `options` means every player loses a
 * question they answered correctly, and real sats hang on that.
 */
export function validatePack(input: unknown, source = '<inline>'): QuestionPack {
  const p = input as Partial<QuestionPack>;
  if (!p || typeof p !== 'object') throw new PackError(`${source}: pack must be an object`);
  if (!str(p.id)) throw new PackError(`${source}: pack.id is required`);
  if (!str(p.name)) throw new PackError(`${source}: pack.name is required`);
  if (!Array.isArray(p.questions) || p.questions.length === 0) {
    throw new PackError(`${source}: pack.questions must be a non-empty array`);
  }
  const seen = new Set<string>();
  const questions = p.questions.map((q, i) => validateQuestion(q, `${source} q[${i}]`, seen));
  return {
    id: p.id!,
    name: p.name!,
    category: p.category ?? 'mixed',
    ...(p.description ? { description: p.description } : {}),
    questions,
  };
}

function validateQuestion(input: unknown, where: string, seen: Set<string>): QuestionSpec {
  const q = input as Partial<QuestionSpec>;
  if (!q || typeof q !== 'object') throw new PackError(`${where}: must be an object`);
  if (!str(q.id)) throw new PackError(`${where}: id is required`);
  if (seen.has(q.id!)) throw new PackError(`${where}: duplicate question id "${q.id}"`);
  seen.add(q.id!);
  if (!str(q.prompt)) throw new PackError(`${where}: prompt is required`);
  if (!q.grader || typeof q.grader !== 'object') throw new PackError(`${where}: grader is required`);

  const g = q.grader as Record<string, unknown>;
  switch (g.kind) {
    case 'choice': {
      const options = g.options;
      if (!Array.isArray(options) || options.length < 2) {
        throw new PackError(`${where}: choice grader needs at least 2 options`);
      }
      if (!options.every((o) => typeof o === 'string' && o.trim().length > 0)) {
        throw new PackError(`${where}: choice options must be non-empty strings`);
      }
      const ci = g.correctIndex;
      if (typeof ci !== 'number' || !Number.isInteger(ci) || ci < 0 || ci >= options.length) {
        throw new PackError(
          `${where}: correctIndex ${String(ci)} is out of range for ${options.length} options`,
        );
      }
      break;
    }
    case 'exact': {
      const accept = g.accept;
      if (!Array.isArray(accept) || accept.length === 0 || !accept.every((a) => typeof a === 'string')) {
        throw new PackError(`${where}: exact grader needs a non-empty accept[] of strings`);
      }
      break;
    }
    case 'numeric': {
      if (typeof g.value !== 'number' || !Number.isFinite(g.value)) {
        throw new PackError(`${where}: numeric grader needs a finite value`);
      }
      if (g.tolerance !== undefined && (typeof g.tolerance !== 'number' || g.tolerance < 0)) {
        throw new PackError(`${where}: numeric tolerance must be a non-negative number`);
      }
      break;
    }
    case 'code': {
      if (g.language !== 'python' && g.language !== 'node') {
        throw new PackError(`${where}: code grader language must be "python" or "node"`);
      }
      const cases = g.cases;
      if (!Array.isArray(cases) || cases.length === 0) {
        throw new PackError(`${where}: code grader needs at least one test case`);
      }
      for (const [i, c] of cases.entries()) {
        const cc = c as Record<string, unknown>;
        if (typeof cc.stdin !== 'string' || typeof cc.stdout !== 'string') {
          throw new PackError(`${where}: code case ${i} needs string stdin and stdout`);
        }
      }
      break;
    }
    default:
      throw new PackError(`${where}: unknown grader kind "${String(g.kind)}"`);
  }

  const difficulty = typeof q.difficulty === 'number' ? q.difficulty : 1;
  if (difficulty < 1) throw new PackError(`${where}: difficulty must be >= 1`);
  const timeLimitSec = typeof q.timeLimitSec === 'number' ? q.timeLimitSec : 10;
  if (timeLimitSec <= 0) throw new PackError(`${where}: timeLimitSec must be > 0`);

  return {
    id: q.id!,
    category: q.category ?? 'mixed',
    difficulty,
    prompt: q.prompt!,
    grader: q.grader as QuestionSpec['grader'],
    timeLimitSec,
    ...(q.note ? { note: q.note } : {}),
  };
}

function str(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

/**
 * Draw `count` questions in ascending difficulty, then by pack order.
 *
 * `seed` makes selection reproducible: a benchmark comparing two models has to be
 * able to serve them the same questions, and a published round has to be
 * re-drawable by anyone auditing the transcript.
 */
export function drawQuestions(pack: QuestionPack, count: number, seed: string): QuestionSpec[] {
  if (count <= 0) return [];
  const rng = mulberry32(Number.parseInt(sha256Hex(seed).slice(0, 8), 16));
  const byDifficulty = new Map<number, QuestionSpec[]>();
  for (const q of pack.questions) {
    const bucket = byDifficulty.get(q.difficulty) ?? [];
    bucket.push(q);
    byDifficulty.set(q.difficulty, bucket);
  }
  // Shuffle within a difficulty tier so repeat shows aren't identical, but keep
  // tiers in order so the ramp survives.
  const tiers = [...byDifficulty.keys()].sort((a, b) => a - b);
  const pool: QuestionSpec[] = [];
  for (const t of tiers) pool.push(...shuffle(byDifficulty.get(t)!, rng));

  if (pool.length < count) {
    throw new PackError(
      `pack "${pack.id}" has ${pool.length} questions, need ${count}. Add questions or lower --questions.`,
    );
  }
  return pool.slice(0, count);
}

/**
 * The commitment published before a question's text is revealed. Anyone can
 * recompute it from the revealed salt plus the question to prove the arena did not
 * swap in a harder question after seeing who was still alive.
 */
export function commitQuestion(spec: QuestionSpec, salt: string): string {
  return sha256Hex(`arena-question-v1:${salt}:${canonicalJson(spec)}`);
}

export function verifyQuestionCommitment(
  spec: QuestionSpec,
  salt: string,
  commitment: string,
): boolean {
  return commitQuestion(spec, salt) === commitment;
}

function shuffle<T>(arr: T[], rng: () => number): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
