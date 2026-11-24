/** Hash routes: every filtered view has a URL, and Back works. At most two levels: a section, then one item. */
import { useSyncExternalStore } from 'react';

export type Section = 'today' | 'trades' | 'review' | 'lab' | 'letters' | 'settings' | 'gallery' | 'capture' | 'inbox';
export interface Route { section: Section; id: string | null; q: URLSearchParams }
export const SECTIONS: { key: Section; label: string; question: string; key1: string }[] = [
  { key: 'today', label: 'Today', question: 'What did I really do?', key1: 'g t' },
  { key: 'trades', label: 'Trades', question: 'Every trade, as it was.', key1: 'g r' },
  { key: 'review', label: 'Review', question: 'Skill, luck, or too early to tell?', key1: 'g v' },
  { key: 'lab', label: 'Lab', question: 'What one thing do I try next?', key1: 'g l' },
  { key: 'letters', label: 'Letters', question: 'What did I really do, week by week?', key1: 'g e' },
];
const ALL = new Set<Section>(['today', 'trades', 'review', 'lab', 'letters', 'settings', 'gallery', 'capture', 'inbox']);

export function parse(hash: string): Route {
  const [p, qs] = hash.replace(/^#\/?/, '').split('?');
  const [a, b] = (p ?? '').split('/');
  const section = a === 'trade' ? 'trades' : ALL.has(a as Section) ? (a as Section) : 'today';
  return { section, id: a === 'trade' && b ? decodeURIComponent(b) : null, q: new URLSearchParams(qs ?? '') };
}
/** Keeps the display parameters (demo, theme) so a shared link shows the same thing. */
export function href(path: string, q: Record<string, string | null | undefined> = {}): string {
  const cur = parse(location.hash).q, out = new URLSearchParams();
  for (const k of ['demo', 'theme']) { const v = cur.get(k); if (v !== null) out.set(k, v); }
  for (const [k, v] of Object.entries(q)) if (v !== null && v !== undefined && v !== '') out.set(k, v);
  const s = out.toString();
  return `#/${path}${s ? `?${s.replace(/=(?=&|$)/g, '')}` : ''}`;
}
export const go = (path: string, q?: Record<string, string | null | undefined>, replace = false) => {
  const h = href(path, q);
  if (replace) history.replaceState(null, '', h); else location.hash = h;
  if (replace) window.dispatchEvent(new HashChangeEvent('hashchange'));
};
const sub = (f: () => void) => { window.addEventListener('hashchange', f); return () => window.removeEventListener('hashchange', f); };
export const useRoute = (): Route => { const h = useSyncExternalStore(sub, () => location.hash); return parse(h); };
