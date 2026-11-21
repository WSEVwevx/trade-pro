/** Persisted workstation state: layout, charts, drawings, alerts, preferences. */
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { Sym, TfId } from '../../shared/types';
import { makeIndicator, uid, type IndicatorInst } from '../chart/registry';

export type ChartType = 'candles' | 'hollow' | 'ha' | 'bars' | 'line' | 'area' | 'footprint';
export type VpMode = 'off' | 'visible' | 'session' | 'daily' | 'weekly' | 'monthly';
export type Tool = 'cursor' | 'hline' | 'trend' | 'ray' | 'fib' | 'rect' | 'zone' | 'channel' | 'text' | 'ruler' | 'frvp' | 'avwap' | 'alert';
export interface Pt { t: number; p: number }
export interface Drawing { id: string; kind: Exclude<Tool, 'cursor' | 'ruler' | 'alert'>; pts: Pt[]; text?: string; color?: string }
export type LevelKey = 'pd' | 'pw' | 'on' | 'pm' | 'or' | 'ib' | 'rth' | 'settle' | 'open';
export interface ChartCfg {
  id: string; symbol: Sym; tf: TfId; type: ChartType; indicators: IndicatorInst[];
  vp: { mode: VpMode; rowPx: number; vaPct: number; opacity: number; dev: boolean; nodes: boolean; split: boolean };
  sessions: boolean; levels: Record<LevelKey, boolean>;
  fp: { ratio: number; minVol: number };
}
export interface ChartTemplate { type: ChartType; indicators: IndicatorInst[]; vp: ChartCfg['vp']; sessions: boolean; levels: ChartCfg['levels']; fp: ChartCfg['fp'] }

export type AlertKind = 'price' | 'vwap' | 'sessionHL' | 'pdHL' | 'volSpike' | 'divergence' | 'bookImb' | 'poc' | 'va' | 'volExp';
export interface AlertRule { id: string; symbol: Sym; kind: AlertKind; value: number; once: boolean; on: boolean; note: string; lastFired: number }
export interface CalEvent { id: string; t: number; title: string; impact: 'high' | 'medium' | 'low' }

export type View = 'trade' | 'tv' | 'journal' | 'intel' | 'alerts' | 'settings';
export interface Rect { x: number; y: number; w: number; h: number }
export type Layout = '1' | '2h' | '2v' | '4';
export type HotkeyAction = 'buyMarket' | 'sellMarket' | 'flatten' | 'cancelAll' | 'qtyUp' | 'qtyDown' | 'toolCursor' | 'toolHline' | 'toolTrend' | 'toolFib' | 'toolRect' | 'toolRuler';
export interface Prefs {
  accent: string; up: string; down: string; gridAlpha: number; scale: number; tz: 'exchange' | 'local' | 'utc';
  confirmOrders: boolean; sound: boolean; desktop: boolean;
  defaultSymbol: Sym; defaultTf: TfId; defaultQty: number;
  hotkeys: Record<HotkeyAction, string>;
}
export interface Workspace { layout: Layout; charts: ChartCfg[]; rightW: number; bottomH: number; rightSide: 'left' | 'right'; showRight: boolean; showBottom: boolean; modules: string[]; floating: Record<string, Rect> }

export const DEFAULT_HOTKEYS: Record<HotkeyAction, string> = {
  buyMarket: 'Shift+B', sellMarket: 'Shift+S', flatten: 'Shift+F', cancelAll: 'Shift+C', qtyUp: 'Shift+ArrowUp', qtyDown: 'Shift+ArrowDown',
  toolCursor: 'Escape', toolHline: 'Alt+H', toolTrend: 'Alt+T', toolFib: 'Alt+F', toolRect: 'Alt+R', toolRuler: 'Alt+M',
};
export const DEFAULT_PREFS: Prefs = {
  accent: '#d9a15b', up: '#3fb68b', down: '#e2596b', gridAlpha: 0.5, scale: 1, tz: 'exchange',
  confirmOrders: true, sound: true, desktop: false, defaultSymbol: 'NQ', defaultTf: '1m', defaultQty: 1, hotkeys: DEFAULT_HOTKEYS,
};
const LEVELS_DEFAULT: Record<LevelKey, boolean> = { pd: true, pw: false, on: true, pm: false, or: true, ib: false, rth: false, settle: false, open: false };
export const newChart = (symbol: Sym, tf: TfId): ChartCfg => ({
  id: uid('c'), symbol, tf, type: 'candles',
  indicators: [makeIndicator('vwap'), makeIndicator('ema'), makeIndicator('volume'), makeIndicator('cvd')],
  vp: { mode: 'session', rowPx: 3, vaPct: 0.7, opacity: 0.5, dev: false, nodes: true, split: true },
  sessions: true, levels: { ...LEVELS_DEFAULT }, fp: { ratio: 3, minVol: 10 },
});

interface State extends Workspace {
  view: View; symbol: Sym; account: string; active: number; bottomTab: string;
  tool: Tool; armed: boolean; qty: number;
  drawings: Partial<Record<Sym, Drawing[]>>;
  alerts: AlertRule[]; alertLog: { t: number; text: string }[];
  templates: Record<string, ChartTemplate>; workspaces: Record<string, Workspace>;
  calendar: CalEvent[]; prefs: Prefs;
  set: (p: Partial<State>) => void;
  setPrefs: (p: Partial<Prefs>) => void;
  setChart: (i: number, p: Partial<ChartCfg>) => void;
  setLayout: (l: Layout) => void;
  setDrawings: (s: Sym, d: Drawing[]) => void;
  saveWorkspace: (name: string) => void; loadWorkspace: (name: string) => void; deleteWorkspace: (name: string) => void;
  addAlert: (a: Omit<AlertRule, 'id' | 'lastFired'>) => void;
  patchAlert: (id: string, p: Partial<AlertRule>) => void;
  logAlert: (text: string) => void;
  reset: () => void;
}
const COUNT: Record<Layout, number> = { '1': 1, '2h': 2, '2v': 2, '4': 4 };
const baseWorkspace = (): Workspace => ({ layout: '1', charts: [newChart('NQ', '1m')], rightW: 332, bottomH: 232, rightSide: 'right', showRight: true, showBottom: true, modules: ['dom', 'tape', 'entry'], floating: {} });

export const useStore = create<State>()(
  persist(
    (set, get) => ({
      ...baseWorkspace(),
      view: 'trade', symbol: 'NQ', account: 'PAPER-001', active: 0, bottomTab: 'positions', tool: 'cursor', armed: false, qty: 1,
      drawings: {}, alerts: [], alertLog: [], templates: {}, workspaces: {}, calendar: [], prefs: DEFAULT_PREFS,
      set: (p) => set(p),
      setPrefs: (p) => set({ prefs: { ...get().prefs, ...p } }),
      setChart: (i, p) => set({ charts: get().charts.map((c, k) => (k === i ? { ...c, ...p } : c)), ...(p.symbol && i === get().active ? { symbol: p.symbol } : {}) }),
      setLayout: (layout) => {
        const charts = get().charts.slice(0, COUNT[layout]);
        const alt: Sym[] = ['NQ', 'ES', 'MNQ', 'MES'];
        while (charts.length < COUNT[layout]) charts.push(newChart(alt.find((s) => !charts.some((c) => c.symbol === s)) ?? 'ES', charts[0]?.tf ?? '1m'));
        set({ layout, charts, active: Math.min(get().active, charts.length - 1) });
      },
      setDrawings: (s, d) => set({ drawings: { ...get().drawings, [s]: d } }),
      saveWorkspace: (name) => { const { layout, charts, rightW, bottomH, rightSide, showRight, showBottom, modules, floating } = get(); set({ workspaces: { ...get().workspaces, [name]: structuredClone({ layout, charts, rightW, bottomH, rightSide, showRight, showBottom, modules, floating }) } }); },
      loadWorkspace: (name) => { const w = get().workspaces[name]; if (w) set({ ...structuredClone(w), active: 0, symbol: w.charts[0].symbol }); },
      deleteWorkspace: (name) => { const w = { ...get().workspaces }; delete w[name]; set({ workspaces: w }); },
      addAlert: (a) => set({ alerts: [...get().alerts, { ...a, id: uid('a'), lastFired: 0 }] }),
      patchAlert: (id, p) => set({ alerts: get().alerts.map((a) => (a.id === id ? { ...a, ...p } : a)) }),
      logAlert: (text) => set({ alertLog: [{ t: Date.now(), text }, ...get().alertLog].slice(0, 200) }),
      reset: () => set({ ...baseWorkspace(), prefs: DEFAULT_PREFS, active: 0, symbol: 'NQ', tool: 'cursor' }),
    }),
    {
      name: 'kestrel.v1', // storage key kept from the app's former name so saved layouts and settings survive the rename
      version: 1,
      // Safety: order-arming and the active tool never survive a reload.
      partialize: (s) => { const { armed: _a, tool: _t, set: _s, ...rest } = s; return rest as unknown as State; },
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<State>;
        return { ...current, ...p, bottomTab: p.bottomTab === 'journal' || p.bottomTab === 'stats' ? 'today' : p.bottomTab ?? current.bottomTab, floating: p.floating ?? {}, prefs: { ...DEFAULT_PREFS, ...p.prefs, hotkeys: { ...DEFAULT_HOTKEYS, ...p.prefs?.hotkeys } }, armed: false, tool: 'cursor' };
      },
    },
  ),
);
