import { StrictMode, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/newsreader';
import '@fontsource/ibm-plex-mono/400.css';
import '@fontsource/ibm-plex-mono/500.css';
import './styles/tokens.css';
import './styles/app.css';
import { applyRoot, useApp } from './state';
import { useRoute } from './router';
import { Problem, Shell, SignIn, Skeleton, useKeys } from './ui/chrome';
import { Today } from './pages/today';
import { Trades } from './pages/trades';
import { TradePage } from './pages/trade';
import { Review } from './pages/review';
import { Gallery, Settings } from './pages/other';
import { Letters } from './pages/letters';
import { Lab } from './pages/lab';
import { Capture } from './pages/capture';
import { Inbox } from './pages/inbox';
import { startPwa } from './data/incoming';

function App() {
  const s = useApp(), route = useRoute();
  useKeys();
  useEffect(() => { void s.load(); }, [s.source]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => applyRoot(s), [s.theme, s.cb, s.privacy]); // eslint-disable-line react-hooks/exhaustive-deps
  // A link may carry display parameters (theme, demo); they apply as if chosen.
  const qt = route.q.get('theme'), qdemo = route.q.has('demo');
  useEffect(() => { const st = useApp.getState(); if ((qt === 'light' || qt === 'dark') && qt !== st.theme) st.set('theme', qt); if (qdemo && st.source.kind !== 'demo') st.useDemo(true); }, [qt, qdemo]);
  useEffect(() => { window.scrollTo(0, 0); document.getElementById('main')?.focus({ preventScroll: true }); }, [route.section, route.id]);
  useEffect(() => { const t = { today: 'Today', trades: route.id ? 'Trade' : 'Trades', review: 'Review', lab: 'Lab', letters: 'Letters', settings: 'Settings', gallery: 'Gallery', capture: 'Capture', inbox: 'Inbox' }[route.section]; document.title = `${t} · Trade Pro`; }, [route.section, route.id]);
  if (s.signIn) return <SignIn />;
  return (
    <Shell>
      {s.error ? <Problem title="The journal could not be read" action={<button className="btn" onClick={() => void s.load()}>Try again</button>}>{s.error}</Problem>
        : !s.snap || !s.d ? <div className="page"><Skeleton lines={10} /></div>
        : route.section === 'settings' ? <Settings />
        : route.section === 'capture' ? <Capture />
        : route.section === 'inbox' ? <Inbox />
        : !s.snap.trades.length && route.section !== 'gallery' ? <Empty />
        : route.section === 'today' ? <Today />
        : route.section === 'trades' ? route.id ? <TradePage id={route.id} /> : <Trades />
        : route.section === 'review' ? <Review />
        : route.section === 'lab' ? <Lab />
        : route.section === 'letters' ? <Letters />
        : <Gallery />}
    </Shell>
  );
}

function Empty() {
  return (
    <div className="page empty">
      <Problem title="No trades yet" action={<button className="btn" onClick={() => useApp.getState().useDemo(true)}>Look around with synthetic data</button>}>
        Trades arrive when you import a statement or fills CSV from your broker. Nothing here is guessed.
      </Problem>
      <p><a className="btn primary" href="#/capture?tab=import">Import fills</a></p>
    </div>
  );
}

applyRoot(useApp.getState());
startPwa();
createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
