# Progress (working memory)

Branch `journal` from `main` b3d8ecd, tag `terminal-final`. Local only.

| Phase | State | Evidence |
| --- | --- | --- |
| 0 Baseline | done | BASELINE.md, DATA-CONTRACT.md, HOW-A-JOURNAL-LIES.md, screenshots/terminal-final |
| 1 Truth Bench | done | sealed d1 passed first time: FDR 2.2% (target 10%), coverage 94.0/94.3/95.6%; TRUTH-BENCH.md; tests/evidence.test.ts 17 pass |

**Next exact step:** Phase 2: cut the terminal, schema 3, NQ/ES foundation.

**Processes/ports:** the user's preview of the old app runs on 8787 (real data). My test servers: 8870-8889.

**Design decisions:** schema 3 with append-only fills + hash-linked testimony; no market feed at all (bars only when
imported); new client from scratch; Playwright for screenshots.
