/**
 * Macro context from official public sources. Each item keeps its source and fetch time;
 * a failed source is reported as an error and simply left empty — nothing is estimated.
 *  - U.S. Treasury: daily par yield curve (published once per business day).
 *  - Federal Reserve Board: press-release RSS and the FOMC meeting calendar.
 * BLS (CPI / PPI / NFP dates) refuses automated access, so those are not fetched.
 */
import type { Macro } from '../shared/types';
import { HOUR, tzOffset } from '../shared/sessions';

const UA = { 'User-Agent': 'Mozilla/5.0', Accept: '*/*' };
const get = async (url: string) => {
  const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
};
const TENORS: [string, string][] = [['BC_3MONTH', '3M'], ['BC_1YEAR', '1Y'], ['BC_2YEAR', '2Y'], ['BC_5YEAR', '5Y'], ['BC_10YEAR', '10Y'], ['BC_30YEAR', '30Y']];
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

async function yields(year: number): Promise<Macro['yields']> {
  let xml = await get(`https://home.treasury.gov/resource-center/data-chart-center/interest-rates/pages/xml?data=daily_treasury_yield_curve&field_tdr_date_value=${year}`);
  let entries = xml.split('<entry>').slice(1);
  if (entries.length < 2) { // early January: fall back to the prior year's file for the comparison row
    xml = await get(`https://home.treasury.gov/resource-center/data-chart-center/interest-rates/pages/xml?data=daily_treasury_yield_curve&field_tdr_date_value=${year - 1}`);
    entries = xml.split('<entry>').slice(1).concat(entries);
  }
  if (!entries.length) return null;
  const row = (e: string) => Object.fromEntries(TENORS.map(([tag]) => [tag, Number(new RegExp(`<d:${tag}[^>]*>([^<]+)<`).exec(e)?.[1])]));
  const last = entries[entries.length - 1], cur = row(last), prev = entries.length > 1 ? row(entries[entries.length - 2]) : null;
  const date = /<d:NEW_DATE[^>]*>(\d{4}-\d{2}-\d{2})/.exec(last)?.[1] ?? '';
  return {
    date, source: 'U.S. Department of the Treasury — daily par yield curve',
    points: TENORS.filter(([tag]) => Number.isFinite(cur[tag])).map(([tag, tenor]) => ({ tenor, value: cur[tag], change: prev && Number.isFinite(prev[tag]) ? Math.round((cur[tag] - prev[tag]) * 100) / 100 : null })),
  };
}

async function fedNews(): Promise<Macro['news']> {
  const xml = await get('https://www.federalreserve.gov/feeds/press_all.xml');
  const text = (s: string, tag: string) => (new RegExp(`<${tag}>\\s*(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?\\s*</${tag}>`).exec(s)?.[1] ?? '').trim();
  return xml.split('<item>').slice(1, 13).map((it) => ({ title: text(it, 'title'), link: text(it, 'link'), t: Date.parse(text(it, 'pubDate')) || 0, source: 'Federal Reserve Board' }))
    .filter((n) => n.title && /^https:\/\/www\.federalreserve\.gov\//.test(n.link));
}

/** FOMC meetings: the statement is released at 14:00 ET on the final day of each meeting. */
async function fomc(now: number): Promise<Macro['events']> {
  const html = await get('https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm');
  const out: Macro['events'] = [];
  for (const block of html.split(/(?=>\s*20\d{2} FOMC Meetings)/)) {
    const year = Number(/(20\d{2}) FOMC Meetings/.exec(block)?.[1]);
    if (!year) continue;
    const re = /fomc-meeting__month[^>]*>\s*<strong>([^<]+)<\/strong>[\s\S]*?fomc-meeting__date[^>]*>([^<]+)</g;
    for (let m = re.exec(block); m; m = re.exec(block)) {
      if (/notation|unscheduled|cancel/i.test(m[2])) continue;
      const month = MONTHS.indexOf(m[1].split('/').pop()!.trim().toLowerCase());
      const day = Number(/(\d{1,2})\*?\s*$/.exec(m[2].trim())?.[1]);
      if (month < 0 || !day) continue;
      const noonUtc = Date.UTC(year, month, day, 17);
      const t = Date.UTC(year, month, day, 14) - tzOffset(noonUtc); // 14:00 New York
      if (t > now - 36 * HOUR) out.push({ t, title: `FOMC rate decision${m[2].includes('*') ? ' + projections' : ''}`, source: 'Federal Reserve Board — FOMC calendar', impact: 'high' });
    }
  }
  return out.sort((a, b) => a.t - b.t).slice(0, 10);
}

export async function fetchMacro(): Promise<Macro> {
  const now = Date.now();
  const m: Macro = { fetchedAt: now, yields: null, news: [], events: [], errors: [] };
  const run = async <T>(name: string, f: () => Promise<T>, set: (v: T) => void) => { try { set(await f()); } catch (e) { m.errors.push(`${name}: ${(e as Error).message}`); } };
  await Promise.all([
    run('Treasury yields', () => yields(new Date(now).getUTCFullYear()), (v) => { m.yields = v; }),
    run('Fed press releases', fedNews, (v) => { m.news = v; }),
    run('FOMC calendar', () => fomc(now), (v) => { m.events = v; }),
  ]);
  return m;
}
