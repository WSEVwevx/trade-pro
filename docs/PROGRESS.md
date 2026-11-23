# Progress (working memory)

Branch `journal` from `main` b3d8ecd, tag `terminal-final`. Local only.

| Phase | State | Evidence |
| --- | --- | --- |
| 0 Baseline | done | BASELINE.md, DATA-CONTRACT.md, HOW-A-JOURNAL-LIES.md, screenshots/terminal-final |
| 1 Truth Bench | done | sealed d1 passed first time: FDR 2.2% (target 10%), coverage 94.0/94.3/95.6%; TRUTH-BENCH.md; tests/evidence.test.ts 17 pass |
| 2 Cut and foundation | done (server side) | 249 tests pass: rules.test (no orders: source, HTTP list, socket, deps, built bundle), testimony.test (versions, chain, as-known, byte-identical rebuild, v2 migration + v1 backups, abandoned paper position, damaged files), nqes.test. Code 21,442 → 10,768 lines (shared 3,815, server 2,482, tests 2,625, scripts 1,713, e2e 130, src 3). knip: files/deps clean except client libs for Phase 3; 72 unused exports open |
| 3 Design system | done | Ledger chosen (D131) from 3 working directions; 3 refinement rounds, no score under 8 (D132); screenshots round0 / r1 / final. Client: tokens.css, Num (true minus, privacy), 7 signature visuals (ribbon, fingerprint, R landscape, fog, decision map, year strip, evidence bar), virtualised table (sort, pin, resize, keys, copy), Ctrl+K, ?, capture, autosave + undo, skeletons, errors, density per view, colour-blind option, gallery #/gallery. shared/journal/review.ts (claims, verdict, days, completeness) + tests. 263 unit tests (review 7, tokens 7 new). Innovation gate: words placed on the trade’s own clock (before entry, during, after exit, with versions), the fog of luck around cumulative R, and hatched unknown days; e2e/ui.spec 14 pass (axe AA both themes, keyboard, privacy, URL, undo, visual) |

**Next exact step:** Phase 4 capture: inbox, CSV import screen, intent ticket, pre-market desk, reconciliation, completeness.

**Open:** 76 unused exports (recheck after Phase 4); @simplewebauthn/browser unused until the security screen returns (Settings, Phase 4); real-data migration not yet run (only on copies); `npm run twonode` not yet re-run with journal writes (Phase 10).

**Processes/ports:** the user's preview of the old app runs on 8787 (real data). My test servers: 8870-8889.

**Design decisions:** schema 3 with append-only fills + hash-linked testimony; no market feed at all (bars only when
imported); new client from scratch; Playwright for screenshots.
