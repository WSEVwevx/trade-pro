# Progress (working memory)

Branch `journal` from `main` b3d8ecd, tag `terminal-final`. Local only.

| Phase | State | Evidence |
| --- | --- | --- |
| 0 Baseline | done | BASELINE.md, DATA-CONTRACT.md, HOW-A-JOURNAL-LIES.md, screenshots/terminal-final |

**Next exact step:** Phase 1: `shared/synth/` generator, `shared/evidence/` statistics, `shared/mirror/` detectors, bench.

**Processes/ports:** the user's preview of the old app runs on 8787 (real data). My test servers: 8870-8889.

**Design decisions:** schema 3 with append-only fills + hash-linked testimony; no market feed at all (bars only when
imported); new client from scratch; Playwright for screenshots.
