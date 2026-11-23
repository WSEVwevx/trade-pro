/**
 * Scheduled US releases, used only as context (their times are published in advance, so they are never hindsight).
 * Sources, read 22 November 2026: federalreserve.gov/monetarypolicy/fomccalendars.htm; bls.gov archive indexes for CPI
 * and the Employment Situation (dates from the archive file names) and bls.gov/schedule/2026/home.htm. Dates outside
 * the covered years are unknown, not "no news". The October 2025 CPI and jobs reports were not published.
 */
import { etTime } from './spec';

const FOMC = '2024-01-31 2024-03-20 2024-05-01 2024-06-12 2024-07-31 2024-09-18 2024-11-07 2024-12-18 2025-01-29 2025-03-19 2025-05-07 2025-06-18 2025-07-30 2025-09-17 2025-10-29 2025-12-10 2026-01-28 2026-03-18 2026-04-29 2026-06-17 2026-07-29 2026-09-16 2026-10-28 2026-12-09';
const CPI = '2024-02-13 2024-03-12 2024-04-10 2024-05-15 2024-06-12 2024-07-11 2024-08-14 2024-09-11 2024-10-10 2024-11-13 2024-12-11 2025-01-15 2025-02-12 2025-03-12 2025-04-10 2025-05-13 2025-06-11 2025-07-15 2025-08-12 2025-09-11 2025-10-24 2025-12-18 2026-01-13 2026-02-13 2026-03-11 2026-04-10 2026-05-12 2026-06-10 2026-07-14 2026-08-12 2026-09-11 2026-10-14 2026-11-10 2026-12-10 2027-01-13';
const NFP = '2024-02-02 2024-03-08 2024-04-05 2024-05-03 2024-06-07 2024-07-05 2024-08-02 2024-09-06 2024-10-04 2024-11-01 2024-12-06 2025-01-10 2025-02-07 2025-03-07 2025-04-04 2025-05-02 2025-06-06 2025-07-03 2025-08-01 2025-09-05 2025-11-20 2025-12-16 2026-01-09 2026-02-11 2026-03-06 2026-04-03 2026-05-08 2026-06-05 2026-07-02 2026-08-07 2026-09-04 2026-10-02 2026-11-06 2026-12-04 2027-01-08';

export interface NewsEvent { t: number; title: 'FOMC' | 'CPI' | 'NFP'; date: string; impact: 'high' }
/** Dates the table covers. Outside it, news context is unknown. */
export const NEWS_FROM = '2024-02-01', NEWS_TO = '2026-12-31';

const make = (list: string, title: NewsEvent['title'], min: number): NewsEvent[] =>
  list.split(' ').map((date) => { const [y, m, d] = date.split('-').map(Number); return { t: etTime(y, m - 1, d, min), title, date, impact: 'high' as const }; });
/** CPI and jobs at 08:30 ET, the FOMC statement at 14:00 ET. */
export const EVENTS: NewsEvent[] = [...make(CPI, 'CPI', 510), ...make(NFP, 'NFP', 510), ...make(FOMC, 'FOMC', 840)].sort((a, b) => a.t - b.t);
export const eventsOn = (date: string): NewsEvent[] => EVENTS.filter((e) => e.date === date);
export const newsKnown = (date: string) => date >= NEWS_FROM && date <= NEWS_TO;
