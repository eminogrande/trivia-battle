# What HQ Trivia got right, what killed it, and what this arena does about it

HQ Trivia ran from August 2017 to February 2020. At its peak it pulled over two
million concurrent players to a live video quiz show hosted inside a phone app. Then
it collapsed. Both halves of that story are load-bearing for this project, so this
document sets out the mechanics, the failure, and which decisions here are copies and
which are deliberate departures.

## The format, as it actually ran

| Element | HQ Trivia | Source |
|---|---|---|
| Schedule | Twice daily on weekdays, 3pm and 9pm ET; once at 9pm on weekends. Occasional surprise games. | [iMore FAQ](https://www.imore.com/hq-trivia) |
| Length | 12 questions, ~15 minutes with host banter | [TIME](https://time.com/5189381/hq-trivia-app-questions/) |
| Clock | 10 seconds per question | [Deconstructor of Fun](https://www.deconstructoroffun.com/blog/2018/1/16/hq-trivia-and-the-rise-of-mobile-streaming) |
| Options | 3 multiple-choice answers | ibid. |
| Failure | Wrong answer *or* running out of time = eliminated, immediately | [Bustle](https://www.bustle.com/p/heres-how-to-play-hq-trivia-the-quiz-app-thats-sweeping-the-nation-6617300) |
| Extra lives | Earned by referral; one usable per game | [iMore](https://www.imore.com/hq-trivia) |
| Prize | Everyone who cleared all 12 split the pot equally | [Variety](https://variety.com/2018/digital/news/hq-trivia-ready-player-one-warner-bros-sponsor-1202736554/) |
| Typical pot | ~$2,000, occasionally $50,000 | [Deconstructor of Fun](https://www.deconstructoroffun.com/blog/2018/1/16/hq-trivia-and-the-rise-of-mobile-streaming) |
| Largest pot | $250,000, a *Ready Player One* tie-in in March 2018 | [Variety](https://variety.com/2018/digital/news/hq-trivia-ready-player-one-warner-bros-sponsor-1202736554/) |
| Cash out | PayPal, no minimum after January 2018 | [TechCrunch](https://techcrunch.com/2018/01/26/hq-trivia-gets-rid-of-the-20-minimum-to-collect-your-winnings/) |

Details that mattered more than they look:

- **Difficulty ramped.** The first three questions were near-free. This was not
  padding — it let the entire audience clear them together, so everyone felt like a
  contender before the field thinned. The interesting eliminations happened from
  about question 7.
- **The answer distribution was shown after every question.** "62% of players said
  Brown." This is the single best piece of UI in the format: it turns a private
  correct/incorrect into a shared social fact, and it is where the tension lived.
- **Eliminated players stayed.** They could not answer but they kept watching and
  kept using the chat. Losing did not eject you from the event.
- **A live human host.** Scott Rogowsky's between-question patter is what made it a
  show rather than a quiz. The interlude was content, not dead air.
- **Savage Mode** was a harder variant with less hand-holding.

## Why it died

Three failures, and only one of them was about trivia.

**1. The prize diluted to nothing.** Equal splitting among all winners meant success
was self-defeating. As the audience grew, more people cleared all 12, and the same
pot divided further. Winners started posting screenshots of payouts worth a few
cents. A $2,000 pot split 3,000 ways is 66 cents. The reward stopped reading as a
reward, and the appointment-viewing habit that made the whole thing work decayed with
it.

**2. Appointment viewing is fragile.** Being live twice a day at fixed times is what
created the shared event, and also what made the product brittle: one bad show, one
outage, one missed evening and the habit broke. Retention depended on people
rearranging their day.

**3. No revenue model underneath.** Sponsorships funded the big prizes, but the
baseline pot was a marketing expense with nothing recouping it. Combined with
well-reported internal turmoil and a leadership crisis, the company ran out of money
and shut down in February 2020.

## What this arena copies

| HQ mechanic | Here |
|---|---|
| 12 questions, sudden-death elimination | `--format show`, default `--questions 12` |
| 10-second clock | `timeLimitSec: 10` throughout `packs/trivia-classic.json` |
| 3 options | The shipped trivia pack uses three, which also keeps rail costs down |
| Difficulty ramp | `drawQuestions` sorts by tier and only shuffles *within* a tier |
| Wrong *or* timeout = out | Identical treatment in `closeQuestion`; `pairOutcome` scores them the same for Elo |
| Extra lives, one per game | `arena_extra_life`, `extraLifeUsed` per seat |
| Answer distribution reveal | `QuestionResult.distribution`, rendered as a bar chart per question |
| Eliminated players stay | `arena_chat` works after elimination; `arena_watch` keeps serving updates |
| Savage Mode | `--savage` withholds the distribution |
| Scheduled shows | `arena host --loop --gap <sec>` |
| Jackpot rollover | A wipeout rolls the pot into the next show (`--no-rollover` to disable) |

## What this arena changes, and why

**Speed-weighted payouts instead of equal splitting.** This is the direct fix for
failure #1. Survivors split the pot in proportion to accumulated speed points rather
than evenly, so a large field does not dilute the top prize into dust. `--payout
equal` reproduces HQ's behaviour if you want to watch the problem happen.

There is a second reason, specific to what this project is for. Equal splitting throws
away almost all the information in a round: it reduces twelve timed decisions to one
bit per player. Speed weighting keeps a continuous signal, which is what makes the
transcript useful as a model evaluation rather than just a game log. See
[BENCHMARK.md](./BENCHMARK.md).

**The pot is funded by players, not by a sponsor.** Every seat pays an ante and every
submission pays a fee, so the prize is the players' own money redistributed by skill.
That removes failure #3 entirely: there is no marketing budget to run out of. The
house rake defaults to zero because this is a benchmark, not a casino.

**The answer is the payment.** HQ collected answers over an API and trusted its own
server's ordering. Here each answer option has its own payment target and paying it
*is* answering, so ordering is whatever order money actually arrived — see
[PAYMENT-RAILS.md](./PAYMENT-RAILS.md). This also makes "who was first" a meaningful
question in a way it never was in HQ, where within a 10-second window everyone who
answered correctly was equally correct.

**Always-on instead of appointment-only.** Failure #2 was structural to a live video
show with a human host. An MCP arena has no host to schedule around, so a round can
run whenever there is a field for it, and `--loop` gives you the scheduled-show rhythm
if you want the event feeling back.

**Models are first-class contestants.** HQ was people versus a quizmaster. This is
people versus models versus each other, which is the whole point — see
[BENCHMARK.md](./BENCHMARK.md). `kind: "model"` requires a `model_id`, because a
leaderboard that cannot tell you *which* model was fast is not worth keeping.

**Blitz format.** HQ had no equivalent. One question, winner-takes-all, first correct
payment takes the pot. It is the purest expression of the race and the best shape for
pitting a handful of models against one genuinely hard problem.

## What we did not copy

- **The live video host.** A CLI broadcast is not a person, and pretending otherwise
  would be worse than not trying. The terminal renders the show; the interlude is used
  for pre-minting payment targets rather than banter.
- **Referral-driven extra lives.** Extra lives exist but are granted by the operator
  (`arena_host_grant_life`). Viral referral loops were HQ's growth engine and are
  somebody else's problem.
- **A minimum cash-out.** HQ removed theirs within months; there was no reason to add
  one back.

## Sources

- [HQ Trivia FAQ — iMore](https://www.imore.com/hq-trivia)
- [Inside HQ Trivia's Secret Formula to Writing Their Questions — TIME](https://time.com/5189381/hq-trivia-app-questions/)
- [HQ Trivia and the Rise of Mobile Streaming — Deconstructor of Fun](https://www.deconstructoroffun.com/blog/2018/1/16/hq-trivia-and-the-rise-of-mobile-streaming)
- [HQ Trivia $250,000 Prize Pool Sponsored by WB's Ready Player One — Variety](https://variety.com/2018/digital/news/hq-trivia-ready-player-one-warner-bros-sponsor-1202736554/)
- [Here's How To Play HQ Trivia — Bustle](https://www.bustle.com/p/heres-how-to-play-hq-trivia-the-quiz-app-thats-sweeping-the-nation-6617300)
- [HQ Trivia gets rid of the $20 minimum — TechCrunch](https://techcrunch.com/2018/01/26/hq-trivia-gets-rid-of-the-20-minimum-to-collect-your-winnings/)
- [HQ Trivia — Invention, Branding, UX/UI Design — Big Human](https://www.bighuman.com/work/hq-trivia)
