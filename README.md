# Trade Pro — NQ / ES futures workstation

A desktop-first trading workstation for NQ, ES, MNQ and MES: canvas charting with order-flow
tooling, a depth ladder, a paper-trading broker with server-side risk controls, a fill-level trading
journal with honest statistics, pre-trade guardrails, a grounded AI coach and macro context.

![Journal dashboard](docs/screenshots/2-journal-dashboard.jpg)

## The journal

Everything is computed from recorded fills (paper, Tradovate, CSV import or manual). Every statistic
shows its sample size, and small samples are flagged as early signals. Paper trades and simulated
prices are labelled wherever they appear.

| Area | What it does | Details |
| --- | --- | --- |
| **Trades** | Flat-to-flat trades from fills (scale-ins/outs, flips), costs, initial-risk R, MAE/MFE, market context frozen at entry, replay chart, notes, tags, grades, screenshots | [METRICS.md](docs/METRICS.md) |
| **Dashboard** | KPIs with 95% ranges, equity and drawdown, calendar, breakdowns by any facet, execution stats | [METRICS.md](docs/METRICS.md) |
| **Insights** | Tests every situation (setup, session, time, context …) with Welch's t-test and Benjamini–Hochberg false-discovery control; ranks by impact; a what-if simulator with a holdout check | [METRICS.md](docs/METRICS.md) |
| **Daily** | Pre-market plan (locks at the open), checklist, session notes, review, automatic discipline score | [METRICS.md](docs/METRICS.md) |
| **Guardrails** | Personal pre-trade rules (stop required, risk per trade, daily-loss room, news window, opening minutes, cut-off, cool-down), each off / warn / block, enforced by the gateway | [METRICS.md](docs/METRICS.md) |
| **Coach** | Post-session review, weekly report, pre-market brief, per-trade feedback, chat. Local Ollama model or a template coach; every number is checked against your journal before it is shown | [METRICS.md](docs/METRICS.md) |
| **Import / export** | CSV presets for Tradovate, Rithmic, NinjaTrader and TradingView (idempotent, undoable), JSON backup and restore, CSV export, PDF report | [IMPORT.md](docs/IMPORT.md) |

Design decisions and the alternatives considered are in [DECISIONS.md](docs/DECISIONS.md).
Screenshots are in [docs/screenshots](docs/screenshots).

## Data sources

| Source | What you get | Status |
| --- | --- | --- |
| **Yahoo Finance (delayed)** — default | Real CME front-month OHLCV for all four contracts, ~10 min delayed, 1m bars for 7 days, 5m for 60 days, daily for 2 years | Works without credentials. Unofficial, undocumented endpoint: may change or rate-limit; personal evaluation only. No trades, bid/ask volume or depth. |
| **Trade Pro simulator** | Generated prices with full simulated order flow, footprint and depth | For practising the order-flow tools. Labelled SIMULATED everywhere. |
| **Licensed real-time CME feed** | Trades with aggressor side + MBP-10 depth | Not configured — needs a paid licence and an adapter (below). |
| U.S. Treasury | Daily par yield curve | Official, public. Daily close, not intraday. |
| Federal Reserve Board | FOMC meeting calendar, press-release RSS | Official, public. |
| TradingView | Embedded Advanced Chart widget | Official widget in its own iframe. CME futures and cash indices are not licensed for widgets, so it shows index-CFD or ETF proxies. |

**Live estimate (free).** Yahoo's futures bars are ~10 minutes late, but QQQ and SPY are quoted
live from 04:00 to 20:00 ET on business days. Trade Pro multiplies the live ETF price by the median
futures/ETF ratio over the latest overlapping minutes to estimate the missing minutes. On one day of
NQ data that projection was within 1.3 points (median) and 4.5 points (90th percentile) of the real
price. Estimated bars are dimmed and fenced on the chart, the header shows `LIVE ESTIMATE · QQQ`, and
the real delayed price is shown alongside. Outside ETF hours the estimate switches off and you see
plain delayed data. It is never exchange data and carries no volume.

Switch the price feed in **Settings → Data & brokers** (paper account must be flat) or with
`TRADEPRO_FEED=sim|yahoo`. Each feed declares its capabilities; anything it cannot measure —
delta, CVD, footprint, depth, tape — is shown as unavailable, and volume profiles built from
OHLCV-only bars are labelled "est".

There is deliberately **no TradingView login**: TradingView offers no data API for third-party
apps, and pulling its feed with your account would mean handling your password and scraping a
private socket against its terms.

## Tradovate (including prop-firm accounts)

**Settings → Data & brokers → Tradovate.** Choose Demo or Live, enter your Tradovate username and
password, and your API key (`cid` + secret) if you have one. Every account that login can see appears
in the top-bar account menu, prop-firm accounts included.

- Uses Tradovate's official API. The password goes only to the gateway on this computer, is used once
  for a token request, and is never saved. Tokens stay in memory and renew automatically.
- Tradovate normally requires API access on the account. If it refuses, Trade Pro shows Tradovate's
  message and what it usually means. A CAPTCHA penalty cannot be completed by third-party apps.
- **Prop firms decide whether outside software may trade their accounts.** Many block API access or
  forbid third-party platforms. Check your firm's rules first.
- Trade Pro's risk limits are checked before any order is sent; Tradovate and the firm still apply theirs.
- Orders to a broker account are refused while the chart shows simulated prices, and brackets on market
  entries are refused while prices are delayed. Live orders always ask for confirmation.
- Optional: once signed in, "Tradovate market data" becomes a data source (real-time quotes, depth and
  bars, if your account has a CME data subscription). Per-trade aggressor side is inferred from the quote.
- Not supported yet: trailing stops on Tradovate, and per-account risk settings (one set applies to all).

The gateway only accepts connections from Trade Pro's own pages, so other websites cannot send it orders.

## Open the app

Double-click **`TradePro.cmd`**. On first run it installs and builds, then starts the gateway and
opens **http://localhost:8787**. Keep that window open while you use the app; closing it stops Trade Pro.

Developer commands:

```bash
npm run dev        # hot-reloading client on http://localhost:5173 + gateway
npm run build      # typecheck and build the client into dist/
npm start          # gateway serving the built app on http://localhost:8787
npm test           # unit tests: sessions/DST, order flow, risk, paper fills, Tradovate (mock), journal maths,
                   # 20 hand-verified trades, insights, guardrails, coach grounding, import and backup round trip
```

Requires Node.js 20+.

## Install it on your phone (PWA)

Once Trade Pro runs at its HTTPS address ([DEPLOY.md](docs/DEPLOY.md)) it can be installed as an app:

- **Android (Chrome):** open the address, then use the menu and choose **Install app** (or "Add to Home screen").
- **iPhone / iPad (iOS 16.4+):** open it in Safari, tap **Share → Add to Home Screen**, then open Trade Pro from the home screen.
- **Desktop (Chrome / Edge):** use the install icon in the address bar.

Then, on each device you own:

1. **Alerts → Phone & background delivery → Send alerts to this device.** Price alerts and guardrail warnings
   are checked on the gateway every second and arrive even when the app is closed. Use **Send a test** to check.
2. Tick **Keep a copy of the journal on this device** to read the journal and daily notes with no connection.
   The copy is labelled "Offline — journal as of &lt;time&gt;". Notes written offline are sent on reconnect; if the
   same note was changed elsewhere meanwhile, the Journal asks which to keep. Orders can never be placed or
   queued offline.

The gateway generates its own push keys on first run; they are stored in `data/push.json` (the private half never
leaves the server).

## Use it as a website (free)

Trade Pro can run on two free Oracle cloud servers at one HTTPS address such as `https://mytrades.duckdns.org`: one
primary, one standby that takes over if it dies. Pushing to `main` tests and deploys it without interrupting users, backups
are encrypted and restore-tested, and the phone is alerted when something needs you. One-time setup:
[DEPLOY.md](docs/DEPLOY.md). When an alert comes: [OPERATIONS.md](docs/OPERATIONS.md). Security:
[SECURITY.md](docs/SECURITY.md). **Built and rehearsed on a PC; not yet run on real servers** (see Known limitations).

![Architecture](docs/architecture.svg)

## Architecture

```
shared/      Pure, strictly-typed domain logic used by both sides (unit-tested)
  types.ts        instruments, bars, orders, feed capabilities, wire protocol
  sessions.ts     DST-correct exchange time, CME trading day/week, session levels, US holidays
  orderflow.ts    bar building, footprint, imbalances, volume profile, tick/range/Renko builder
  indicators.ts   SMA EMA RSI MACD ATR Bollinger Keltner Stochastic ADX VWAP anchored-VWAP
  risk.ts         P&L, commissions, position sizing, pre-trade checks
  guard.ts        personal pre-trade guardrails (off / warn / block)
  journal/        fills → trades, R, MAE/MFE, context, metrics, insights, what-if, discipline, CSV import, backup
  coach/          coach input contract, grounding validator, template coach, prompt, run loop
server/      Gateway (Node + ws), binds to localhost (public mode: behind an HTTPS proxy)
  journal.ts      journal store: fills, frozen context, import/undo, backup/restore, daily backups
  coach.ts        Ollama auto-detection, optional Claude key (kept on the gateway), validation, fallback
  providers/      MarketDataProvider interface · YahooProvider · SimulatedProvider · live slot
  MarketHub.ts    vendor-neutral: validation, bar stores, aggregation, levels, hot-swappable feed
  brokers/        Broker interface · PaperBroker (book sweeps, queue position, partial fills,
                  brackets/OCO, trailing, risk lockouts) · live slot
  macro.ts        Treasury yields, FOMC calendar, Fed releases
  auth.ts         password, passkeys, two-factor, sessions (hashes on disk), read-only smoke role, rate limits
  repl.ts         two servers: replication, roles, failover, planned switchover   supervisor.ts  role-change restarts
  ops/            metrics, watchdog, alerts, status page, encrypted backups
             (pure logic for these: shared/ops/failover, repl, deploy, health · shared/infra)
deploy/      infra/ (Oracle) · setup.sh (provisioner) · receiver.sh (deploy key's only command) · fence-oci.sh · chaos.sh
scripts/     infra (servers) · deploy (blue-green) · chaos (drills) · twonode (local two-server rehearsal) · ops (backups)
e2e/         Playwright: smoke (read-only, after every deploy) and the full nightly suite
.github/     deploy on push · hourly outside check · nightly tests · weekly chaos drill · dependency updates
src/         React client
  data/feed.ts    socket lifecycle, auto-reconnect + resync, clock sync, live bar building, sign-in
  chart/          ChartEngine (single-canvas renderer + interaction), indicator registry, panel
  panels/ views/  ladder, tape, ticket, blotter · journal, intelligence, alerts, TradingView, settings
```

## Going live

1. **Market data** — implement `MarketDataProvider` against a licensed CME feed carrying trades with
   aggressor side and MBP-10 depth (e.g. Databento GLBX.MDP3, Rithmic, CQG, dxFeed): set `caps`, return
   history from `backfill`, push `onTrade` / `onDepth` into the sink, and add it to `feeds` in
   `server/index.ts`. Keep keys in `.env` on the gateway; nothing is entered in the browser.
2. **Broker** — implement `Broker` and register it in `brokers` in `server/index.ts`. Reuse `checkOrder`
   from `shared/risk.ts` before routing. Live orders always require confirmation in the client.

## Known limitations

- Real-time data and real order flow still require a paid CME licence; the free feed is delayed OHLCV,
  and the live estimate only covers 04:00–20:00 ET and can diverge in fast markets.
- Tick, range and Renko bars are rebuilt from 1-second / 1-minute bars, so intra-bar ordering is
  approximate (and on the delayed feed, from 1-minute OHLC only).
- CPI / PPI / payrolls dates are not fetched (BLS refuses automated access); add them by hand.
- Holiday detection flags the day; exact CME halt times are not modelled.
- Install and phone use (Phase 7) were tested in the desktop app's built-in browser on localhost:
  - The service worker caches the shell, and the app plus the saved journal opened with the gateway stopped.
  - Two notes were written offline: one synced on reconnect, the other was changed on the gateway meanwhile,
    became a conflict and was resolved with "keep both".
  - Order buttons were disabled while offline.
  - The layout was checked at 375 px.
  - Push sending, the endpoint allowlist, the hourly cap and gateway alerts are unit-tested with a fake push
    service.
  - **Not yet tested:** installing on a real phone, airplane mode on a phone, and a notification arriving with
    the app closed. The built-in browser refuses notification permission, and phone push needs the HTTPS server.
    Guardrail push covers the paper account only.
- Bracket stops attach when the entry order is completely filled, not on each partial fill.
- The password protects a single user. Exposing the gateway needs HTTPS: public mode refuses plain HTTP and
  requires a password ([DEPLOY.md](docs/DEPLOY.md)). The provisioner is written for Ubuntu and has not
  run on a cloud VM (next point).
- **Running itself on two servers: what is tested and what is not.** Tested on one Windows PC with two real gateways under
  load, the real deploy script and simulated prices ([results](docs/OPERATIONS.md#measured)): planned stop, crash, network cut,
  a rebuilt empty server, a stale old primary, and good, crashing and broken deploys with rollback. **Never run yet:**
  - Anything on Oracle, Linux, systemd, real Caddy, real DuckDNS, or GitHub Actions. `setup.sh`, `receiver.sh`, `fence-oci.sh`,
    `chaos.sh` and cloud-init are syntax-checked only; the Oracle planner is unit-tested against recorded API shapes; the
    workflows are parsed, not run. The harness uses stand-ins for Caddy, SSH, DuckDNS, ntfy and fencing.
  - The Oracle dynamic group and policy. Tenancies with identity domains may need the group created by hand.
  - Rebuilding a server from scratch, real deploy and failover times, and monthly bandwidth on a real server.
- Replication is asynchronous: a fill written in the last instant before a hard crash can be missing on the new primary.
- If only the network between the two servers breaks, the standby stops a healthy primary and takes over: safe, but an
  unnecessary switch.
- If both servers fail within a minute of each other, or the copy may be old, nothing takes over by itself and the phone
  alert asks you. A failover takes a bit over two minutes; browsers that cached the old address follow after the DNS change.
- A failover drops the Tradovate session: sign in to it again.
- Encrypted backups (`npm run ops`, [OPERATIONS.md](docs/OPERATIONS.md)) are tested end to end with a local
  folder as the store, including rebuilding a deleted data folder byte for byte. The Oracle Object Storage
  store is tested against a mock of its API only, and the systemd timers have not run on a server yet.
- Security ([SECURITY.md](docs/SECURITY.md)): passkeys are tested against a software authenticator, not yet a real
  phone or Windows Hello. The automated security check ran against a local gateway; its HTTPS, open-port and
  HSTS checks only run once the server is on the internet. The audit log shows tampering but cannot stop someone with root on the server.
- Self-healing and monitoring ([OPERATIONS.md](docs/OPERATIONS.md)) were tested on this PC:
  - The feed watchdog (3 restarts, then 1 alert, then recovery) is tested with a stalled fake feed.
  - The probe's give-up and peer-down alerts were tested against dead ports.
  - All 10 alerts were delivered to a local stand-in for ntfy.
  - Not yet run on a real server: the systemd restart limits, the root probe timer, the hourly GitHub
    check, starting a stopped Oracle VM, and alerts reaching a real phone. The OCI policy has not been
    tried on a real tenancy.
- The Tradovate adapter is tested against a mock of Tradovate's API, not a real account. Paper results are hypothetical.
- CSV import presets were built from the platforms' documented columns and tested on sample files, not on
  real exports from every platform version; unrecognised files can be mapped column by column.
- The AI coach has been tested with the template engine and with mocked Ollama/Claude replies; answer
  quality from a real local model depends on the model you install.
- Accessibility: keyboard focus is visible, dialogs trap focus, tables and controls are labelled and
  text meets WCAG AA contrast. The chart canvas and the click-to-trade ladder are mouse-first; the order
  ticket and keyboard shortcuts cover the same actions.
