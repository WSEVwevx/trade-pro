/**
 * Phone alerts through ntfy. The topic name is the only secret (anyone who knows it can read it), so alerts
 * carry what happened and what to do, never journal data, prices, account names or addresses.
 * Free public server: 250 messages per visitor per rolling day (docs.ntfy.sh), so callers must not loop.
 */
export type Level = 'info' | 'warn' | 'urgent';
const PRIORITY: Record<Level, string> = { info: '3', warn: '4', urgent: '5' };

export interface Notifier { /** True when no topic is set: alerts only go to the log. */ off?: boolean; send(title: string, message: string, level?: Level): Promise<boolean> }

export function notifierFrom(env: Record<string, string | undefined>, fetcher: typeof fetch = fetch): Notifier {
  const topic = env.TRADEPRO_NTFY_TOPIC?.trim();
  const server = (env.TRADEPRO_NTFY_SERVER?.trim() || 'https://ntfy.sh').replace(/\/$/, '');
  if (!topic) return { off: true, send: async (t, m) => { console.log(`[alert] ${t}: ${m}`); return false; } };
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(topic)) throw new Error('TRADEPRO_NTFY_TOPIC must be 20–64 letters, digits, - or _ (it acts as a password)');
  return {
    async send(title, message, level = 'info') {
      try {
        const r = await fetcher(`${server}/${topic}`, { method: 'POST', body: message.slice(0, 3500), headers: { Title: title.slice(0, 120).replace(/[^\x20-\x7e]/g, '-'), Priority: PRIORITY[level], Tags: level === 'urgent' ? 'rotating_light' : level === 'warn' ? 'warning' : 'white_check_mark' } });
        if (!r.ok) console.error(`[alert] ntfy HTTP ${r.status}`);
        return r.ok;
      } catch (e) { console.error('[alert] ntfy unreachable:', (e as Error).message); return false; }
    },
  };
}
