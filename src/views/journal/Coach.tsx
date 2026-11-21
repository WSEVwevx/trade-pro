/** AI coach: local model (Ollama) or the template coach, every number checked against your journal. */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CoachInput, CoachKind, CoachOutput } from '../../../shared/coach/schema';
import type { CoachResult } from '../../../shared/coach/run';
import { tradingDate } from '../../../shared/journal/spec';
import { feed, useFeed } from '../../data/feed';
import { Seg } from '../../ui/bits';
import { useJ, type JData } from './state';

interface Status {
  provider: 'auto' | 'ollama' | 'claude' | 'template';
  ollama: { url: string; available: boolean; models: string[]; model: string | null; error: string | null };
  claude: { enabled: boolean; hasKey: boolean; model: string };
  active: string; disclaimer: string;
}
export interface Run { result: CoachResult; input: CoachInput; cached: boolean }
type Resp = Run & { ok: boolean; reason?: string };

export async function askCoach(kind: CoachKind, args: { date?: string; tradeId?: string; question?: string; fresh?: boolean }): Promise<Run | string> {
  try {
    const r = await feed.api<Resp>('/api/coach/run', { kind, ...args });
    return r.ok ? r : r.reason ?? 'The coach failed';
  } catch (e) { return (e as Error).message; }
}

/** Run a coach task with loading/error state. `auto` runs it once on mount / when the key changes. */
export function useCoach(kind: CoachKind, args: { date?: string; tradeId?: string }, auto: boolean) {
  const [run, setRun] = useState<Run | null>(null), [busy, setBusy] = useState(false), [err, setErr] = useState('');
  const key = `${kind}|${args.date ?? ''}|${args.tradeId ?? ''}`;
  const go = useCallback(async (fresh = false) => {
    setBusy(true); setErr('');
    const r = await askCoach(kind, { ...args, fresh });
    if (typeof r === 'string') setErr(r); else setRun(r);
    setBusy(false);
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setRun(null); setErr(''); if (auto) void go(); }, [key, auto, go]);
  return { run, busy, err, go };
}

const engineLabel = (e: string) => (e === 'template' ? 'Template coach' : e.startsWith('ollama:') ? `Ollama · ${e.slice(7)}` : e.startsWith('claude:') ? `Claude · ${e.slice(7)}` : e);

/** A coach answer: sections, items, and clickable citations. */
export function CoachAnswer({ run, onRefresh, busy }: { run: Run; onRefresh?: () => void; busy?: boolean }) {
  const set = useJ((s) => s.set);
  const { result, input } = run;
  const out: CoachOutput = result.output;
  const cite = (c: string) => {
    if (c.startsWith('T:')) return () => set({ selected: c });
    if (c.startsWith('I:')) return () => set({ tab: 'insights', selected: null });
    if (c.startsWith('D:')) return () => set({ tab: 'daily', day: c.slice(2), selected: null });
    return undefined;
  };
  return (
    <div className="jcoach">
      <div className="row jcoach-meta">
        <span className={`chip ${result.engine === 'template' ? '' : 'ok'}`}>{engineLabel(result.engine)}</span>
        {run.cached && <span className="faint">cached — same data as last time</span>}
        {out.insufficientData && <span className="chip sim">early signal · small sample</span>}
        <span className="sp" />
        {onRefresh && <button className="btn sm ghost" disabled={busy} onClick={onRefresh}>{busy ? 'Thinking…' : 'Regenerate'}</button>}
      </div>
      {result.fellBack && <div className="banner warn">
        {result.error ? `The AI model failed (${result.error}), so the template coach answered.` : `The AI’s answer was rejected ${result.attempts}× because it used numbers that aren’t in your journal, so the template coach answered instead.`}
        {result.rejected.length > 0 && <details><summary>What was rejected</summary><ul>{result.rejected.flat().slice(0, 10).map((p, i) => <li key={i}>{p.section ? `${p.section}: ` : ''}{p.issue}</li>)}</ul></details>}
      </div>}
      {input.sample.note && <div className="faint">{input.sample.note}</div>}
      {out.sections.map((s) => (
        <div key={s.title} className="jcoach-sec">
          <h3>{s.title}</h3>
          <ul>{s.items.map((it, i) => (
            <li key={i}><span>{it.text}</span>
              {it.cite.map((c) => { const f = cite(c); return f ? <button key={c} className="jcite" onClick={f} title="Open">{c}</button> : <span key={c} className="jcite static">{c}</span>; })}
            </li>))}</ul>
        </div>
      ))}
      <details className="jcoach-data"><summary>Data the coach saw (every number above must come from here)</summary><pre>{JSON.stringify(input, null, 1)}</pre></details>
    </div>
  );
}

function Setup({ st, reload }: { st: Status; reload: () => void }) {
  const [key, setKey] = useState(''), [model, setModel] = useState(st.claude.model), [msg, setMsg] = useState('');
  const save = async (patch: Record<string, unknown>) => {
    setMsg('');
    const r = await feed.api<{ ok: boolean; reason?: string }>('/api/coach/settings', patch);
    if (!r.ok) setMsg(r.reason ?? 'Not saved'); else { setKey(''); reload(); }
  };
  return (
    <div className="card"><div className="card-h"><h2>Coach engine</h2><span className="sp" /><button className="btn sm ghost" onClick={reload}>Check again</button></div>
      <div className="card-b col" style={{ gap: 12 }}>
        <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
          <span className="label">Use</span>
          <Seg value={st.provider} onChange={(v) => void save({ provider: v })} options={[['auto', 'Auto'], ['ollama', 'Ollama'], ['claude', 'Claude'], ['template', 'Template only']] as const} />
          <span className="faint">Active now: <b>{engineLabel(st.active)}</b></span>
        </div>
        <div className="jcoach-engine">
          <div><b>Ollama (free, runs on this computer)</b> — {st.ollama.available ? <span className="up">running · {st.ollama.models.length} model{st.ollama.models.length === 1 ? '' : 's'}</span> : <span className="faint">{st.ollama.error}</span>}</div>
          {st.ollama.available ? (
            <label className="row" style={{ gap: 8 }}><span className="label">Model</span>
              <select className="input" value={st.ollama.model ?? ''} onChange={(e) => void save({ ollamaModel: e.target.value })}>{st.ollama.models.map((m) => <option key={m} value={m}>{m}</option>)}</select></label>
          ) : (
            <ol className="jsteps">
              <li>Install Ollama from <b>ollama.com</b> (free; nothing leaves your machine).</li>
              <li>In a terminal run <code>ollama pull qwen2.5:7b</code> (about 4.7 GB; on a smaller machine use <code>llama3.2:3b</code>).</li>
              <li>Leave Ollama running, then click <b>Check again</b>. Until then the template coach answers — it uses the same data and checks.</li>
            </ol>
          )}
        </div>
        <details className="jcoach-engine">
          <summary><b>Optional: your own Claude API key</b> — paid per use, off by default</summary>
          <div className="col" style={{ gap: 8, marginTop: 8 }}>
            <div className="faint">The key is stored only by the Trade Pro gateway on this computer and is never sent back to the browser. Only the JSON summary shown under “Data the coach saw” is sent to Anthropic.</div>
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <input className="input" type="password" autoComplete="off" aria-label="Claude API key" placeholder={st.claude.hasKey ? 'Key saved — paste to replace' : 'sk-ant-…'} value={key} onChange={(e) => setKey(e.target.value)} style={{ width: 260 }} />
              <input className="input mono" value={model} onChange={(e) => setModel(e.target.value)} style={{ width: 180 }} aria-label="Claude model" />
              <button className="btn" disabled={!key && model === st.claude.model} onClick={() => void save({ ...(key ? { claudeKey: key } : {}), claudeModel: model })}>Save</button>
              {st.claude.hasKey && <button className="btn ghost danger" onClick={() => void save({ claudeEnabled: false, claudeKey: null })}>Remove key</button>}
            </div>
            <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={st.claude.enabled} disabled={!st.claude.hasKey} onChange={(e) => void save({ claudeEnabled: e.target.checked })} />Use Claude when Ollama isn’t running (or when “Claude” is selected above)</label>
          </div>
        </details>
        {msg && <div className="banner bad">{msg}</div>}
      </div>
    </div>
  );
}

export function CoachTab({ data }: { data: JData }) {
  const f = useFeed();
  const [st, setSt] = useState<Status | null>(null), [stErr, setStErr] = useState('');
  const load = useCallback(async (refresh = false) => {
    try { setSt(await feed.api<Status>(`/api/coach/status${refresh ? '?refresh' : ''}`)); setStErr(''); } catch (e) { setStErr((e as Error).message); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const dates = [...new Set(data.all.map((t) => t.tradingDate))].sort().reverse();
  const today = tradingDate(f.now());
  const [task, setTask] = useState<{ kind: CoachKind; date?: string } | null>(null);
  const [date, setDate] = useState(dates[0] ?? today);
  const [chat, setChat] = useState<{ q: string; run?: Run; err?: string }[]>([]);
  const [q, setQ] = useState(''), [asking, setAsking] = useState(false);
  const [single, setSingle] = useState<{ run?: Run; err?: string; busy: boolean }>({ busy: false });
  const end = useRef<HTMLDivElement>(null);
  const runTask = async (kind: CoachKind, d?: string, fresh = false) => {
    setTask({ kind, date: d }); setSingle({ busy: true });
    const r = await askCoach(kind, { date: d, fresh });
    setSingle(typeof r === 'string' ? { err: r, busy: false } : { run: r, busy: false });
  };
  const ask = async () => {
    const question = q.trim(); if (!question || asking) return;
    setQ(''); setAsking(true); setChat((c) => [...c, { q: question }]);
    const r = await askCoach('chat', { question });
    setChat((c) => c.map((x, i) => (i === c.length - 1 ? (typeof r === 'string' ? { q: question, err: r } : { q: question, run: r }) : x)));
    setAsking(false);
    setTimeout(() => end.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 50);
  };
  const TITLES: Record<string, string> = { review: 'Post-session review', weekly: 'Weekly report', premarket: 'Pre-market brief' };
  return (
    <div className="cards">
      <div className="banner info">{st?.disclaimer ?? 'Performance coaching from your own journal — not financial advice, and never a call to buy or sell.'} Every number in an answer is checked against your journal data; answers that cite anything else are rejected.</div>
      {stErr && <div className="banner bad">Coach unavailable: {stErr}</div>}
      {st && <Setup st={st} reload={() => void load(true)} />}
      <div className="card"><div className="card-h"><h2>Reports</h2></div>
        <div className="card-b col" style={{ gap: 10 }}>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <select className="input" value={date} onChange={(e) => setDate(e.target.value)} aria-label="Trading day">
              {[...new Set([today, ...dates])].map((d) => <option key={d} value={d}>{d === today ? `Today (${d})` : d}</option>)}
            </select>
            <button className="btn" disabled={single.busy} onClick={() => void runTask('review', date)}>Post-session review</button>
            <button className="btn" disabled={single.busy} onClick={() => void runTask('weekly', date)}>Weekly report (7 days to {date})</button>
            <button className="btn" disabled={single.busy} onClick={() => void runTask('premarket', today)}>Pre-market brief (today)</button>
          </div>
          {task && <div className="col" style={{ gap: 6 }}>
            <h3 className="jcoach-title">{TITLES[task.kind]}{task.date ? ` · ${task.date}` : ''}</h3>
            {single.busy && !single.run && <div className="empty">Thinking… a local model can take up to a minute.</div>}
            {single.err && <div className="banner bad">{single.err}</div>}
            {single.run && <CoachAnswer run={single.run} busy={single.busy} onRefresh={() => void runTask(task.kind, task.date, true)} />}
          </div>}
        </div>
      </div>
      <div className="card"><div className="card-h"><h2>Ask your coach</h2><span className="src">answers come only from your journal</span></div>
        <div className="card-b col" style={{ gap: 12 }}>
          {!chat.length && <div className="faint">Try: “Is my Failed auction setup working?”, “What does breaking my rules cost me?”, “How do I trade on Mondays?”</div>}
          {chat.map((c, i) => <div key={i} className="col" style={{ gap: 6 }}>
            <div className="jq">{c.q}</div>
            {c.run ? <CoachAnswer run={c.run} /> : c.err ? <div className="banner bad">{c.err}</div> : <div className="empty">Thinking…</div>}
          </div>)}
          <div ref={end} />
          <form className="row" style={{ gap: 8 }} onSubmit={(e) => { e.preventDefault(); void ask(); }}>
            <input className="input" style={{ flex: 1 }} maxLength={500} placeholder="Ask about your trading…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Question for the coach" />
            <button className="btn on" disabled={!q.trim() || asking}>{asking ? 'Thinking…' : 'Ask'}</button>
          </form>
        </div>
      </div>
    </div>
  );
}

/** Inline coach panel (Daily review, trade feedback). Runs on demand, so a slow local model never blocks the page. */
export function CoachPanel({ kind, date, tradeId, label }: { kind: CoachKind; date?: string; tradeId?: string; label: string }) {
  const { run, busy, err, go } = useCoach(kind, { date, tradeId }, false);
  return (
    <div className="col" style={{ gap: 8 }}>
      {!run && <div className="row" style={{ gap: 8 }}>
        <button className="btn" disabled={busy} onClick={() => void go()}>{busy ? 'Thinking…' : label}</button>
        <span className="faint">Performance coaching from your journal — not financial advice.</span>
      </div>}
      {err && <div className="banner bad">{err}</div>}
      {run && <CoachAnswer run={run} busy={busy} onRefresh={() => void go(true)} />}
    </div>
  );
}
