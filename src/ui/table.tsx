/**
 * A real table: sort (click a header), resize (drag its edge), the first column pinned, keyboard (arrows, Home/End,
 * Enter opens, c copies the row), Ctrl+C copies the selection as tab-separated text, and only visible rows are drawn.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

export interface Col<T> { key: string; label: string; width: number; align?: 'left' | 'right'; render: (r: T) => ReactNode; value: (r: T) => string | number | null; text?: (r: T) => string }
export interface TableProps<T> { rows: T[]; cols: Col<T>[]; id: (r: T) => string; onOpen?: (r: T) => void; label: string; sort?: string; onSort?: (s: string) => void; height?: number | 'auto'; empty?: ReactNode; storeKey?: string }

const readWidths = (k?: string): Record<string, number> => { if (!k) return {}; try { return JSON.parse(localStorage.getItem(`tp.cols.${k}`) ?? '{}'); } catch { return {}; } };

export function Table<T>({ rows, cols, id, onOpen, label, sort, onSort, height = 'auto', empty, storeKey }: TableProps<T>) {
  const [own, setOwn] = useState(sort ?? '');
  const by = sort ?? own, desc = by.startsWith('-'), key = by.replace(/^-/, '');
  const sorted = useMemo(() => {
    const c = cols.find((x) => x.key === key);
    if (!c) return rows;
    return [...rows].sort((a, b) => { const x = c.value(a), y = c.value(b); if (x === y) return 0; if (x === null) return 1; if (y === null) return -1; return (x < y ? -1 : 1) * (desc ? -1 : 1); });
  }, [rows, cols, key, desc]);
  const [widths, setWidths] = useState<Record<string, number>>(() => readWidths(storeKey));
  const w = (c: Col<T>) => widths[c.key] ?? c.width;
  const template = cols.map((c) => `${w(c)}px`).join(' ');
  const scroller = useRef<HTMLDivElement>(null);
  const [rowH, setRowH] = useState(32), [top, setTop] = useState(0), [viewH, setViewH] = useState(800);
  const [active, setActive] = useState(0);
  useLayoutEffect(() => {
    const el = scroller.current; if (!el) return;
    const h = parseFloat(getComputedStyle(el).getPropertyValue('--row')) || 32; setRowH(h);
    const ro = new ResizeObserver(() => setViewH(height === 'auto' ? window.innerHeight : el.clientHeight)); ro.observe(el); return () => ro.disconnect();
  }, [height]);
  useEffect(() => {
    if (height !== 'auto') return;
    const f = () => { const el = scroller.current; if (el) setTop(Math.max(0, -el.getBoundingClientRect().top)); };
    f(); window.addEventListener('scroll', f, { passive: true }); return () => window.removeEventListener('scroll', f);
  }, [height]);
  const first = Math.max(0, Math.floor(top / rowH) - 8), last = Math.min(sorted.length, Math.ceil((top + viewH) / rowH) + 8);
  const setSort = (k: string) => { const next = key === k ? (desc ? k : `-${k}`) : `-${k}`; if (onSort) onSort(next); else setOwn(next); };
  const copy = (list: T[]) => { const t = [cols.map((c) => c.label).join('\t'), ...list.map((r) => cols.map((c) => c.text?.(r) ?? String(c.value(r) ?? '')).join('\t'))].join('\n'); void navigator.clipboard?.writeText(t); };
  const move = (i: number) => {
    const n = Math.max(0, Math.min(sorted.length - 1, i)); setActive(n);
    const el = scroller.current; if (!el) return;
    const y = n * rowH;
    if (height === 'auto') { const r = el.getBoundingClientRect(), abs = r.top + window.scrollY + y + rowH; if (y + r.top < 80) window.scrollTo({ top: r.top + window.scrollY + y - 120 }); else if (abs > window.scrollY + window.innerHeight) window.scrollTo({ top: abs - window.innerHeight + 40 }); }
    else if (y < el.scrollTop) el.scrollTop = y; else if (y + rowH > el.scrollTop + el.clientHeight) el.scrollTop = y + rowH - el.clientHeight;
  };
  const onKey = (e: KeyboardEvent) => {
    const page = Math.max(1, Math.floor(viewH / rowH) - 2);
    if (e.key === 'ArrowDown' || e.key === 'j') { e.preventDefault(); move(active + 1); }
    else if (e.key === 'ArrowUp' || e.key === 'k') { e.preventDefault(); move(active - 1); }
    else if (e.key === 'PageDown') { e.preventDefault(); move(active + page); }
    else if (e.key === 'PageUp') { e.preventDefault(); move(active - page); }
    else if (e.key === 'Home') { e.preventDefault(); move(0); }
    else if (e.key === 'End') { e.preventDefault(); move(sorted.length - 1); }
    else if (e.key === 'Enter' && sorted[active]) onOpen?.(sorted[active]);
    else if ((e.ctrlKey || e.metaKey) && e.key === 'c') copy(window.getSelection()?.toString() ? [] : sorted);
    else if (e.key === 'c' && sorted[active]) copy([sorted[active]]);
  };
  const resize = (c: Col<T>, x0: number) => {
    const w0 = w(c);
    const mv = (e: PointerEvent) => setWidths((s) => ({ ...s, [c.key]: Math.max(48, Math.round(w0 + e.clientX - x0)) }));
    const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); setWidths((s) => { if (storeKey) try { localStorage.setItem(`tp.cols.${storeKey}`, JSON.stringify(s)); } catch { /* */ } return s; }); };
    window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
  };
  if (!rows.length && empty) return <div className="tbl-empty">{empty}</div>;
  return (
    <div className="tbl" role="grid" aria-label={label} aria-rowcount={sorted.length + 1} tabIndex={0} onKeyDown={onKey} aria-activedescendant={sorted[active] ? `row-${id(sorted[active])}` : undefined}>
      <div className="tbl-scroll" ref={scroller} style={height === 'auto' ? undefined : { maxHeight: height }} onScroll={(e) => height !== 'auto' && setTop(e.currentTarget.scrollTop)}>
        <div className="tbl-head" role="row" style={{ gridTemplateColumns: template }}>
          {cols.map((c, i) => (
            <div key={c.key} role="columnheader" className={`th ${c.align === 'right' ? 'r' : ''} ${i === 0 ? 'pin' : ''}`} aria-sort={key === c.key ? (desc ? 'descending' : 'ascending') : 'none'}>
              <button className="th-btn" onClick={() => setSort(c.key)} tabIndex={-1}>{c.label}<span className="th-sort" aria-hidden="true">{key === c.key ? (desc ? '↓' : '↑') : ''}</span></button>
              <span className="th-resize" onPointerDown={(e) => { e.preventDefault(); resize(c, e.clientX); }} aria-hidden="true" />
            </div>
          ))}
        </div>
        <div className="tbl-body" style={{ height: sorted.length * rowH }}>
          {sorted.slice(first, last).map((r, k) => {
            const i = first + k;
            return (
              <div key={id(r)} id={`row-${id(r)}`} role="row" aria-rowindex={i + 2} aria-selected={i === active} className={`tr ${i === active ? 'active' : ''}`} style={{ gridTemplateColumns: template, transform: `translateY(${i * rowH}px)` }}
                onClick={() => { setActive(i); onOpen?.(r); }}>
                {cols.map((c, j) => <div key={c.key} role="gridcell" className={`td ${c.align === 'right' ? 'r' : ''} ${j === 0 ? 'pin' : ''}`}>{c.render(r)}</div>)}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
