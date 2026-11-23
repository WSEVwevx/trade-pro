# Progress (working memory)

Branch `journal` from `main` b3d8ecd, tag `terminal-final`. Local only.

| Phase | State | Evidence |
| --- | --- | --- |
| 0 Baseline | done | BASELINE.md, DATA-CONTRACT.md, HOW-A-JOURNAL-LIES.md, screenshots/terminal-final |
| 1 Truth Bench | done | sealed d1 passed first time: FDR 2.2% (target 10%), coverage 94.0/94.3/95.6%; TRUTH-BENCH.md; tests/evidence.test.ts 17 pass |
| 2 Cut and foundation | done (server side) | 249 tests pass: rules.test (no orders: source, HTTP list, socket, deps, built bundle), testimony.test (versions, chain, as-known, byte-identical rebuild, v2 migration + v1 backups, abandoned paper position, damaged files), nqes.test. Code 21,442 → 10,768 lines (shared 3,815, server 2,482, tests 2,625, scripts 1,713, e2e 130, src 3). knip: files/deps clean except client libs for Phase 3; 72 unused exports open |

**Next exact step:** Phase 3: three design directions (Today, Trade, Review) on SYNTHETIC data, screenshots at 4 sizes x 2 themes, score, choose.

**Open:** e2e/*.spec.ts still describe the terminal (rewrite with the UI in Phase 3); 72 unused exports; real-data migration not yet run (only on copies); `npm run twonode` not yet re-run with journal writes (Phase 10).

**Processes/ports:** the user's preview of the old app runs on 8787 (real data). My test servers: 8870-8889.

**Design decisions:** schema 3 with append-only fills + hash-linked testimony; no market feed at all (bars only when
imported); new client from scratch; Playwright for screenshots.
