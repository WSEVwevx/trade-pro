# Progress (working memory)

Branch `journal` from `main` b3d8ecd, tag `terminal-final`. Local only.

| Phase | State | Evidence |
| --- | --- | --- |
| 0 Baseline | done | BASELINE.md, DATA-CONTRACT.md, HOW-A-JOURNAL-LIES.md, screenshots/terminal-final |
| 1 Truth Bench | done | sealed d1 passed first time: FDR 2.2% (target 10%), coverage 94.0/94.3/95.6%; TRUTH-BENCH.md; tests/evidence.test.ts 17 pass |
| 2 Cut and foundation | done (server side) | 249 tests pass: rules.test (no orders: source, HTTP list, socket, deps, built bundle), testimony.test (versions, chain, as-known, byte-identical rebuild, v2 migration + v1 backups, abandoned paper position, damaged files), nqes.test. Code 21,442 → 10,768 lines (shared 3,815, server 2,482, tests 2,625, scripts 1,713, e2e 130, src 3). knip: files/deps clean except client libs for Phase 3; 72 unused exports open |
| 3 Design system | done | Ledger chosen (D131) from 3 working directions; 3 refinement rounds, no score under 8 (D132); screenshots round0 / r1 / final. Client: tokens.css, Num (true minus, privacy), 7 signature visuals (ribbon, fingerprint, R landscape, fog, decision map, year strip, evidence bar), virtualised table (sort, pin, resize, keys, copy), Ctrl+K, ?, capture, autosave + undo, skeletons, errors, density per view, colour-blind option, gallery #/gallery. shared/journal/review.ts (claims, verdict, days, completeness) + tests. 263 unit tests (review 7, tokens 7 new). Innovation gate: words placed on the trade’s own clock (before entry, during, after exit, with versions), the fog of luck around cumulative R, and hatched unknown days; e2e/ui.spec 14 pass (axe AA both themes, keyboard, privacy, URL, undo, visual) |
| 4 Capture | done | Intent tickets (D137), pure import steps shared with the demo (D138), inbox (D139), per-account statement reconciliation (D140), bars-must-hold-fills check (D141), shared refusal rules (D142), strict 404 (D143). Screens: Capture (plan desk, fills import with preview/mapping/undo/withdraw, bars, statement), Inbox, Needs-you on Today, Intent ticket dialog (I), palette commands. 273 unit tests (capture 10 new). e2e/ui.spec 23 pass: axe AA on 12 screens in both themes, import/undo/withdraw, ticket → trade join with R, plan desk + statement accept, inbox no-trade + undo, no sideways scroll on phone (11 screens), 12 visual snapshots. Live server checked on a throwaway data folder (ticket join, statements, lock refusal, undo, chain ok). Completion (D144-152): completeness gate on claims, fill-by-fill statement check, saved mappings, pasted tables, 12 messy fixtures (6 import, 6 explain why), one-at-a-time review queue (20 trades by keyboard: 19.8 keystrokes a trade, docs/evidence/phase4-keyboard-review.json; a script is not a person), missed trades, pictures with marks, voice notes (typed transcript; no local speech model), share sheet + Open with, watched folder on local installs. 296 unit tests; e2e/ui.spec 28 pass. Deferred: text PDF import (D147), reading numbers from pictures (STRETCH). Screenshots docs/screenshots/phase4/r1, r2, r3. Innovation gate: the intent ticket turns foresight into a measurable thing; bars that contradict the fills are refused; findings are held back when the record is too incomplete to support them |

**Next exact step:** Phase 5 trade story: replay, blind grading, twins, counterfactuals, compare.

**Open:** 78 unused exports, 27 unused types (none new from Phase 4); @simplewebauthn/browser unused until the security screen returns (Settings, Phase 9); real-data migration not yet run (only on copies); `npm run twonode` not yet re-run with journal writes (Phase 10).

**Processes/ports:** the user's preview of the old app runs on 8787 (real data). My test servers: 8870-8889.

**Design decisions:** schema 3 with append-only fills + hash-linked testimony; no market feed at all (bars only when
imported); new client from scratch; Playwright for screenshots.
