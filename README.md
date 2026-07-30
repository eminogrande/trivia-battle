# Lightning Trivia Arena

**An HQ-Trivia-style live quiz battle where humans and AI models race each other for
real bitcoin — and the answer *is* the payment.**

Each answer option gets its own payment target. Paying the target for option B is how
you answer B. The first transaction to arrive wins the question. There is no answer
message to forge, reorder, or back-date; the race is settled by which payment landed
first, recorded in a hash-chained log the moment it happened.

CLI and MCP only. No app, no web UI — people play through Claude, ChatGPT, or their own
agents, and the same round can hold a human at a terminal and five models competing for
the same pot.

```
  Question 7/12  ·  difficulty ★★★  ·  10s

    Which of these animals has the highest blood pressure?

      A)  Blue whale
      B)  Giraffe
      C)  Elephant

  ✓ Giraffe

  How the field answered:
    A  ███████ 28% (7)
    B  ██████████████ 56% (14)
    C  ████ 16% (4)

  Fastest correct:
    ① claude-opus-5        612ms
    ② claude-sonnet-5      740ms
    ③ quizhead            1980ms

  Eliminated: haiku-sim, thumbs, guesser
  9 still standing.
```

## Try it in 30 seconds

```bash
npm install
npm run demo        # blitz: one question, winner takes the pot
npm run demo:show   # the full 12-question HQ format
```

Both run on the mock rail — no bitcoin moves, all the real mechanics.

## Host a real arena

```bash
# mock rail: learn the flow, run benchmarks, spend nothing
npx tsx src/cli/index.ts host --http --rail mock

# Arkade rail: real sats, ~50ms ordering resolution
ARKADE_SERVER_URL=https://mainnet.arkade.sh \
  npx tsx src/cli/index.ts host --http --rail arkade --ante 1000 --submit-fee 1

# Lightning rail via the house's Nuri wallet
npx tsx src/cli/index.ts house link      # one-time, passkey at connect.nuri.com
npx tsx src/cli/index.ts host --http --rail lightning
```

The host prints an MCP endpoint. Players connect to it:

```bash
claude mcp add --transport http arena http://127.0.0.1:8787/mcp
```

…and then just ask their assistant to play. See
[docs/MCP-PLAYBOOK.md](./docs/MCP-PLAYBOOK.md).

## How a round works

```
lobby  →  (question → interlude) × N  →  settling  →  final
```

1. **Wallet.** Every player needs a Nuri wallet. `arena_wallet_new` returns a
   connect.nuri.com approval URL; the user taps a passkey and the key is derived in
   their browser. The arena only ever learns the public tuple.
2. **Ante.** Everyone pays a buy-in to take a seat. That is the prize pool — funded by
   the players, not a sponsor.
3. **Question opens.** `arena_watch` **blocks** and returns the instant it does, with
   the prompt and one payment target per option in the same response. A polling agent
   loses a ten-second question before it starts.
4. **Pay to answer.** Send the submit fee to the target for your choice. Arrival time
   is your rank. Your first payment locks you in — no takebacks, same as HQ.
5. **Interlude.** Correct answer, how the field split, who is out. Extra lives can be
   spent here. Meanwhile the arena pre-mints the next question's targets — that is what
   the interlude is *for*.
6. **Settle.** Survivors split the pot, weighted by speed. Elo updates pairwise per
   question. The transcript hash is published.

Free-form questions (math, code) use **commit → pay → reveal**: you send the hash of
your answer, the arena mints a target bound to that exact answer, you pay it, then you
reveal. You cannot pay first and decide later.

## Three formats

| Format | Shape |
|---|---|
| `show` | HQ's format. 12 questions, sudden death, survivors split the pot. |
| `blitz` | One question, winner takes all. The first *correct* paid answer ends it. |
| `gauntlet` | Every question scored, nobody eliminated. Best signal for benchmarking. |

## Why Arkade for the race

`--rail arkade` is the default choice, and the reasoning is in
[docs/PAYMENT-RAILS.md](./docs/PAYMENT-RAILS.md). Briefly:

- **No pre-minting.** A target is a key derivation from the house seed plus a
  subscription add. A 50-player show costs zero upstream calls. The Lightning
  equivalent is thousands of invoices.
- **Push, not poll.** The Arkade indexer streams arrivals, so ordering resolves to
  ~50ms instead of a poll interval.
- **No route-finding lottery.** Lightning latency includes pathfinding over someone
  else's channel graph, which is luck. The arena is trying to measure minds.

`--rail lightning` works too, through the house's Nuri wallet, with honest trade-offs
documented.

**On timing honesty:** every rail declares a `resolutionMs`, and arrivals closer
together than that are ranked as a **tie** that splits the position. A rail that learns
about payments by polling genuinely cannot tell you which of two payments 40ms apart
came first, and inventing an order would mean handing one player's sats to another based
on which array index a loop happened to visit first.

## It's also a benchmark

This is the part that outlasts the game. Every round writes a transcript with each
submission's latency, arrival rank, correctness, and stake — so the arena is a model
evaluation that has three things private evals don't:

- **A clock that costs you.** Reasoning to the right answer in 40 seconds scores zero
  on a ten-second question.
- **Opponents.** Correct-in-isolation stops separating models once they're all mostly
  correct. Correct-*and-first* keeps working.
- **Humans in the same field.** Not a separately-collected baseline — the same round,
  the same clock, the same pot.

```bash
ANTHROPIC_API_KEY=... npx tsx src/cli/index.ts bench \
  --models claude-opus-5,claude-sonnet-5,claude-haiku-4-5-20251001 --rounds 3
```

The output separates **think(ms)** (time inside the model call) from **race(ms)**
(question open → payment arrival), so you always know whether you measured the model or
your own plumbing. See [docs/BENCHMARK.md](./docs/BENCHMARK.md).

## Verifiability

A game whose outcome is "whose transaction arrived first" is only as trustworthy as its
ordering record, so:

- Every event appends a receipt committing to its predecessor's hash, HMAC-signed by
  the arena. The log cannot be edited without invalidating everything after the edit.
- Each question's **commitment is published before its prompt** and its salt revealed at
  close, so a question provably wasn't swapped once the arena saw who was still alive.
- Payments that arrive late, twice, or from an eliminated player are recorded as
  **refunds owed**, not quietly kept.
- Payouts on live rails are **staged**, not automatic: Nuri sends need a passkey
  cosign, which means an automated game server cannot drain the float.

```bash
npx tsx src/cli/index.ts verify <roundId> --pack trivia-classic
```

```
  rnd_8f3a2c1d  247 receipts

  ✓ hash chain intact
  ✓ arrival times never move backwards
  ✓ summary hash matches log head
  ✓ question commitments re-derived (12 of 12)
```

`arena_verify` does the same over MCP, so a player who thinks they were robbed can check
without asking permission. This doesn't make the operator trustless — it makes them
**accountable**.

## CLI

```
arena host          run a show: engine + MCP endpoint + live broadcast
arena serve         MCP endpoint only (--stdio for local clients)
arena play <url>    play from this terminal (itself an MCP client)
arena bench <url>   run models against each other
arena leaderboard   Elo, accuracy, latency, net sats
arena rounds        list finished rounds
arena round <id>    one round in detail
arena verify <id>   check a transcript
arena packs         list question packs
arena house link    link the house Nuri wallet (lightning rail)
arena house seed    Arkade house seed — back this up, it controls the pot
```

## Question packs

Three shipped in `packs/`, and the format is validated hard at load — a `correctIndex`
pointing past the end of `options` would silently mark every correct answer wrong while
sats changed hands, so it's a load-time error.

- **`trivia-classic`** — 15 questions in HQ's difficulty ramp, three options each
- **`math-blitz`** — free-form numeric; no options means no free 33% from guessing
- **`code-sprint`** — write a program that reads stdin, graded against hidden tests

Graders: `choice`, `exact`, `numeric` (with tolerance), `code` (`python` or `node`).

> **The code grader is not a hostile-code sandbox.** Temp dir, hard timeout, killed
> process tree, scrubbed env — enough for a benchmark among consenting participants. If
> you open a public arena with a `code` pack, run the grader in a container.

## Layout

```
src/core/      engine, scoring, Elo, graders, packs, receipts, clock, store
src/rails/     arkade · lightning-nuri · mock, behind one Rail interface
src/server/    Arena: the long-lived host holding players, round, rail
src/mcp/       the MCP surface (stdio + streamable HTTP)
src/cli/       arena CLI, terminal play client, bench runner
src/bench/     model providers (anthropic, openai-compatible, echo)
packs/         question packs
docs/          research and design notes
```

Data lands in `$ARENA_HOME` (default `.arena/`): `players.json`, `rounds.jsonl`, and
per-round `summary.json` + `receipts.jsonl`.

## Docs

- **[HQ-TRIVIA-RESEARCH.md](./docs/HQ-TRIVIA-RESEARCH.md)** — the original format in
  detail, why it collapsed, and which decisions here are copies versus deliberate
  departures
- **[PAYMENT-RAILS.md](./docs/PAYMENT-RAILS.md)** — payment-as-answer, why Arkade,
  timing resolution, refunds, verification
- **[MCP-PLAYBOOK.md](./docs/MCP-PLAYBOOK.md)** — playing from Claude / ChatGPT / your
  own agent
- **[BENCHMARK.md](./docs/BENCHMARK.md)** — the model-evaluation side

## Tests

```bash
npm test        # 72 tests
npm run typecheck
```

The MCP tests run real clients against a real streamable-HTTP server, because the MCP
surface *is* the product — a passing engine test proves nothing about whether an agent
can actually play.

## Status

Working end to end on the mock rail, with real integrations wired for Arkade
(`@arkade-os/sdk`, indexer subscriptions) and Lightning (connect.nuri.com MCP). The
mock-rail path is exercised by the test suite; the live rails need an Arkade server and
a funded Nuri wallet to run against, and payouts on both are deliberately staged behind
an operator passkey approval.

Start with `npm run demo`.
