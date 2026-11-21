/** Offline state of the journal: the "as of" banner, unsent notes, and notes that changed elsewhere meanwhile. */
import { useState } from 'react';
import { describeTarget, type NoteValue, type Resolution } from '../../../shared/journal/offline';
import type { DayPlan } from '../../../shared/journal/schema';
import { feed, useFeed } from '../../data/feed';
import { time, useTz } from '../../ui/bits';

const show = (v: NoteValue | null) => v === null ? '(the trade no longer exists)' : typeof v === 'string' ? v || '(empty)' : planText(v);
const planText = (p: DayPlan) => [p.bias && `Bias: ${p.bias}`, p.maxLoss != null && `Max loss: $${p.maxLoss}`, p.levels && `Levels: ${p.levels}`, p.scenarios && `Scenarios: ${p.scenarios}`].filter(Boolean).join('\n') || '(empty)';

export function OfflineBar() {
  const f = useFeed(), tz = useTz();
  const [err, setErr] = useState('');
  const pending = f.outbox.length;
  const pick = async (i: number, how: Resolution) => setErr((await feed.resolveConflict(i, how)) ?? '');
  return <>
    {f.journalSavedAt !== null && <div className="banner warn" role="status" style={{ marginBottom: 10 }}>
      <b>Offline — journal as of {time(f.journalSavedAt, tz, 'full')}</b>. This is the copy saved on this device; trades, numbers and the coach update when Trade Pro reconnects.
      Notes you write are kept here and sent then. Orders cannot be placed or queued while offline.
    </div>}
    {pending > 0 && <div className="banner info" style={{ marginBottom: 10 }}>{pending} note{pending === 1 ? '' : 's'} written offline {pending === 1 ? 'is' : 'are'} saved on this device and will be sent when Trade Pro reconnects.</div>}
    {f.conflicts.length > 0 && <div className="card" style={{ marginBottom: 10 }}>
      <div className="card-h"><h2>Changed in two places</h2><span className="src">your offline edit vs. the gateway's current text — nothing has been overwritten</span></div>
      <div className="card-b col" style={{ gap: 12 }}>
        {f.conflicts.map((c, i) => <div key={i} className="col" style={{ gap: 6 }}>
          <div className="row"><b>{describeTarget(c.op.target)}</b><span className="faint">written offline {time(c.op.at, tz, 'full')}</span></div>
          <div className="jconflict">
            <div><span className="label">On this device</span><pre>{show(c.op.value)}</pre></div>
            <div><span className="label">On the gateway now</span><pre>{show(c.server)}</pre></div>
          </div>
          <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
            {c.server !== null && <><button className="btn on" disabled={!f.online} onClick={() => void pick(i, 'both')}>Keep both</button>
              <button className="btn" disabled={!f.online} onClick={() => void pick(i, 'mine')}>Keep this device's</button></>}
            <button className="btn" onClick={() => void pick(i, 'theirs')}>{c.server === null ? 'Discard my note' : "Keep the gateway's"}</button>
          </div>
        </div>)}
        {err && <div className="banner bad">{err}</div>}
      </div>
    </div>}
  </>;
}
