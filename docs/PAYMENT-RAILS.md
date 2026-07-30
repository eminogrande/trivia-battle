# Payment rails: why the answer is a payment, and why Arkade wins the race

## The core mechanic

In an ordinary quiz you send your answer to a server and the server decides what order
the answers came in. That is fine when nothing is at stake. It is not fine when the
first correct answer takes a pot of bitcoin, because the ordering is then the most
valuable thing in the system and it lives entirely inside one party's request queue.

So this arena does not accept answers. It accepts payments.

For every player, for every question, for every answer option, the arena mints a
**separate payment target**. Paying the target for option B *is* answering B. There is
no answer message, which means there is nothing to forge, replay, reorder, or
back-date. The submission is a transaction, and the race is decided by which
transaction arrived first.

Three properties fall out of this for free:

- **No takebacks.** A Lightning invoice settles once and an Arkade target is watched
  once. Your first payment locks your answer, exactly as HQ's first tap did.
- **You cannot answer without staking.** The submit fee is not a fee bolted onto an
  answer; it is the answer.
- **Ordering is not the operator's opinion.** It is the arrival sequence at the
  house's node, recorded in a hash-chained log the moment it happens.

For free-form questions (math, code) there is nothing to enumerate, so the flow is
**commit → pay → reveal**: you send `sha256("arena-answer-v1:" + nonce + ":" + answer)`,
the arena mints a target bound to that exact hash, and you pay it. You cannot pay first
and decide the answer later, because the money went to an address that only exists for
that one answer. A payment with no matching reveal is scored wrong — otherwise a player
could pay early on every question and only reveal when the odds looked good.

## Timing resolution, stated honestly

Here is the part most systems would fudge.

Whatever rail you use, it can only distinguish two arrivals down to some resolution. If
the arena learns about settlements by polling every 400ms, it genuinely does not know
whether a payment 40ms ahead of another came first. Inventing an order at that point
would mean handing one player's sats to another on the basis of which array index a poll
loop happened to enumerate first.

So every rail declares `resolutionMs`, and **arrivals closer together than that are
ranked as a tie and share the position.** Competition-style: a three-way tie for first
is followed by fourth. Elo treats a shared rank as a genuine draw, and the pot splits
between tied players. `arena_info` reports the resolution so players know what they are
racing on before they stake anything.

## The three rails

### `arkade` — the default, and the right choice for the race

The Arkade rail derives a fresh Arkade address per (player, question, option) from the
house seed:

```
privkey = HMAC-SHA256(houseSeed, "arena-target-v1:" + targetId)
script  = DefaultVtxo.Script({ pubKey, serverPubKey, csvTimelock })
address = script.address(hrp, serverPubKey)
```

It then registers those scripts with the Arkade indexer's subscription stream
(`subscribeForScripts` → `getSubscription`) and timestamps each `newVtxos` event the
instant it arrives.

Four reasons this is the rail to run:

1. **No pre-minting.** A target is a local key derivation plus a subscription add. A
   12-question show for 50 players costs zero upstream invoice calls. The Lightning
   equivalent is thousands of invoices.
2. **Push, not poll.** The indexer streams arrivals, so resolution is ~50ms rather than
   a poll interval.
3. **No route-finding lottery.** A Lightning payment's latency includes pathfinding
   across someone else's channel graph. That is luck, and the arena exists to measure
   thinking speed, not routing luck. An Arkade transfer goes to the operator and gets an
   instant preconfirmation, so the spread between two players is mostly the spread
   between two minds.
4. **Sub-dust submissions are viable**, so a 1-sat submit fee is real rather than
   ceremonial.

Configure with `ARKADE_SERVER_URL` (default `https://mainnet.arkade.sh`). The house seed
is generated at `$ARENA_HOME/house-seed` with mode 0600 on first use. **Back it up** —
every payment target derives from it, so losing it loses the pot. `arena house seed
--export` prints it deliberately.

### `lightning` — because everyone already has a Lightning wallet

Backed by the house's Nuri wallet through the connect.nuri.com MCP server. Mints a real
BOLT11 per (player, option) via `lightning_receive_invoice`, and learns about settlement
by polling `lightning_receive_sync`.

Honest trade-offs:

- **Invoice fan-out.** One invoice per player per option per question. A 20-player,
  12-question, 3-option show is 720 invoices. They are minted concurrently during the
  lobby and during each interlude — that is what those phases are *for* — with a
  concurrency cap so the arena does not rate-limit itself mid-show.
- **~400ms resolution**, because settlement is polled. All rows from a single poll share
  a timestamp on purpose: the rail does not know their relative order, and pretending
  otherwise would decide who gets paid.
- **Route-finding variance** is baked into every player's latency.

Set up with `arena house link`, which walks the connect.nuri.com passkey flow and saves
the public wallet tuple to `$ARENA_HOME/house-wallet.json`.

### `mock` — no bitcoin, exact ordering

Arrivals are timestamped inside `pay()`, so ordering is exact and a mock-rail race
measures pure agent latency with nothing else mixed in. This makes it both the
reference implementation of the semantics the live rails approximate, and the right rail
for benchmark sweeps you run hundreds of times. `arena_pay` is **refused** on the live
rails; there is no path where a tool call substitutes for money on mainnet.

## Payouts are staged, not automatic

Both live rails return `ok: false` from `payout()` with a "staged" message, and this is
deliberate.

Nuri's send path is `wallet_send_prepare` → passkey PRF assertion in the bridge browser
→ `wallet_send_cosign` → `wallet_send_complete`. The assertion needs a human tap. That
is a feature: **an automated game server cannot drain the float.** The arena computes
what is owed, writes it into the round summary and the receipt log, and the operator
approves the batch.

The same applies to the Arkade rail, where the house *does* hold every target key and
could sweep programmatically. Making that an explicit operator action rather than
something the game loop does on its own is the right default for a process that holds
other people's money.

## Refunds

Not every payment is a valid submission. Three cases:

- **Late** — arrived after the question closed. Targets are held open for a grace window
  of `4 × resolutionMs` after close specifically so late money is *captured* as a refund
  rather than vanishing.
- **Duplicate** — a second payment in the same question. The first locked the answer.
- **Ineligible** — from a player already eliminated, or not seated.

All three are recorded in `refundsOwed()` and surfaced by `arena_host_refunds`. The
arena does not quietly keep them.

## Verifying the ordering record

Ordering is only as trustworthy as the log. Every event appends a receipt that commits
to its predecessor's hash and is HMAC-signed by the arena, so the log cannot be edited
after the fact without invalidating every receipt after the edit. The head hash goes
into the round summary.

`arena verify <roundId> --pack <packId>` checks:

- the hash chain reconstructs from genesis
- payment arrival timestamps never move backwards
- the summary's `transcriptHash` matches the log head
- each question's commitment re-derives from its revealed salt — proving the question
  was fixed *before* the prompt was shown and not swapped once the arena saw who was
  still alive

`arena_verify` does the same over MCP, so a player who thinks they were robbed can check
without asking anyone's permission.

This does not make the operator trustless. It makes the operator **accountable**: a
player who kept their receipt can prove the log they were shown is not the log that was
published.
