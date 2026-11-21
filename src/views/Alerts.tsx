import { useState } from 'react';
import { SYMBOLS, type Sym } from '../../shared/types';
import { ALERT_KINDS, beep } from '../data/actions';
import { feed, useFeed } from '../data/feed';
import { useStore, type AlertKind } from '../state/store';
import { Check, Field, Num, px, time, useTz } from '../ui/bits';
import { PushCard } from './PushCard';

export function AlertsView() {
  const f = useFeed();
  const tz = useTz();
  const s = useStore();
  const [symbol, setSymbol] = useState<Sym>(s.symbol);
  const [kind, setKind] = useState<AlertKind>('price');
  const [value, setValue] = useState<number | null>(null);
  const [once, setOnce] = useState(true);
  const [note, setNote] = useState('');
  const def = ALERT_KINDS[kind];
  const v = value ?? (kind === 'price' ? f.quotes[symbol]?.last ?? 0 : def.def);
  const perm = 'Notification' in window ? Notification.permission : 'unsupported';
  const describe = (k: AlertKind, val: number) => { const d = ALERT_KINDS[k]; return d.needsValue ? `${d.name} ${k === 'price' ? px(val) : val + d.unit}` : d.name; };
  return (
    <div className="page">
      <div className="row" style={{ marginBottom: 14 }}><h1>Alerts</h1><span className="sp" /><span className="src">Evaluated on the gateway once per second against its quote stream — they fire even with this window closed</span></div>
      <div className="cards alerts-grid">
        <div className="col" style={{ gap: 12 }}>
          <div className="card">
            <div className="card-h"><h2>New alert</h2></div>
            <div className="card-b col" style={{ gap: 10 }}>
              <div className="g2">
                <Field label="Instrument"><select className="input" value={symbol} onChange={(e) => { setSymbol(e.target.value as Sym); setValue(null); }}>{SYMBOLS.map((x) => <option key={x}>{x}</option>)}</select></Field>
                {def.needsValue && <Field label={kind === 'price' ? 'Price level' : `Threshold (${def.unit})`}><Num value={v} min={0} step={kind === 'price' ? 0.25 : kind === 'bookImb' ? 5 : 0.1} onChange={setValue} /></Field>}
              </div>
              <Field label="Condition"><select className="input" value={kind} onChange={(e) => { setKind(e.target.value as AlertKind); setValue(null); }}>{(Object.keys(ALERT_KINDS) as AlertKind[]).map((k) => <option key={k} value={k}>{ALERT_KINDS[k].name} · {ALERT_KINDS[k].basis}</option>)}</select></Field>
              <Field label="Note (optional)"><input className="input" value={note} maxLength={80} onChange={(e) => setNote(e.target.value)} /></Field>
              <div className="row"><Check checked={once} onChange={setOnce}>Trigger once, then disable</Check><span className="sp" />
                <button className="btn on" onClick={() => { s.addAlert({ symbol, kind, value: kind === 'price' ? Math.round(v / 0.25) * 0.25 : v, once, on: true, note: note.trim() }); setNote(''); setValue(null); }}>Create alert</button></div>
              <div className="src">Price alerts can also be placed directly on a chart with the bell tool. Repeating alerts re-arm after 30 seconds.</div>
            </div>
          </div>
          <div className="card">
            <div className="card-h"><h2>Delivery</h2></div>
            <div className="card-b col" style={{ gap: 9 }}>
              <div className="row"><Check checked={s.prefs.sound} onChange={(sound) => s.setPrefs({ sound })}>Sound</Check><span className="sp" /><button className="btn sm" onClick={beep}>Test tone</button></div>
              <div className="row"><Check checked={s.prefs.desktop && perm === 'granted'} onChange={async (on) => { if (on && perm !== 'granted' && perm !== 'unsupported') { const r = await Notification.requestPermission(); s.setPrefs({ desktop: r === 'granted' }); if (r !== 'granted') feed.notify('warn', 'Desktop notifications were not permitted by the browser'); } else s.setPrefs({ desktop: on }); }}>Desktop notifications</Check><span className="sp" /><span className="src">browser permission: {perm}</span></div>
              <div className="src">In-app toasts are always shown. Sound and desktop notifications here need Trade Pro open; for alerts with the app closed, use push below.</div>
            </div>
          </div>
          <PushCard />
        </div>
        <div className="col" style={{ gap: 12 }}>
          <div className="card">
            <div className="card-h"><h2>Alert rules</h2><span className="src">{s.alerts.filter((a) => a.on).length} active</span></div>
            {!s.alerts.length ? <div className="empty">No alerts configured</div> :
              <table className="grid"><thead><tr><th>On</th><th className="l">Instrument</th><th className="l">Condition</th><th className="l">Mode</th><th className="l">Note</th><th>Last fired</th><th /></tr></thead><tbody>
                {s.alerts.map((a) => <tr key={a.id}><td className="l"><input type="checkbox" checked={a.on} onChange={(e) => s.patchAlert(a.id, { on: e.target.checked })} style={{ accentColor: 'var(--accent)' }} /></td><td className="t l">{a.symbol}</td><td className="t l">{describe(a.kind, a.value)}</td><td className="t l muted">{a.once ? 'once' : 'repeating'}</td><td className="t l muted">{a.note || '—'}</td><td>{a.lastFired ? time(a.lastFired, tz, 'full') : '—'}</td>
                  <td><button className="btn ghost sm danger" onClick={() => s.set({ alerts: s.alerts.filter((x) => x.id !== a.id) })}>Delete</button></td></tr>)}
              </tbody></table>}
          </div>
          <div className="card">
            <div className="card-h"><h2>History</h2><span className="sp" />{s.alertLog.length > 0 && <button className="btn ghost sm" onClick={() => s.set({ alertLog: [] })}>Clear</button>}</div>
            {!s.alertLog.length ? <div className="empty">No alerts have fired</div> :
              <div style={{ maxHeight: 320, overflow: 'auto' }}><table className="grid"><tbody>{s.alertLog.map((l, i) => <tr key={i}><td className="l muted" style={{ width: 130 }}>{time(l.t, tz, 'full')}</td><td className="t l">{l.text}</td></tr>)}</tbody></table></div>}
          </div>
        </div>
      </div>
    </div>
  );
}
