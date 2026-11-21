# Journal metrics — exact definitions

Every formula below is implemented once, in `shared/journal/`, and covered by known-answer tests in `tests/journal.test.ts`, `tests/context.test.ts` and `tests/journal-ui.test.ts`.

## Contracts

| Symbol | $ / point | $ / tick | Tick |
|---|---|---|---|
| NQ | 20 | 5.00 | 0.25 |
| MNQ | 2 | 0.50 | 0.25 |
| ES | 50 | 12.50 | 0.25 |
| MES | 5 | 1.25 | 0.25 |

Mini-equivalent size: 1 micro = 0.1 mini.

## Calendar (exchange time, America/New_York)

- **Trading date** is the ET date on which the Globex session closes. The session runs 18:00 ET to 17:00 ET the next day, so a trade at 19:00 Monday belongs to Tuesday, and Sunday-evening trades belong to Monday.
- **Daily halt** is 17:00–18:00 ET. The market is closed from Friday 17:00 until Sunday 18:00.
- **Holidays** (`daySchedule`):
  - **Closed:** New Year's Day, Good Friday, Christmas.
  - **Halt at 13:00 ET with no RTH session:** MLK Day, Presidents' Day, Memorial Day, Juneteenth, Independence Day, Labor Day, Thanksgiving.
  - **Early close at 13:15 ET:** the day after Thanksgiving, Christmas Eve, and July 3.
  - One-off exceptions are supported through overrides.
- **Sessions:**

  | Session | ET hours |
  |---|---|
  | Asia | 18:00 → London open |
  | London | 07:00 London time → 08:30 (02:00 ET normally, 03:00 ET in US/UK daylight-saving mismatch weeks) |
  | Pre-RTH | 08:30–09:30 |
  | Open | 09:30–10:00 |
  | Morning | 10:00–11:30 |
  | Lunch | 11:30–13:30 |
  | Afternoon | 13:30–15:00 |
  | Close | 15:00–16:00 |
  | Post-close | 16:00–17:00 |
- **Contract:** the front month (H/M/U/Z). It rolls 8 days before the third-Friday expiry. **Roll week** is the period from the roll date to expiry.

## Trades

- **A trade** runs from flat to flat, per account and contract.
  - **Scale-ins:** the entry price is the weighted-average entry.
  - **Scale-outs:** the exit price is the weighted-average exit.
  - **Gross P&L** = side × (Σ exit value − Σ entry value) × point value. This equals per-lot realization.
  - **Reversals:** a fill that crosses through zero is split. The closing part ends the trade. The remainder opens a new trade (id suffixed `#r`), and the fill's commission is pro-rated between the two.
- **Trade id** = `T:` + the id of the opening fill. It is stable across regrouping.
- **Costs** = Σ fill commission and fees. If a fill has none, half the round-turn fee schedule per contract is applied to it. The default schedule is NQ/ES $4.50 and MNQ/MES $1.24 round turn, editable per account.
- **Net** = gross − costs.
- **Points** = side × (exit average − entry average), per contract. **Ticks** = points / 0.25.
- **Outcome:**
  - **Breakeven** when |net| ≤ beTicks × qty × tick value (beTicks defaults to 1).
  - Otherwise **win** or **loss** by the sign of net.

## Risk and R

- **Initial stop:** the first protective stop seen on the trade's account and contract between entry and entry + 10 s. Sources are bracket stops, resting stop orders against the position, and manual entries.
- **1R ($)** = |entry average − initial stop| × point value × qty.
- **R** = net / 1R.
- **Moving the stop** never changes 1R. Every stop change is recorded and shown.
- **Missing R:**
  - **No stop:** R is null. If the setup has a default risk in points, R is shown as **assumed** and marked `*`.
  - **Stop on the wrong side of entry:** R is null and the reason is shown.

## Excursions

- **MAE / MFE** are measured in points per contract from the entry average, between entry and exit. Fill prices always count.
- **Data used:**
  - **1-second bars** when they cover the trade, accurate to one bar at each end.
  - **Otherwise 1-minute bars** that lie fully inside the holding period. Boundary bars contain prices from before or after the trade, so they are excluded and the trade is flagged.
  - **Otherwise fill prices only.**
- **Order ambiguous:** the same 1-minute bar holds both the worst and the best price.
- **Stop/target ambiguous:** one 1-minute bar touched both the initial stop and the target. These trades are excluded from stop analysis.
- **Exit efficiency** = points / MFE points, only when MFE > 0.

## Statistics

- **Win rate** = wins / (wins + losses). Breakevens are excluded. The 95% interval is Wilson's.
- **Expectancy ($)** = mean net per trade over all trades, including breakevens. **Expectancy (R)** = mean R over trades that have R.
  - Both use a percentile bootstrap 95% interval: 2,000 resamples, with a seeded generator so results are reproducible.
  - Fewer than 2 trades → no interval.
- **Profit factor** = Σ net of wins / |Σ net of losses|. If there are wins but no losses, it shows "no losses".
- **Max drawdown** = peak-to-trough on closed-trade equity in $.
  - The % version is measured against peak account equity and needs a starting balance.
- **Streaks:** breakevens neither break nor extend a streak.
- **Early signal:** any statistic based on fewer than 15 trades is greyed out and labelled.

## Market context (as of entry)

Context is computed by `buildContext()`. Its first step drops every bar that had not **completed** by the entry time (bar time + 1 min ≤ entry), and every daily bar from the current trading day. A test fills the future with absurd prices and checks that the context does not change. The only future-dated input is scheduled economic events, which are published in advance.

- **Prior day** = the most recent date with an RTH session: RTH high, low and close.
  - The settlement shown is approximate: the close of the last RTH bar. CME's official settlement is a VWAP over the final 30 seconds, which minute bars cannot reproduce.
- **ATR(20):** mean true range of up to 20 completed daily bars. It needs at least 5 bars, otherwise it is "unavailable".
- **Overnight:** high, low and range from 18:00 to the RTH open, or to the entry if earlier.
  - The range is also shown against its average over the last 20 days (needs at least 5 days).
  - **Inventory:** last overnight price minus prior settle. Within ±0.1 × ATR it counts as neutral.
- **Gap:** RTH open minus prior close (and minus prior settle), also as a fraction of ATR. **Filled** means price touched the prior close before the entry.
- **Opening ranges** (5, 15 and 30 minutes) and the **initial balance** (60 minutes) appear only once complete as of entry and only with at least 80% of their minutes present. Each shows:
  - **Position:** where the entry price was relative to the range.
  - **Broken:** whether price traded beyond either side of the range after it completed.
  - **Extension:** the largest move beyond the range, divided by the range's width.
- **Day type** is provisional and needs the initial balance.
  - Extended on both sides → neutral.
  - Extended ≥ 1 × IB on one side → trend.
  - Extended less than that → normal variation.
  - No extension → inside IB.
- **VWAP:** session VWAP from 18:00 and RTH VWAP from 09:30, using typical price × volume. σ is the volume-weighted standard deviation.
- **Value:** prior-RTH and developing volume profiles (70% value area). Bars without volume-at-price spread their volume evenly over their range, and the profile is flagged as estimated.
- **Levels:** prior high, low and close; overnight high and low; prior-week high and low; round numbers (every 100 for NQ, every 25 for ES). The distance to each is shown in ticks.
- **Intermarket:** 15- and 60-minute % return of NQ against ES (or MNQ against MES). Relative strength is the difference. **Confirming** means the signs are equal.
- **Order flow** (delta over 5 and 15 minutes) appears only when the feed truly measured bid/ask volume. Otherwise it says "unavailable".

## Insight engine

- **Rows.** One per closed trade in the current filter. `y` is the R multiple (trades without R are dropped) or net $.
- **Candidates.**
  - Every value of every facet, except outcome, grade, tag, hold, source and contract.
  - Plus every setup × {session, gap, or30, ib, vwap, withVwap, priorValue, onInventory, intermarket, withRS, volRegime, news, dayType, side} value.
  - A pair is compared against other trades of the same setup that have a known value for that facet.
- **Test.** Welch: t = (x̄₁ − x̄₂) / √(s₁²/n₁ + s₂²/n₂), with df by Welch–Satterthwaite. p is two-sided: I_{df/(df+t²)}(df/2, ½).
- **Tested only if** both sides have ≥ 15 trades.
- **Multiple testing.** Benjamini–Hochberg q-values across all tested candidates. A discovery has q ≤ 0.10.
- **Effect.** mean(group) − mean(rest). The CI is a 95% bootstrap (1,000 resamples, seeded) of the group mean, computed for discoveries and the top 40 explore rows.
- **Stability.**
  - Trades are split at the 70th percentile of entry time.
  - The result is *stable* if the effect has the same sign in both parts, each with ≥ 5 trades on each side.
  - It is *unstable* if the sign differs, and *insufficient* otherwise.
- **Recency.** The effect within the last 60 trading days. The result is *fading* if that effect flips sign or is less than half the all-time effect.
- **Impact.** effect × (group trades ÷ months spanned), where months = days / 30.44, with a minimum of 1. Discoveries are sorted by |impact|.

## What-if simulator (hypothetical)

- **Removing trades.**
  - Trades are replayed in entry order.
  - Filters (only these setups; skip facet values; skip ±15 min of high-impact news) remove trades.
  - Day rules are then evaluated per account and trading date on the kept trades only: stop after the Nth trade, stop after the Nth loss, stop once day net ≤ −max loss.
- **Stats.** n, net, $/month, expectancy, expectancy R (trades with R), win rate (wins ÷ (wins + losses)), max drawdown on the cumulative net.
- **Equity.** Both curves are indexed by actual trades. Removed trades leave the hypothetical curve flat.
- **Holdout.** The gain (hypothetical − actual expectancy per trade) is computed on the older 70% and the recent 30%.
  - *Fails* if it helped the older trades but not the recent ones.
  - *Too few* if the older part has fewer than 20 trades or the recent part fewer than 10.

## Pre-trade guardrails (shared/guard.ts)

These apply only when risk limits are enabled and the order adds exposure. An order is *reducing* when it is opposite to the position and its qty ≤ |position|. Reducing orders always pass.

- **Opening qty.** The order qty, or for a flip, qty − |position|.
- **Reference price.** The limit price (limit / stop-limit), the stop price (stop), or the last price (market / trailing).
- **Protective stop.**
  - The bracket stop: ref − side × stopTicks × tick.
  - Otherwise, the worst resting stop on the opposite side of an existing position: the lowest for longs, the highest for shorts.
- **Risk at stop.** (ref − stop) × side × point value × opening qty + round-trip commission × opening qty. Not computed if the stop is on the wrong side.
- **Rules:**
  - *requireStop*: there is no protective stop.
  - *riskPerTrade*: risk > risk per trade.
  - *dailyLossRoom*: day net (realized − commissions + unrealized) − risk < −max daily loss.
  - *lossUsed* (always a warning): −day net ≥ warn % × max daily loss.
  - *news*: a high-impact event within ±N minutes.
  - *openingMinutes*: entry in [RTH open, open + N min), using the exchange calendar.
  - *cutoff*: ET time ≥ cutoff and < 18:00.
  - *cooldown*: now < last losing exit today + N min.
- **Enforcement.** The browser evaluates the rules for the warning display and confirmation. The gateway evaluates them again before routing (paper and Tradovate) and refuses on any *block* finding.

## Room to the daily loss limit

- **Room.** max(0, max daily loss + day net).
- **Points at current size.** room ÷ Σ(|qty| × point value) over open positions. With several positions open, this assumes they all move against you together.
- **When flat.** The figure is shown per contract for NQ, ES and MNQ.
- **Max risk on the next trade.** min(risk per trade, room).

## Discipline score (shared/journal/discipline.ts)

- **Automatic checks** run per trading date on days with trades and limits enabled. Each check is only included if its rule is active.
  - At most N trades.
  - Max position.
  - No entry once the closed-trade net that day ≤ −max daily loss.
  - No entry after N consecutive losing closed trades.
  - Cool-down respected.
  - Every trade had a stop at entry.
  - Risk ≤ risk per trade (2% tolerance for rounding).
  - No entry within ±N min of a high-impact event. If no calendar is loaded and N ≥ 15, the frozen context's "within 15 min" flag is used instead.
  - Opening minutes respected.
  - Cutoff respected.
- **Day state.** Only trades that had *closed* before an entry count toward that entry's day state.
- **Manual checks.** Your daily checklist answers. Unanswered items are skipped.
- **Score.** round(kept ÷ applicable × 100), or none if no check applies.
- **Comparison.** Days with trades that scored 100 vs below 100: days, trades, mean day net with a 95% bootstrap range (2,000 resamples, seeded), net per trade, and a Welch p-value on day net. It is an early signal if either group has fewer than 15 days.

## AI coach (shared/coach/*, server/coach.ts)

**Engines**, in `auto` order:
1. Ollama on `127.0.0.1:11434`. The gateway probes `/api/tags` (1.5 s timeout) and picks the first match from a preferred list of small instruction models: qwen2.5 7b/3b, llama3.x 8b/3b, qwen3, gemma, phi, mistral.
2. Claude, only if the user added a key and turned it on.
3. The template coach.

To set up Ollama: install it from ollama.com, run `ollama pull qwen2.5:7b`, then click **Check again**.

**Input** (`buildCoachInput`): a JSON object with `kind`, `scope` and `sample` (n, enough, note), plus:
- Metric blocks (`M:all`, `M:week`, `M:day`, `M:discipline`).
- Insights (`I:…`), with means, trade counts and significance.
- Trades (`T:…`): time ET, side, net, R, MFE kept %, setup, and notes as text only.
- Days (`D:…`), events (`E:…`), your plan (`P:…`), your limits (`L:limits`), and current conditions (`C:now`, pre-market only).

Every object has an `id`. The numbers on objects with an id are the only numbers the coach may state.

**Output:** `{sections:[{title, items:[{text, cite[]}]}]}`, with fixed section titles and item caps per task:

| Task | Sections |
|---|---|
| Review | 3 strengths · 3 fixes · 1 rule |
| Weekly | Numbers 4 · Worked 3 · Cost 3 · Focus 1 |
| Pre-market | Plan · Calendar · History · Watch-outs |
| Trade | Went well 3 · Improve 3 |
| Chat | Answer 6 |

**Validator** (`validate.ts`): each item's text has the following removed first: IDs, dates, times, list markers, and text quoted verbatim from the input. Every remaining number (with %, k, $ and R handled) must be within max(½·10^−decimals, 1%) of a number in the input, and each item must cite at least one ID that exists. Market-call phrasing is rejected. A fabricated number fails the run, and `tests/coach.test.ts` checks this.

**Loop** (`run.ts`): model → validate → one retry listing the problems → template. The UI shows the engine, whether it fell back, and why.
