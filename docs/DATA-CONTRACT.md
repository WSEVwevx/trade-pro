# Data contract (journal schema 3)

Two kinds of record are **primary**. Everything else can be deleted and is rebuilt identically.

## 1. Fills (what happened)
`fills[]`, append-only. One row per execution: account, symbol, contract, side, quantity, price, time, commission (or
unknown), source, simulated. Protective orders that a broker reported are `stops[]` and `targets[]`, also append-only.
A fill is never edited. An undone import or a deleted typed trade adds a row to `voids[]` (fill key, when, why); undoing
the undo adds another row. The last row for a key decides.

## 2. Testimony (what I said)
`testimony[]`, append-only. Each entry: `id`, `subject` (trade, day, setup, missed trade, experiment, insight, settings…),
`field`, `value`, `at` (when the server received it), optional `wrote` (the device's clock, when written offline) and
`basis` (`clock`, `offline`, `migrated`). The latest entry per subject and field is the current value; earlier ones stay
readable. Each entry carries `prev` and `h = SHA-256(prev + canonical(entry))`, so an edited past is detectable.

## 3. Evidence (inputs that are neither)
`bars.json`: minute bars I imported, for dates I traded. `media.json`: images and audio, by SHA-256. Both are inputs, kept
and backed up. Without them the dependent numbers become **unknown**, never estimated.

## Derived (rebuildable)
Trades, P&L, R, MAE/MFE, context, completeness, insights, twins, statistics. Computed from 1–3 by pure functions in
`shared/`. Tested byte for byte: delete, rebuild, compare; and rebuild from shuffled input.
Numbers that the old terminal froze from bars that no longer exist are kept in `legacy` and labelled so.

## Two clocks
- **Happened**: the fill time, or the time the statement is about.
- **Written**: `at`. `asKnown(doc, date)` keeps only fills with `t <= date` and testimony with `at <= date`. Entries whose
  writing time is unknown (`migrated`) count as written at migration, so they can never leak into an earlier view.
- A fill imported later was known to *me* when it happened but to the *journal* only at import: `asKnown` hides it until
  its import time.

## Sources (never mixed silently)
`recorded` (by a broker link, terminal era), `imported`, `typed`, `paper`, `synthetic`. Views default to **real** =
recorded + imported + typed, not simulated. Counterfactual results are never stored as trades.

## Unknown stays unknown
No stop recorded and none typed → R is unknown. A stop is never inferred from the exit. A typed stop shows when it was
typed. Commission missing → the fee schedule is used and labelled.

## Migration
Snapshot → prove the snapshot restores → migrate a copy → compare canonical checksums of fills and testimony, and every
trade's net P&L and R → only then write. Schema 2 backups restore through the same path.
