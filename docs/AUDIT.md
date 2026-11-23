# Audits

## Audit 1, after 10 commits (Phases 0–7), 2026-11-23

| Check | How | Result |
| --- | --- | --- |
| No orders (rule 1) | `tests/rules.test.ts` scans source, HTTP routes, the socket, dependencies and the built bundle; a search for order words finds only `heldBracket`, the COUNTERFACTUAL exit simulation | pass |
| Commits as Trade Pro, never the owner's email | `git log` over the 10 commits: all `Trade Pro <tradepro@localhost>` with the Co-Authored-By line; the owner's address appears 0 times in any diff | pass |
| `.claude/launch.json` never committed | `git log -- .claude/launch.json` on the branch | 0 commits, pass |
| Real data untouched (rule 3) | `git diff` on `data/` is empty; the folder's newest change (2026-11-22 00:44) predates this work and comes from the old app the owner runs on 8787 | pass |
| Private and free (rule 9) | External hosts in the built bundle: `www.w3.org` (SVG namespace strings) and `react.dev` (error text); no fetch to either. No CDN, no tracking | pass |
| Never "proven" (rule 5) | search of src and shared for "proven"/"proves" outside negations and the Lab's "the record proves when I learned the arm" | pass |
| Causal words only in the randomised Lab (rule 7) | search for caused/raised/lowered/improved/works outside `shared/lab` and `src/pages/lab.tsx` finds only "Back works" in the router comment | pass |
| No streaks, badges or rewards (rule 10) | search for streak/badge/congrat/achievement in the client (`streakOfLosses` is the calm limit check) | pass |
| Pure logic tested (rule 11) | 327 unit tests in 26 files; typecheck clean; build clean; e2e/ui.spec 35 pass (axe AA on 17 screens in both themes plus the Lab designer, no sideways scroll on 16 phone screens, 12 visual snapshots) | pass |
| Tests that failed their first honest version | Lab interval: 9.3% false finds under no effect at any look; fixed by shrinking the spread toward history (D170), now 1.2–4.8% across three kinds of day | fixed, recorded |
| Unused code | knip: 76 unused exports and 24 unused types (78/27 before; Lab internals made private in this audit), 1 unused dependency (@simplewebauthn/browser, waits for the security screen), 1 duplicate export in shared/ops/health.ts | open, listed in PROGRESS |
| Servers and temporary files | preview on 8871 stopped at the end of each phase; e2e-results removed; no files left in the scratch or temp folders | pass |

Not yet proven, carried forward: the real-data migration has run only on copies (Phase 10); `npm run twonode` has not been re-run with journal writes (Phase 10).
