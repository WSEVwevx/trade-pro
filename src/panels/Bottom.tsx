/** Bottom blotter: positions, orders, fills, P&L / risk, today's closed trades. */
import { useMemo } from 'react';
import { INSTRUMENTS, type Position } from '../../shared/types';
import { tradingDate } from '../../shared/journal/spec';
import { feed, useFeed, useTick } from '../data/feed';
import { flatten, reverse } from '../data/actions';
import { useStore } from '../state/store';
import { confirmDialog, duration, int, money, px, time, tone, useTz } from '../ui/bits';

const TABS: [string, string][] = [['positions', 'Positions'], ['working', 'Working orders'], ['history', 'Order history'], ['fills', 'Executions'], ['pnl', 'P&L & risk'], ['today', 'Today']];
const TYPE: Record<string, string> = { market: 'MKT', limit: 'LMT', stop: 'STP', stoplimit: 'STP LMT', trail: 'TRAIL' };

export function BottomPanel() {
  useTick(500);
  const f = useFeed();
  const tab = useStore((s) => s.bottomTab);
  const account = useStore((s) => s.account);
  const height = useStore((s) => s.bottomH);
  const tz = useTz();
  const acct = f.account(account);
  const working = acct?.orders.filter((o) => o.status === 'working' || o.status === 'held') ?? [];
  const history = acct?.orders.filter((o) => o.status !== 'working' && o.status !== 'held').slice().reverse() ?? [];
  const day = tradingDate(f.now());
  const today = useMemo(() => (f.journal?.trades ?? []).filter((t) => t.account === account && t.tradingDate === day).slice().reverse(), [f.journal, account, day]);
  const unreal = (acct?.positions ?? []).reduce((s, p) => { const l = feed.last[p.symbol]?.p ?? f.quotes[p.symbol]?.last; return l == null ? s : s + (l - p.avg) * p.qty * INSTRUMENTS[p.symbol].pointValue; }, 0);
  const r = acct?.risk, rs = acct?.riskSettings;
  const net = r ? r.realized - r.commissions + unreal : 0;
  const counts: Record<string, number> = { positions: acct?.positions.length ?? 0, working: working.length };

  return (
    <div className="panel" style={{ height, flex: 'none' }}>
      <div className="tabs">
        {TABS.map(([k, l]) => <button key={k} className={tab === k ? 'on' : ''} onClick={() => useStore.getState().set({ bottomTab: k })}>{l}{counts[k] ? <span className="count">{counts[k]}</span> : null}</button>)}
        <span className="sp" />
        <span className="src" style={{ marginRight: 10 }}>{acct ? `${acct.id} · ${acct.simulated ? 'simulated fills' : acct.connected ? 'live' : 'not connected'}` : ''}</span>
        <span className="label">Day net</span><span className={`mono ${tone(net)}`} style={{ margin: '0 10px 0 6px', fontWeight: 600 }}>{money(net, true)}</span>
      </div>
      <div className="scroll">
        {tab === 'positions' && (!acct?.positions.length ? <div className="empty">No open positions</div> :
          <table className="grid"><thead><tr><th>Instrument</th><th>Side</th><th>Qty</th><th>Avg price</th><th>Last</th><th>Points</th><th>Unrealized</th><th>Exposure</th><th>Held</th><th /></tr></thead><tbody>
            {acct.positions.map((p) => { const l = feed.last[p.symbol]?.p ?? f.quotes[p.symbol]?.last ?? null; const pts = l == null ? null : (l - p.avg) * Math.sign(p.qty); const u = l == null ? null : (l - p.avg) * p.qty * INSTRUMENTS[p.symbol].pointValue; return (
              <tr key={p.symbol}><td className="t">{p.symbol}</td><td className={p.qty > 0 ? 'up' : 'down'}>{p.qty > 0 ? 'LONG' : 'SHORT'}</td><td>{Math.abs(p.qty)}</td><td>{px(p.avg)}</td><td>{px(l)}</td><td className={tone(pts)}>{px(pts)}</td><td className={tone(u)}>{money(u, true)}</td>
                <td>{l == null ? '—' : money(Math.abs(p.qty) * l * INSTRUMENTS[p.symbol].pointValue)}</td><td>{duration(f.now() - p.openedAt)}</td>
                <td><button className="btn sm" onClick={() => flatten(account, p.symbol)}>Close</button> <button className="btn sm" onClick={() => reverse(account, p.symbol)}>Reverse</button></td></tr>); })}
          </tbody></table>)}
        {tab === 'working' && (!working.length ? <div className="empty">No working orders</div> :
          <table className="grid"><thead><tr><th>Time</th><th>Instrument</th><th>Side</th><th>Qty</th><th>Type</th><th>Limit</th><th>Stop</th><th>TIF</th><th>Role</th><th /></tr></thead><tbody>
            {working.map((o) => <tr key={o.id}><td>{time(o.created, tz)}</td><td className="t l">{o.symbol}</td><td className={o.side > 0 ? 'up' : 'down'}>{o.side > 0 ? 'BUY' : 'SELL'}</td><td>{o.qty - o.filled}</td><td>{TYPE[o.type]}</td><td>{px(o.limit)}</td><td>{px(o.stop)}</td><td>{o.tif}</td><td className="t">{o.role}{o.ocoGroup ? ' · OCO' : ''}</td>
              <td><button className="btn sm" onClick={() => feed.send({ type: 'order.cancel', id: o.id })}>Cancel</button></td></tr>)}
          </tbody></table>)}
        {tab === 'history' && (!history.length ? <div className="empty">No completed orders</div> :
          <table className="grid"><thead><tr><th>Updated</th><th>Instrument</th><th>Side</th><th>Qty</th><th>Type</th><th>Avg fill</th><th>Status</th><th className="l">Detail</th></tr></thead><tbody>
            {history.map((o) => <tr key={o.id}><td>{time(o.updated, tz, 'full')}</td><td className="t l">{o.symbol}</td><td className={o.side > 0 ? 'up' : 'down'}>{o.side > 0 ? 'BUY' : 'SELL'}</td><td>{o.qty}</td><td>{TYPE[o.type]}</td><td>{px(o.avgFill)}</td><td className={`t ${o.status === 'filled' ? '' : 'muted'}`}>{o.status}</td><td className="t l muted">{o.role}{o.reason ? ` · ${o.reason}` : ''}</td></tr>)}
          </tbody></table>)}
        {tab === 'fills' && (!acct?.fills.length ? <div className="empty">No executions</div> :
          <table className="grid"><thead><tr><th>Time</th><th>Instrument</th><th>Side</th><th>Qty</th><th>Price</th><th>Commission</th><th>Order</th></tr></thead><tbody>
            {acct.fills.slice().reverse().map((x) => <tr key={x.id}><td>{time(x.t, tz, 'ms')}</td><td className="t l">{x.symbol}</td><td className={x.side > 0 ? 'up' : 'down'}>{x.side > 0 ? 'BUY' : 'SELL'}</td><td>{x.qty}</td><td>{px(x.price)}</td><td>{money(x.commission)}</td><td className="muted">{x.orderId}</td></tr>)}
          </tbody></table>)}
        {tab === 'pnl' && (!r || !rs ? <div className="empty">No account data</div> :
          <div style={{ padding: 12, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 18 }}>
            <div className="col" style={{ gap: 6 }}>
              <span className="label">Today</span>
              <div className="kv"><span>Realized (gross)</span><span className={tone(r.realized)}>{money(r.realized, true)}</span></div>
              <div className="kv"><span>Unrealized</span><span className={tone(unreal)}>{money(unreal, true)}</span></div>
              <div className="kv"><span>Commissions</span><span>{money(-r.commissions)}</span></div>
              <div className="kv"><span>Net</span><span className={tone(net)} style={{ fontWeight: 600 }}>{money(net, true)}</span></div>
              <div className="kv"><span>Account balance</span><span>{money(acct!.balance)}</span></div>
            </div>
            <div className="col" style={{ gap: 6 }}>
              <span className="label">Limits {rs.enabled ? '' : '· disabled'}</span>
              <div className="kv"><span>Daily loss used</span><span>{money(Math.max(0, -net))} / {money(rs.maxDailyLoss)}</span></div>
              <div className="meter"><i style={{ width: `${Math.min(100, (Math.max(0, -net) / (rs.maxDailyLoss || 1)) * 100)}%`, background: -net >= (rs.maxDailyLoss * rs.warnAtPct) / 100 ? 'var(--down)' : 'var(--accent)' }} /></div>
              <div className="kv"><span>Profit target</span><span>{money(Math.max(0, net))} / {money(rs.dailyProfitTarget)}</span></div>
              <div className="meter"><i style={{ width: `${Math.min(100, (Math.max(0, net) / (rs.dailyProfitTarget || 1)) * 100)}%`, background: 'var(--up)' }} /></div>
              <RoomToLimit room={rs.maxDailyLoss > 0 ? rs.maxDailyLoss + net : null} positions={acct!.positions} riskPerTrade={rs.riskPerTrade} />
              <div className="kv"><span>Trades</span><span>{r.trades} / {rs.maxTrades || '∞'}</span></div>
              <div className="kv"><span>Consecutive losses</span><span>{r.consecLosses} / {rs.maxConsecLosses || '∞'}</span></div>
            </div>
            <div className="col" style={{ gap: 6 }}>
              <span className="label">Exposure</span>
              <div className="kv"><span>Intraday drawdown</span><span>{money(-r.maxDrawdown)}</span></div>
              <div className="kv"><span>Peak net today</span><span>{money(r.peakNet, true)}</span></div>
              <div className="kv"><span>Open contracts</span><span>{acct!.positions.reduce((s, p) => s + Math.abs(p.qty), 0)} (max {rs.maxPosition}/instrument)</span></div>
              <div className="kv"><span>Risk per trade</span><span>{money(rs.riskPerTrade)}</span></div>
              {r.locked ? <><div className="banner bad">Locked — {r.lockReason}</div>
                <button className="btn sm" onClick={async () => { if (await confirmDialog({ title: 'Override risk lockout', lines: [['Reason', r.lockReason ?? ''], ['Day net', money(net, true)]], note: 'The lockout exists to stop you trading after a limit was hit. Overriding it re-enables new entries.', confirm: 'Unlock trading', tone: 'danger' })) feed.send({ type: 'risk.unlock' }); }}>Override lockout…</button></>
                : <div className="src">Lockouts and limits are set in Settings → Risk.</div>}
            </div>
          </div>)}
        {tab === 'today' && (!today.length ? <div className="empty">No closed trades today on this account. Full analytics live in the Journal workspace.</div> :
          <table className="grid"><thead><tr><th>Exit</th><th>Contract</th><th>Side</th><th>Qty</th><th>Entry</th><th>Exit</th><th>Net</th><th>R</th><th>MAE / MFE</th><th>Held</th><th className="l">Setup</th></tr></thead><tbody>
            {today.map((t) => <tr key={t.id}><td>{time(t.exitTime, tz, 'full')}</td><td className="t l">{t.contract}</td><td className={t.side > 0 ? 'up' : 'down'}>{t.side > 0 ? 'LONG' : 'SHORT'}</td><td>{t.qty}</td><td>{px(t.entryAvg)}</td><td>{px(t.exitAvg)}</td><td className={tone(t.net)}>{money(t.net, true)}</td><td className={tone(t.risk.r ?? 0)}>{t.risk.r == null ? '—' : t.risk.r.toFixed(2) + (t.risk.source === 'assumed' ? '*' : '')}</td><td>{t.excursion ? `${t.excursion.maePoints.toFixed(2)} / ${t.excursion.mfePoints.toFixed(2)}` : '—'}</td><td>{duration(t.exitTime - t.entryTime)}</td><td className="t l">{t.annotation.setup || '—'}</td></tr>)}
          </tbody></table>)}
      </div>
    </div>
  );
}

/**
 * How far price can move against you before the daily loss limit, in $ and in points at your current
 * size. Flat: the per-contract distance for NQ and ES, so you can size the next stop.
 */
function RoomToLimit({ room, positions, riskPerTrade }: { room: number | null; positions: Position[]; riskPerTrade: number }) {
  if (room == null) return null;
  const left = Math.max(0, room);
  const open = positions.filter((p) => p.qty !== 0);
  // With several positions open the points figure assumes they all move against you together.
  const perPoint = open.reduce((s, p) => s + Math.abs(p.qty) * INSTRUMENTS[p.symbol].pointValue, 0);
  const pts = (pv: number) => (left / pv).toFixed(2);
  return <>
    <div className="kv"><span>Room to loss limit</span><span className={left <= 0 ? 'down' : ''} style={{ fontWeight: 600 }}>{money(left)}</span></div>
    {open.length ? <div className="kv"><span>…in points at current size</span><span className="mono">{open.length === 1 ? `${pts(perPoint)} ${open[0].symbol} pts (${Math.abs(open[0].qty)} contract${Math.abs(open[0].qty) > 1 ? 's' : ''})` : `${pts(perPoint)} pts if all ${open.length} move together`}</span></div>
      : <div className="kv"><span>…per contract</span><span className="mono">{pts(INSTRUMENTS.NQ.pointValue)} NQ · {pts(INSTRUMENTS.ES.pointValue)} ES · {pts(INSTRUMENTS.MNQ.pointValue)} MNQ pts</span></div>}
    {riskPerTrade > 0 && <div className="kv"><span>Max risk on next trade</span><span>{money(Math.min(riskPerTrade, left))}{left < riskPerTrade ? ' (limited by room)' : ''}</span></div>}
  </>;
}
