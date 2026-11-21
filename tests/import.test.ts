import { describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { detectDateOrder, detectPreset, parseCsv, parseImport, parseNum, parseSide, parseSymbol, parseTime, planImport } from '../shared/journal/importer';
import { canonical, makeBackup, mergeJournals, readBackup } from '../shared/journal/backup';
import { buildTrades, emptyJournal, annotate, type JournalDoc } from '../shared/journal/schema';
import { JournalStore } from '../server/journal';
import type { MarketHub } from '../server/MarketHub';

const NY = 'America/New_York';
const tradesOf = (fills: JournalDoc['fills']) => buildTrades({ ...emptyJournal(), fills });

describe('CSV parsing', () => {
  it('handles quotes, embedded commas/newlines, CRLF, BOM and semicolons', () => {
    const r = parseCsv('﻿a,b,c\r\n1,"x, ""y""",3\r\n"multi\nline",2,\r\n\r\n');
    expect(r.header).toEqual(['a', 'b', 'c']);
    expect(r.rows).toEqual([['1', 'x, "y"', '3'], ['multi\nline', '2', '']]);
    expect(parseCsv('a;b\n1,5;2').delimiter).toBe(';');
  });
  it('reads symbols in every platform style', () => {
    const t = Date.UTC(2025, 10, 1);
    expect(parseSymbol('NQZ5', t)).toEqual({ sym: 'NQ', contract: 'NQZ5' });
    expect(parseSymbol('MNQZ25', t)).toEqual({ sym: 'MNQ', contract: 'MNQZ5' });
    expect(parseSymbol('NQ 12-25', t)).toEqual({ sym: 'NQ', contract: 'NQZ5' });
    expect(parseSymbol('MES 03-26', t)).toEqual({ sym: 'MES', contract: 'MESH6' });
    expect(parseSymbol('CME_MINI:NQZ2025', t)).toEqual({ sym: 'NQ', contract: 'NQZ5' });
    expect(parseSymbol('/ESZ5', t)).toEqual({ sym: 'ES', contract: 'ESZ5' });
    expect(parseSymbol('NQ1!', t)?.sym).toBe('NQ');
    expect(parseSymbol('CLZ5', t)).toBeNull();
    expect(parseSymbol('NQ junk', t)).toBeNull();
  });
  it('reads sides, numbers and times', () => {
    expect([parseSide('Buy'), parseSide('S'), parseSide('Sell Short'), parseSide('Buy to cover'), parseSide('Long'), parseSide('?')]).toEqual([1, -1, -1, 1, 1, null]);
    expect([parseNum('$1,234.50'), parseNum('(12.50)'), parseNum('2,09'), parseNum(''), parseNum('abc')]).toEqual([1234.5, -12.5, 2.09, null, null]);
    // 09:30 New York in November (EST, UTC−5) = 14:30 UTC; in July (EDT) = 13:30 UTC.
    expect(parseTime('11/03/2025 09:30:00', NY)).toBe(Date.UTC(2025, 10, 3, 14, 30));
    expect(parseTime('2025-07-01 09:30', NY)).toBe(Date.UTC(2025, 6, 1, 13, 30));
    expect(parseTime('7/1/2025 9:30:00 AM', NY)).toBe(Date.UTC(2025, 6, 1, 13, 30));
    expect(parseTime('7/1/2025 12:05:00 AM', NY)).toBe(Date.UTC(2025, 6, 1, 4, 5));
    expect(parseTime('01/07/2025 09:30', NY, 'dmy')).toBe(Date.UTC(2025, 6, 1, 13, 30));
    expect(parseTime('2025-07-01T13:30:00Z', 'Asia/Tokyo')).toBe(Date.UTC(2025, 6, 1, 13, 30));
    expect(parseTime('2025-07-01 08:30', 'America/Chicago')).toBe(Date.UTC(2025, 6, 1, 13, 30));
    expect(parseTime('13/45/2025 10:00', NY)).toBeNull();
    expect(detectDateOrder(['25/11/2025 10:00', '03/11/2025'])).toEqual({ order: 'dmy', ambiguous: false });
    expect(detectDateOrder(['03/04/2025']).ambiguous).toBe(true);
  });
});

const TRADOVATE_PERF = `symbol,_priceFormat,_priceFormatType,_tickSize,buyFillId,sellFillId,qty,buyPrice,sellPrice,pnl,boughtTimestamp,soldTimestamp,duration
NQZ5,-2,0,0.25,111,222,1,21000.25,21010.75,$210.00,11/03/2025 09:31:05,11/03/2025 09:40:00,8min 55sec
NQZ5,-2,0,0.25,333,444,2,21020.00,21015.00,$(200.00),11/03/2025 10:05:00,11/03/2025 10:01:30,3min 30sec
CLZ5,-2,0,0.01,555,666,1,60.00,60.50,$500.00,11/03/2025 10:05:00,11/03/2025 10:06:30,1min 30sec
`;
const TRADOVATE_ORDERS = `orderId,Account,Order ID,B/S,Contract,Product,Product Description,avgPrice,filledQty,Fill Time,lastCommandId,Status,_priceFormat,_priceFormatType,_tickSize,spreadDefinitionId,Version ID,Timestamp,Date,Quantity,Text,Type,Limit Price,Stop Price,decimalLimit,decimalStop,Filled Qty,Avg Fill Price,decimalFillAvg
1,APEX-1,9001, Buy,MNQZ5,MNQ,Micro E-mini,21000.00,2,11/04/2025 09:35:00,1,Filled,-2,0,0.25,,1,11/04/2025 09:35:00,11/04/2025,2,,Market,,,,,2,21000.00,
2,APEX-1,9002, Sell,MNQZ5,MNQ,Micro E-mini,21004.00,2,11/04/2025 09:50:00,1,Filled,-2,0,0.25,,1,11/04/2025 09:50:00,11/04/2025,2,,Limit,21004,,,,2,21004.00,
3,APEX-1,9003, Sell,MNQZ5,MNQ,Micro E-mini,,0,,1,Canceled,-2,0,0.25,,1,11/04/2025 09:51:00,11/04/2025,2,,Stop,,20990,,,0,,
`;
const RITHMIC = `Account,Status,Remarks,Buy/Sell,Qty To Fill,Symbol,Exchange,Qty Filled,Avg Fill Price,Limit Price,Order Number,Create Time,Update Time,Commission
R123,Complete,,B,1,ESZ5,CME,1,6000.25,,77,2025-11-05 09:30:00,2025-11-05 09:30:01,2.10
R123,Complete,,S,1,ESZ5,CME,1,6003.25,,78,2025-11-05 09:45:00,2025-11-05 09:45:02,2.10
R123,Cancelled,,S,1,ESZ5,CME,0,,5990,79,2025-11-05 09:30:00,2025-11-05 09:45:02,0
`;
const NT_EXEC = `Instrument,Action,Quantity,Price,Time,ID,E/X,Position,Order ID,Name,Commission,Rate,Account,Connection
NQ 12-25,Sell,2,21100.5,11/6/2025 10:00:00 AM,e1,Entry,2 S,o1,Entry,$4.18,1,Sim101,Playback
NQ 12-25,Buy,1,21090.5,11/6/2025 10:05:00 AM,e2,Exit,1 S,o2,Target1,$2.09,1,Sim101,Playback
NQ 12-25,Buy,1,21105.5,11/6/2025 10:07:00 AM,e3,Exit,-,o3,Stop1,$2.09,1,Sim101,Playback
`;
const NT_TRADES = `Trade number,Instrument,Account,Strategy,Market pos.,Qty,Entry price,Exit price,Entry time,Exit time,Entry name,Exit name,Profit,Cum. net profit,Commission,MAE,MFE,ETD,Bars
1,MES 12-25,Sim101,,Long,3,6000,6002,11/7/2025 9:31:00 AM,11/7/2025 9:40:00 AM,Entry,Exit,$30.00,$30.00,$3.72,$0,$0,$0,1
`;
const TV = `Symbol,Side,Type,Qty,Limit Price,Stop Price,Fill Price,Status,Commission,Leverage,Margin,Placing Time,Closing Time,Order ID
CME_MINI:NQZ2025,Buy,Market,1,,,21000,Filled,,,,2025-11-10 09:40:00,2025-11-10 09:40:00,2001
CME_MINI:NQZ2025,Sell,Limit,1,21012,,21012,Filled,,,,2025-11-10 09:40:30,2025-11-10 10:00:00,2002
CME_MINI:NQZ2025,Sell,Stop,1,,20990,,Cancelled,,,,2025-11-10 09:40:30,2025-11-10 10:00:00,2003
`;

describe('presets', () => {
  it('auto-detects each format', () => {
    for (const [csv, id] of [[TRADOVATE_PERF, 'tradovate-perf'], [TRADOVATE_ORDERS, 'tradovate-orders'], [RITHMIC, 'rithmic'], [NT_EXEC, 'ninjatrader-exec'], [NT_TRADES, 'ninjatrader-trades'], [TV, 'tradingview']] as const)
      expect(detectPreset(parseCsv(csv).header)?.id, id).toBe(id);
    expect(detectPreset(['foo', 'bar'])).toBeNull();
  });
  it('Tradovate Performance → lot pairs, P&L matches the file, other instruments skipped', () => {
    const p = parseImport(TRADOVATE_PERF, { tz: NY });
    expect(p.skipped).toEqual({ 'not NQ/MNQ/ES/MES': 1 });
    const ts = tradesOf(p.fills);
    expect(ts.map((t) => t.gross).sort((a, b) => a - b)).toEqual([-200, 210]); // = the file's pnl column
    expect(ts.find((t) => t.gross === -200)!.side).toBe(-1); // sold before bought → a short
    expect(p.warnings.join(' ')).toMatch(/fee schedule/);
  });
  it('Tradovate Orders: only filled rows; commission from schedule', () => {
    const p = parseImport(TRADOVATE_ORDERS, { tz: NY });
    expect(p.fills).toHaveLength(2);
    expect(p.skipped).toEqual({ 'status “Canceled”': 1 });
    const [t] = tradesOf(p.fills);
    expect(t).toMatchObject({ account: 'APEX-1', contract: 'MNQZ5', qty: 2, gross: 16, entryTime: Date.UTC(2025, 10, 4, 14, 35) });
  });
  it('Rithmic: commission column used, cancelled skipped', () => {
    const p = parseImport(RITHMIC, { tz: NY });
    const [t] = tradesOf(p.fills);
    expect(t).toMatchObject({ account: 'R123', gross: 150, costs: 4.2, net: 145.8 });
  });
  it('NinjaTrader executions: scale-out short with commission', () => {
    const [t] = tradesOf(parseImport(NT_EXEC, { tz: NY }).fills);
    expect(t).toMatchObject({ side: -1, qty: 2, gross: 0 + 10 * 20 - 5 * 20, costs: 8.36, account: 'Sim101' });
  });
  it('NinjaTrader trades: one round trip, commission split across the two fills', () => {
    const p = parseImport(NT_TRADES, { tz: NY });
    expect(p.fills.map((f) => f.commission)).toEqual([1.86, 1.86]);
    expect(tradesOf(p.fills)[0]).toMatchObject({ symbol: 'MES', side: 1, qty: 3, gross: 30, costs: 3.72 });
  });
  it('TradingView: paper flag, exchange-prefixed symbols, account from options', () => {
    const p = parseImport(TV, { tz: NY, simulated: true, account: 'TV Paper' });
    const [t] = tradesOf(p.fills);
    expect(t).toMatchObject({ account: 'TV Paper', contract: 'NQZ5', gross: 240, simulated: true, source: 'imported' });
  });
  it('custom mapping and bad rows reported with row numbers', () => {
    const csv = 'When,What,Dir,N,Px\n2025-11-03 09:30,NQZ5,BUY,1,21000\n2025-11-03 09:31,NQZ5,???,1,21001\nnot a date,NQZ5,SELL,1,21002\n2025-11-03 09:35,NQZ5,SELL,1,21004\n';
    const miss = parseImport(csv, { tz: NY });
    expect(miss.preset).toBeNull();
    const p = parseImport(csv, { tz: NY, preset: 'custom', mapping: { time: 'When', symbol: 'What', side: 'Dir', qty: 'N', price: 'Px' } });
    expect(p.fills).toHaveLength(2);
    expect(p.errors).toEqual([{ row: 3, issue: 'can’t read side “???”' }, { row: 4, issue: 'can’t read time “not a date”' }]);
    expect(parseImport(csv, { tz: NY, preset: 'custom', mapping: { time: 'When' } }).missing).toEqual(['side', 'symbol', 'qty', 'price']);
  });
});

describe('idempotent import', () => {
  it('the same file twice adds nothing; identical rows without ids still both count', () => {
    const csv = 'Symbol,Side,Qty,Fill Price,Closing Time\nNQZ5,Buy,1,21000,2025-11-10 09:40:00\nNQZ5,Buy,1,21000,2025-11-10 09:40:00\nNQZ5,Sell,2,21010,2025-11-10 09:50:00\n';
    const first = planImport(parseImport(csv, { tz: NY }), []);
    expect(first.add).toHaveLength(3);
    expect(new Set(first.add.map((f) => f.id)).size).toBe(3);
    const again = planImport(parseImport(csv, { tz: NY }), first.add);
    expect(again).toMatchObject({ add: [], alreadyImported: 3 });
  });
  it('skips fills a broker connection already recorded', () => {
    const p = parseImport(TRADOVATE_ORDERS, { tz: NY });
    const live = p.fills.map((f, i) => ({ ...f, id: 'live' + i, source: 'live' as const, t: f.t + 800 }));
    expect(planImport(p, live)).toMatchObject({ add: [], likelyRecorded: 2 });
    expect(planImport(p, live, { keepLikelyRecorded: true }).add).toHaveLength(2);
    // Different account in the file → not the same fill (copy-trading on two accounts).
    expect(planImport(p, live.map((f) => ({ ...f, account: 'OTHER' }))).add).toHaveLength(2);
  });
});

describe('backup round trip', () => {
  const doc = (): JournalDoc => {
    let d = emptyJournal();
    d.fills = parseImport(RITHMIC, { tz: NY }).fills;
    d.stops.push({ account: 'R123', contract: 'ESZ5', t: d.fills[0].t, price: 5995 });
    const id = buildTrades(d)[0].id;
    d = annotate(d, id, { setup: 'ORB', notes: 'patient entry', tags: ['A+'], screenshots: ['data:image/png;base64,iVBORw0KGgo='], grade: 4 }, 1);
    d.days['2025-11-05'] = { ...d.days['2025-11-05'], plan: { bias: 'long', levels: 'ONH 6001', scenarios: '', maxLoss: 300 }, planCreatedAt: 1, planEditedAfterOpen: null, sessionNotes: 'calm', review: '', rules: { 'No FOMO': true }, sleep: 4, stress: 2, focus: 5 };
    d.setups.ORB = { name: 'ORB', definition: 'break of the 15m range', criteria: ['volume'], createdAt: 1 };
    return d;
  };
  it('export → JSON text → restore gives back an identical journal and identical trades', () => {
    const d = doc();
    const text = JSON.stringify(makeBackup(d, Date.UTC(2025, 10, 20)));
    const r = readBackup(JSON.parse(text));
    if ('error' in r) throw new Error(r.error);
    expect(r.warnings).toEqual([]);
    expect(canonical(r.doc)).toBe(canonical(d));
    expect(canonical(buildTrades(r.doc))).toBe(canonical(buildTrades(d)));
    expect(JSON.stringify(makeBackup(r.doc, Date.UTC(2025, 10, 20)))).toBe(text);
  });
  it('rejects damaged or foreign files without changing anything, and flags edits', () => {
    expect(readBackup({ hello: 1 })).toEqual({ error: 'This is not a Trade Pro journal backup.' });
    const b = makeBackup(doc(), 0);
    expect(readBackup({ ...b, journal: { ...b.journal, fills: [{ id: 1 }] } })).toMatchObject({ error: expect.stringMatching(/malformed/) });
    expect(readBackup({ ...b, version: 9 })).toMatchObject({ error: expect.stringMatching(/newer/) });
    const edited = JSON.parse(JSON.stringify(b)); edited.journal.fills[0].price += 1;
    expect(readBackup(edited)).toMatchObject({ warnings: [expect.stringMatching(/Checksum/)] });
    expect('doc' in readBackup(b.journal)).toBe(true); // a bare journal.json is accepted
  });
  it('merge adds only what is missing; current notes win', () => {
    const cur = doc(), inc = doc();
    inc.fills.push(...parseImport(TV, { tz: NY }).fills);
    inc.annotations[Object.keys(inc.annotations)[0]] = { ...Object.values(inc.annotations)[0], notes: 'different' };
    const { doc: m, added, conflicts } = mergeJournals(cur, inc);
    expect(added.fills).toBe(2);
    expect(conflicts).toBe(1);
    expect(Object.values(m.annotations)[0].notes).toBe('patient entry');
    expect(mergeJournals(m, inc).added.fills).toBe(0); // merging twice is a no-op
  });
});

describe('journal store: import, undo, restore', () => {
  const store = () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'jimp-'));
    const hub = { rawBars: () => [] } as unknown as MarketHub;
    return { dir, s: new JournalStore(dir, [], { hub: () => hub, source: () => ({ feed: 'sim', simulated: true, delayed: false, orderFlow: false }), events: () => [], changed: () => {} }) };
  };
  it('preview changes nothing; commit adds; re-import is a no-op; undo removes; snapshots are kept', async () => {
    const { s, dir } = store();
    const pv = await s.importCsv(NT_EXEC, { tz: NY }, false);
    expect(pv.plan).toMatchObject({ newFills: 3, newTrades: 1, net: 91.64 });
    expect(s.doc.fills).toHaveLength(0);
    const c = await s.importCsv(NT_EXEC, { tz: NY, file: 'exec.csv' }, true);
    expect(s.trades()).toHaveLength(1);
    expect((await s.importCsv(NT_EXEC, { tz: NY }, true)).plan).toMatchObject({ newFills: 0, alreadyImported: 3 });
    expect(s.view().imports).toEqual([expect.objectContaining({ file: 'exec.csv', fills: 3, trades: 1 })]);
    expect(await s.undoImport(c.batchId!)).toEqual({ ok: true, removed: 3 });
    expect(s.trades()).toHaveLength(0);
    expect(readdirSync(path.join(dir, 'backups')).filter((f) => f.startsWith('journal-before-'))).toHaveLength(2);
  });
  it('warns when an import leaves a position open', async () => {
    const { s } = store();
    const r = await s.importCsv(NT_EXEC.split('\n').slice(0, 3).join('\n'), { tz: NY }, false);
    expect(r.plan.warnings.join(' ')).toMatch(/short 1 with no closing fill/);
  });
  it('restore replace and merge, each after a snapshot', async () => {
    const { s } = store();
    await s.importCsv(RITHMIC, { tz: NY }, true);
    const backup = JSON.parse(JSON.stringify(s.backupDoc()));
    await s.importCsv(TV, { tz: NY }, true);
    expect(s.trades()).toHaveLength(2);
    const pv = await s.restore(backup, 'replace', false);
    expect(pv).toMatchObject({ ok: true, current: { fills: 4 }, incoming: { fills: 2 } });
    expect(s.trades()).toHaveLength(2);
    expect(await s.restore(backup, 'replace', true)).toMatchObject({ ok: true, snapshot: expect.stringMatching(/^journal-before-restore-/) });
    expect(s.trades()).toHaveLength(1);
    expect(await s.restore({ nope: true }, 'replace', true)).toMatchObject({ ok: false });
    expect(s.trades()).toHaveLength(1);
  });
});
