/**
 * Alerts → Phone & background delivery: Web Push subscriptions (delivered by the browser's push service even when
 * Trade Pro is closed), plus the per-device offline journal copy. The gateway generates and keeps its own VAPID
 * keys; only the public key ever reaches the browser.
 */
import { useCallback, useEffect, useState } from 'react';
import { PUSH_FLAG } from '../data/actions';
import { feed, offlineEnabled, useFeed } from '../data/feed';
import { Check } from '../ui/bits';

interface Device { id: string; device: string; service: string; createdAt: number; lastOk: number | null; lastError: string | null }

const b64 = (s: string) => { const p = (s + '='.repeat((4 - (s.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/'); return Uint8Array.from(atob(p), (c) => c.charCodeAt(0)); };
const deviceName = () => { const u = navigator.userAgent; const os = /iPhone|iPad/.test(u) ? 'iPhone/iPad' : /Android/.test(u) ? 'Android' : /Windows/.test(u) ? 'Windows' : /Mac/.test(u) ? 'Mac' : 'Linux'; const br = /Edg\//.test(u) ? 'Edge' : /Firefox\//.test(u) ? 'Firefox' : /Chrome\//.test(u) ? 'Chrome' : /Safari\//.test(u) ? 'Safari' : 'Browser'; return `${br} on ${os}`; };
const when = (t: number | null) => (t ? new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');

export function PushCard() {
  const f = useFeed();
  const [devices, setDevices] = useState<Device[]>([]);
  const [key, setKey] = useState('');
  const [mine, setMine] = useState<string | null>(null);
  const [busy, setBusy] = useState(false), [msg, setMsg] = useState('');
  const [offline, setOffline] = useState(offlineEnabled());
  const secure = window.isSecureContext, hasPush = 'serviceWorker' in navigator && 'PushManager' in window;
  const ios = /iPhone|iPad/.test(navigator.userAgent), standalone = matchMedia('(display-mode: standalone)').matches;

  const load = useCallback(async () => {
    if (!f.online) return;
    const r = await feed.api<{ ok: boolean; publicKey: string; devices: Device[] }>('/api/push').catch(() => null);
    if (!r?.ok) return;
    setKey(r.publicKey); setDevices(r.devices);
    const reg = hasPush ? await navigator.serviceWorker.getRegistration() : undefined;
    const sub = await reg?.pushManager.getSubscription();
    let flag: string | null = null; try { flag = localStorage.getItem(PUSH_FLAG); } catch { /* ignore */ }
    setMine(sub && flag && r.devices.some((d) => d.id === flag) ? flag : null);
  }, [f.online, hasPush]);
  useEffect(() => { void load(); }, [load]);

  const subscribe = async () => {
    setBusy(true); setMsg('');
    try {
      if (await Notification.requestPermission() !== 'granted') throw new Error('Notifications were not allowed for this site.');
      const reg = await navigator.serviceWorker.ready;
      const old = await reg.pushManager.getSubscription();
      if (old && old.options.applicationServerKey && btoa(String.fromCharCode(...new Uint8Array(old.options.applicationServerKey))) !== btoa(String.fromCharCode(...b64(key)))) await old.unsubscribe();
      const sub = (await reg.pushManager.getSubscription()) ?? await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(key) });
      const r = await feed.api<{ ok: boolean; reason?: string; id?: string }>('/api/push/subscribe', { subscription: sub.toJSON(), device: deviceName() });
      if (!r.ok) throw new Error(r.reason ?? 'The gateway refused the subscription.');
      if (r.id) localStorage.setItem(PUSH_FLAG, r.id);
      setMsg('This device will now get alerts and guardrail warnings, even with Trade Pro closed.');
    } catch (e) { setMsg((e as Error).message); }
    setBusy(false); void load();
  };
  const remove = async (id: string) => {
    await feed.api('/api/push/remove', { id });
    if (id === mine) { const sub = await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription(); await sub?.unsubscribe(); localStorage.removeItem(PUSH_FLAG); }
    void load();
  };
  const test = async () => { const r = await feed.api<{ ok: boolean; sent: number; failed: number; capped?: boolean; reason?: string }>('/api/push/test', {}); setMsg(r.ok ? `Test sent to ${r.sent} device${r.sent === 1 ? '' : 's'}${r.failed ? `, ${r.failed} failed` : ''}${r.capped ? ' (hourly cap reached)' : ''}.` : r.reason ?? 'Test failed'); void load(); };

  const blocker = !secure ? 'Push needs HTTPS (or localhost). Open Trade Pro at its https:// address.'
    : !hasPush ? (ios && !standalone ? 'On iPhone, first tap Share → Add to Home Screen, then open Trade Pro from the home screen (iOS 16.4 or later).' : 'This browser does not support Web Push.')
    : !f.online ? 'Reconnect to Trade Pro to manage push devices.' : '';
  return (
    <div className="card">
      <div className="card-h"><h2>Phone & background delivery</h2><span className="src">Web Push · gateway-generated keys</span></div>
      <div className="card-b col" style={{ gap: 9 }}>
        {blocker ? <div className="banner info">{blocker}</div> : <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <button className="btn on" disabled={busy || !key} onClick={() => void subscribe()}>{mine ? 'Re-subscribe this device' : 'Send alerts to this device'}</button>
          <button className="btn" disabled={!devices.length} onClick={() => void test()}>Send a test</button>
        </div>}
        {msg && <div className="src">{msg}</div>}
        {devices.length > 0 && <table className="grid"><tbody>{devices.map((d) => <tr key={d.id}><td className="t l">{d.device}{d.id === mine ? <span className="chip ok" style={{ marginLeft: 6 }}>this device</span> : null}</td><td className="t l muted">{d.service}</td><td className="muted">{d.lastError ? <span className="down">{d.lastError}</span> : `last delivered ${when(d.lastOk)}`}</td><td><button className="btn ghost sm danger" onClick={() => void remove(d.id)}>Remove</button></td></tr>)}</tbody></table>}
        <div className="src">Price alerts and guardrail warnings (loss threshold, lockout, high-impact news with a position open) are checked on the gateway every second and pushed through your browser vendor's push service. At most 60 pushes per hour. A push carries only the alert text.</div>
        <div style={{ borderTop: '1px solid var(--border)', paddingTop: 9 }}>
          <Check checked={offline} onChange={(on) => { feed.setOfflineJournal(on); setOffline(on); }}>Keep a copy of the journal on this device for offline reading</Check>
          <div className="src" style={{ marginTop: 4 }}>Anyone who can open this browser can read the copy without signing in, so only turn it on for your own phone or computer. Signing out deletes it. Notes written offline are kept until they are sent.</div>
        </div>
      </div>
    </div>
  );
}
