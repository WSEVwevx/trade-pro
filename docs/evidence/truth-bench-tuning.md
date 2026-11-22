# Truth Bench

**All data on this page is SYNTHETIC.** Tuning set, detector version d1, code 49829808ce3a8ffb, 400 traders of each of 10 kinds, 1,000 trades
each, 35 looks per trader (the journal is checked constantly, and counted as such). Run: `npm run bench` on AMD Ryzen 7 5825U with Radeon Graphics, 49 s.

| Check | Required | Measured | |
| --- | --- | --- | --- |
| False discoveries, ever claimed at any look | at most 10.0% | 2.0% (± 0.5%) | pass |
| False discoveries, claimed at the end | at most 10.0% | 0.3% | pass |
| Clean traders with any false alarm in 1,000 trades | published | 2.5 per 100 (± 1.1), of which behaviour 1.5 | |
| 95% interval for mean R, n = 50 | 93-97% | 94.6% (± 0.9%, 2400 runs) | pass |
| 95% interval for mean R, n = 200 | 93-97% | 94.3% (± 0.9%, 2400 runs) | pass |
| 95% interval for mean R, n = 1000 | 93-97% | 95.2% (± 0.9%, 2400 runs) | pass |
| Always-valid interval, right at every look up to 1,000 | at least 95% | 98.4% | pass |

## Detectors

Power = share of traders with the flaw that were found by that many trades. Brackets: 95% interval of the score itself.

| Detector | Judged on | 50 trades | 200 trades | 1,000 trades | Median trades to find | Precision | False per 100 clean | Status |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Positive expectancy | real-edge | 0.0% [0.0%, 1.0%] | 5.5% [3.7%, 8.2%] | 80.5% [76.3%, 84.1%] | 650 | 97.0% | 0.3 | on |
| Negative expectancy | revenge | 0.0% [0.0%, 1.0%] | 3.8% [2.3%, 6.1%] | 18.5% [15.0%, 22.6%] | 650 | 77.1% | 0.9 | on |
| Quick re-entry after a loss | revenge | 1.8% [0.9%, 3.6%] | 96.8% [94.5%, 98.1%] | 100.0% [99.0%, 100.0%] | 110 | 96.9% | 0.4 | on |
| Size creeping up in the day | size-creep | 20.8% [17.1%, 25.0%] | 100.0% [99.0%, 100.0%] | 100.0% [99.0%, 100.0%] | 70 | 100.0% | 0.0 | on |
| Worse late in the day | fatigue | 0.0% [0.0%, 1.0%] | 15.3% [12.1%, 19.1%] | 86.0% [82.3%, 89.1%] | 450 | 91.2% | 0.8 | on |
| Leaving planned profit | early-exit | 0.3% [0.0%, 1.4%] | 33.3% [28.8%, 38.0%] | 99.5% [98.2%, 99.9%] | 300 | 97.5% | 0.1 | on |
| A setup losing its edge | decay | 0.0% [0.0%, 1.0%] | 0.0% [0.0%, 1.0%] | 47.0% [42.2%, 51.9%] | 850 | 91.3% | 0.3 | on |
| Trades missing from the journal | missing-logs | 95.8% [93.3%, 97.3%] | 100.0% [99.0%, 100.0%] | 100.0% [99.0%, 100.0%] | 20 | 100.0% | 0.0 | on |

## Luck

| Trader | What the journal claimed |
| --- | --- |
| Bad but lucky (true mean -0.1 R, first 200 trades selected to look good) | wrongly "positive expectancy" for 0.0%; found the truth by 1,000 trades for 2.3% |
| Good but unlucky (true mean +0.15 R, first 200 selected to look flat or bad) | wrongly "negative expectancy" for 0.0%; found the truth by 1,000 trades for 11.8% |

These two kinds are selected for misleading data, so they are not part of the false-discovery figure.

## How it is kept honest

- Tuning and sealed sets use different seeds. A sealed run is refused twice for one detector version, and each uses fresh seeds.
- Every run is logged: [truth-bench-log.jsonl](evidence/truth-bench-log.jsonl).
- Precision depends on this mix of traders. It is not the chance that a claim about *you* is right.
- The synthetic traders are simple. Real people mix flaws, and real markets change. Passing here is necessary, not sufficient.
