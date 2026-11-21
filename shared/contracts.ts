/** CME equity-index contract months: front-month resolution and broker symbol parsing. */
import type { Sym } from './types';
import { HOUR, tzOffset } from './sessions';

const CODES = ['H', 'M', 'U', 'Z'] as const; // Mar, Jun, Sep, Dec
const MONTHS = [2, 5, 8, 11];

/** Third Friday of a month, at 09:30 New York (final settlement for quarterly equity-index futures). */
export function quarterlyExpiry(year: number, month: number): number {
  const firstDow = new Date(Date.UTC(year, month, 1)).getUTCDay();
  const day = 1 + ((5 - firstDow + 7) % 7) + 14;
  const noon = Date.UTC(year, month, day, 17);
  return Date.UTC(year, month, day, 9, 30) - tzOffset(noon);
}

/**
 * Front-month contract in the broker's short form (e.g. NQZ6). Volume conventionally rolls to the next
 * quarter eight days before expiry (the Thursday of the week before), so that is when this switches.
 */
export function frontMonth(root: Sym, now: number): { name: string; expiry: number; month: number; year: number } {
  const y0 = new Date(now).getUTCFullYear();
  for (let k = 0; k < 12; k++) {
    const year = y0 + Math.floor(k / 4), q = k % 4;
    const expiry = quarterlyExpiry(year, MONTHS[q]);
    if (now < expiry - 8 * 24 * HOUR) return { name: `${root}${CODES[q]}${year % 10}`, expiry, month: MONTHS[q], year };
  }
  throw new Error('unreachable');
}

/** Map a broker contract name (NQZ6, MNQZ26, ESH7 …) to a Trade Pro instrument, or null for anything else. */
export function symFromContract(name: string): Sym | null {
  const m = /^(MNQ|MES|NQ|ES)[FGHJKMNQUVXZ]\d{1,2}$/.exec(name.trim().toUpperCase());
  return m ? (m[1] as Sym) : null;
}
