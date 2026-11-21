/**
 * Trade Pro chart engine — a single-canvas renderer built for order-flow work:
 * candles / footprint / profiles / indicator panes / drawings / order lines.
 * It pulls from a live Series each animation frame and only repaints when something changed.
 */
import type { Bar, FeedCaps, Instrument, Levels, Order, Position, SessionConfig } from '../../shared/types';
import { INSTRUMENTS } from '../../shared/types';
import { buildProfile, footprint, heikinAshi, type Footprint, type Profile } from '../../shared/orderflow';
import { anchoredVwap } from '../../shared/indicators';
import { DAY, HOUR, MIN, isTimeTf, lowerBound, tfMillis, sessionWindows, tradingDayStart, tradingMonthKey, tradingWeekStart, tzOffset } from '../../shared/sessions';
import type { Series } from '../data/feed';
import type { ChartCfg, Drawing, LevelKey, Pt, Tool } from '../state/store';
import { IND_BY_KIND, indLabel, uid, type IndOutput } from './registry';

export interface Theme { bg: string; grid: string; border: string; text: string; muted: string; faint: string; up: string; down: string; accent: string; font: string; mono: string }
export interface Overlay { levels?: Levels; orders: Order[]; position?: Position | null; alerts: { id: string; price: number }[]; sessions: SessionConfig; tz: string; now: () => number; caps: FeedCaps }
export interface Hooks {
  onDrawings(d: Drawing[]): void;
  onToolDone(): void;
  onOrderMove(id: string, price: number): void;
  onAlertAt(price: number): void;
  onCrosshair(t: number | null): void;
  onNeedMore(): void;
  onText(x: number, y: number, done: (text: string) => void): void;
  onSelect(id: string | null): void;
}

const AXIS_W = 72, TIME_H = 22, PAD_BARS = 7;
const NICE_T = [1e3, 5e3, 15e3, 30e3, MIN, 5 * MIN, 15 * MIN, 30 * MIN, HOUR, 2 * HOUR, 4 * HOUR, DAY, 7 * DAY, 30 * DAY];
const POINTS: Record<string, number> = { hline: 1, text: 1, avwap: 1, alert: 1, trend: 2, ray: 2, fib: 2, rect: 2, zone: 2, ruler: 2, frvp: 2, channel: 3 };
const FIBS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
const SESSION_COLORS = ['#6a7fb5', '#b58a5a', '#5aa890', '#9a86c9', '#8e9bb3'];
const LEVEL_DEFS: { key: LevelKey; items: [keyof Levels, string][]; color: string }[] = [
  { key: 'pd', items: [['pdh', 'PDH'], ['pdl', 'PDL']], color: '#8e9bb3' },
  { key: 'pw', items: [['pwh', 'PWH'], ['pwl', 'PWL']], color: '#9a86c9' },
  { key: 'on', items: [['onh', 'ONH'], ['onl', 'ONL']], color: '#6a7fb5' },
  { key: 'pm', items: [['pmh', 'PMH'], ['pml', 'PML']], color: '#58b0c9' },
  { key: 'or', items: [['orh', 'ORH'], ['orl', 'ORL']], color: '#c9b46a' },
  { key: 'ib', items: [['ibh', 'IBH'], ['ibl', 'IBL']], color: '#c98f6a' },
  { key: 'rth', items: [['rthHigh', 'RTH H'], ['rthLow', 'RTH L']], color: '#5aa890' },
  { key: 'settle', items: [['settleEst', 'SETTLE est']], color: '#b0b6bf' },
  { key: 'open', items: [['open', 'OPEN'], ['rthOpen', 'RTH O']], color: '#7d8590' },
];

const nf2 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const nf0 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const fmtVol = (v: number) => (Math.abs(v) >= 1e6 ? (v / 1e6).toFixed(2) + 'M' : Math.abs(v) >= 1e4 ? (v / 1e3).toFixed(1) + 'K' : nf0.format(v));
const fmtAny = (v: number) => (Math.abs(v) >= 1000 ? fmtVol(v) : Math.abs(v) >= 10 ? v.toFixed(1) : v.toFixed(2));
export function rgba(hex: string, a: number): string {
  const h = hex.replace('#', '');
  return `rgba(${parseInt(h.slice(0, 2), 16)},${parseInt(h.slice(2, 4), 16)},${parseInt(h.slice(4, 6), 16)},${a})`;
}
const pad2 = (n: number) => String(n).padStart(2, '0');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

interface Pane { id: string; top: number; h: number; lo: number; hi: number; out: IndOutput; label: string }
type Drag =
  | { kind: 'pan'; x: number; y: number; offset: number; lo: number; hi: number }
  | { kind: 'axis'; y: number; lo: number; hi: number }
  | { kind: 'pt'; id: string; i: number }
  | { kind: 'move'; id: string; start: Pt; orig: Pt[] }
  | { kind: 'order'; id: string; price: number };

/** Developing POC / value area per bar from index `from` (calculated from measured volume-at-price). */
function developing(bars: Bar[], from: number, vaPct: number) {
  let lo = Infinity, hi = -Infinity;
  for (let i = from; i < bars.length; i++) { const fp = bars[i].fp; for (let k = 0; k < fp.length; k += 3) { if (fp[k] < lo) lo = fp[k]; if (fp[k] > hi) hi = fp[k]; } }
  const n = bars.length - from, poc = new Array<number>(n), vah = new Array<number>(n), val = new Array<number>(n);
  if (!Number.isFinite(lo)) return { poc, vah, val };
  const vol = new Float64Array(hi - lo + 1);
  let total = 0, p = 0;
  for (let i = from; i < bars.length; i++) {
    const fp = bars[i].fp;
    for (let k = 0; k < fp.length; k += 3) { const j = fp[k] - lo, v = fp[k + 1] + fp[k + 2]; vol[j] += v; total += v; if (vol[j] > vol[p]) p = j; }
    let a = p, b = p, acc = vol[p];
    while (acc < total * vaPct && (a > 0 || b < vol.length - 1)) {
      const up = b < vol.length - 1 ? vol[b + 1] : -1, dn = a > 0 ? vol[a - 1] : -1;
      if (up >= dn) { b++; acc += up; } else { a--; acc += dn; }
    }
    poc[i - from] = p + lo; vah[i - from] = b + lo; val[i - from] = a + lo;
  }
  return { poc, vah, val };
}

export class ChartEngine {
  private ctx: CanvasRenderingContext2D;
  private raf = 0;
  private dirty = true;
  private W = 0; private H = 0;
  private series: Series | null = null;
  private inst: Instrument = INSTRUMENTS.NQ;
  private cfg!: ChartCfg;
  private theme!: Theme;
  private overlay!: Overlay;
  private tool: Tool = 'cursor';
  private drawings: Drawing[] = [];
  private selected: string | null = null;

  private offset = 0; private spacing = 8; private follow = true; private auto = true;
  private lo = 0; private hi = 1;
  private seenVersion = -1; private seenOrigin = 0; private seenLen = 0; private seenSec = 0;
  private disp: Bar[] = [];
  private ind = new Map<string, IndOutput>();
  private groups: { from: number; to: number }[] = [];
  private profCache = new Map<string, Profile>();
  private devCache: { key: string; from: number; d: ReturnType<typeof developing> } | null = null;
  private avwapCache = new Map<string, { v: number; out: number[] }>();
  private fpCache = new WeakMap<Bar, { v: number; rows: number; f: Footprint }>();
  private panes: Pane[] = [];
  private mainH = 0; private plotW = 0;
  private mouse: { x: number; y: number } | null = null;
  private extT: number | null = null;
  private drag: Drag | null = null;
  private draft: { kind: string; pts: Pt[] } | null = null;
  private ruler: { a: Pt; b: Pt } | null = null;
  private orderHits: { id: string; y: number }[] = [];
  private ro: ResizeObserver;

  constructor(private canvas: HTMLCanvasElement, private hooks: Hooks) {
    this.ctx = canvas.getContext('2d')!;
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(canvas.parentElement!);
    canvas.addEventListener('pointerdown', this.onDown);
    canvas.addEventListener('pointermove', this.onMove);
    canvas.addEventListener('pointerup', this.onUp);
    canvas.addEventListener('pointerleave', this.onLeave);
    canvas.addEventListener('wheel', this.onWheel, { passive: false });
    canvas.addEventListener('dblclick', this.onDbl);
    canvas.addEventListener('contextmenu', this.onContext);
    canvas.addEventListener('keydown', this.onKey);
    this.resize();
    const loop = () => { this.raf = requestAnimationFrame(loop); this.frame(); };
    loop();
  }
  destroy() {
    cancelAnimationFrame(this.raf); this.ro.disconnect();
    const c = this.canvas;
    c.removeEventListener('pointerdown', this.onDown); c.removeEventListener('pointermove', this.onMove); c.removeEventListener('pointerup', this.onUp);
    c.removeEventListener('pointerleave', this.onLeave); c.removeEventListener('wheel', this.onWheel); c.removeEventListener('dblclick', this.onDbl);
    c.removeEventListener('contextmenu', this.onContext); c.removeEventListener('keydown', this.onKey);
  }

  // ── Inputs from React ────────────────────────────────────────────────────
  setSeries(s: Series) {
    this.series = s; this.inst = INSTRUMENTS[s.symbol];
    this.seenVersion = -1; this.seenOrigin = s.origin; this.follow = true; this.auto = true;
    this.profCache.clear(); this.devCache = null; this.avwapCache.clear(); this.ruler = null; this.draft = null;
  }
  setConfig(c: ChartCfg) { this.cfg = c; this.seenVersion = -1; this.profCache.clear(); this.devCache = null; }
  setTheme(t: Theme) { this.theme = t; this.seenVersion = -1; }
  setOverlay(o: Overlay) { if (this.overlay?.caps.orderFlow !== o.caps.orderFlow) { this.seenVersion = -1; this.profCache.clear(); } this.overlay = o; this.dirty = true; }
  setTool(t: Tool) { this.tool = t; this.draft = null; if (t !== 'ruler') this.ruler = null; this.canvas.style.cursor = t === 'cursor' ? 'crosshair' : 'copy'; this.dirty = true; }
  setDrawings(d: Drawing[]) { this.drawings = d; this.dirty = true; }
  setExternalCrosshair(t: number | null) { if (this.mouse) return; this.extT = t; this.dirty = true; }
  deleteSelected() { if (!this.selected) return; this.commit(this.drawings.filter((d) => d.id !== this.selected)); this.select(null); }
  resetView() { this.follow = true; this.auto = true; this.spacing = 8; this.seenVersion = -1; }
  snapshot(): string { this.frame(true); return this.canvas.toDataURL('image/png'); }

  private commit(d: Drawing[]) { this.drawings = d; this.hooks.onDrawings(d); this.dirty = true; }
  private select(id: string | null) { if (this.selected !== id) { this.selected = id; this.hooks.onSelect(id); } this.dirty = true; }

  private resize() {
    const r = this.canvas.parentElement!.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    this.W = Math.max(120, Math.floor(r.width)); this.H = Math.max(80, Math.floor(r.height));
    this.canvas.width = Math.floor(this.W * dpr); this.canvas.height = Math.floor(this.H * dpr);
    this.canvas.style.width = this.W + 'px'; this.canvas.style.height = this.H + 'px';
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.dirty = true;
  }

  // ── Coordinates ──────────────────────────────────────────────────────────
  private get bars(): Bar[] { return this.series?.bars ?? []; }
  private xOf = (i: number) => this.plotW - (this.offset - i) * this.spacing - this.spacing / 2;
  private idxAt = (x: number) => this.offset - (this.plotW - x - this.spacing / 2) / this.spacing;
  private yOf = (p: number) => ((this.hi - p) / (this.hi - this.lo)) * this.mainH;
  private pAt = (y: number) => this.hi - (y / this.mainH) * (this.hi - this.lo);
  private snap = (p: number) => Math.round(p / this.inst.tickSize) * this.inst.tickSize;
  private tfMs() { return this.series ? tfMillis(this.series.tf) : MIN; }
  private tOfIdx(f: number): number {
    const b = this.bars, n = b.length;
    if (!n) return 0;
    if (f >= n - 1) return b[n - 1].t + (f - (n - 1)) * this.tfMs();
    if (f <= 0) return b[0].t + f * this.tfMs();
    const i = Math.floor(f);
    return b[i].t + (f - i) * (b[i + 1].t - b[i].t);
  }
  private idxOfT(t: number): number {
    const b = this.bars, n = b.length;
    if (!n) return 0;
    if (t >= b[n - 1].t) return n - 1 + (t - b[n - 1].t) / this.tfMs();
    if (t <= b[0].t) return (t - b[0].t) / this.tfMs();
    const j = lowerBound(b, t);
    if (b[j].t === t) return j;
    return j - 1 + (t - b[j - 1].t) / (b[j].t - b[j - 1].t);
  }
  private xOfT = (t: number) => this.xOf(this.idxOfT(t));
  private ptAt(x: number, y: number): Pt { return { t: this.tOfIdx(Math.round(this.idxAt(x))), p: this.snap(this.pAt(y)) }; }

  // ── Data preparation ─────────────────────────────────────────────────────
  private prepare() {
    const s = this.series!;
    const bars = s.bars, n = bars.length;
    if (s.origin !== this.seenOrigin) { this.offset += s.origin - this.seenOrigin; this.seenOrigin = s.origin; this.profCache.clear(); this.devCache = null; }
    if (this.follow) this.offset = n - 1 + PAD_BARS;
    this.disp = this.cfg.type === 'ha' ? heikinAshi(bars) : bars;
    this.ind.clear();
    const ctx = { tickSize: this.inst.tickSize, up: this.theme.up, down: this.theme.down, muted: this.theme.muted, orderFlow: this.overlay.caps.orderFlow };
    for (const i of this.cfg.indicators) {
      if (!i.on) continue;
      const def = IND_BY_KIND[i.kind];
      if (def && n) this.ind.set(i.id, def.calc(bars, i.params, i.color, ctx));
    }
    if (n !== this.seenLen) {
      this.seenLen = n;
      this.groups = [];
      const mode = this.cfg.vp.mode;
      if (mode === 'daily' || mode === 'weekly' || mode === 'monthly') {
        const key = mode === 'daily' ? tradingDayStart : mode === 'weekly' ? tradingWeekStart : tradingMonthKey;
        let k = NaN, from = 0;
        for (let i = 0; i < n; i++) { const kk = key(bars[i].t); if (kk !== k) { if (i > 0) this.groups.push({ from, to: i }); from = i; k = kk; } }
        if (n) this.groups.push({ from, to: n });
      }
    }
    this.seenVersion = s.version;
  }

  private profile(from: number, to: number, rowTicks: number, live: boolean): Profile {
    const key = `${from}:${to}:${rowTicks}:${this.cfg.vp.vaPct}:${live ? this.seenVersion : ''}`;
    let p = this.profCache.get(key);
    if (!p) {
      if (this.profCache.size > 60) this.profCache.clear();
      p = buildProfile(this.bars, from, to, rowTicks, this.cfg.vp.vaPct, this.inst.tickSize);
      this.profCache.set(key, p);
    }
    return p;
  }

  // ── Frame ────────────────────────────────────────────────────────────────
  private frame(force = false) {
    const s = this.series;
    if (!s || !this.cfg || !this.theme || !this.overlay) return;
    const sec = Math.floor(Date.now() / 1000);
    if (s.version !== this.seenVersion || s.origin !== this.seenOrigin) { this.prepare(); this.dirty = true; }
    if (sec !== this.seenSec) { this.seenSec = sec; this.dirty = true; }
    if (!this.dirty && !force) return;
    this.dirty = false;
    this.draw();
  }

  private draw() {
    const { ctx, theme: T } = this;
    const bars = this.bars, disp = this.disp, n = bars.length;
    const W = this.W, H = this.H;
    this.plotW = W - AXIS_W;
    const plotW = this.plotW;
    ctx.fillStyle = T.bg; ctx.fillRect(0, 0, W, H);
    ctx.textBaseline = 'middle';
    if (!n) {
      ctx.fillStyle = T.muted; ctx.font = `12px ${T.font}`; ctx.textAlign = 'center';
      ctx.fillText(this.series!.loaded ? 'No data for this timeframe yet' : 'Loading history…', W / 2, H / 2);
      return;
    }
    // Pane layout
    const paneInst = this.cfg.indicators.filter((i) => i.on && IND_BY_KIND[i.kind]?.pane && this.ind.has(i.id));
    const avail = H - TIME_H;
    const paneH = paneInst.length ? Math.min(130, Math.max(54, Math.floor((avail * Math.min(0.5, 0.17 * paneInst.length)) / paneInst.length))) : 0;
    this.mainH = avail - paneH * paneInst.length;
    const mainH = this.mainH;

    const iFirst = Math.max(0, Math.floor(this.idxAt(0))), iLast = Math.min(n - 1, Math.ceil(this.idxAt(plotW)));
    if (iFirst < 30 && this.series!.more && !this.series!.loadingMore) this.hooks.onNeedMore();
    if (this.auto) {
      let lo = Infinity, hi = -Infinity;
      const closeOnly = this.cfg.type === 'line' || this.cfg.type === 'area';
      for (let i = iFirst; i <= iLast; i++) { const b = disp[i]; const h = closeOnly ? b.c : b.h, l = closeOnly ? b.c : b.l; if (h > hi) hi = h; if (l < lo) lo = l; }
      if (!Number.isFinite(lo)) { lo = bars[n - 1].l; hi = bars[n - 1].h; }
      const span = Math.max(hi - lo, this.inst.tickSize * 8);
      this.lo = lo - span * 0.08; this.hi = hi + span * 0.08;
    }
    const tick = this.inst.tickSize;
    const pxPerTick = (mainH / (this.hi - this.lo)) * tick;

    // Session shading
    ctx.save(); ctx.beginPath(); ctx.rect(0, 0, plotW, mainH); ctx.clip();
    const tf = this.tfMs();
    if (this.cfg.sessions && tf <= HOUR && iLast >= iFirst) {
      ctx.font = `10px ${T.font}`; ctx.textAlign = 'left';
      let d = tradingDayStart(bars[iFirst].t);
      const end = bars[iLast].t + tf;
      for (let guard = 0; d < end && guard < 60; guard++) {
        const x = Math.round(this.xOfT(d) - this.spacing / 2) + 0.5;
        if (x > 0 && x < plotW) { ctx.strokeStyle = rgba(T.muted, 0.35); ctx.setLineDash([2, 4]); ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, mainH); ctx.stroke(); ctx.setLineDash([]); }
        sessionWindows(d, this.overlay.sessions).forEach((w, k) => {
          if (w.end < bars[iFirst].t || w.start > end) return;
          const x0 = Math.max(0, this.xOfT(w.start) - this.spacing / 2), x1 = Math.min(plotW, this.xOfT(w.end) - this.spacing / 2);
          if (x1 - x0 < 2) return;
          const c = SESSION_COLORS[k % SESSION_COLORS.length];
          ctx.fillStyle = rgba(c, 0.035); ctx.fillRect(x0, 0, x1 - x0, mainH);
          ctx.fillStyle = rgba(c, 0.7); ctx.fillRect(x0, 0, x1 - x0, 2);
          if (x1 - x0 > 60) { ctx.fillStyle = rgba(c, 0.9); ctx.fillText(w.name.toUpperCase(), x0 + 5, 10); }
        });
        d = tradingDayStart(d + 26 * HOUR);
      }
    }
    ctx.restore();

    // Grid + price axis
    const step = this.niceStep((this.hi - this.lo) / Math.max(2, mainH / 46));
    ctx.font = `11px ${T.mono}`; ctx.textAlign = 'left';
    ctx.strokeStyle = T.grid; ctx.lineWidth = 1;
    for (let p = Math.ceil(this.lo / step) * step; p < this.hi; p += step) {
      const y = Math.round(this.yOf(p)) + 0.5;
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(plotW, y); ctx.stroke();
      ctx.fillStyle = T.muted; ctx.fillText(nf2.format(p), plotW + 8, y);
    }
    // Time axis
    const tz = this.overlay.tz;
    const need = (86 / this.spacing) * tf;
    const nice = tf >= DAY ? (need > 7 * DAY ? 30 * DAY : need > DAY ? 7 * DAY : DAY) : NICE_T.find((x) => x >= need) ?? 30 * DAY;
    ctx.textAlign = 'center';
    let prevKey = NaN, prevDay = NaN, lastLabelX = -1e9;
    for (let i = Math.max(0, iFirst - 1); i <= iLast; i++) {
      const lt = bars[i].t + tzOffset(bars[i].t, tz);
      const dt = new Date(lt);
      const key = nice >= 30 * DAY ? dt.getUTCFullYear() * 12 + dt.getUTCMonth() : nice >= 7 * DAY ? Math.floor((lt / DAY + 4) / 7) : Math.floor(lt / nice);
      const day = Math.floor(lt / DAY);
      if (key !== prevKey && i >= iFirst) {
        const x = Math.round(this.xOf(i)) + 0.5;
        if (x - lastLabelX > 56 && x < plotW - 10) {
          const newDay = day !== prevDay && !Number.isNaN(prevDay);
          ctx.strokeStyle = T.grid; ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H - TIME_H); ctx.stroke();
          const label = nice >= DAY || newDay ? `${MONTHS[dt.getUTCMonth()]} ${dt.getUTCDate()}` : nice < MIN ? `${pad2(dt.getUTCHours())}:${pad2(dt.getUTCMinutes())}:${pad2(dt.getUTCSeconds())}` : `${pad2(dt.getUTCHours())}:${pad2(dt.getUTCMinutes())}`;
          ctx.fillStyle = newDay ? T.text : T.muted; ctx.font = `11px ${T.mono}`;
          ctx.fillText(label, x, H - TIME_H / 2);
          lastLabelX = x;
        }
      }
      prevKey = key; prevDay = day;
    }

    ctx.save(); ctx.beginPath(); ctx.rect(0, 0, plotW, mainH); ctx.clip();
    this.drawProfiles(iFirst, iLast, pxPerTick);
    this.drawSeries(iFirst, iLast, pxPerTick);
    // Estimated bars (projected from a live proxy) are dimmed and fenced off from real exchange bars.
    let e0 = -1;
    for (let i = iLast; i >= iFirst && bars[i].e; i--) e0 = i;
    if (e0 >= 0) {
      const x0 = Math.round(this.xOf(e0) - this.spacing / 2) + 0.5;
      ctx.fillStyle = rgba('#08090b', 0.45); ctx.fillRect(x0, 0, plotW - x0, mainH);
      ctx.strokeStyle = rgba(T.accent, 0.7); ctx.setLineDash([3, 3]); ctx.beginPath(); ctx.moveTo(x0, 0); ctx.lineTo(x0, mainH); ctx.stroke(); ctx.setLineDash([]);
      ctx.font = `600 9px ${T.font}`; ctx.textAlign = 'left'; ctx.fillStyle = T.accent; ctx.fillText(this.estLabel || 'ESTIMATED', x0 + 5, mainH - 24);
    }
    // Overlay indicators
    for (const i of this.cfg.indicators) {
      const out = this.ind.get(i.id);
      if (!out || IND_BY_KIND[i.kind].pane) continue;
      if (out.fill) {
        ctx.fillStyle = rgba(i.color.slice(0, 7), 0.05); ctx.beginPath();
        let started = false;
        for (let k = iFirst; k <= iLast; k++) { const v = out.fill.a[k]; if (Number.isNaN(v)) continue; const x = this.xOf(k), y = this.yOf(v); if (started) ctx.lineTo(x, y); else { ctx.moveTo(x, y); started = true; } }
        for (let k = iLast; k >= iFirst; k--) { const v = out.fill.b[k]; if (!Number.isNaN(v)) ctx.lineTo(this.xOf(k), this.yOf(v)); }
        if (started) ctx.fill();
      }
      for (const l of out.lines) this.polyline(l.v, iFirst, iLast, this.yOf, l.color, l.width ?? 1.2, l.dash);
    }
    this.drawLevels();
    this.drawDrawings();
    this.drawTrading();
    ctx.restore();

    // Last price tag + countdown
    const last = bars[n - 1];
    const upLast = last.c >= last.o;
    const ly = this.yOf(last.c);
    if (ly > 0 && ly < mainH) {
      ctx.strokeStyle = rgba(upLast ? T.up : T.down, 0.55); ctx.setLineDash([1, 3]); ctx.beginPath(); ctx.moveTo(0, Math.round(ly) + 0.5); ctx.lineTo(plotW, Math.round(ly) + 0.5); ctx.stroke(); ctx.setLineDash([]);
    }
    const tagY = Math.max(9, Math.min(mainH - 9, ly));
    const left = tf < DAY && isTimeTf(this.series!.tf) ? Math.max(0, last.t + tf - this.overlay.now()) : -1;
    this.axisTag(tagY, nf2.format(last.c), upLast ? T.up : T.down, '#0a0b0d');
    if (left >= 0 && tf >= 5000) {
      const sLeft = Math.ceil(left / 1000);
      ctx.fillStyle = T.muted; ctx.font = `10px ${T.mono}`; ctx.textAlign = 'left';
      ctx.fillText(sLeft >= 3600 ? `${Math.floor(sLeft / 3600)}:${pad2(Math.floor((sLeft % 3600) / 60))}:${pad2(sLeft % 60)}` : `${pad2(Math.floor(sLeft / 60))}:${pad2(sLeft % 60)}`, plotW + 8, tagY + 15);
    }

    // Sub-panes
    this.panes = [];
    paneInst.forEach((inst, k) => {
      const top = mainH + k * paneH;
      const out = this.ind.get(inst.id)!;
      let lo = Infinity, hi = -Infinity;
      if (out.fixed) [lo, hi] = out.fixed;
      else {
        const scan = (v: number[]) => { for (let i = iFirst; i <= iLast; i++) { const x = v[i]; if (!Number.isNaN(x) && x !== undefined) { if (x < lo) lo = x; if (x > hi) hi = x; } } };
        out.lines.forEach((l) => scan(l.v)); if (out.hist) { scan(out.hist.v); lo = Math.min(lo, 0); hi = Math.max(hi, 0); }
        if (!Number.isFinite(lo)) { lo = 0; hi = 1; }
        if (hi === lo) hi = lo + 1;
        const padv = (hi - lo) * 0.1; hi += padv; if (lo < 0 || !out.hist) lo -= padv;
      }
      const pane: Pane = { id: inst.id, top, h: paneH, lo, hi, out, label: indLabel(inst) };
      this.panes.push(pane);
      const y = (v: number) => top + ((hi - v) / (hi - lo)) * paneH;
      ctx.strokeStyle = T.border; ctx.beginPath(); ctx.moveTo(0, top + 0.5); ctx.lineTo(W, top + 0.5); ctx.stroke();
      ctx.save(); ctx.beginPath(); ctx.rect(0, top + 1, plotW, paneH - 1); ctx.clip();
      for (const g of out.guides ?? []) { const gy = Math.round(y(g)) + 0.5; ctx.strokeStyle = T.grid; ctx.setLineDash([3, 3]); ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(plotW, gy); ctx.stroke(); ctx.setLineDash([]); }
      if (out.hist) {
        const w = Math.max(1, Math.floor(this.spacing * 0.7)), y0 = y(0);
        for (let i = iFirst; i <= iLast; i++) {
          const v = out.hist.v[i]; if (Number.isNaN(v) || v === undefined) continue;
          const sign = out.hist.sign ? out.hist.sign[i] : v >= 0 ? 1 : -1;
          ctx.fillStyle = rgba(sign >= 0 ? T.up : T.down, 0.62);
          const yy = y(v);
          ctx.fillRect(Math.round(this.xOf(i) - w / 2), Math.min(yy, y0), w, Math.max(1, Math.abs(yy - y0)));
        }
      }
      for (const l of out.lines) this.polyline(l.v, iFirst, iLast, y, l.color, l.width ?? 1.2, l.dash);
      ctx.restore();
      if (out.na) { ctx.font = `11px ${T.font}`; ctx.textAlign = 'center'; ctx.fillStyle = T.faint; ctx.fillText(`${pane.label}: unavailable — ${out.na}`, plotW / 2, top + paneH / 2); return; }
      ctx.font = `10px ${T.mono}`; ctx.textAlign = 'left'; ctx.fillStyle = T.muted;
      ctx.fillText(fmtAny(hi), plotW + 8, top + 9); ctx.fillText(fmtAny(lo), plotW + 8, top + paneH - 8);
    });

    // Axis borders
    ctx.strokeStyle = T.border; ctx.beginPath(); ctx.moveTo(plotW + 0.5, 0); ctx.lineTo(plotW + 0.5, H); ctx.moveTo(0, H - TIME_H + 0.5); ctx.lineTo(W, H - TIME_H + 0.5); ctx.stroke();

    this.drawCrosshair(iLast);
    this.drawLegend();
    if (this.series!.symbol && this.overlay) {
      ctx.font = `600 10px ${T.font}`; ctx.textAlign = 'right'; ctx.fillStyle = rgba(T.muted, 0.5);
      if (this.simLabel) ctx.fillText(this.simLabel, plotW - 8, mainH - 10);
    }
  }
  /** Watermark shown on every chart when the feed is not exchange data. */
  simLabel = '';
  estLabel = '';

  private niceStep(raw: number): number {
    const tick = this.inst.tickSize;
    const p = Math.pow(10, Math.floor(Math.log10(Math.max(raw, tick))));
    const m = raw / p;
    const s = (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * p;
    return Math.max(tick, Math.round(s / tick) * tick);
  }

  private polyline(v: number[], a: number, b: number, y: (v: number) => number, color: string, width: number, dash?: boolean) {
    const ctx = this.ctx;
    ctx.strokeStyle = color; ctx.lineWidth = width; ctx.lineJoin = 'round';
    if (dash) ctx.setLineDash([4, 3]);
    ctx.beginPath();
    let pen = false;
    for (let i = Math.max(0, a - 1); i <= Math.min(v.length - 1, b + 1); i++) {
      const x = v[i];
      if (x === undefined || Number.isNaN(x)) { pen = false; continue; }
      if (pen) ctx.lineTo(this.xOf(i), y(x)); else { ctx.moveTo(this.xOf(i), y(x)); pen = true; }
    }
    ctx.stroke(); ctx.setLineDash([]); ctx.lineWidth = 1;
  }

  private axisTag(y: number, text: string, bg: string, fg: string) {
    const ctx = this.ctx;
    ctx.fillStyle = bg; ctx.fillRect(this.plotW + 1, Math.round(y) - 9, AXIS_W - 1, 18);
    ctx.fillStyle = fg; ctx.font = `600 11px ${this.theme.mono}`; ctx.textAlign = 'left';
    ctx.fillText(text, this.plotW + 8, Math.round(y) + 0.5);
  }

  // ── Price series ─────────────────────────────────────────────────────────
  private drawSeries(a: number, b: number, pxPerTick: number) {
    const { ctx, theme: T, disp } = this;
    const type = this.cfg.type;
    if (type === 'line' || type === 'area') {
      const closes = disp.map((x) => x.c);
      if (type === 'area') {
        ctx.fillStyle = rgba(T.accent, 0.07); ctx.beginPath(); ctx.moveTo(this.xOf(a), this.mainH);
        for (let i = a; i <= b; i++) ctx.lineTo(this.xOf(i), this.yOf(closes[i]));
        ctx.lineTo(this.xOf(b), this.mainH); ctx.fill();
      }
      this.polyline(closes, a, b, this.yOf, T.accent, 1.5);
      return;
    }
    if (type === 'footprint' && this.spacing >= 58 && this.overlay.caps.orderFlow) return this.drawFootprint(a, b, pxPerTick);
    const w = Math.max(1, Math.floor(this.spacing * 0.72));
    for (const dir of [1, -1]) {
      const color = dir > 0 ? T.up : T.down;
      ctx.fillStyle = color; ctx.strokeStyle = color; ctx.lineWidth = 1;
      ctx.beginPath();
      for (let i = a; i <= b; i++) {
        const bar = disp[i];
        if ((bar.c >= bar.o ? 1 : -1) !== dir) continue;
        const x = Math.round(this.xOf(i)), yh = this.yOf(bar.h), yl = this.yOf(bar.l), yo = this.yOf(bar.o), yc = this.yOf(bar.c);
        if (type === 'bars') {
          const hw = Math.max(2, Math.floor(w / 2));
          ctx.moveTo(x + 0.5, yh); ctx.lineTo(x + 0.5, yl); ctx.moveTo(x - hw, Math.round(yo) + 0.5); ctx.lineTo(x + 0.5, Math.round(yo) + 0.5); ctx.moveTo(x + 0.5, Math.round(yc) + 0.5); ctx.lineTo(x + hw + 1, Math.round(yc) + 0.5);
          continue;
        }
        const top = Math.min(yo, yc), hgt = Math.max(1, Math.abs(yc - yo));
        const hollow = type === 'hollow' && dir > 0 && w >= 3;
        if (hollow) { ctx.moveTo(x + 0.5, yh); ctx.lineTo(x + 0.5, top); ctx.moveTo(x + 0.5, top + hgt); ctx.lineTo(x + 0.5, yl); ctx.rect(x - Math.floor(w / 2) + 0.5, Math.round(top) + 0.5, w - 1, Math.max(1, Math.round(hgt) - 1)); }
        else { ctx.moveTo(x + 0.5, yh); ctx.lineTo(x + 0.5, yl); ctx.fillRect(x - Math.floor(w / 2), Math.round(top), w, Math.round(hgt) || 1); }
      }
      ctx.stroke();
    }
  }

  private drawFootprint(a: number, b: number, pxPerTick: number) {
    const { ctx, theme: T } = this;
    const bars = this.bars, tick = this.inst.tickSize;
    const rows = [1, 2, 4, 5, 10, 20, 40, 100, 200].find((r) => r * pxPerTick >= 12) ?? 400;
    const rowH = rows * pxPerTick;
    const cw = this.spacing - 6, half = cw / 2 - 3;
    ctx.font = `${Math.min(11, Math.max(9, Math.floor(rowH - 2)))}px ${T.mono}`;
    for (let i = a; i <= b; i++) {
      const bar = bars[i];
      let c = this.fpCache.get(bar);
      if (!c || c.v !== bar.v || c.rows !== rows) { c = { v: bar.v, rows, f: footprint(bar, rows, this.cfg.fp.ratio, this.cfg.fp.minVol) }; this.fpCache.set(bar, c); }
      const f = c.f, xc = this.xOf(i), x0 = xc - cw / 2;
      const up = bar.c >= bar.o;
      for (const cell of f.cells) {
        const yTop = this.yOf((cell.tick + rows) * tick) + pxPerTick / 2, yMid = yTop + rowH / 2;
        if (yMid < -rowH || yMid > this.mainH + rowH) continue;
        const inten = f.maxVol ? (cell.bid + cell.ask) / f.maxVol : 0;
        ctx.fillStyle = rgba(T.down, 0.05 + 0.2 * inten * (cell.bid / Math.max(1, cell.bid + cell.ask)) * 2); ctx.fillRect(x0, yTop + 0.5, cw / 2 - 2, rowH - 1);
        ctx.fillStyle = rgba(T.up, 0.05 + 0.2 * inten * (cell.ask / Math.max(1, cell.bid + cell.ask)) * 2); ctx.fillRect(xc + 2, yTop + 0.5, cw / 2 - 2, rowH - 1);
        if (cell.tick === f.pocTick) { ctx.strokeStyle = rgba(T.accent, 0.8); ctx.strokeRect(x0 + 0.5, yTop + 0.5, cw - 1, rowH - 1); }
        ctx.textAlign = 'right'; ctx.fillStyle = cell.imb < 0 ? T.down : rgba(T.text, 0.72);
        ctx.fillText(String(cell.bid), xc - 5, yMid + 0.5, half);
        ctx.textAlign = 'left'; ctx.fillStyle = cell.imb > 0 ? T.up : rgba(T.text, 0.72);
        ctx.fillText(String(cell.ask), xc + 5, yMid + 0.5, half);
        if (cell.stacked) { ctx.fillStyle = cell.imb > 0 ? T.up : T.down; ctx.fillRect(cell.imb > 0 ? x0 + cw - 2 : x0, yTop + 1, 2, rowH - 2); }
      }
      // Candle spine
      ctx.fillStyle = up ? T.up : T.down;
      ctx.fillRect(Math.round(xc) - 1, Math.min(this.yOf(bar.o), this.yOf(bar.c)), 2, Math.max(1, Math.abs(this.yOf(bar.c) - this.yOf(bar.o))));
      ctx.fillStyle = rgba(T.muted, 0.7); ctx.fillRect(Math.round(xc), this.yOf(bar.h), 1, this.yOf(bar.l) - this.yOf(bar.h));
      // Footer: delta / volume
      ctx.textAlign = 'center'; ctx.fillStyle = f.delta >= 0 ? T.up : T.down;
      ctx.fillText(`Δ ${f.delta >= 0 ? '+' : ''}${fmtVol(f.delta)}`, xc, this.mainH - 24, cw);
      ctx.fillStyle = T.muted; ctx.fillText(fmtVol(bar.v), xc, this.mainH - 11, cw);
    }
  }

  // ── Volume profile ───────────────────────────────────────────────────────
  private drawProfiles(a: number, b: number, pxPerTick: number) {
    const vp = this.cfg.vp;
    if (vp.mode === 'off' || b < a) return;
    const bars = this.bars, n = bars.length;
    const rowTicks = Math.max(1, Math.ceil(vp.rowPx / pxPerTick));
    if (vp.mode === 'visible') return this.paintProfile(this.profile(a, b + 1, rowTicks, true), this.plotW, -Math.min(this.plotW * 0.24, 280), 0, this.plotW, pxPerTick, true);
    if (vp.mode === 'session') {
      const from = lowerBound(bars, tradingDayStart(bars[n - 1].t));
      this.paintProfile(this.profile(from, n, rowTicks, true), this.plotW, -Math.min(this.plotW * 0.24, 280), Math.max(0, this.xOf(from)), this.plotW, pxPerTick, true);
      if (vp.dev) this.drawDeveloping(from);
      return;
    }
    for (const g of this.groups) {
      if (g.to <= a || g.from > b) continue;
      const x0 = this.xOf(g.from) - this.spacing / 2, x1 = this.xOf(g.to - 1) + this.spacing / 2;
      this.paintProfile(this.profile(g.from, g.to, rowTicks, g.to === n), x0, Math.max(24, Math.min((x1 - x0) * 0.6, 240)), x0, x1, pxPerTick, false);
    }
    if (vp.dev && vp.mode === 'daily' && this.groups.length) this.drawDeveloping(this.groups[this.groups.length - 1].from);
  }

  /** width > 0 grows right from x; width < 0 grows left from x. Lines span [lx0, lx1]. */
  private paintProfile(p: Profile, x: number, width: number, lx0: number, lx1: number, pxPerTick: number, labels: boolean) {
    if (!p.total) return;
    const { ctx, theme: T } = this;
    const vp = this.cfg.vp, tick = this.inst.tickSize;
    const rowH = Math.max(1, p.rowTicks * pxPerTick);
    const gap = rowH >= 3 ? 1 : 0;
    for (const r of p.rows) {
      if (!r.vol) continue;
      const y = this.yOf((r.tick + p.rowTicks) * tick) + pxPerTick / 2;
      if (y > this.mainH || y + rowH < 0) continue;
      const inVA = r.tick >= p.valTick && r.tick <= p.vahTick;
      const alpha = vp.opacity * (inVA ? 0.55 : 0.25);
      const len = (r.vol / p.maxVol) * width;
      if (vp.split && !p.estimated) {
        const bl = (r.bid / r.vol) * len;
        ctx.fillStyle = rgba(T.down, alpha); ctx.fillRect(Math.min(x, x + bl), y, Math.abs(bl), rowH - gap);
        ctx.fillStyle = rgba(T.up, alpha); ctx.fillRect(Math.min(x + bl, x + len), y, Math.abs(len - bl), rowH - gap);
      } else { ctx.fillStyle = rgba(r.tick === p.pocTick ? T.accent : T.muted, alpha * 1.2); ctx.fillRect(Math.min(x, x + len), y, Math.abs(len), rowH - gap); }
    }
    const line = (t: number, color: string, label: string, dash: number[]) => {
      const y = Math.round(this.yOf((t + p.rowTicks / 2) * tick) + pxPerTick / 2) + 0.5;
      ctx.strokeStyle = color; ctx.setLineDash(dash); ctx.beginPath(); ctx.moveTo(lx0, y); ctx.lineTo(lx1, y); ctx.stroke(); ctx.setLineDash([]);
      if (labels) { ctx.font = `600 9px ${T.font}`; ctx.textAlign = 'right'; ctx.fillStyle = color; ctx.fillText(p.estimated ? `${label} est` : label, lx1 - 6, y - 7); }
    };
    line(p.pocTick, rgba(T.accent, 0.9), 'POC', []);
    line(p.vahTick, rgba(T.text, 0.38), 'VAH', [4, 3]);
    line(p.valTick, rgba(T.text, 0.38), 'VAL', [4, 3]);
    if (vp.nodes && labels) {
      ctx.font = `9px ${T.font}`; ctx.textAlign = width < 0 ? 'left' : 'right';
      const tx = x + width + (width < 0 ? -30 : 30);
      for (const t of p.hvn) if (t !== p.pocTick) { ctx.fillStyle = rgba(T.text, 0.55); ctx.fillText('HVN', tx, this.yOf((t + p.rowTicks / 2) * tick)); }
      for (const t of p.lvn) { ctx.fillStyle = rgba(T.muted, 0.8); ctx.fillText('LVN', tx, this.yOf((t + p.rowTicks / 2) * tick)); }
    }
  }

  private drawDeveloping(from: number) {
    const n = this.bars.length, key = `${from}:${n}:${this.cfg.vp.vaPct}`;
    if (!this.devCache || this.devCache.key !== key) this.devCache = { key, from, d: developing(this.bars, from, this.cfg.vp.vaPct) };
    const d = this.devCache.d, tick = this.inst.tickSize, T = this.theme;
    const stepLine = (arr: number[], color: string) => {
      const ctx = this.ctx; ctx.strokeStyle = color; ctx.beginPath();
      for (let k = 0; k < arr.length; k++) {
        if (arr[k] === undefined) continue;
        const x = this.xOf(from + k), y = Math.round(this.yOf(arr[k] * tick)) + 0.5;
        if (k === 0) ctx.moveTo(x - this.spacing / 2, y); else ctx.lineTo(x - this.spacing / 2, y);
        ctx.lineTo(x + this.spacing / 2, y);
      }
      ctx.stroke();
    };
    stepLine(d.poc, rgba(T.accent, 0.75)); stepLine(d.vah, rgba(T.text, 0.3)); stepLine(d.val, rgba(T.text, 0.3));
  }

  // ── Reference levels ─────────────────────────────────────────────────────
  private drawLevels() {
    const L = this.overlay.levels;
    if (!L) return;
    const { ctx, theme: T } = this;
    ctx.font = `600 9px ${T.font}`; ctx.textAlign = 'left';
    for (const def of LEVEL_DEFS) {
      if (!this.cfg.levels[def.key]) continue;
      for (const [k, label] of def.items) {
        const v = L[k] as number | null;
        if (v == null) continue;
        const y = Math.round(this.yOf(v)) + 0.5;
        if (y < 0 || y > this.mainH) continue;
        ctx.strokeStyle = rgba(def.color, 0.6); ctx.setLineDash([6, 4]); ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(this.plotW, y); ctx.stroke(); ctx.setLineDash([]);
        ctx.fillStyle = def.color; ctx.fillText(`${label}  ${nf2.format(v)}`, 6, y - 6);
      }
    }
  }

  // ── Drawings ─────────────────────────────────────────────────────────────
  private screen(p: Pt) { return { x: this.xOfT(p.t), y: this.yOf(p.p) }; }

  private drawDrawings() {
    const list: { kind: string; pts: Pt[]; id?: string; text?: string; color?: string }[] = [...this.drawings];
    if (this.draft && this.mouse) list.push({ kind: this.draft.kind, pts: [...this.draft.pts, this.ptAt(this.mouse.x, this.mouse.y)] });
    if (this.ruler) list.push({ kind: 'ruler', pts: [this.ruler.a, this.ruler.b] });
    for (const d of list) this.paintDrawing(d, d.id !== undefined && d.id === this.selected);
  }

  private paintDrawing(d: { kind: string; pts: Pt[]; id?: string; text?: string; color?: string }, sel: boolean) {
    const { ctx, theme: T } = this;
    const color = d.color ?? T.accent;
    const s = d.pts.map((p) => this.screen(p));
    const [a, b, c] = s;
    ctx.strokeStyle = color; ctx.fillStyle = color; ctx.lineWidth = sel ? 1.6 : 1.1; ctx.font = `10px ${T.mono}`; ctx.textAlign = 'left';
    const seg = (x0: number, y0: number, x1: number, y1: number) => { ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke(); };
    switch (d.kind) {
      case 'hline': case 'alert': {
        const y = Math.round(a.y) + 0.5;
        if (d.kind === 'alert') ctx.setLineDash([2, 3]);
        seg(0, y, this.plotW, y); ctx.setLineDash([]);
        ctx.fillText(nf2.format(d.pts[0].p), this.plotW - 62, y - 6);
        break;
      }
      case 'trend': if (b) seg(a.x, a.y, b.x, b.y); break;
      case 'ray': if (b) { const k = b.x === a.x ? 0 : (this.plotW + 200 - a.x) / (b.x - a.x); if (b.x > a.x) seg(a.x, a.y, a.x + (b.x - a.x) * k, a.y + (b.y - a.y) * k); else seg(a.x, a.y, b.x, b.y); } break;
      case 'fib': if (b) {
        const x0 = Math.min(a.x, b.x), p0 = d.pts[0].p, p1 = d.pts[1].p;
        ctx.setLineDash([2, 3]); seg(a.x, a.y, b.x, b.y); ctx.setLineDash([]);
        for (const f of FIBS) {
          const p = p1 + (p0 - p1) * f, y = Math.round(this.yOf(p)) + 0.5;
          ctx.strokeStyle = rgba(color.slice(0, 7), f === 0 || f === 1 ? 0.9 : 0.55); seg(x0, y, this.plotW, y);
          ctx.fillStyle = rgba(color.slice(0, 7), 0.95); ctx.fillText(`${f.toFixed(3)}  ${nf2.format(this.snap(p))}`, x0 + 4, y - 6);
        }
      } break;
      case 'rect': case 'zone': case 'frvp': if (b) {
        const x0 = Math.min(a.x, b.x), y0 = Math.min(a.y, b.y), w = d.kind === 'zone' ? this.plotW - x0 : Math.abs(b.x - a.x), h = Math.abs(b.y - a.y);
        if (d.kind === 'frvp') {
          const i0 = Math.max(0, Math.round(this.idxOfT(Math.min(d.pts[0].t, d.pts[1].t)))), i1 = Math.min(this.bars.length - 1, Math.round(this.idxOfT(Math.max(d.pts[0].t, d.pts[1].t))));
          const px = (this.mainH / (this.hi - this.lo)) * this.inst.tickSize;
          ctx.strokeStyle = rgba(color.slice(0, 7), 0.35); ctx.setLineDash([3, 3]); seg(x0, 0, x0, this.mainH); seg(x0 + w, 0, x0 + w, this.mainH); ctx.setLineDash([]);
          if (i1 >= i0) this.paintProfile(this.profile(i0, i1 + 1, Math.max(1, Math.ceil(this.cfg.vp.rowPx / px)), i1 === this.bars.length - 1), x0, Math.max(24, w * 0.7), x0, x0 + w, px, false);
        } else {
          ctx.fillStyle = rgba(color.slice(0, 7), d.kind === 'zone' ? 0.1 : 0.06); ctx.fillRect(x0, y0, w, h);
          ctx.strokeStyle = rgba(color.slice(0, 7), 0.8); ctx.strokeRect(Math.round(x0) + 0.5, Math.round(y0) + 0.5, w, h);
          if (d.kind === 'zone') { ctx.fillStyle = color; ctx.fillText(`${nf2.format(Math.min(d.pts[0].p, d.pts[1].p))} – ${nf2.format(Math.max(d.pts[0].p, d.pts[1].p))}`, x0 + 4, y0 - 6); }
        }
      } break;
      case 'channel': if (b) {
        seg(a.x, a.y, b.x, b.y);
        if (c) {
          const dy = c.y - (a.y + ((b.y - a.y) * (c.x - a.x)) / (b.x - a.x || 1));
          seg(a.x, a.y + dy, b.x, b.y + dy);
          ctx.fillStyle = rgba(color.slice(0, 7), 0.06); ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.lineTo(b.x, b.y + dy); ctx.lineTo(a.x, a.y + dy); ctx.fill();
          ctx.setLineDash([3, 3]); ctx.strokeStyle = rgba(color.slice(0, 7), 0.5); seg(a.x, a.y + dy / 2, b.x, b.y + dy / 2); ctx.setLineDash([]);
        }
      } break;
      case 'text': ctx.font = `12px ${T.font}`; ctx.fillStyle = sel ? T.text : color; ctx.fillText(d.text ?? '', a.x, a.y); break;
      case 'avwap': {
        const i0 = Math.max(0, Math.round(this.idxOfT(d.pts[0].t)));
        const key = d.id ?? 'draft';
        let cache = this.avwapCache.get(key + i0);
        if (!cache || cache.v !== this.seenVersion) { cache = { v: this.seenVersion, out: anchoredVwap(this.bars, i0, this.inst.tickSize) }; this.avwapCache.set(key + i0, cache); }
        this.polyline(cache.out, i0, this.bars.length - 1, this.yOf, color, sel ? 2 : 1.4);
        ctx.fillStyle = color; ctx.beginPath(); ctx.arc(this.xOf(i0), a.y, 3, 0, Math.PI * 2); ctx.fill();
        ctx.font = `600 9px ${T.font}`; ctx.fillText('AVWAP', this.xOf(i0) + 6, a.y - 8);
        break;
      }
      case 'ruler': if (b) {
        const p0 = d.pts[0], p1 = d.pts[1], dp = p1.p - p0.p, ticks = Math.round(dp / this.inst.tickSize), up = dp >= 0;
        const col = up ? T.up : T.down;
        ctx.fillStyle = rgba(col, 0.08); ctx.fillRect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
        ctx.strokeStyle = col; seg(a.x, a.y, b.x, b.y);
        const barsN = Math.round(this.idxOfT(p1.t) - this.idxOfT(p0.t)), ms = Math.abs(p1.t - p0.t);
        const dur = ms >= DAY ? `${(ms / DAY).toFixed(1)}d` : ms >= HOUR ? `${Math.floor(ms / HOUR)}h ${Math.round((ms % HOUR) / MIN)}m` : ms >= MIN ? `${Math.round(ms / MIN)}m` : `${Math.round(ms / 1000)}s`;
        const lines = [`${dp >= 0 ? '+' : ''}${nf2.format(dp)}  (${((dp / p0.p) * 100).toFixed(2)}%)`, `${ticks} ticks · $${nf0.format(Math.abs(ticks) * this.inst.tickValue)}/ct`, `${barsN} bars · ${dur}`];
        const bx = Math.min(this.plotW - 150, Math.max(4, b.x + 10)), by = Math.max(4, Math.min(this.mainH - 52, b.y - 24));
        ctx.fillStyle = 'rgba(16,18,22,0.94)'; ctx.fillRect(bx, by, 144, 48); ctx.strokeStyle = rgba(col, 0.6); ctx.strokeRect(bx + 0.5, by + 0.5, 144, 48);
        ctx.fillStyle = T.text; ctx.font = `10px ${T.mono}`; lines.forEach((l, i) => ctx.fillText(l, bx + 8, by + 11 + i * 14));
      } break;
    }
    ctx.lineWidth = 1;
    if (sel) for (const p of s) { ctx.fillStyle = T.bg; ctx.strokeStyle = T.text; ctx.beginPath(); ctx.rect(Math.round(p.x) - 3.5, Math.round(p.y) - 3.5, 7, 7); ctx.fill(); ctx.stroke(); }
  }

  private hit(d: Drawing, x: number, y: number): { part: 'pt'; i: number } | { part: 'body' } | null {
    const s = d.pts.map((p) => this.screen(p));
    for (let i = 0; i < s.length; i++) if (Math.abs(s[i].x - x) < 7 && Math.abs(s[i].y - y) < 7 && d.kind !== 'hline') return { part: 'pt', i };
    const near = (x0: number, y0: number, x1: number, y1: number) => {
      const dx = x1 - x0, dy = y1 - y0, l2 = dx * dx + dy * dy;
      const t = l2 ? Math.max(0, Math.min(1, ((x - x0) * dx + (y - y0) * dy) / l2)) : 0;
      return Math.hypot(x - (x0 + t * dx), y - (y0 + t * dy)) < 5;
    };
    const [a, b, c] = s;
    switch (d.kind) {
      case 'hline': return Math.abs(a.y - y) < 5 ? { part: 'body' } : null;
      case 'trend': return b && near(a.x, a.y, b.x, b.y) ? { part: 'body' } : null;
      case 'ray': return b && near(a.x, a.y, a.x + (b.x - a.x) * 50, a.y + (b.y - a.y) * 50) ? { part: 'body' } : null;
      case 'channel': {
        if (!b) return null;
        const dy = c ? c.y - (a.y + ((b.y - a.y) * (c.x - a.x)) / (b.x - a.x || 1)) : 0;
        return near(a.x, a.y, b.x, b.y) || near(a.x, a.y + dy, b.x, b.y + dy) ? { part: 'body' } : null;
      }
      case 'fib': case 'rect': case 'zone': case 'frvp': {
        if (!b) return null;
        const x0 = Math.min(a.x, b.x), x1 = d.kind === 'rect' || d.kind === 'frvp' ? Math.max(a.x, b.x) : this.plotW, y0 = Math.min(a.y, b.y), y1 = Math.max(a.y, b.y);
        if (d.kind === 'frvp') return x >= x0 && x <= x1 && (Math.abs(x - x0) < 5 || Math.abs(x - x1) < 5) ? { part: 'body' } : null;
        return x >= x0 - 4 && x <= x1 + 4 && y >= y0 - 4 && y <= y1 + 4 && (d.kind !== 'rect' || Math.abs(x - x0) < 5 || Math.abs(x - x1) < 5 || Math.abs(y - y0) < 5 || Math.abs(y - y1) < 5) ? { part: 'body' } : null;
      }
      case 'text': return x >= a.x - 4 && x <= a.x + (d.text?.length ?? 1) * 7 + 4 && Math.abs(y - a.y) < 9 ? { part: 'body' } : null;
      case 'avwap': return Math.hypot(this.xOf(Math.round(this.idxOfT(d.pts[0].t))) - x, a.y - y) < 9 ? { part: 'body' } : null;
    }
    return null;
  }

  // ── Orders / position / alerts ───────────────────────────────────────────
  private drawTrading() {
    const { ctx, theme: T, overlay: o } = this;
    this.orderHits = [];
    const tag = (y: number, text: string, color: string, solid: boolean) => {
      ctx.font = `600 10px ${T.mono}`; ctx.textAlign = 'left';
      const w = ctx.measureText(text).width + 14;
      ctx.fillStyle = solid ? color : 'rgba(14,16,19,0.95)'; ctx.fillRect(8, y - 9, w, 18);
      ctx.strokeStyle = color; ctx.strokeRect(8.5, y - 8.5, w, 17);
      ctx.fillStyle = solid ? '#0a0b0d' : color; ctx.fillText(text, 15, y + 0.5);
    };
    for (const a of o.alerts) {
      const y = Math.round(this.yOf(a.price)) + 0.5;
      ctx.strokeStyle = rgba(T.accent, 0.7); ctx.setLineDash([1, 4]); ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(this.plotW, y); ctx.stroke(); ctx.setLineDash([]);
      ctx.font = `600 9px ${T.font}`; ctx.textAlign = 'right'; ctx.fillStyle = T.accent; ctx.fillText(`ALERT ${nf2.format(a.price)}`, this.plotW - 70, y - 6);
    }
    const pos = o.position;
    if (pos && pos.qty !== 0) {
      const y = Math.round(this.yOf(pos.avg)) + 0.5, last = this.bars[this.bars.length - 1].c;
      const pl = (last - pos.avg) * pos.qty * this.inst.pointValue, c = pos.qty > 0 ? T.up : T.down;
      ctx.strokeStyle = rgba(c, 0.9); ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(this.plotW, y); ctx.stroke();
      tag(y, `${pos.qty > 0 ? 'LONG' : 'SHORT'} ${Math.abs(pos.qty)} @ ${nf2.format(pos.avg)}   ${pl >= 0 ? '+' : '−'}$${nf2.format(Math.abs(pl))}`, c, true);
    }
    for (const ord of o.orders) {
      const dragging = this.drag?.kind === 'order' && this.drag.id === ord.id;
      const price = dragging ? (this.drag as { price: number }).price : ord.type === 'limit' || (ord.type === 'stoplimit' && ord.triggered) ? ord.limit : ord.stop;
      if (price === undefined) continue;
      const y = Math.round(this.yOf(price)) + 0.5, c = ord.role === 'target' ? T.up : ord.role === 'stop' ? T.down : ord.side > 0 ? T.up : T.down;
      ctx.strokeStyle = rgba(c, 0.75); ctx.setLineDash([5, 3]); ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(this.plotW, y); ctx.stroke(); ctx.setLineDash([]);
      const kind = ord.role === 'target' ? 'TGT' : ord.role === 'stop' ? (ord.type === 'trail' ? 'TRAIL' : 'STP') : ord.type === 'limit' ? 'LMT' : ord.type === 'trail' ? 'TRAIL' : ord.type === 'stoplimit' ? 'STP LMT' : 'STP';
      tag(y, `${ord.side > 0 ? 'BUY' : 'SELL'} ${ord.qty - ord.filled} ${kind} ${nf2.format(price)}`, c, false);
      this.orderHits.push({ id: ord.id, y });
    }
  }

  // ── Crosshair + legend ───────────────────────────────────────────────────
  private hoverIdx(): number | null {
    const n = this.bars.length;
    if (this.mouse && this.mouse.x < this.plotW) return Math.max(0, Math.min(n - 1, Math.round(this.idxAt(this.mouse.x))));
    if (this.extT !== null) return Math.max(0, Math.min(n - 1, Math.round(this.idxOfT(this.extT))));
    return null;
  }
  private drawCrosshair(iLast: number) {
    const { ctx, theme: T } = this;
    const m = this.mouse;
    const idx = this.hoverIdx();
    if (idx === null || idx > iLast + PAD_BARS) return;
    const x = Math.round(this.xOf(m ? Math.round(this.idxAt(m.x)) : idx)) + 0.5;
    ctx.strokeStyle = rgba(T.text, 0.28); ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, this.H - TIME_H); ctx.stroke();
    if (m && m.x < this.plotW && m.y < this.H - TIME_H) { ctx.beginPath(); ctx.moveTo(0, Math.round(m.y) + 0.5); ctx.lineTo(this.plotW, Math.round(m.y) + 0.5); ctx.stroke(); }
    ctx.setLineDash([]);
    // Time label
    const t = this.tOfIdx(m ? Math.round(this.idxAt(m.x)) : idx);
    const d = new Date(t + tzOffset(t, this.overlay.tz));
    const tfm = this.tfMs();
    const label = `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}` + (tfm < DAY ? `  ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}${tfm < MIN ? ':' + pad2(d.getUTCSeconds()) : ''}` : '');
    ctx.font = `11px ${T.mono}`; ctx.textAlign = 'center';
    const tw = ctx.measureText(label).width + 14;
    const tx = Math.max(tw / 2, Math.min(this.plotW - tw / 2, x));
    ctx.fillStyle = '#23272e'; ctx.fillRect(tx - tw / 2, this.H - TIME_H + 1, tw, TIME_H - 1);
    ctx.fillStyle = T.text; ctx.fillText(label, tx, this.H - TIME_H / 2);
    if (m && m.x < this.plotW) {
      if (m.y < this.mainH) this.axisTag(m.y, nf2.format(this.snap(this.pAt(m.y))), '#23272e', T.text);
      else for (const p of this.panes) if (m.y >= p.top && m.y < p.top + p.h) this.axisTag(m.y, fmtAny(p.hi - ((m.y - p.top) / p.h) * (p.hi - p.lo)), '#23272e', T.text);
    }
  }

  private drawLegend() {
    const { ctx, theme: T } = this;
    const n = this.bars.length;
    const i = this.hoverIdx() ?? n - 1;
    const b = this.disp[i], raw = this.bars[i];
    if (!b) return;
    const y0 = this.cfg.sessions && this.tfMs() <= HOUR ? 26 : 14;
    ctx.textAlign = 'left'; ctx.font = `11px ${T.mono}`;
    let x = 10;
    const put = (label: string, val: string, color: string, y: number) => {
      if (label) { ctx.fillStyle = T.faint; ctx.fillText(label, x, y); x += ctx.measureText(label).width + 4; }
      ctx.fillStyle = color; ctx.fillText(val, x, y); x += ctx.measureText(val).width + 10;
    };
    const c = b.c >= b.o ? T.up : T.down;
    put('O', nf2.format(b.o), c, y0); put('H', nf2.format(b.h), c, y0); put('L', nf2.format(b.l), c, y0); put('C', nf2.format(b.c), c, y0);
    const prev = this.bars[i - 1];
    if (prev) { const ch = raw.c - prev.c; put('', `${ch >= 0 ? '+' : ''}${nf2.format(ch)} (${((ch / prev.c) * 100).toFixed(2)}%)`, ch >= 0 ? T.up : T.down, y0); }
    put('V', fmtVol(raw.v), T.text, y0);
    const delta = raw.av - raw.bv;
    if (this.overlay.caps.orderFlow) put('Δ', `${delta >= 0 ? '+' : ''}${fmtVol(delta)}`, delta >= 0 ? T.up : T.down, y0);
    x = 10;
    for (const inst of this.cfg.indicators) {
      const out = this.ind.get(inst.id);
      if (!out || IND_BY_KIND[inst.kind].pane) continue;
      const v = out.lines[0]?.v[i];
      put(indLabel(inst), v === undefined || Number.isNaN(v) ? '—' : nf2.format(v), inst.color, y0 + 16);
    }
    for (const p of this.panes) {
      x = 10;
      if (p.out.na) continue;
      const vals = [...(p.out.hist ? [p.out.hist.v[i]] : []), ...p.out.lines.map((l) => l.v[i])];
      ctx.fillStyle = T.muted; ctx.fillText(p.label, x, p.top + 12); x += ctx.measureText(p.label).width + 8;
      vals.forEach((v, k) => put('', v === undefined || Number.isNaN(v) ? '—' : fmtAny(v), k === 0 && p.out.hist ? (v >= 0 ? T.up : T.down) : p.out.lines[p.out.hist ? k - 1 : k]?.color ?? T.text, p.top + 12));
    }
  }

  // ── Interaction ──────────────────────────────────────────────────────────
  private pos(e: MouseEvent) { const r = this.canvas.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; }

  private onDown = (e: PointerEvent) => {
    if (e.button !== 0 || !this.bars.length) return;
    this.canvas.focus({ preventScroll: true });
    const { x, y } = this.pos(e);
    this.canvas.setPointerCapture(e.pointerId);
    if (x >= this.plotW) { if (y < this.mainH) { this.drag = { kind: 'axis', y, lo: this.lo, hi: this.hi }; this.auto = false; } return; }
    if (this.tool !== 'cursor' && y < this.mainH) return this.toolClick(x, y);
    if (y < this.mainH) {
      for (const h of this.orderHits) if (Math.abs(h.y - y) < 7) { this.drag = { kind: 'order', id: h.id, price: this.snap(this.pAt(h.y)) }; return; }
      for (let i = this.drawings.length - 1; i >= 0; i--) {
        const d = this.drawings[i], h = this.hit(d, x, y);
        if (!h) continue;
        this.select(d.id);
        this.drag = h.part === 'pt' ? { kind: 'pt', id: d.id, i: h.i } : { kind: 'move', id: d.id, start: this.ptAt(x, y), orig: d.pts.map((p) => ({ ...p })) };
        return;
      }
    }
    this.select(null);
    this.ruler = null;
    this.drag = { kind: 'pan', x, y, offset: this.offset, lo: this.lo, hi: this.hi };
  };

  private toolClick(x: number, y: number) {
    const pt = this.ptAt(x, y);
    const kind = this.tool;
    if (kind === 'alert') { this.hooks.onAlertAt(pt.p); this.hooks.onToolDone(); return; }
    if (kind === 'text') {
      this.hooks.onText(x, y, (text) => { if (text.trim()) this.commit([...this.drawings, { id: uid('d'), kind: 'text', pts: [pt], text: text.trim().slice(0, 120) }]); });
      this.hooks.onToolDone();
      return;
    }
    if (kind === 'ruler' && this.ruler && !this.draft) this.ruler = null;
    const draft = this.draft ?? { kind, pts: [] };
    draft.pts.push(pt);
    if (draft.pts.length >= POINTS[kind]) {
      this.draft = null;
      if (kind === 'ruler') this.ruler = { a: draft.pts[0], b: draft.pts[1] };
      else { const d: Drawing = { id: uid('d'), kind: kind as Drawing['kind'], pts: draft.pts }; this.commit([...this.drawings, d]); this.select(d.id); this.hooks.onToolDone(); }
    } else this.draft = draft;
    this.dirty = true;
  }

  private onMove = (e: PointerEvent) => {
    const { x, y } = this.pos(e);
    this.mouse = { x, y }; this.extT = null; this.dirty = true;
    if (x < this.plotW && this.bars.length) this.hooks.onCrosshair(this.tOfIdx(Math.round(this.idxAt(x))));
    const d = this.drag;
    if (!d) {
      if (this.tool === 'cursor') this.canvas.style.cursor = x >= this.plotW ? 'ns-resize' : this.orderHits.some((h) => Math.abs(h.y - y) < 7) ? 'grab' : 'crosshair';
      return;
    }
    if (d.kind === 'pan') {
      this.offset = d.offset - (x - d.x) / this.spacing;
      const n = this.bars.length;
      this.offset = Math.max(Math.min(8, n - 1), Math.min(n - 1 + (this.plotW / this.spacing) * 0.8, this.offset));
      this.follow = this.offset >= n - 1 + PAD_BARS - 0.5 && this.offset <= n - 1 + PAD_BARS + 0.5;
      if (!this.auto) { const dp = ((y - d.y) / this.mainH) * (d.hi - d.lo); this.lo = d.lo + dp; this.hi = d.hi + dp; }
    } else if (d.kind === 'axis') {
      const k = Math.exp((y - d.y) * 0.006), mid = (d.hi + d.lo) / 2, half = ((d.hi - d.lo) / 2) * k;
      this.lo = mid - half; this.hi = mid + half;
    } else if (d.kind === 'order') {
      d.price = this.snap(this.pAt(y));
    } else {
      const pt = this.ptAt(x, y);
      this.drawings = this.drawings.map((dr) => {
        if (dr.id !== d.id) return dr;
        if (d.kind === 'pt') return { ...dr, pts: dr.pts.map((p, i) => (i === d.i ? pt : p)) };
        const dt = this.idxOfT(pt.t) - this.idxOfT(d.start.t), dp = pt.p - d.start.p;
        return { ...dr, pts: d.orig.map((p) => ({ t: this.tOfIdx(Math.round(this.idxOfT(p.t) + dt)), p: this.snap(p.p + dp) })) };
      });
    }
  };

  private onUp = (e: PointerEvent) => {
    const d = this.drag;
    this.drag = null;
    if (this.canvas.hasPointerCapture(e.pointerId)) this.canvas.releasePointerCapture(e.pointerId);
    if (!d) return;
    if (d.kind === 'order') this.hooks.onOrderMove(d.id, d.price);
    if (d.kind === 'pt' || d.kind === 'move') this.hooks.onDrawings(this.drawings);
    this.dirty = true;
  };
  private onLeave = () => { if (this.drag) return; this.mouse = null; this.hooks.onCrosshair(null); this.dirty = true; };

  private onWheel = (e: WheelEvent) => {
    e.preventDefault();
    const { x } = this.pos(e);
    if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
      this.offset += ((e.deltaX || e.deltaY) / this.spacing) * 0.6; this.follow = false;
    } else {
      const anchor = this.idxAt(Math.min(x, this.plotW));
      const next = Math.max(1.5, Math.min(180, this.spacing * Math.exp(-e.deltaY * 0.0014)));
      // keep the bar under the cursor fixed
      this.offset = anchor + ((this.plotW - Math.min(x, this.plotW) - next / 2) / next);
      this.spacing = next;
      const n = this.bars.length;
      if (this.follow) this.offset = n - 1 + PAD_BARS; else this.follow = Math.abs(this.offset - (n - 1 + PAD_BARS)) < 0.5;
    }
    this.dirty = true;
  };
  private onDbl = (e: MouseEvent) => {
    const { x } = this.pos(e);
    if (x >= this.plotW) this.auto = true; else { this.follow = true; this.auto = true; this.offset = this.bars.length - 1 + PAD_BARS; }
    this.dirty = true;
  };
  private onContext = (e: MouseEvent) => { e.preventDefault(); if (this.draft || this.tool !== 'cursor') { this.draft = null; this.hooks.onToolDone(); } this.ruler = null; this.dirty = true; };
  private onKey = (e: KeyboardEvent) => {
    if ((e.key === 'Delete' || e.key === 'Backspace') && this.selected) { e.preventDefault(); this.deleteSelected(); }
    if (e.key === 'Escape') { this.draft = null; this.ruler = null; this.select(null); this.hooks.onToolDone(); }
  };
}
