/** Core domain types shared by server and client. */

export type Sym = 'NQ' | 'ES' | 'MNQ' | 'MES';
export type Side = 1 | -1;

export interface Instrument {
  symbol: Sym; name: string; root: 'NQ' | 'ES'; micro: boolean; exchange: 'CME';
  tickSize: number; tickValue: number; pointValue: number; decimals: number;
}
export const INSTRUMENTS: Record<Sym, Instrument> = {
  NQ: { symbol: 'NQ', name: 'E-mini Nasdaq-100', root: 'NQ', micro: false, exchange: 'CME', tickSize: 0.25, tickValue: 5, pointValue: 20, decimals: 2 },
  ES: { symbol: 'ES', name: 'E-mini S&P 500', root: 'ES', micro: false, exchange: 'CME', tickSize: 0.25, tickValue: 12.5, pointValue: 50, decimals: 2 },
  MNQ: { symbol: 'MNQ', name: 'Micro E-mini Nasdaq-100', root: 'NQ', micro: true, exchange: 'CME', tickSize: 0.25, tickValue: 0.5, pointValue: 2, decimals: 2 },
  MES: { symbol: 'MES', name: 'Micro E-mini S&P 500', root: 'ES', micro: true, exchange: 'CME', tickSize: 0.25, tickValue: 1.25, pointValue: 5, decimals: 2 },
};
export const SYMBOLS: Sym[] = ['NQ', 'ES', 'MNQ', 'MES'];
export const isSym = (s: unknown): s is Sym => typeof s === 'string' && s in INSTRUMENTS;
export const onGrid = (p: number, tick = 0.25) => p > 0 && Math.abs(p / tick - Math.round(p / tick)) < 1e-6;
export const round2 = (x: number) => Math.round((x + Number.EPSILON) * 100) / 100;

/** One-minute bar. t = start of the minute, UTC ms. */
export interface Bar { t: number; o: number; h: number; l: number; c: number; v: number }

/** Schema 1 trade record (one per round trip, no fills). Only read by the migration. */
export interface JournalTrade {
  id: string; account: string; symbol: Sym; side: Side; qty: number;
  entry: number; exit: number; entryTime: number; exitTime: number;
  stop: number | null; target: number | null; pnl: number; commission: number;
  strategy: string; setup: string; notes: string; tags: string[]; screenshots: string[];
  source: 'auto' | 'manual'; simulated: boolean;
}
