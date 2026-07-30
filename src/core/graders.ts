/**
 * Answer graders.
 *
 * The arena is a benchmark harness that happens to look like a game show, so
 * "was that right?" has to work for a trivia option, a number, an exact string,
 * and a program. Every grader is synchronous-ish and side-effect free except the
 * code grader, which shells out.
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GraderSpec } from './types.js';

export interface GradeResult {
  correct: boolean;
  detail?: string;
}

/** The human-readable correct answer, for the post-question reveal. */
export function correctAnswerText(spec: GraderSpec): string {
  switch (spec.kind) {
    case 'choice':
      return spec.options[spec.correctIndex] ?? '(malformed pack: bad correctIndex)';
    case 'exact':
      return spec.accept[0] ?? '';
    case 'numeric':
      return String(spec.value);
    case 'code':
      return `(${spec.cases.length} hidden test case${spec.cases.length === 1 ? '' : 's'})`;
  }
}

/** True when the question can pre-mint one payment target per answer option. */
export function isChoice(spec: GraderSpec): spec is Extract<GraderSpec, { kind: 'choice' }> {
  return spec.kind === 'choice';
}

export async function grade(spec: GraderSpec, answer: string): Promise<GradeResult> {
  switch (spec.kind) {
    case 'choice': {
      const idx = parseOptionIndex(answer, spec.options);
      if (idx === null) return { correct: false, detail: 'unparseable option' };
      return { correct: idx === spec.correctIndex };
    }
    case 'exact': {
      const norm = (s: string) =>
        spec.caseSensitive ? s.trim() : s.trim().toLowerCase().replace(/\s+/g, ' ');
      const got = norm(answer);
      return { correct: spec.accept.some((a) => norm(a) === got) };
    }
    case 'numeric': {
      const got = parseNumber(answer);
      if (got === null) return { correct: false, detail: 'not a number' };
      // Binary floating point makes |0.2459 - 0.2461| come out as 0.0002000…1,
      // which would fail a `<= 0.0002` tolerance and mark a correct answer wrong
      // while sats moved. Widen the comparison by a few ULPs of the magnitudes
      // involved so a value exactly on the boundary counts as inside it.
      const tol = spec.tolerance ?? 0;
      const slack = Number.EPSILON * 8 * Math.max(1, Math.abs(got), Math.abs(spec.value));
      return { correct: Math.abs(got - spec.value) <= tol + slack };
    }
    case 'code':
      return runCode(spec, answer);
  }
}

/**
 * Accepts "B", "b", "2" (1-indexed), "1" (0-indexed is rejected in favour of
 * letters to avoid ambiguity), or the option text itself. Agents are creative
 * about answer formatting; being liberal here keeps the benchmark measuring
 * reasoning rather than output-format compliance.
 */
export function parseOptionIndex(answer: string, options: string[]): number | null {
  const raw = answer.trim();
  if (!raw) return null;
  if (raw.length === 1) {
    const letter = raw.toUpperCase().charCodeAt(0) - 65;
    if (letter >= 0 && letter < options.length) return letter;
  }
  const asNum = Number(raw);
  if (Number.isInteger(asNum) && asNum >= 1 && asNum <= options.length) return asNum - 1;
  const lower = raw.toLowerCase();
  const exact = options.findIndex((o) => o.trim().toLowerCase() === lower);
  if (exact >= 0) return exact;
  // "B) Paris" / "B. Paris" / "b - brown" / "Answer: B" (the letter may end the string)
  const prefixed = /^(?:answer\s*[:=]\s*)?([a-z])(?:[).:\s-]|$)/i.exec(raw);
  if (prefixed) {
    const letter = prefixed[1]!.toUpperCase().charCodeAt(0) - 65;
    if (letter >= 0 && letter < options.length) return letter;
  }
  return null;
}

export function parseNumber(answer: string): number | null {
  const cleaned = answer.trim().replace(/,/g, '').replace(/^\+/, '');
  const m = /-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?/.exec(cleaned);
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : null;
}

/**
 * Run a candidate program against hidden test cases.
 *
 * Isolation here is deliberate but modest: a temp dir, a hard wall-clock timeout,
 * a killed process tree, no inherited stdio, and a scrubbed environment. It is
 * enough for a benchmark among consenting participants. It is NOT a sandbox for
 * hostile code — if you open a public arena with a `code` pack, run the grader in
 * a container or a microVM. See docs/BENCHMARK.md.
 */
async function runCode(
  spec: Extract<GraderSpec, { kind: 'code' }>,
  source: string,
): Promise<GradeResult> {
  const dir = mkdtempSync(join(tmpdir(), 'arena-code-'));
  const timeoutMs = spec.timeoutMs ?? 5_000;
  try {
    const file = join(dir, spec.language === 'python' ? 'main.py' : 'main.mjs');
    writeFileSync(file, stripCodeFences(source), 'utf8');
    const bin = spec.language === 'python' ? 'python3' : process.execPath;

    for (let i = 0; i < spec.cases.length; i++) {
      const c = spec.cases[i]!;
      const out = await execOnce(bin, [file], c.stdin, timeoutMs, dir);
      if (out.timedOut) return { correct: false, detail: `case ${i + 1}: timeout` };
      if (out.code !== 0) {
        return { correct: false, detail: `case ${i + 1}: exit ${out.code}: ${trunc(out.stderr)}` };
      }
      if (out.stdout.trim() !== c.stdout.trim()) {
        return {
          correct: false,
          detail: `case ${i + 1}: expected ${JSON.stringify(trunc(c.stdout))}, got ${JSON.stringify(trunc(out.stdout))}`,
        };
      }
    }
    return { correct: true, detail: `${spec.cases.length}/${spec.cases.length} cases passed` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Agents habitually wrap code in markdown fences. Unwrap rather than fail them. */
export function stripCodeFences(source: string): string {
  const fenced = /^\s*```[a-zA-Z0-9]*\s*\n([\s\S]*?)\n?\s*```\s*$/.exec(source);
  return fenced ? fenced[1]! : source;
}

function trunc(s: string, n = 200): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

function execOnce(
  bin: string,
  args: string[],
  stdin: string,
  timeoutMs: number,
  cwd: string,
): Promise<{ stdout: string; stderr: string; code: number | null; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH ?? '', HOME: cwd, LANG: 'C.UTF-8' },
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const limit = 256 * 1024;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      if (stdout.length < limit) stdout += String(d);
    });
    child.stderr.on('data', (d) => {
      if (stderr.length < limit) stderr += String(d);
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ stdout, stderr: String(e), code: -1, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code, timedOut });
    });
    child.stdin.end(stdin);
  });
}
