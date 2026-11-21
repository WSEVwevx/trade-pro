/** Formatting for statistics: values always travel with n and their 95% interval. */
import type { Interval } from '../../../shared/journal/metrics';
import { EARLY_SIGNAL_N } from '../../../shared/journal/metrics';
import { money } from '../../ui/bits';

export const pctf = (x: number | null | undefined, d = 0) => (x == null ? '—' : `${(x * 100).toFixed(d)}%`);
export const rf = (x: number | null | undefined, d = 2) => (x == null || !Number.isFinite(x) ? '—' : `${x > 0 ? '+' : x < 0 ? '−' : ''}${Math.abs(x).toFixed(d)}R`);

/** "+$42 (−$10…+$95)" style text for an interval. */
export function ci(iv: Interval | null, kind: 'pct' | 'money' | 'r'): { v: string; range: string } {
  if (!iv) return { v: '—', range: '' };
  const f = kind === 'pct' ? (x: number) => pctf(x) : kind === 'money' ? (x: number) => money(x, true) : (x: number) => rf(x);
  return { v: f(iv.value), range: iv.lo == null || iv.hi == null ? '' : `${f(iv.lo)} … ${f(iv.hi)}` };
}

/** Compact KPI with a 95% interval line and an early-signal state. */
export function Stat({ k, iv, kind, tone, hint, value, sub }: { k: string; iv?: Interval | null; kind?: 'pct' | 'money' | 'r'; tone?: string; hint?: string; value?: string; sub?: string }) {
  const isIv = iv !== undefined && !!kind;
  const c = isIv ? ci(iv, kind) : { v: value ?? '—', range: '' };
  const early = iv != null && iv.n < EARLY_SIGNAL_N;
  return (
    <div className={`kpi${early ? ' early' : ''}`} title={hint}>
      <span className="label">{k}</span>
      <b className={tone}>{c.v}</b>
      <span className="kpi-sub">{isIv ? <>{c.range ? <>95%: {c.range} · </> : null}n={iv?.n ?? 0}{early ? ' · early signal' : ''}</> : sub || ' '}</span>
    </div>
  );
}
