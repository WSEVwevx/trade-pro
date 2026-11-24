# Three simulated reviews (Phase 9)

These are not real people. Each is a reading of the finished app from one point of view, done on the synthetic
journal and the 10,000-trade journal (`?demo=big`), written down so the findings can be checked. Each finding has
what was done about it.

## 1. A futures day trader, at the end of the session

Wants: in five minutes, what happened today, whether it was a good day for the right reasons, and one thing for tomorrow.

| Finding | Severity | Done |
| --- | --- | --- |
| Review's headline said "about 1326 more trades would show it". A number of trades means little; time does. | high | Fixed: "about 1,326 more trades would show it, about 3 years at my pace" (pace = my trades with a known stop per trading day). D185 |
| Today answers "what did I really do?" in one screen: net, R from known stops, trades against my limit, reviewed, the session ribbon, the plan as written. The calm note appears when a limit is passed and asks nothing of me. | — | kept |
| Letters let me ask "how much did I lose on NQ shorts after a loss last week?" and show the trades behind the answer; the reading is printed, so a misread question is visible. | — | kept |
| The Lab shows today's arm before the open on Today and in the Lab; asking "did I follow it?" after the close takes one click. | — | kept |
| Opening Comparisons for the first time on 10,000 trades takes about a third of a second; later opens about 0.1 s. | low | Recorded (phase9-browser.json); computed after the first paint and kept per snapshot. A worker thread would remove it; not needed for p95. |

## 2. A statistician, reading every number

Wants: no number without its uncertainty, no correction skipped, no causal words without randomisation.

| Finding | Severity | Done |
| --- | --- | --- |
| The coach's average-R range treated every trade as independent, while Review clusters by day. The same question could get a narrower range in Letters than in Review. | high | Fixed: the coach uses Review's day-clustered fit, says "days counted as clusters", and gives no range when there are too few days. D186 |
| The Lab's interval was tested by simulation before use, failed (9.3% false finds), and was fixed (D170). | — | kept |
| Comparisons through the ledger: showing the correction for a longer ledger now redoes only e-BH, proven equal to a full recomputation by a test. | — | kept |
| The coach's win rate uses a Wilson range that does not cluster by day; it is labelled exploratory and paired with "a win rate says nothing about size". | low | Recorded; R per trade is the measure the app leans on. |
| Letters compare trades per day to my eight weeks before without a range. It is a description of my own record, not a claim, and is worded as one. | low | kept |

## 3. A designer and accessibility reviewer

Wants: one question per screen, calm type, keyboard and screen reader parity, phones, both themes.

| Finding | Severity | Done |
| --- | --- | --- |
| Letters answered "What did I tell myself?", not one of the three questions. | medium | Fixed in Phase 8: "What did I really do, week by week?" D182 |
| On a phone the Letters week list overflowed sideways: screen-reader-only labels escaped the scrolling list. | high | Fixed in Phase 8 and covered by the phone test (16 screens). |
| Twelve unread weeks in bold made a wall of bold in the list. | low | Fixed: a small dot marks unread; the text stays regular. |
| axe 2.2 AA passes on 17 screens in both themes and on the Lab designer; the Ask answer is a live region. | — | kept |
| "Trades to know" repeated the headline's new "3 years". | low | Fixed: the small cell keeps only the number. |
