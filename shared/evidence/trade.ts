/** The minimal trade the statistics work on. Real journal trades and synthetic ones are mapped to it. */
import type { Sym } from '../types';

export interface MTrade {
  id: string;
  account: string; sym: Sym; date: string;
  entry: number; exit: number;
  qty: number;
  net: number;
  /** Result in units of planned risk. Null when no stop is known. */
  r: number | null;
  /** Planned risk in dollars, when known. */
  risk: number | null;
  setup: string;
  /** Result the planned stop/target bracket would have given, in R (COUNTERFACTUAL), when bars cover it. */
  heldR: number | null;
}
/** A day total from a broker statement, for reconciliation. */
export interface DayStatement { date: string; net: number; contracts: number }
export interface MInput { trades: MTrade[]; statements: DayStatement[] }
