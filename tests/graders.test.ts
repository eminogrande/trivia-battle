import { test } from 'node:test';
import assert from 'node:assert/strict';
import { correctAnswerText, grade, parseNumber, parseOptionIndex, stripCodeFences } from '../src/core/graders.ts';
import { PackError, commitQuestion, drawQuestions, validatePack, verifyQuestionCommitment } from '../src/core/packs.ts';
import type { QuestionPack } from '../src/core/types.ts';

const OPTIONS = ['Green', 'Brown', 'Beige'];

test('option parsing accepts the many shapes agents actually emit', () => {
  for (const [input, expected] of [
    ['A', 0],
    ['b', 1],
    ['C', 2],
    ['2', 1],
    ['Green', 0],
    ['  beige  ', 2],
    ['B) Brown', 1],
    ['C. Beige', 2],
    ['Answer: B', 1],
    ['b - brown', 1],
  ] as const) {
    assert.equal(parseOptionIndex(input, OPTIONS), expected, `input ${JSON.stringify(input)}`);
  }
});

test('option parsing rejects rather than guessing when it cannot tell', () => {
  for (const input of ['', '   ', 'Z', '4', '0', 'purple', 'I think it is green']) {
    assert.equal(parseOptionIndex(input, OPTIONS), null, `input ${JSON.stringify(input)}`);
  }
});

test('choice grading is by option identity, not by the letter the model typed', async () => {
  const spec = { kind: 'choice' as const, options: OPTIONS, correctIndex: 1 };
  assert.equal((await grade(spec, 'B')).correct, true);
  assert.equal((await grade(spec, 'Brown')).correct, true);
  assert.equal((await grade(spec, 'A')).correct, false);
  assert.equal((await grade(spec, 'nonsense')).correct, false);
});

test('numeric grading pulls the number out of a chatty answer', () => {
  assert.equal(parseNumber('391'), 391);
  assert.equal(parseNumber('  -42.5 '), -42.5);
  assert.equal(parseNumber('1,060'), 1060);
  assert.equal(parseNumber('+7'), 7);
  assert.equal(parseNumber('2.5e3'), 2500);
  assert.equal(parseNumber('the answer is 42'), 42);
  assert.equal(parseNumber('no digits here'), null);
});

test('numeric tolerance is respected in both directions', async () => {
  const spec = { kind: 'numeric' as const, value: 0.2461, tolerance: 0.0002 };
  assert.equal((await grade(spec, '0.2461')).correct, true);
  assert.equal((await grade(spec, '0.2462')).correct, true);
  assert.equal((await grade(spec, '0.2459')).correct, true);
  assert.equal((await grade(spec, '0.2465')).correct, false);
});

test('exact grading normalises whitespace and case unless told otherwise', async () => {
  const loose = { kind: 'exact' as const, accept: ['Poon and Dryja', 'Poon & Dryja'] };
  assert.equal((await grade(loose, '  poon   and dryja ')).correct, true);
  assert.equal((await grade(loose, 'Poon & Dryja')).correct, true);
  assert.equal((await grade(loose, 'Dryja and Poon')).correct, false);

  const strict = { kind: 'exact' as const, accept: ['OP_CHECKSEQUENCEVERIFY'], caseSensitive: true };
  assert.equal((await grade(strict, 'OP_CHECKSEQUENCEVERIFY')).correct, true);
  assert.equal((await grade(strict, 'op_checksequenceverify')).correct, false);
});

test('markdown fences are stripped, because models wrap code by reflex', () => {
  assert.equal(stripCodeFences('```python\nprint(1)\n```'), 'print(1)');
  assert.equal(stripCodeFences('```\nprint(1)\n```'), 'print(1)');
  assert.equal(stripCodeFences('print(1)'), 'print(1)');
  // A fence in the middle of real code must not be mangled.
  assert.equal(stripCodeFences('x = "```"'), 'x = "```"');
});

test('code grading runs the program against hidden cases', async () => {
  const spec = {
    kind: 'code' as const,
    language: 'python' as const,
    cases: [
      { stdin: '10\n', stdout: '55' },
      { stdin: '1\n', stdout: '1' },
    ],
    timeoutMs: 5000,
  };
  const good = 'n=int(input())\nprint(n*(n+1)//2)';
  assert.equal((await grade(spec, good)).correct, true);
  assert.equal((await grade(spec, '```python\n' + good + '\n```')).correct, true);

  const wrong = 'n=int(input())\nprint(n)';
  const wrongResult = await grade(spec, wrong);
  assert.equal(wrongResult.correct, false);
  assert.match(wrongResult.detail ?? '', /case 1/);
});

test('code grading fails a crash and a hang instead of hanging the show', async () => {
  const spec = {
    kind: 'code' as const,
    language: 'python' as const,
    cases: [{ stdin: '1\n', stdout: '1' }],
    timeoutMs: 700,
  };
  const crash = await grade(spec, 'raise SystemExit(3)');
  assert.equal(crash.correct, false);
  assert.match(crash.detail ?? '', /exit/);

  const t0 = Date.now();
  const hang = await grade(spec, 'while True:\n    pass');
  const elapsed = Date.now() - t0;
  assert.equal(hang.correct, false);
  assert.match(hang.detail ?? '', /timeout/);
  assert.ok(elapsed < 4000, `the timeout should be enforced promptly, took ${elapsed}ms`);
});

test('correctAnswerText gives something showable for every grader kind', () => {
  assert.equal(correctAnswerText({ kind: 'choice', options: OPTIONS, correctIndex: 2 }), 'Beige');
  assert.equal(correctAnswerText({ kind: 'exact', accept: ['x', 'y'] }), 'x');
  assert.equal(correctAnswerText({ kind: 'numeric', value: 42 }), '42');
  assert.match(
    correctAnswerText({ kind: 'code', language: 'python', cases: [{ stdin: '', stdout: '' }] }),
    /1 hidden test case/,
  );
});

// ---- packs -----------------------------------------------------------------

function pack(overrides: Partial<QuestionPack> = {}): unknown {
  return {
    id: 'p1',
    name: 'Pack One',
    category: 'trivia',
    questions: [
      {
        id: 'a',
        difficulty: 1,
        prompt: 'q',
        timeLimitSec: 10,
        grader: { kind: 'choice', options: ['x', 'y'], correctIndex: 0 },
      },
    ],
    ...overrides,
  };
}

test('pack validation catches an out-of-range correctIndex', () => {
  // This is the failure that would silently mark every correct answer wrong while
  // real sats changed hands, so it has to be a hard error at load time.
  assert.throws(
    () =>
      validatePack(
        pack({
          questions: [
            {
              id: 'a',
              difficulty: 1,
              prompt: 'q',
              timeLimitSec: 10,
              grader: { kind: 'choice', options: ['x', 'y'], correctIndex: 2 },
            },
          ] as never,
        }),
      ),
    PackError,
  );
});

test('pack validation rejects duplicates, missing fields and unknown graders', () => {
  assert.throws(() => validatePack(pack({ id: '' })), PackError);
  assert.throws(() => validatePack(pack({ questions: [] })), PackError);
  assert.throws(
    () =>
      validatePack(
        pack({
          questions: [
            { id: 'dup', difficulty: 1, prompt: 'a', timeLimitSec: 1, grader: { kind: 'choice', options: ['x', 'y'], correctIndex: 0 } },
            { id: 'dup', difficulty: 1, prompt: 'b', timeLimitSec: 1, grader: { kind: 'choice', options: ['x', 'y'], correctIndex: 0 } },
          ] as never,
        }),
      ),
    PackError,
  );
  assert.throws(
    () =>
      validatePack(
        pack({
          questions: [{ id: 'a', difficulty: 1, prompt: 'q', timeLimitSec: 10, grader: { kind: 'vibes' } }] as never,
        }),
      ),
    PackError,
  );
});

test('drawQuestions ramps difficulty and is reproducible from its seed', () => {
  const p = validatePack({
    id: 'ramp',
    name: 'Ramp',
    questions: [5, 1, 3, 1, 5, 3].map((d, i) => ({
      id: `q${i}`,
      difficulty: d,
      prompt: `p${i}`,
      timeLimitSec: 10,
      grader: { kind: 'choice', options: ['x', 'y'], correctIndex: 0 },
    })),
  });
  const drawn = drawQuestions(p, 6, 'seed-1');
  assert.deepEqual(
    drawn.map((q) => q.difficulty),
    [1, 1, 3, 3, 5, 5],
    'easy questions must come first, as HQ did',
  );
  // Same seed, same draw — a published round has to be re-drawable by an auditor.
  assert.deepEqual(drawQuestions(p, 6, 'seed-1').map((q) => q.id), drawn.map((q) => q.id));
});

test('drawing more questions than a pack holds fails loudly', () => {
  assert.throws(() => drawQuestions(validatePack(pack()) as QuestionPack, 5, 's'), PackError);
});

test('a question commitment verifies against its salt and breaks under any edit', () => {
  const p = validatePack(pack()) as QuestionPack;
  const spec = p.questions[0]!;
  const salt = 'deadbeef';
  const commitment = commitQuestion(spec, salt);

  assert.equal(verifyQuestionCommitment(spec, salt, commitment), true);
  assert.equal(verifyQuestionCommitment(spec, 'other-salt', commitment), false);
  // Swapping the correct answer after the fact must not verify — that is the whole
  // reason the commitment is published before the prompt.
  const tampered = { ...spec, grader: { kind: 'choice' as const, options: ['x', 'y'], correctIndex: 1 } };
  assert.equal(verifyQuestionCommitment(tampered, salt, commitment), false);
});

test('the shipped packs load and every choice answer is in range', async () => {
  const { loadPackDir } = await import('../src/core/packs.ts');
  const packs = loadPackDir('packs');
  assert.ok(packs.size >= 3, `expected at least 3 shipped packs, got ${packs.size}`);
  for (const p of packs.values()) {
    for (const q of p.questions) {
      if (q.grader.kind === 'choice') {
        assert.ok(
          q.grader.correctIndex >= 0 && q.grader.correctIndex < q.grader.options.length,
          `${p.id}/${q.id} has an out-of-range correctIndex`,
        );
      }
      assert.ok(q.timeLimitSec > 0, `${p.id}/${q.id} has a non-positive time limit`);
    }
  }
});
