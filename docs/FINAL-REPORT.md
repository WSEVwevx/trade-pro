# Final report: Trade Pro as a trading journal

Branch `journal`, local only and never pushed: 16 commits on top of `main`, counting this one. Every number below comes from a file in this repository.

## What it is now

A private journal for NQ, ES, MNQ and MES that never sends, stages or simulates an order. Every screen answers one of three questions:

| Question | Screens |
| --- | --- |
| What did I really do? | Today, Trades, the trade's case file (with replay of only the past), Capture, Inbox, Letters |
| Skill, luck, or too early to tell? | Review: Verdict, Mirror, Comparisons; blind grades |
| What one thing do I try next? | Lab: one randomised experiment at a time |

## Phases

| Phase | Commit | Proof |
| --- | --- | --- |
| 0 Baseline | 69ca7a5 | BASELINE.md, DATA-CONTRACT.md, HOW-A-JOURNAL-LIES.md |
| 1 Truth Bench | 2132cc0 | Sealed set: false discoveries 2.2% (target 10%), interval coverage 94–96% (TRUTH-BENCH.md) |
| 2 Cut and foundation | 1a184d0 | The no-orders test scans source, HTTP routes, the socket, dependencies and the built bundle; schema 3 with append-only fills and hash-chained testimony; byte-identical rebuild |
| 3 Design system | 4329586 | "Ledger" chosen from three working directions; axe 2.2 AA; visual tests |
| 4 Capture | 4bdec80, e73ce01, eeddae0 | Intent tickets, import desk with undo, statements checked fill by fill, 12 messy files, review queue at 19.8 keystrokes per trade |
| 5 Trade story | fadc808 | Leakage property: every view of the past equals itself on data cut at that moment |
| 6 Mirror | 55a2148 | Calibration refuses confidence written after entry; grades meet outcomes only through blind grades; every comparison goes in the ledger first |
| 7 Lab | 023b0c5 | Pairs of days from a sealed seed; an always-valid answer that failed its first test (9.3% false finds) and now holds at 1.2–4.8% |
| Audit 1 | 8ae03da | docs/AUDIT.md |
| 8 Coach | 3988ef5 | 107 known-answer questions; letters; a local model may only reword, and is overruled if a number differs |
| 9 Finish | 8124c75 | 10,105 trades: interactions p95 under 200 ms; screen changes in the built app p50 70 ms, p95 155 ms; three simulated reviews (REVIEWS.md) |
| 10 Proof | the commit adding this report | Migration proven on a copy; two-node run; every suite run once more (below) |

## Proof run (Phase 10)

- **Typecheck, unit tests and build:** all clean. 441 tests pass in 28 files, including the no-orders scan of the built bundle.
- **Interface tests:** 36 pass (e2e/ui.spec), including:
  - axe 2.2 AA on 17 screens in both themes;
  - no sideways scroll on 16 phone screens;
  - 12 visual snapshots.
- **Speed with 10,105 trades:** the screen-change test passes in the built app, at p50 59 ms and p95 141 ms (docs/evidence/phase9-browser.json).
- **Migration:** passed on a fresh copy of `data/`. That covers the snapshot, the restore check, the migrate step and the checksum. Trades and net are unchanged, all 6 old backups restore, and the schema 2 file is kept (docs/evidence/phase10-migration.json). `data/` was byte-for-byte unchanged afterwards.
- **Two-node failover test** (`npm run twonode`, ports 8880–8888, a journal write every 500 ms, docs/twonode-report.json). No scenario lost a record or an acknowledged write:

| Scenario | Result |
| --- | --- |
| Stop the primary | no outage; 28 of 28 writes saved |
| Kill the primary under load | the standby took over after 123 s; the old primary rejoined as standby |
| Cut the network between servers | no outage; 330 of 330 writes saved; the replica caught up once the link was back |
| Five deploys | 2 good releases went out; the 3 deliberately broken ones were rolled back |
| Rebuild an empty server | it was not promoted; 953 records copied back |
| A stale server comes back | it was not promoted; an alert asked for a person |

## What is not done, and why

1. **Your real journal is not migrated** (NEEDS-ME 2). The proof passed on a fresh copy, but the app you run from `main` reads only schema 2, so migrating `data/` now could break it. Run `npm run migrate -- --real` when you switch.
2. **No local model was installed**, so letters are written by rules. The rewording path was tested against a stand-in only (NEEDS-ME 1).
3. **Text PDF statements and numbers from pictures are not read** (D147, STRETCH).
4. **The first open of Comparisons with 10,000 trades takes about 0.35 s**; later opens about 0.1 s. It stays within p95.
5. **Unused code**: 76 exports and 24 types reported by knip, mostly server operations kept for the security screen.

## Rules, checked

The audit (AUDIT.md) and the Phase 10 run checked:
- no order code anywhere, including the bundle;
- commits authored as Trade Pro;
- `.claude/launch.json` never committed;
- the real `data/` folder byte-for-byte unchanged;
- no CDN or tracking;
- never "proven";
- cause-and-effect words only in the randomised Lab;
- no streaks or badges;
- a calm message for distress.

191 decisions are recorded in DECISIONS.md, each with what was rejected and why.
