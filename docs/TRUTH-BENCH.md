# Truth Bench

**All data on this page is SYNTHETIC.** Sealed set, detector version d1, code 49829808ce3a8ffb, 400 traders of each of 10 kinds, 1,000 trades
each, 35 looks per trader (the journal is checked constantly, and counted as such). Run: `npm run bench -- --sealed` on AMD Ryzen 7 5825U with Radeon Graphics, 52 s.

| Check | Required | Measured | |
| --- | --- | --- | --- |
| False discoveries, ever claimed at any look | at most 10.0% | 2.2% (± 0.5%) | pass |
| False discoveries, claimed at the end | at most 10.0% | 0.4% | pass |
| Clean traders with any false alarm in 1,000 trades | published | 2.9 per 100 (± 1.2), of which behaviour 2.5 | |
| 95% interval for mean R, n = 50 | 93-97% | 94.0% (± 1.0%, 2400 runs) | pass |
| 95% interval for mean R, n = 200 | 93-97% | 94.3% (± 0.9%, 2400 runs) | pass |
| 95% interval for mean R, n = 1000 | 93-97% | 95.6% (± 0.8%, 2400 runs) | pass |
| Always-valid interval, right at every look up to 1,000 | at least 95% | 98.0% | pass |

## Detectors

Power = share of traders with the flaw that were found by that many trades. Brackets: 95% interval of the score itself.

| Detector | Judged on | 50 trades | 200 trades | 1,000 trades | Median trades to find | Precision | False per 100 clean | Status |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Positive expectancy | real-edge | 0.0% [0.0%, 1.0%] | 4.3% [2.7%, 6.7%] | 78.8% [74.5%, 82.5%] | 600 | 97.1% | 0.0 | on |
| Negative expectancy | revenge | 0.3% [0.0%, 1.4%] | 3.5% [2.1%, 5.8%] | 19.3% [15.7%, 23.4%] | 550 | 80.2% | 0.4 | on |
| Quick re-entry after a loss | revenge | 2.3% [1.2%, 4.2%] | 94.3% [91.5%, 96.1%] | 100.0% [99.0%, 100.0%] | 110 | 95.7% | 0.6 | on |
| Size creeping up in the day | size-creep | 22.8% [18.9%, 27.1%] | 99.8% [98.6%, 100.0%] | 100.0% [99.0%, 100.0%] | 70 | 99.3% | 0.4 | on |
| Worse late in the day | fatigue | 0.0% [0.0%, 1.0%] | 16.0% [12.7%, 19.9%] | 86.8% [83.1%, 89.7%] | 450 | 88.7% | 0.9 | on |
| Leaving planned profit | early-exit | 0.3% [0.0%, 1.4%] | 28.5% [24.3%, 33.1%] | 99.8% [98.6%, 100.0%] | 300 | 96.8% | 0.4 | on |
| A setup losing its edge | decay | 0.0% [0.0%, 1.0%] | 0.0% [0.0%, 1.0%] | 43.8% [39.0%, 48.6%] | 850 | 93.1% | 0.3 | on |
| Trades missing from the journal | missing-logs | 94.5% [91.8%, 96.3%] | 100.0% [99.0%, 100.0%] | 100.0% [99.0%, 100.0%] | 20 | 100.0% | 0.0 | on |

## Luck

| Trader | What the journal claimed |
| --- | --- |
| Bad but lucky (true mean -0.1 R, first 200 trades selected to look good) | wrongly "positive expectancy" for 0.0%; found the truth by 1,000 trades for 2.8% |
| Good but unlucky (true mean +0.15 R, first 200 selected to look flat or bad) | wrongly "negative expectancy" for 0.0%; found the truth by 1,000 trades for 11.5% |

These two kinds are selected for misleading data, so they are not part of the false-discovery figure.

## How it is kept honest

- Tuning and sealed sets use different seeds. A sealed run is refused twice for one detector version, and each uses fresh seeds.
- Every run is logged: [truth-bench-log.jsonl](evidence/truth-bench-log.jsonl).
- Precision depends on this mix of traders. It is not the chance that a claim about *you* is right.
- The synthetic traders are simple. Real people mix flaws, and real markets change. Passing here is necessary, not sufficient.
