/** Right-hand trading column: depth ladder, time & sales, order ticket. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { INSTRUMENTS, type OrderRequest, type OrderType, type Sym, type Tif } from '../../shared/types';
import type { GuardFinding } from '../../shared/guard';
import { bookImbalance, buildProfile } from '../../shared/orderflow';
import { commission, positionSize, ticksToDollars } from '../../shared/risk';
import { lowerBound, tradingDayStart } from '../../shared/sessions';
import { feed, useFeed, useTick } from '../data/feed';
import { cancelAll, flatten, previewGuards, reverse, submitOrder } from '../data/actions';
import { useSeries } from '../chart/ChartPanel';
import { useStore } from '../state/store';
import { Check, Field, FloatWindow, Num, Seg, int, money, px, time, tone, useTz, vol } from '../ui/bits';

const ROW = 18;

export function Dom({ symbol }: { symbol: Sym }) {
  useTick(125);
  const f = useFeed();
  const account = useStore((s) => s.account);
  const armed = useStore((s) => s.armed);
  const qty = useStore((s) => s.qty);
  const box = useRef<HTMLDivElement>(null);
  const [rows, setRows] = useState(21);
  const [center, setCenter] = useState<number | null>(null);
  const series = useSeries(symbol, '1m');
  const prof = useRef<{ key: string; map: Map<number, number>; max: number }>({ key: '', map: new Map(), max: 0 });
  const inst = INSTRUMENTS[symbol];

  useEffect(() => {
    const ro = new ResizeObserver(() => { if (box.current) setRows(Math.max(5, Math.floor(box.current.clientHeight / ROW))); });
    if (box.current) ro.observe(box.current);
    return () => ro.disconnect();
  }, []);
  useEffect(() => setCenter(null), [symbol]);

  const d = f.depth[symbol];
  const last = f.last[symbol]?.p ?? f.quotes[symbol]?.last ?? null;
  const lastTick = last != null ? Math.round(last / inst.tickSize) : null;
  const half = Math.floor(rows / 2);
  let c = center;
  if (lastTick != null && (c == null || Math.abs(lastTick - c) > half - 3)) { c = lastTick; if (c !== center) queueMicrotask(() => setCenter(lastTick)); }

  // Session volume-at-price, refreshed once per second.
  const pk = `${symbol}:${Math.floor(Date.now() / 1000)}:${series.loaded}`;
  if (prof.current.key !== pk && series.loaded && series.bars.length) {
    const p = buildProfile(series.bars, lowerBound(series.bars, tradingDayStart(series.bars[series.bars.length - 1].t)), series.bars.length, 1);
    prof.current = { key: pk, map: new Map(p.rows.map((r) => [r.tick, r.vol])), max: p.maxVol };
  }

  const bids = new Map(d?.bids.map(([p, s]) => [Math.round(p / inst.tickSize), s]));
  const asks = new Map(d?.asks.map(([p, s]) => [Math.round(p / inst.tickSize), s]));
  const maxSize = Math.max(1, ...(d?.bids.map((x) => x[1]) ?? []), ...(d?.asks.map((x) => x[1]) ?? []));
  const acct = f.account(account);
  const mine = new Map<number, { q: number; side: number }>();
  for (const o of acct?.orders ?? []) if (o.symbol === symbol && o.status === 'working') { const p = o.type === 'limit' ? o.limit : o.stop; if (p !== undefined) { const t = Math.round(p / inst.tickSize); mine.set(t, { q: (mine.get(t)?.q ?? 0) + o.qty - o.filled, side: o.side }); } }
  const pos = acct?.positions.find((p) => p.symbol === symbol);
  const posTick = pos ? Math.round(pos.avg / inst.tickSize) : null;
  const imb = bookImbalance(d);
  const stale = feed.staleness(symbol) > 5000;

  const click = (tick: number, side: 1 | -1) => {
    if (!armed) return feed.notify('info', 'Ladder trading is disarmed. Arm it in the order ticket to place orders by clicking the ladder.');
    void submitOrder({ account, symbol, side, qty, type: 'limit', limit: tick * inst.tickSize, tif: 'DAY' });
  };

  if (!f.caps.depth) return (
    <div className="panel grow">
      <div className="panel-h"><span className="label">Depth · {symbol}</span></div>
      <div className="empty"><div>The active feed ({f.provider?.name ?? 'none'}) does not carry an order book.<br /><span className="faint">Depth needs a licensed real-time CME feed, or the simulator for practice.</span></div></div>
    </div>
  );
  return (
    <div className="panel grow">
      <div className="panel-h">
        <span className="label">Depth · {symbol}</span>
        <span className="src">10 levels · {stale ? 'stale' : 'live'}</span>
        <span className="sp" />
        <span className="src mono">{d ? `${int(d.bids.reduce((s, x) => s + x[1], 0))} × ${int(d.asks.reduce((s, x) => s + x[1], 0))}` : '—'}</span>
        <button className="btn ghost sm" onClick={() => setCenter(lastTick)} title="Re-centre ladder on last price">Centre</button>
      </div>
      <div className="imb" title={`Book imbalance ${imb == null ? '—' : (imb * 100).toFixed(0) + '%'} (bid − ask over displayed levels)`}>
        <i style={{ width: `${50 + (imb ?? 0) * 50}%`, background: 'var(--up)', opacity: 0.7 }} /><i style={{ flex: 1, background: 'var(--down)', opacity: 0.7 }} />
      </div>
      <div className="dom" ref={box}>
        {c == null || !d ? <div className="empty">{f.status === 'open' ? 'Waiting for depth…' : 'Gateway offline'}</div> : Array.from({ length: rows }, (_, i) => {
          const tick = c! + half - i;
          const b = bids.get(tick), a = asks.get(tick), m = mine.get(tick), pv = prof.current.map.get(tick) ?? 0;
          return (
            <div key={tick} className={`dom-row ${tick === lastTick ? 'last' : ''} ${tick === posTick ? 'pos' : ''}`}>
              <div className="b" onClick={() => click(tick, 1)} title={armed ? `Buy ${qty} limit @ ${px(tick * inst.tickSize)}` : undefined}>
                {m && m.side > 0 && <i className="mine">{m.q}</i>}
                {b !== undefined && <><i className="bar" style={{ width: `${(b / maxSize) * 100}%` }} /><span className="up">{b}</span></>}
              </div>
              <div className="p">{pv > 0 && <i className="vp" style={{ width: `${(pv / prof.current.max) * 100}%` }} />}<span>{px(tick * inst.tickSize)}</span></div>
              <div className="a" onClick={() => click(tick, -1)} title={armed ? `Sell ${qty} limit @ ${px(tick * inst.tickSize)}` : undefined}>
                {a !== undefined && <><i className="bar" style={{ width: `${(a / maxSize) * 100}%` }} /><span className="down">{a}</span></>}
                {m && m.side < 0 && <i className="mine">{m.q}</i>}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function Tape({ symbol }: { symbol: Sym }) {
  useTick(160);
  const tz = useTz();
  const [min, setMin] = useState(1);
  const [paused, setPaused] = useState(false);
  const frozen = useRef<typeof feed.tape.NQ>([]);
  const all = feed.tape[symbol];
  if (!paused) frozen.current = all.filter((t) => t.s >= min).slice(-70).reverse();
  const big = INSTRUMENTS[symbol].root === 'ES' ? 50 : 20;
  const mult = INSTRUMENTS[symbol].micro ? 2 : 1;
  return (
    <div className="panel" style={{ height: 190, flex: 'none' }}>
      <div className="panel-h">
        <span className="label">Time & sales</span>
        <span className="sp" />
        <span className="src">min size</span><Num value={min} min={1} max={1000} width={52} onChange={setMin} label="Minimum size to highlight" />
        <button className={`btn ghost sm ${paused ? 'on' : ''}`} onClick={() => setPaused(!paused)}>{paused ? 'Resume' : 'Pause'}</button>
      </div>
      <div className="scroll">
        {!frozen.current.length && <div className="empty">{feed.caps.orderFlow ? `No prints${min > 1 ? ` ≥ ${min}` : ''} yet` : 'The active feed does not publish individual trades.'}</div>}
        {frozen.current.map((t, i) => (
          <div key={`${t.t}-${i}`} className={`tape-row ${t.a > 0 ? 'up' : 'down'} ${t.s >= big * mult ? 'big' : ''}`}>
            <span className="muted">{time(t.t, tz)}</span><span style={{ textAlign: 'right' }}>{px(t.p)}</span><span style={{ textAlign: 'right' }}>{t.s}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

const TYPES: readonly (readonly [OrderType, string])[] = [['market', 'MKT'], ['limit', 'LMT'], ['stop', 'STP'], ['stoplimit', 'STP LMT'], ['trail', 'TRAIL']];

export function OrderEntry({ symbol }: { symbol: Sym }) {
  useTick(250);
  const f = useFeed();
  const account = useStore((s) => s.account);
  const armed = useStore((s) => s.armed);
  const qty = useStore((s) => s.qty);
  const setQty = (q: number) => useStore.getState().set({ qty: Math.max(1, Math.min(500, Math.round(q))) });
  const inst = INSTRUMENTS[symbol];
  const [type, setType] = useState<OrderType>('market');
  const [tif, setTif] = useState<Tif>('DAY');
  const [limit, setLimit] = useState<number | null>(null);
  const [stop, setStop] = useState<number | null>(null);
  const [trail, setTrail] = useState(10);
  const [bracket, setBracket] = useState(false);
  const [stopTicks, setStopTicks] = useState(20);
  const [targetTicks, setTargetTicks] = useState(40);
  const [trailing, setTrailing] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setLimit(null); setStop(null); }, [symbol]);

  const acct = f.account(account);
  const last = feed.last[symbol]?.p ?? f.quotes[symbol]?.last ?? null;
  const q = f.quotes[symbol];
  const pos = acct?.positions.find((p) => p.symbol === symbol);
  const working = acct?.orders.filter((o) => o.symbol === symbol && o.status === 'working').length ?? 0;
  const rs = acct?.riskSettings;
  const needsLimit = type === 'limit' || type === 'stoplimit', needsStop = type === 'stop' || type === 'stoplimit';
  const lim = limit ?? last ?? 0, stp = stop ?? last ?? 0;
  const risk$ = ticksToDollars(symbol, stopTicks, qty), reward$ = ticksToDollars(symbol, targetTicks, qty);
  const comm = rs ? commission(symbol, qty, rs) * 2 : 0;
  const unreal = pos && last != null ? (last - pos.avg) * pos.qty * inst.pointValue : 0;
  const sized = rs ? positionSize(symbol, rs.riskPerTrade, stopTicks, rs) : 0;

  const draft = (side: 1 | -1): OrderRequest => ({
    account, symbol, side, qty, type, tif,
    limit: needsLimit ? lim : undefined, stop: needsStop ? stp : undefined, trail: type === 'trail' ? trail * inst.tickSize : undefined,
    bracket: bracket && type !== 'trail' ? { stopTicks, targetTicks, trailing } : undefined,
  });
  const send = async (side: 1 | -1) => {
    if (busy) return;
    setBusy(true);
    try { await submitOrder(draft(side)); } finally { setBusy(false); }
  };
  const disabled = busy || f.status !== 'open' || last == null;
  // Personal guardrails, evaluated live for both directions (a stop or a flip makes them differ).
  const gBuy = acct ? previewGuards(draft(1)) : [], gSell = acct ? previewGuards(draft(-1)) : [];
  const blocked = (g: GuardFinding[]) => g.filter((x) => x.level === 'block').map((x) => x.text).join(' ');

  return (
    <div className="panel" style={{ flex: 'none' }}>
      <div className="panel-h">
        <span className="label">Order ticket · {symbol}</span><span className="sp" />
        <span className={`chip ${acct?.connected ? (acct.simulated ? 'sim' : 'ok') : 'bad'}`}>{acct ? (acct.connected ? (acct.simulated ? 'PAPER' : 'LIVE') : 'NOT CONNECTED') : 'NO ACCOUNT'}</span>
      </div>
      <div className="ticket">
        {acct && !acct.connected && <div className="banner bad">No broker is connected to this account. Orders cannot be placed and will never be reported as filled. Switch to the paper account or configure a broker adapter.</div>}
        {acct?.connected && f.caps.delayMs > 0 && <div className="banner warn">Prices are delayed ~{Math.round(f.caps.delayMs / 60000)} min. {q?.est ? `The price shown is a live estimate projected from ${q.est.proxy}; paper orders fill against that estimate, with no bid/ask spread.` : 'Paper orders fill against the delayed last price with no bid/ask spread.'}</div>}
        {acct?.connected && !acct.simulated && f.provider?.simulated && <div className="banner bad">Real broker account, simulated prices. Orders are blocked until you switch the data source to real data (Settings → Data & brokers).</div>}
        {acct?.connected && acct.broker.startsWith('Tradovate') && acct.simulated && f.provider?.simulated && <div className="banner bad">Tradovate demo trades at real market prices, but the chart shows simulated prices. Orders are blocked until you switch to real data.</div>}
        {acct?.risk.locked && <div className="banner bad">Trading locked — {acct.risk.lockReason}. Only exposure-reducing orders are accepted.</div>}
        <Seg value={type} onChange={setType} options={TYPES} />
        <div className="g2">
          <Field label="Quantity">
            <div className="row" style={{ gap: 4 }}>
              <button className="btn sm" onClick={() => setQty(qty - 1)} aria-label="Decrease quantity">−</button>
              <Num value={qty} min={1} max={500} onChange={setQty} />
              <button className="btn sm" onClick={() => setQty(qty + 1)} aria-label="Increase quantity">+</button>
            </div>
          </Field>
          <Field label="Time in force"><Seg value={tif} onChange={setTif} options={[['DAY', 'DAY'], ['GTC', 'GTC']] as const} /></Field>
        </div>
        <div className="row" style={{ gap: 4 }}>{[1, 2, 5, 10].map((n) => <button key={n} className={`btn sm ${qty === n ? 'on' : ''}`} onClick={() => setQty(n)}>{n}</button>)}
          <span className="sp" />
          <button className="btn sm" disabled={!bracket || sized < 1} title={rs ? `Size so a ${stopTicks}-tick stop risks ≤ ${money(rs.riskPerTrade)} incl. commission` : ''} onClick={() => setQty(sized)}>Size by risk{bracket && rs ? ` → ${sized}` : ''}</button>
        </div>
        {(needsLimit || needsStop || type === 'trail') && (
          <div className="g2">
            {needsStop && <Field label="Stop price"><Num value={stp} min={0.25} step={inst.tickSize} onChange={(v) => setStop(Math.round(v / inst.tickSize) * inst.tickSize)} /></Field>}
            {needsLimit && <Field label="Limit price"><Num value={lim} min={0.25} step={inst.tickSize} onChange={(v) => setLimit(Math.round(v / inst.tickSize) * inst.tickSize)} /></Field>}
            {type === 'trail' && <Field label="Trail (ticks)"><Num value={trail} min={1} max={2000} onChange={setTrail} /></Field>}
            {(needsLimit || needsStop) && <button className="btn sm" style={{ alignSelf: 'flex-end', height: 24 }} onClick={() => { setLimit(null); setStop(null); }} title="Track the last price until edited">Use last</button>}
          </div>
        )}
        {type !== 'trail' && <>
          <div className="row"><Check checked={bracket} onChange={setBracket}>Bracket (OCO stop + target)</Check><span className="sp" />{bracket && <Check checked={trailing} onChange={setTrailing}>Trailing stop</Check>}</div>
          {bracket && <>
            <div className="g2">
              <Field label="Stop (ticks)"><Num value={stopTicks} min={1} max={4000} onChange={(v) => setStopTicks(Math.round(v))} /></Field>
              <Field label="Target (ticks)"><Num value={targetTicks} min={1} max={4000} onChange={(v) => setTargetTicks(Math.round(v))} /></Field>
            </div>
            <div className="kv"><span>Risk / reward</span><span><span className="down">{money(-risk$)}</span> / <span className="up">{money(reward$, true)}</span> · {(targetTicks / stopTicks).toFixed(2)}R</span></div>
          </>}
        </>}
        <div className="kv"><span>Est. commission (round trip)</span><span>{money(comm)}</span></div>
        <GuardList buy={gBuy} sell={gSell} />
        <div className="row" style={{ gap: 8 }}>
          <button className="btn buy big" disabled={disabled || !!blocked(gBuy)} title={blocked(gBuy) || undefined} onClick={() => send(1)}>BUY {type === 'market' ? `@ ${px(q?.ask ?? last)}` : type === 'limit' ? `LMT ${px(lim)}` : TYPES.find((t) => t[0] === type)![1]}</button>
          <button className="btn sell big" disabled={disabled || !!blocked(gSell)} title={blocked(gSell) || undefined} onClick={() => send(-1)}>SELL {type === 'market' ? `@ ${px(q?.bid ?? last)}` : type === 'limit' ? `LMT ${px(lim)}` : TYPES.find((t) => t[0] === type)![1]}</button>
        </div>
        <div className="kv" style={{ borderTop: '1px solid var(--border)', paddingTop: 8 }}>
          <span>Position</span>
          <span>{pos ? <><span className={pos.qty > 0 ? 'up' : 'down'}>{pos.qty > 0 ? 'LONG' : 'SHORT'} {Math.abs(pos.qty)}</span> @ {px(pos.avg)} · <span className={tone(unreal)}>{money(unreal, true)}</span></> : <span className="muted">Flat</span>}</span>
        </div>
        <div className="g3">
          <button className="btn sm" disabled={!pos && !working} onClick={() => flatten(account, symbol)}>Flatten</button>
          <button className="btn sm" disabled={!pos} onClick={() => reverse(account, symbol)}>Reverse</button>
          <button className="btn sm" disabled={!working} onClick={() => cancelAll(account, symbol)}>Cancel all{working ? ` (${working})` : ''}</button>
        </div>
        <Check checked={armed} onChange={(v) => useStore.getState().set({ armed: v })}><span className={armed ? 'accent' : ''}>Arm ladder clicks and order hotkeys{armed ? ' — ARMED' : ''}</span></Check>
      </div>
    </div>
  );
}

/** Rule findings for the ticket's current order; labelled by side only when the sides differ. */
function GuardList({ buy, sell }: { buy: GuardFinding[]; sell: GuardFinding[] }) {
  const rows = new Map<string, { f: GuardFinding; sides: string[] }>();
  for (const [side, fs] of [['BUY', buy], ['SELL', sell]] as const) for (const f of fs) { const k = f.level + f.text; const e = rows.get(k) ?? { f, sides: [] }; e.sides.push(side); rows.set(k, e); }
  if (!rows.size) return null;
  return (
    <ul className="guards" aria-label="Rule checks for this order">
      {[...rows.values()].sort((a, b) => (a.f.level === b.f.level ? 0 : a.f.level === 'block' ? -1 : 1)).map(({ f, sides }) => (
        <li key={f.level + f.text} className={f.level}><b>{f.level === 'block' ? 'BLOCKED' : 'WARNING'}{sides.length === 1 ? ` · ${sides[0]}` : ''}</b> {f.text}</li>
      ))}
    </ul>
  );
}

export function SidePanel() {
  const symbol = useStore((s) => s.symbol);
  const modules = useStore((s) => s.modules);
  const width = useStore((s) => s.rightW);
  const floating = useStore((s) => s.floating);
  const parts = useMemo(() => ({ dom: <Dom key="dom" symbol={symbol} />, tape: <Tape key="tape" symbol={symbol} />, entry: <OrderEntry key="entry" symbol={symbol} /> }) as Record<string, React.ReactNode>, [symbol]);
  const docked = modules.filter((m) => !floating[m]);
  if (!docked.length) return null;
  return <div className="side" style={{ width }}>{docked.map((m) => parts[m])}</div>;
}
export const MODULE_NAMES: Record<string, string> = { dom: 'Depth ladder', tape: 'Time & sales', entry: 'Order ticket' };
/** Modules detached from the trading column, each in its own movable, resizable window. */
export function FloatingModules() {
  const symbol = useStore((s) => s.symbol);
  const floating = useStore((s) => s.floating);
  const modules = useStore((s) => s.modules);
  return <>{modules.filter((m) => floating[m]).map((m) => (
    <FloatWindow key={m} id={m} title={`${MODULE_NAMES[m]} · ${symbol}`}>
      {m === 'dom' ? <Dom symbol={symbol} /> : m === 'tape' ? <Tape symbol={symbol} /> : <OrderEntry symbol={symbol} />}
    </FloatWindow>
  ))}</>;
}
export { vol };
