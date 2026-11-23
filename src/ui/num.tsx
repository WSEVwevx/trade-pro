/** Numbers: tabular, true minus signs, sign always written, colour only with the sign, money hidden in privacy mode. */
import { useApp } from '../state';

export const MINUS = '−';
export const signed = (x: number, digits = 2) => `${x < 0 ? MINUS : x > 0 ? '+' : ''}${Math.abs(x).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
export const plain = (x: number, digits = 0) => `${x < 0 ? MINUS : ''}${Math.abs(x).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
export const money = (x: number, digits = 0) => `${x < 0 ? MINUS : x > 0 ? '+' : ''}$${Math.abs(x).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
export const rText = (x: number | null, digits = 2) => (x === null ? 'no R' : `${signed(x, digits)} R`);
export const price = (x: number) => x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const signClass = (x: number | null) => (x === null || Math.abs(x) < 1e-9 ? 'flat' : x > 0 ? 'pos' : 'neg');
export const pct = (x: number) => `${Math.round(x * 100)}%`;

const HIDDEN = '•••';
/** Money. In privacy mode every dollar figure becomes dots; R and counts stay. */
export function Money({ v, digits = 0, tone = true }: { v: number; digits?: number; tone?: boolean }) {
  const hide = useApp((s) => s.privacy);
  if (hide) return <span className="num money hidden" aria-label="hidden amount">{HIDDEN}</span>;
  return <span className={`num money ${tone ? signClass(v) : ''}`}>{money(v, digits)}</span>;
}
export function R({ v, digits = 2, tone = true }: { v: number | null; digits?: number; tone?: boolean }) {
  if (v === null) return <span className="num none" title="No known stop, so no R">—</span>;
  return <span className={`num ${tone ? signClass(v) : ''}`}>{signed(v, digits)}<span className="unit">R</span></span>;
}
export const N = ({ v, digits = 0 }: { v: number; digits?: number }) => <span className="num">{plain(v, digits)}</span>;
export const Price = ({ v }: { v: number }) => <span className="num">{price(v)}</span>;

export const time = (t: number) => new Date(t).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false });
/** Calendar date in New York for an instant. */
export const etDay = (t: number) => new Date(t).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
export const dateLong = (d: string) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
export const dateShort = (d: string) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
export const dur = (ms: number) => { const m = Math.round(ms / 60_000); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
