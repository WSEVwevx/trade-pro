# How a journal lies, and what stops it here

| Lie | How it happens | Defence | Test |
| --- | --- | --- | --- |
| **Hindsight** | Notes written after the result are read as if they were the plan | Two clocks; every note shows how late it was; blind grading hides everything after entry | `testimony.test`: as-known views; `blind.test`: nothing after entry is present |
| **Survivorship** | Abandoned setups and failed ideas disappear | Nothing is deleted; retired setups stay in the statistics; a graveyard is searchable | `lab.test`: graveyard keeps every idea with its result |
| **Selective logging** | Losing days go unimported or unreviewed | Completeness score, reconciliation against the statement, missing days drawn as missing; low completeness blocks claims | `completeness.test`, `reconcile.test` |
| **Peeking** | Looking until it is significant, then stopping | Always-valid e-values and confidence sequences | `evidence.test`: false alarms under continuous looking stay under alpha |
| **Overfitting** | Slicing until something looks good | A ledger of every comparison with e-BH correction across all of them; exploratory never becomes supported on the same trades | `ledger.test`, Truth Bench false discoveries |
| **Leakage** | Later prices or results inside an "at entry" view | Context, twins, replay and grading are built only from data up to that instant; the same output must come from truncated input | `leak.test`: truncating the future changes nothing |
| **Mislabelling** | Paper, synthetic or counterfactual numbers pass as real | Source on every fill, real-only default, synthetic store is separate, counterfactuals never saved as trades | `sources.test` |
| **Double counting** | One bad trade is charged to several habits | Cost ranges split each dollar once (lower: unique, upper: alone) | `mirror.test`: the parts never exceed the whole |
| **False precision** | 12 trades, two decimals | Interval and n beside every claim; fog drawing; "too early to tell" is a result | `evidence.test`: coverage 93-97% |
| **Forgetting its own errors** | Old wrong insights vanish | Every insight is stored with a prediction and a check date, and scored in public | `coach.test`: track record and retractions |
