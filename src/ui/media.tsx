/**
 * Pictures with marks, and voice notes, kept with a trade. Files are stored by content hash; marks are testimony,
 * so every change is a new version with its time. Voice is kept as audio. Nothing is sent anywhere to be transcribed:
 * the transcript is what I type.
 */
import { useEffect, useRef, useState } from 'react';
import { note, type Trade } from '../../shared/journal/doc';
import { useApp } from '../state';

interface Mark { x: number; y: number; x2: number; y2: number; text: string; kind: 'note' | 'arrow' | 'box' }
interface Picture { id: string; marks: Mark[] }

function useUrl(id: string | null) {
  const source = useApp((s) => s.source), [u, setU] = useState<string | null>(null);
  useEffect(() => { let on = true; setU(null); if (id) void source.mediaUrl(id).then((x) => on && setU(x)); return () => { on = false; }; }, [id, source]);
  return u;
}

export function Attachments({ t }: { t: Trade }) {
  const snap = useApp((s) => s.snap)!, source = useApp((s) => s.source), testify = useApp((s) => s.testify);
  const pics = (note(snap.notes, t.id, 'images', []) as Picture[]) ?? [], audio = (note(snap.notes, t.id, 'audio', []) as string[]) ?? [];
  const [open, setOpen] = useState<string | null>(null), [err, setErr] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const addPicture = async (f: File | null | undefined) => {
    if (!f) return; setErr(null);
    const r = await source.addMedia(f, f.name || 'pasted picture');
    if (!r.ok) return setErr(r.reason);
    if (pics.some((p) => p.id === r.id)) return setOpen(r.id);
    await testify([{ subject: t.id, field: 'images', value: [...pics, { id: r.id, marks: [] }] }], { text: 'Picture kept.', back: [{ subject: t.id, field: 'images', value: pics }] });
    setOpen(r.id);
  };
  const onPaste = (e: React.ClipboardEvent) => { const f = [...e.clipboardData.files].find((x) => x.type.startsWith('image/')); if (f) { e.preventDefault(); void addPicture(f); } };
  const pic = pics.find((p) => p.id === open) ?? null;
  return (
    <div className="attach" onPaste={onPaste}>
      {pics.length ? <ul className="thumbs">{pics.map((p, i) => <li key={p.id}><Thumb p={p} n={i + 1} onOpen={() => setOpen(p.id)} /></li>)}</ul> : null}
      <div className="row-start">
        <button type="button" className="btn" onClick={() => file.current?.click()}>Add a picture</button>
        <input ref={file} type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden aria-label="Picture" onChange={(e) => void addPicture(e.target.files?.[0])} />
        <span className="muted">or paste a screenshot here</span>
        <Recorder t={t} audio={audio} onError={setErr} />
      </div>
      {err ? <p className="warn-t" role="alert">{err}</p> : null}
      {audio.length ? <ul className="voices">{audio.map((id, i) => <li key={id}><Voice id={id} n={i + 1} /></li>)}</ul> : null}
      {audio.length ? <Transcript t={t} /> : null}
      {pic ? <Annotator t={t} p={pic} all={pics} close={() => setOpen(null)} /> : null}
    </div>
  );
}

function Thumb({ p, n, onOpen }: { p: Picture; n: number; onOpen: () => void }) {
  const u = useUrl(p.id);
  return (
    <button type="button" className="thumb" onClick={onOpen} aria-label={`Picture ${n}, ${p.marks.length} mark${p.marks.length === 1 ? '' : 's'}: open`}>
      {u ? <img src={u} alt="" /> : <span className="muted">Picture {n}</span>}
      {p.marks.length ? <span className="thumb-n num">{p.marks.length}</span> : null}
    </button>
  );
}

function Voice({ id, n }: { id: string; n: number }) {
  const u = useUrl(id);
  return <span className="voice"><span className="muted">Voice note {n}</span>{u ? <audio controls preload="metadata" src={u} /> : null}</span>;
}

function Transcript({ t }: { t: Trade }) {
  const snap = useApp((s) => s.snap)!, testify = useApp((s) => s.testify);
  const cur = note(snap.notes, t.id, 'transcript', '') as string, [v, setV] = useState(cur);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  return (
    <label className="fld">What the voice notes say, typed <span className="muted small">(no speech model is installed, so nothing is transcribed for you)</span>
      <textarea rows={2} value={v} onChange={(e) => { setV(e.target.value); if (timer.current) clearTimeout(timer.current); const x = e.target.value; timer.current = setTimeout(() => void testify([{ subject: t.id, field: 'transcript', value: x }]), 800); }} />
    </label>
  );
}

function Recorder({ t, audio, onError }: { t: Trade; audio: string[]; onError: (s: string) => void }) {
  const source = useApp((s) => s.source), testify = useApp((s) => s.testify);
  const [rec, setRec] = useState<MediaRecorder | null>(null), [secs, setSecs] = useState(0);
  useEffect(() => { if (!rec) return; const i = setInterval(() => setSecs((s) => s + 1), 1000); return () => clearInterval(i); }, [rec]);
  if (typeof MediaRecorder === 'undefined') return null;
  const start = async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const r = new MediaRecorder(stream), parts: Blob[] = [];
      r.ondataavailable = (e) => parts.push(e.data);
      r.onstop = async () => {
        stream.getTracks().forEach((x) => x.stop()); setRec(null); setSecs(0);
        const blob = new Blob(parts, { type: (r.mimeType || 'audio/webm').split(';')[0] });
        const k = await source.addMedia(blob, 'voice note');
        if (!k.ok) return onError(k.reason);
        if (!audio.includes(k.id)) await testify([{ subject: t.id, field: 'audio', value: [...audio, k.id] }], { text: 'Voice note kept.', back: [{ subject: t.id, field: 'audio', value: audio }] });
      };
      r.start(); setRec(r);
    } catch { onError('The microphone is not available, or permission was not given.'); }
  };
  return rec
    ? <button type="button" className="btn rec" onClick={() => rec.stop()} aria-live="polite">Stop recording <span className="num">{secs}s</span></button>
    : <button type="button" className="btn" onClick={() => void start()}>Record a voice note</button>;
}

/** Draw boxes and arrows, or place a note, on a picture. Coordinates are kept as fractions of its size. */
function Annotator({ t, p, all, close }: { t: Trade; p: Picture; all: Picture[]; close: () => void }) {
  const testify = useApp((s) => s.testify), u = useUrl(p.id);
  const [marks, setMarks] = useState<Mark[]>(p.marks), [kind, setKind] = useState<Mark['kind']>('box'), [draft, setDraft] = useState<Mark | null>(null), [text, setText] = useState('');
  const svg = useRef<SVGSVGElement>(null);
  const at = (e: React.PointerEvent) => { const r = svg.current!.getBoundingClientRect(); const c = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 1000) / 1000; return { x: c((e.clientX - r.left) / r.width), y: c((e.clientY - r.top) / r.height) }; };
  const save = async () => {
    const next = all.map((x) => (x.id === p.id ? { ...x, marks } : x));
    close();
    await testify([{ subject: t.id, field: 'images', value: next }], { text: 'Marks saved.', back: [{ subject: t.id, field: 'images', value: all }] });
  };
  const remove = async () => { close(); await testify([{ subject: t.id, field: 'images', value: all.filter((x) => x.id !== p.id) }], { text: 'Picture removed from this trade.', back: [{ subject: t.id, field: 'images', value: all }] }); };
  return (
    <div className="scrim" onMouseDown={close}>
      <div className="dialog annot" role="dialog" aria-modal="true" aria-labelledby="an-h" onMouseDown={(e) => e.stopPropagation()} onKeyDown={(e) => { if (e.key === 'Escape') close(); }}>
        <div className="cap-top">
          <h2 id="an-h">Marks</h2>
          <div className="seg" role="radiogroup" aria-label="Draw">{(['box', 'arrow', 'note'] as const).map((k) => <button key={k} type="button" role="radio" aria-checked={kind === k} className="seg-b" onClick={() => setKind(k)}>{k === 'box' ? 'Box' : k === 'arrow' ? 'Arrow' : 'Note'}</button>)}</div>
        </div>
        <label className="fld">Text for the next mark<input value={text} onChange={(e) => setText(e.target.value)} placeholder="Optional for boxes and arrows" autoFocus /></label>
        <div className="annot-stage">
          {u ? <img src={u} alt="The picture being marked" /> : null}
          <svg ref={svg} viewBox="0 0 1000 1000" preserveAspectRatio="none" aria-hidden="true"
            onPointerDown={(e) => { (e.target as Element).setPointerCapture?.(e.pointerId); const a = at(e); setDraft({ ...a, x2: a.x, y2: a.y, kind, text: text.trim() }); }}
            onPointerMove={(e) => { if (draft) { const b = at(e); setDraft({ ...draft, x2: b.x, y2: b.y }); } }}
            onPointerUp={() => { if (draft) { setMarks((m) => [...m, draft]); setDraft(null); setText(''); } }}>
            <defs><marker id="ah" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" className="mk-head" /></marker></defs>
            {[...marks, ...(draft ? [draft] : [])].map((m, i) => <MarkShape key={i} m={m} />)}
          </svg>
          {[...marks, ...(draft ? [draft] : [])].map((m, i) => { const p = labelAt(m); return <span key={i} className="mk-label num" style={{ left: `${p.x * 100}%`, top: `${p.y * 100}%` }}>{i + 1}{m.text ? ` ${m.text}` : ''}</span>; })}
        </div>
        {marks.length ? <ol className="marks">{marks.map((m, i) => <li key={i}><span className="num">{i + 1}</span> {m.kind}{m.text ? `: ${m.text}` : ''} <button type="button" className="link" onClick={() => setMarks(marks.filter((_, j) => j !== i))}>Remove</button></li>)}</ol> : <p className="muted">Drag on the picture to draw; click to place a note.</p>}
        <div className="row-end"><button type="button" className="link" onClick={() => void remove()}>Remove picture from this trade</button><button type="button" className="btn" onClick={close}>Cancel</button><button type="button" className="btn primary" onClick={() => void save()}>Save marks</button></div>
      </div>
    </div>
  );
}
const labelAt = (m: Mark) => m.kind === 'arrow' ? { x: m.x2, y: m.y2 } : m.kind === 'note' ? { x: m.x, y: m.y } : { x: Math.min(m.x, m.x2), y: Math.min(m.y, m.y2) };
function MarkShape({ m }: { m: Mark }) {
  const k = 1000, x = Math.min(m.x, m.x2) * k, y = Math.min(m.y, m.y2) * k, w = Math.abs(m.x2 - m.x) * k, h = Math.abs(m.y2 - m.y) * k;
  return (
    <g className="mk">
      {m.kind === 'box' ? <rect x={x} y={y} width={w} height={h} /> : m.kind === 'arrow' ? <line x1={m.x * k} y1={m.y * k} x2={m.x2 * k} y2={m.y2 * k} markerEnd="url(#ah)" /> : <circle cx={m.x * k} cy={m.y * k} r={14} />}
    </g>
  );
}
