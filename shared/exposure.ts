/**
 * Where the gateway listens and which web addresses may use it.
 *
 * Local (default): binds to 127.0.0.1, only localhost pages are trusted, a password is optional.
 * Public (cloud): the app is reached through an HTTPS address set in TRADEPRO_PUBLIC_URL. A password is
 * then mandatory, cannot be removed from the app, and must be at least PUBLIC_MIN_PASSWORD characters.
 */

export const PUBLIC_MIN_PASSWORD = 12;
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

export interface Exposure {
  /** Address to bind. */
  host: string;
  /** True when anything other than this computer can reach the gateway. */
  isPublic: boolean;
  /** Extra Host headers (e.g. "trade.example.org") and Origins (e.g. "https://trade.example.org") to trust. */
  hosts: string[];
  origins: string[];
  /** Read the client address from the last X-Forwarded-For entry (set by the HTTPS proxy). */
  trustProxy: boolean;
  /** Set when the settings are unsafe or invalid; the gateway refuses to start. */
  error?: string;
}

export function exposureFrom(env: Record<string, string | undefined>): Exposure {
  const host = (env.TRADEPRO_HOST ?? '').trim() || '127.0.0.1';
  const raw = (env.TRADEPRO_PUBLIC_URL ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const out: Exposure = { host, isPublic: !LOOPBACK.has(host) || raw.length > 0, hosts: [], origins: [], trustProxy: raw.length > 0 && LOOPBACK.has(host) };
  for (const r of raw) {
    let u: URL;
    try { u = new URL(r); } catch { return { ...out, error: `TRADEPRO_PUBLIC_URL: “${r}” is not a web address` }; }
    if (u.protocol !== 'https:') return { ...out, error: `TRADEPRO_PUBLIC_URL must start with https:// (got “${r}”) — passwords must not travel unencrypted` };
    if ((u.pathname !== '/' && u.pathname !== '') || u.search || u.hash || u.username || u.password) return { ...out, error: `TRADEPRO_PUBLIC_URL: use just the address, e.g. https://${u.host} (got “${r}”)` };
    out.hosts.push(u.host.toLowerCase());
    out.origins.push(u.origin.toLowerCase());
  }
  if (out.isPublic && !raw.length) return { ...out, error: `TRADEPRO_HOST=${host} exposes the gateway without HTTPS. Keep TRADEPRO_HOST=127.0.0.1, put an HTTPS proxy in front and set TRADEPRO_PUBLIC_URL.` };
  return out;
}

/** Client address for rate limiting: the proxy appends the real address as the last X-Forwarded-For entry. */
export function clientIp(remote: string | undefined, forwarded: string | string[] | undefined, trustProxy: boolean): string {
  if (trustProxy && forwarded) {
    const list = (Array.isArray(forwarded) ? forwarded.join(',') : forwarded).split(',').map((s) => s.trim()).filter(Boolean);
    if (list.length) return list[list.length - 1].slice(0, 64);
  }
  return remote ?? 'unknown';
}
