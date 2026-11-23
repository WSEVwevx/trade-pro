/** LAB, LETTERS (built in Phases 7 and 8), SETTINGS and the component gallery. */
import { useMemo } from 'react';
import { useApp } from '../state';
import { token } from '../data/source';
import { Head, SHORTCUTS } from '../ui/chrome';
import { Money, R } from '../ui/num';
import { EvidenceBar, Fingerprint, Fog, SessionRibbon, YearStrip } from '../ui/viz';
import { Table } from '../ui/table';
import { solidR } from '../../shared/journal/doc';

export function Lab() {
  return (
    <div className="page lab">
      <Head q="What one thing do I try next?" title="Lab" />
      <p className="quiet measure">Experiments arrive here: one behaviour, a control, days chosen at random, and a result that says how sure it is. Until then, Review names the one thing worth testing.</p>
    </div>
  );
}
export function Letters() {
  return (
    <div className="page letters">
      <Head q="What did I tell myself?" title="Letters" />
      <p className="quiet measure">Weekly and monthly letters arrive here, written from the journal alone by rules or a model running on this computer. Nothing leaves it.</p>
    </div>
  );
}

export function Settings() {
  const s = useApp(), demo = s.source.kind === 'demo';
  return (
    <div className="page settings">
      <Head q="How the journal looks and where it reads from." title="Settings" />
      <section className="sec">
        <h2 className="label">Display</h2>
        <div className="form">
          <Seg label="Theme" value={s.theme} options={[['light', 'Paper'], ['dark', 'Graphite']]} onPick={(v) => s.set('theme', v as 'light' | 'dark')} />
          <Seg label="Gain and loss colours" value={s.cb ? 'cb' : 'std'} options={[['std', 'Green and red'], ['cb', 'Blue and orange']]} onPick={(v) => s.set('cb', v === 'cb')} />
          <Seg label="Money" value={s.privacy ? 'hide' : 'show'} options={[['show', 'Show'], ['hide', 'Hide (P)']]} onPick={(v) => s.set('privacy', v === 'hide')} />
        </div>
      </section>
      <section className="sec">
        <h2 className="label">Data</h2>
        <p>{demo ? 'Showing a synthetic journal generated in this tab. Nothing in it is a real trade.' : 'Reading your journal from this computer’s server.'}</p>
        <div className="row-start">
          <button className="btn" onClick={() => s.useDemo(!demo)}>{demo ? 'Use my journal' : 'Look around with synthetic data'}</button>
          {!demo && token.get() ? <button className="btn ghost" onClick={async () => { await fetch('/api/logout', { method: 'POST', headers: { authorization: `Bearer ${token.get()}` } }).catch(() => null); token.set(null); void s.load(); }}>Sign out</button> : null}
        </div>
      </section>
    </div>
  );
}
function Seg({ label, value, options, onPick }: { label: string; value: string; options: [string, string][]; onPick: (v: string) => void }) {
  return <div className="fld-row"><span className="fld-l">{label}</span><div className="seg" role="radiogroup" aria-label={label}>{options.map(([k, l]) => <button key={k} role="radio" aria-checked={value === k} className="seg-b" onClick={() => onPick(k)}>{l}</button>)}</div></div>;
}

/** Every component on one page, for visual checks. Dev route: #/gallery. */
export function Gallery() {
  const snap = useApp((s) => s.snap)!, d = useApp((s) => s.d)!;
  const t = snap.trades.slice(-12);
  const rs = useMemo(() => snap.trades.map(solidR).filter((x): x is number => x !== null), [snap]);
  return (
    <div className="page gallery">
      <Head q="Every part, in one place." title="Gallery" />
      <section className="sec"><h2 className="label">Numbers</h2><p className="row-start"><Money v={1234} /> <Money v={-560} /> <Money v={0} /> <R v={1.25} /> <R v={-0.5} /> <R v={null} /></p></section>
      <section className="sec"><h2 className="label">Fingerprints</h2><p className="row-start">{t.map((x) => <Fingerprint key={x.id} t={x} />)}</p></section>
      <section className="sec"><h2 className="label">Evidence bars</h2>
        <EvidenceBar est={0.12} iv={{ lo: -0.05, hi: 0.29 }} n={140} level="EXPLORATORY" />
        <EvidenceBar est={0.31} iv={{ lo: 0.08, hi: 0.54 }} n={260} level="PRE-REGISTERED" />
        <EvidenceBar est={-0.22} iv={{ lo: -0.4, hi: -0.04 }} n={410} level="REPLICATED" />
      </section>
      <section className="sec"><h2 className="label">Session ribbon</h2><SessionRibbon date={snap.today} trades={snap.trades.filter((x) => x.tradingDate === snap.today)} bars={[]} planAt={null} /></section>
      <section className="sec"><h2 className="label">Fog</h2><Fog rs={rs} height={160} /></section>
      <section className="sec"><h2 className="label">Year strip</h2><YearStrip days={d.days} /></section>
      <section className="sec"><h2 className="label">Table</h2><Table rows={t} cols={[{ key: 'd', label: 'Date', width: 120, value: (x) => x.tradingDate, render: (x) => x.tradingDate }, { key: 'r', label: 'R', width: 80, align: 'right', value: (x) => solidR(x), render: (x) => <R v={solidR(x)} /> }]} id={(x) => x.id} label="Sample" /></section>
      <section className="sec"><h2 className="label">Keys</h2><dl className="keys">{SHORTCUTS.map(([k, v]) => <div key={k}><dt><kbd>{k}</kbd></dt><dd>{v}</dd></div>)}</dl></section>
      <section className="sec"><h2 className="label">Buttons</h2><p className="row-start"><button className="btn primary">Primary</button><button className="btn">Default</button><button className="btn ghost">Ghost</button><button className="link">Link</button></p></section>
    </div>
  );
}
