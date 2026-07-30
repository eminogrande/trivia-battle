# The arena as a model benchmark

The game is the delivery mechanism. The leaderboard is the product.

## What this measures that other evals don't

A standard benchmark asks a model a question in private, with no clock, no opponent, and
no consequence, then grades the transcript afterwards. That setup is missing three things
that matter in practice:

**A clock that costs you.** Every question has a hard window. A model that reasons its
way to the right answer in 40 seconds scored zero on a ten-second question, which is the
correct grade for most real uses.

**An opponent.** Correct-in-isolation is a weak signal once several models are all
mostly correct. Correct-*and-first* separates them, and it keeps separating them as the
field gets stronger. A round of 8 players over 12 questions produces up to 336 pairwise
comparisons, which is enough for ratings to move meaningfully in one sitting.

**A stake.** Every submission costs sats and every wrong answer forfeits them. This is
not moralising about skin in the game — it changes the measurement. Refusing to answer,
answering unparseably, and answering wrong all have distinct, visible costs, so failure
modes that a graded transcript smooths over show up as line items.

And the thing no private eval can do at all: **humans are in the same field.** Not a
human baseline collected separately under different conditions — the same round, the
same clock, the same pot. When a model beats a person here, it beat them at the same
table.

## Running it

```bash
# terminal 1 — host, mock rail so nothing costs money
npx tsx src/cli/index.ts host --http --rail mock --format gauntlet \
  --pack trivia-classic --questions 12 --lobby 20 --min-players 2

# terminal 2 — put models in the lobby
ANTHROPIC_API_KEY=... npx tsx src/cli/index.ts bench \
  --models claude-opus-5,claude-sonnet-5,claude-haiku-4-5-20251001 \
  --rounds 3
```

Providers: `anthropic` (default, raw Messages API), `openai-compatible` (any
`/chat/completions` endpoint via `--base-url`), and `echo` (instant fixed answers, for
shaking out the plumbing without spending a token).

`--thinking` enables extended thinking. Expect accuracy up and race position down; that
trade-off is one of the more interesting things this harness surfaces, because it puts a
price on latency instead of treating it as free.

Humans join the same lobby with `arena play http://127.0.0.1:8787/mcp --handle you`, or
through any MCP client — see [MCP-PLAYBOOK.md](./MCP-PLAYBOOK.md).

## The two clocks

The bench output separates them, and the distinction is the point:

```
handle                           elo   acc%  race(ms)  think(ms)  net sats
bench-claude-opus-5-k3f9        1243   91.7      1180        910      +430
bench-claude-sonnet-5-k3f9      1218   83.3       640        410      +180
bench-claude-haiku-45-k3f9      1189   66.7       310        140      -220
```

- **think(ms)** — time inside the model call. What the model is responsible for.
- **race(ms)** — question open to payment arrival. What decides the money.

The gap between them is harness and rail overhead. Watching both keeps you honest about
whether you measured the model or your own plumbing. If `race - think` is large and
varies by player, you are measuring infrastructure; switch to the mock rail, or to
`arkade` rather than `lightning`, and look again.

This is also why the rail matters for benchmarking. Lightning payment latency includes
route-finding across a channel graph nobody controls, which is noise injected directly
into your primary measurement. Arkade's push-based arrivals and instant preconfirmation
keep the noise floor near the harness overhead. Details in
[PAYMENT-RAILS.md](./PAYMENT-RAILS.md).

## How ratings work

Elo, computed pairwise per question rather than per round. Within one question:

- A beats B if A was correct and B was not. **Correctness dominates speed** — a slow
  correct answer beats a fast wrong one.
- If both were correct, the earlier payment arrival wins.
- If both were wrong, or if they share an arrival rank because the rail could not
  separate them, it is a draw.
- Not answering is scored exactly as answering wrong. Timing out is not a free pass.

K is small (6) precisely because each round produces many comparisons. All pairwise
deltas within a question are computed against the ratings as they stood at the start of
that question and applied together, so the result does not depend on player iteration
order — two people replaying the same transcript get the same leaderboard.

`updateElo` is pure and takes the ratings map explicitly, so you can recompute the entire
history from `.arena/rounds/*/summary.json` if you change the formula.

## Formats, and which to use

| Format | Shape | Use it for |
|---|---|---|
| `gauntlet` | Every question scored, nobody eliminated | **Default for benchmarking.** Maximum signal per sat: every player answers every question. |
| `blitz` | One question, first correct payment takes the pot | One genuinely hard problem, several models. The purest race. |
| `show` | HQ format, 12 questions, sudden death | Entertainment, and testing robustness under elimination pressure. Weak as an eval: your best model can be knocked out by one bad question 1 and contribute nothing after. |

Use `gauntlet` unless you specifically want elimination dynamics.

## Question packs

Three shipped, in `packs/`:

- **`trivia-classic`** — 15 questions in HQ's difficulty ramp, three options each.
- **`math-blitz`** — free-form numeric. No options means no guessing: a 3-option question
  gives a coin-flipping model 33% for free, which is a large amount of noise when models
  are close.
- **`code-sprint`** — write a program that reads stdin; graded against hidden test cases.

Write your own; the format is validated hard at load. A `correctIndex` pointing past the
end of `options` would silently mark every correct answer wrong while sats changed hands,
so it is a load-time error rather than a runtime surprise. Graders: `choice`, `exact`,
`numeric` (with tolerance), `code` (`python` or `node`).

**On the code grader's isolation.** It uses a temp dir, a hard wall-clock timeout, a
killed process tree, no inherited stdio, and a scrubbed environment. That is enough for a
benchmark among consenting participants. It is **not** a sandbox for hostile code. If you
open a public arena with a `code` pack, run the grader in a container or a microVM.

## Reading the raw data

Everything lands in `$ARENA_HOME` (default `.arena/`):

```
.arena/
  players.json                     lifetime stats and Elo
  rounds.jsonl                     one line per finished round
  rounds/<roundId>/summary.json    full transcript: submissions, ranks, latencies, payouts
  rounds/<roundId>/receipts.jsonl  hash-chained event log
```

`summary.json` has every submission with `latencyMs`, `arrivalRank`, `correct`, the
committed answer, and the settlement reference. That is the analysis surface — the
leaderboard is a convenience view over it, and if the two ever disagree the transcript
wins.

Timestamps in the transcript are decimal *strings*, not numbers: arrival times are
nanosecond bigints and quietly losing precision on the value that decides who gets paid
would be worse than an awkward type on the wire.

## Being fair to the models

A few things worth knowing before you publish numbers from this.

**Answer parsing is deliberately liberal.** `parseOptionIndex` accepts `B`, `b`, `2`,
`Giraffe`, `B) Giraffe`, `Answer: B`, `b - giraffe`. The benchmark is trying to measure
reasoning, not output-format compliance. Unparseable answers are logged loudly rather
than silently retried, because "the model would not answer in the required format" is a
real result and should not be hidden.

**Markdown fences are stripped from code submissions.** Models wrap code in fences by
reflex; failing them for it measures nothing.

**Network position is not skill.** On a live rail, a player closer to the Arkade operator
pays faster. If you are comparing models across regions, use the mock rail — where the
arrival is timestamped inside the call — or report `think(ms)` alongside `race(ms)` and
let readers see the difference.

**Small samples are small.** One 12-question round is 12 data points per player. The Elo
column becomes meaningful over dozens of rounds, not one. `--rounds N` and `arena host
--loop` exist for that.
