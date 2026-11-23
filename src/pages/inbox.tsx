/** INBOX · What would make the record true and complete. Never "trade more": only what is missing or does not match. */
import { dayName, type InboxItem } from '../../shared/journal/capture';
import { href, useRoute } from '../router';
import { reviewQueue } from '../../shared/journal/capture';
import { Queue } from './queue';
import { useApp } from '../state';
import { Head } from '../ui/chrome';

export function Inbox() {
  const d = useApp((s) => s.d)!, snap = useApp((s) => s.snap)!, complete = d.complete, { q } = useRoute();
  if (q.get('review') === '1') return <Queue />;
  const waiting = reviewQueue(snap.trades, snap.notes, snap.today).length;
  return (
    <div className="page inbox">
      <Head q="What is missing from the record?" title="Inbox" sub={<>Record {complete.score}% complete · {d.inbox.length ? `${d.inbox.length} thing${d.inbox.length === 1 ? '' : 's'} to look at` : 'nothing to look at'}</>} />
      {waiting ? <p className="q-start"><a className="btn primary" href={href('inbox', { review: '1' })}>Review {waiting} trade{waiting === 1 ? '' : 's'}, one at a time</a> <span className="muted">oldest first, by keyboard or thumb</span></p> : null}
      <section className="sec" aria-labelledby="inbox-h">
        <h2 id="inbox-h" className="label">To look at</h2>
        {d.inbox.length ? <InboxList items={d.inbox} /> : <p className="quiet">Nothing. Every recent day is accounted for and every trade has what it needs.</p>}
      </section>
    </div>
  );
}

export function InboxList({ items }: { items: InboxItem[] }) {
  const testify = useApp((s) => s.testify);
  return (
    <ul className="inbox-l">
      {items.map((i) => (
        <li key={i.key} className="ib">
          <div className="ib-t">{i.go ? <a href={href(i.go.path, i.go.q)}>{i.title}</a> : <span>{i.title}</span>}</div>
          <p className="ib-d muted">{i.detail}</p>
          {i.action === 'no-trade' ? (
            <div className="row-start">
              <button className="btn" onClick={() => void testify([{ subject: i.key, field: 'noTrade', value: 'No trade.' }], { text: `${dayName(i.key.slice(4))} marked as no trade.`, back: [{ subject: i.key, field: 'noTrade', value: '' }] })}>I did not trade</button>
              <a className="link" href={href('capture', { tab: 'import' })}>Import the fills</a>
            </div>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
