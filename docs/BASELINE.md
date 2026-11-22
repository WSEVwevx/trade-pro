# Baseline: the terminal as it was (tag `terminal-final`, commit b3d8ecd)

Measured 22 November 2026 on an AMD Ryzen 7 5825U, 15.3 GB RAM, Windows 11, Node 26.13.1, on a copy of `data/`.
Raw figures: [baseline-raw.json](evidence/baseline-raw.json), [baseline-restore.json](evidence/baseline-restore.json).

| Measure | Value |
| --- | --- |
| Code lines (ts, tsx, css, mjs) | shared 5,104 · server 4,856 · src 6,175 · tests 3,610 · scripts 1,567 · e2e 130 · **total 21,442** |
| Client JavaScript | 597,244 bytes (main chunk 180 kB gzipped) |
| Client CSS | 39,390 bytes |
| `dist` folder | 962,727 bytes |
| Server: process start to listening | 918 ms (first health answer 990 ms) |
| Client: navigation to first control | 278 ms on localhost |
| Client JS heap after 5 s | 9.5 MB |
| Server memory (working set, real app on the delayed feed) | 182 MB |
| Tests | 340 pass, 25 files, 7.4 s |
| Screens | 11 screenshots in [screenshots/terminal-final](screenshots/terminal-final) |

## Backup and restore proof

- Full copy of `data/` taken outside the project; a labelled snapshot added to `data/backups/`.
- `readBackup(makeBackup(doc))` gives a canonically identical document: 2 fills, 1 trade, net $10.50, R 0.105.
- Canonical SHA-256 of fills, stops, targets and notes before any change:
  `87d5052a92993035cebecaff4dd005067e3414635d3576fdee89b208ab8e1c26`
