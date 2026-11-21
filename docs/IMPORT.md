# Importing, exporting and backing up the journal

Everything here runs on the Trade Pro gateway on your computer. Nothing is uploaded anywhere.

## CSV import (Journal → Import)

1. Export a CSV from your platform (steps below).
2. In Trade Pro, choose the file. The format is detected automatically, or you can pick it yourself.
3. Check the preview, then press **Import**. Nothing is saved until you do.

The preview shows:
- how many rows the file has, how many new trades and fills it would add, and their net P&L;
- how many fills are already imported, or were already recorded live;
- the date range of the new fills;
- warnings, skipped rows (for example cancelled orders or other instruments), and rows it couldn't read, by row number.

**Safety**
- **Idempotent:** importing the same file twice adds nothing.
  - Each fill gets a stable ID: the platform's own order/fill/execution ID when the file has one.
  - Without one, the ID is a hash of account, contract, side, quantity, price and time, plus a counter. So two genuinely identical rows in one file both count, and re-importing still adds nothing.
- **No double counting with live recording.** A fill that matches one a broker connection already recorded is skipped. A match means the same contract, side, quantity and price within 2 seconds, and the same account if the file names accounts. There is a checkbox to import those anyway.
- **Snapshot first.** Every import saves `data/backups/journal-before-import-<time>.json` before changing anything.
- **Undo.** Each import is recorded and can be undone under Import → Previous imports. Undo removes exactly the fills that import added.
- **Partial history.** If an import leaves a position open, for example because the file starts or ends mid-trade, you get a warning naming the account and contract.

**Options**

| Option | What it does |
|---|---|
| Times in the file are | The timezone of times with no offset. Defaults to this computer's zone, which is what Tradovate, NinjaTrader and R\|Trader normally export. ISO times with `Z` or an offset are used as they are. |
| Date order | Auto (D/M if any first part is over 12, else M/D, with a warning if it can't tell), M/D/Y or D/M/Y. |
| Account | Used when the file has no account column. Default `IMPORTED`. |
| Paper / sim | Marks the trades as paper, so they are labelled hypothetical everywhere. |

**Commissions:** taken from the file's commission column when it has one. Otherwise they come from your fee schedule (Settings → Journal), and the preview says so.

**Symbols:** only NQ, MNQ, ES and MES are imported. Other instruments are counted as skipped. These forms are understood:
- `NQZ5`, `NQZ25`, `NQZ2025`
- `NQ 12-25` (NinjaTrader)
- `/NQZ5`
- `CME_MINI:NQZ2025` (TradingView)
- `NQZ5.CME`
- `NQ1!` (continuous; the contract is inferred from the date)

### Formats

Headers are matched by name, ignoring case, spaces and punctuation. Column order doesn't matter, and extra columns are ignored.

These layouts come from the platforms' own help pages and journal vendors' import guides, and they vary with platform version and the columns you have switched on. If a file isn't recognised, choose **Other — map columns myself** and pick the columns. The same mapping panel also opens automatically when a required column is missing.

| Preset | One row is | Recognised columns (first match wins) | How to export |
|---|---|---|---|
| **Tradovate — Performance** | a matched buy/sell lot pair | symbol, qty, buyPrice, sellPrice, boughtTimestamp, soldTimestamp, buyFillId, sellFillId | Account Reports → Performance → Download CSV. No commissions; uses your fee schedule. |
| **Tradovate — Orders** | a filled order (average price) | Account, Order ID, B/S, Contract, filledQty / Filled Qty, avgPrice / Avg Fill Price, Fill Time / Timestamp, Status | Orders → Download CSV. Only `Filled` rows are imported. |
| **Rithmic R\|Trader Pro** | an order or fill | Account, Order Number, Buy/Sell, Symbol, Qty Filled, Avg Fill Price, Update Time / Fill Time / Create Time, Status, Commission | Completed Orders or Fill History → right-click the headings to add Qty Filled, Avg Fill Price, Update Time and Order Number → Export CSV. Cancelled orders are skipped. |
| **NinjaTrader 8 — Executions** (preferred) | an execution | Instrument, Action, Quantity, Price, Time, ID, Commission, Account | Trade Performance → Executions → Generate → right-click → Export. Keeps scale-ins and scale-outs. |
| **NinjaTrader 8 — Trades** | a round trip | Trade number, Instrument, Account, Market pos., Qty, Entry/Exit price, Entry/Exit time, Commission | Trade Performance → Trades → Export. The commission is split evenly across the entry and exit fills. |
| **TradingView** | an order | Symbol, Side, Qty, Fill Price, Closing Time / Placing Time, Order ID, Status, Commission | Trading panel → History → enable the columns → Export data. Only `Filled` rows are imported; tick **Paper** for paper trading. |

TradingView **strategy-tester** exports ("List of trades") are backtests, not executions. They are deliberately not supported, so a backtest can't be mixed into your real journal.

Status values that count as filled: Filled, Fill, Complete(d), Executed, Partially filled.

## CSV export (Journal → Export CSV)

One row per trade, for the trades in the current filter. The columns include:
- identifiers and times: id, trading date, account, contract, UTC entry/exit times;
- prices and money: averages, points, gross, costs, net;
- risk: outcome, R and its source, stop, target;
- excursions: MAE/MFE with their resolution, exit efficiency;
- context: session;
- your notes: setup, grade, tags, notes;
- provenance: source, paper flag, and the feed used for the market context.

## JSON backup (Journal → Backup)

- **Download backup** gives one file with the whole journal: fills, stops, targets, notes, tags, grades, screenshots, day plans and checklists, setups, settings, the edit log, frozen market context, and the import history. It includes a format tag, counts, and a checksum.
- **Restore**, once a backup file is chosen, shows what it would change before anything happens.
  - **Merge** (default) adds only what's missing. Fills are matched by account and ID. Notes, day notes and setups from the backup fill in only what you don't have; when both versions differ, your current one is kept and the conflict is counted. The edit log is combined. Merging the same backup twice changes nothing.
  - **Replace** swaps in the backup.
  - Either way the current journal is first saved to `data/backups/journal-before-restore-<time>.json` (or `before-merge`). The newest 20 snapshots are kept.
- **Validation:** a damaged file (malformed fills, unknown version, not a Trade Pro file) is rejected and nothing changes. A backup edited after export still restores, with a checksum warning. A bare `data/journal.json` is accepted too.
- **Automatic backups:** the gateway also keeps one copy per day, the last 30, in `data/backups/journal-YYYY-MM-DD.json`.

Round-trip guarantee (`tests/import.test.ts`): export → restore gives the same journal and the same derived trades. Comparison uses canonical JSON, so key order doesn't matter.

## PDF report (Journal → PDF report)

The report is a print-ready page, previewed inside the app. **Print / Save as PDF** opens the browser's print dialog; choose "Save as PDF". **Download HTML** saves the same page as a file.

It covers the trades in the current journal filter, optionally limited to the last 30 days, this month or the last 7 days. It contains:
- net, gross and costs; trade count and W/L/BE;
- win rate, expectancy and average R, each with a 95% range;
- profit factor, max drawdown, best and worst day;
- the equity curve;
- breakdowns by setup, session, weekday and instrument (groups under 15 trades greyed as early signal);
- the trade list (last 400).

Paper trades, imported trades and simulated-price context are stated at the top.
