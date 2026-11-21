/**
 * Settings → Security: password, passkeys, two-factor with recovery codes, signed-in sessions, and the
 * tamper-evident audit log. Everything is enforced by the gateway; this page only shows and changes it.
 */
import { useCallback, useEffect, useState } from 'react';
import { feed, useFeed } from '../data/feed';
import { Field } from '../ui/bits';

interface SessionRow { id: string; created: number; lastSeen: number; ip: string; device: string; method: string; current: boolean }
interface PasskeyRow { id: string; name: string; createdAt: number; lastUsed: number | null; backedUp: boolean }
interface AuditRow { seq: number; t: number; type: string; ip?: string; detail?: Record<string, string | number | boolean | null> }
interface SecurityState { ok: boolean; reason?: string; required: boolean; public: boolean; sessions: SessionRow[]; totp: boolean; recoveryLeft: number; passkeys: PasskeyRow[]; audit: { ok: boolean; count: number; problem: string | null; recent: AuditRow[] } }

const when = (t: number | null) => (t ? new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
const METHOD: Record<string, string> = { password: 'Password', 'password+totp': 'Password + code', recovery: 'Recovery code', passkey: 'Passkey', setup: 'Password set' };
const pw = (v: string, set: (x: string) => void, label: string, ac = 'current-password') => <input className="input" type="password" autoComplete={ac} aria-label={label} placeholder={label} value={v} onChange={(e) => set(e.target.value)} style={{ userSelect: 'text' }} />;
const Section = ({ title, children, note }: { title: string; note?: string; children: React.ReactNode }) => (
  <section className="col" style={{ gap: 8, paddingTop: 14, borderTop: '1px solid var(--border)' }} aria-label={title}>
    <div className="row"><h3 style={{ margin: 0, fontSize: 13 }}>{title}</h3>{note && <span className="src" style={{ marginLeft: 8 }}>{note}</span>}</div>
    {children}
  </section>
);

function PasswordForm({ has, pub, min, onDone }: { has: boolean; pub: boolean; min: number; onDone: () => void }) {
  const [cur, setCur] = useState(''), [next, setNext] = useState(''), [again, setAgain] = useState(''), [msg, setMsg] = useState<string | null>(null);
  const submit = async (remove: boolean) => {
    if (!remove && next !== again) return setMsg('New passwords do not match');
    const err = await feed.setPassword(cur, remove ? '' : next);
    setMsg(err ?? (remove ? 'Password removed' : 'Password saved — other devices were signed out'));
    if (!err) { setCur(''); setNext(''); setAgain(''); onDone(); }
  };
  return (
    <div className="col" style={{ gap: 8 }}>
      {has && <Field label="Current password">{pw(cur, setCur, 'Current password')}</Field>}
      <Field label={`New password (${min}+ characters)`}>{pw(next, setNext, 'New password', 'new-password')}</Field>
      <Field label="Repeat new password">{pw(again, setAgain, 'Repeat new password', 'new-password')}</Field>
      {msg && <div className="banner warn" role="status">{msg}</div>}
      <div className="row">
        <button className="btn on" disabled={next.length < min || (has && !cur)} onClick={() => submit(false)}>{has ? 'Change password' : 'Set password'}</button>
        {has && !pub && <button className="btn danger" disabled={!cur} onClick={() => submit(true)}>Remove password</button>}
        {has && <button className="btn" onClick={() => feed.signOut()}>Sign out</button>}
      </div>
    </div>
  );
}

function Passkeys({ s, reload }: { s: SecurityState; reload: () => void }) {
  const [name, setName] = useState(''), [msg, setMsg] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null), [rp, setRp] = useState('');
  const supported = typeof window !== 'undefined' && !!window.PublicKeyCredential;
  const add = async () => {
    setBusy(true); setMsg(null);
    try {
      const { startRegistration } = await import('@simplewebauthn/browser');
      const o = await feed.api<{ ok: boolean; reason?: string; options: Parameters<typeof startRegistration>[0]['optionsJSON']; challengeId: string }>('/api/passkey/register/options', {});
      if (!o.ok) { setMsg(o.reason ?? 'Could not start'); return; }
      const response = await startRegistration({ optionsJSON: o.options });
      const v = await feed.api<{ ok: boolean; reason?: string }>('/api/passkey/register/verify', { challengeId: o.challengeId, response, name: name || guessName() });
      setMsg(v.ok ? 'Passkey added. You can now sign in with it instead of the password.' : v.reason ?? 'Passkey rejected');
      if (v.ok) { setName(''); reload(); }
    } catch (e) { const m = (e as Error).message ?? ''; setMsg(/NotAllowed|cancel|timed out/i.test(m) ? 'Cancelled' : /exclude|already registered/i.test(m) ? 'This device already has a passkey for Trade Pro' : `Could not add passkey: ${m}`); }
    finally { setBusy(false); }
  };
  const remove = async (id: string) => {
    const r = await feed.api<{ ok: boolean; reason?: string }>('/api/passkey/remove', { id, password: rp });
    setMsg(r.ok ? 'Passkey removed' : r.reason ?? 'Could not remove'); if (r.ok) { setRemoving(null); setRp(''); reload(); }
  };
  return (
    <Section title="Passkeys" note="Face ID, Touch ID, Windows Hello, a phone or a security key">
      {!s.required ? <div className="muted">Set a password first; a passkey is added to it, not instead of having one.</div> : !supported ? <div className="muted">This browser does not support passkeys.</div> : <>
        <div className="muted">A passkey signs you in without the password or a code. The private key never leaves your device; Trade Pro stores only its public key.</div>
        {s.passkeys.length > 0 && (
          <table className="grid" aria-label="Passkeys"><thead><tr><th>Name</th><th>Added</th><th>Last used</th><th>Synced</th><th /></tr></thead>
            <tbody>{s.passkeys.map((p) => (
              <tr key={p.id}><td>{p.name}</td><td>{when(p.createdAt)}</td><td>{when(p.lastUsed)}</td><td>{p.backedUp ? 'Yes' : 'This device only'}</td>
                <td style={{ textAlign: 'right' }}>{removing === p.id
                  ? <span className="row" style={{ gap: 4, justifyContent: 'flex-end' }}>{pw(rp, setRp, 'Password to confirm')}<button className="btn danger" disabled={!rp} onClick={() => remove(p.id)}>Remove</button><button className="btn" onClick={() => setRemoving(null)}>Cancel</button></span>
                  : <button className="btn" onClick={() => { setRemoving(p.id); setRp(''); }}>Remove…</button>}</td></tr>))}
            </tbody></table>
        )}
        <div className="row" style={{ gap: 6 }}>
          <input className="input" aria-label="Passkey name" placeholder={guessName()} value={name} onChange={(e) => setName(e.target.value)} style={{ userSelect: 'text', maxWidth: 220 }} />
          <button className="btn on" disabled={busy} onClick={() => void add()}>{busy ? 'Waiting for your device…' : 'Add a passkey'}</button>
        </div>
      </>}
      {msg && <div className="banner info" role="status">{msg}</div>}
    </Section>
  );
}
function guessName() {
  const ua = navigator.userAgent;
  return /iPhone|iPad/.test(ua) ? 'iPhone / iPad' : /Android/.test(ua) ? 'Android phone' : /Windows/.test(ua) ? 'Windows Hello' : /Mac/.test(ua) ? 'Mac' : 'Passkey';
}

function TwoFactor({ s, reload }: { s: SecurityState; reload: () => void }) {
  const [setup, setSetup] = useState<{ secret: string; qr: string } | null>(null);
  const [code, setCode] = useState(''), [pass, setPass] = useState(''), [msg, setMsg] = useState<string | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [mode, setMode] = useState<'off' | 'regen' | null>(null);
  const begin = async () => { const r = await feed.api<{ ok: boolean; reason?: string; secret: string; qr: string }>('/api/security/totp/begin', {}); if (r.ok) { setSetup(r); setCode(''); setMsg(null); } else setMsg(r.reason ?? 'Could not start'); };
  const enable = async () => { const r = await feed.api<{ ok: boolean; reason?: string; recovery?: string[] }>('/api/security/totp/enable', { code }); if (r.ok && r.recovery) { setCodes(r.recovery); setSetup(null); reload(); } else setMsg(r.reason ?? 'Wrong code'); };
  const disable = async () => { const r = await feed.api<{ ok: boolean; reason?: string }>('/api/security/totp/disable', { password: pass, code }); setMsg(r.ok ? 'Two-factor is off' : r.reason ?? 'Failed'); if (r.ok) { setMode(null); setPass(''); setCode(''); reload(); } };
  const regen = async () => { const r = await feed.api<{ ok: boolean; reason?: string; recovery?: string[] }>('/api/security/recovery', { password: pass }); if (r.ok && r.recovery) { setCodes(r.recovery); setMode(null); setPass(''); reload(); } else setMsg(r.reason ?? 'Failed'); };
  const download = () => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([`Trade Pro recovery codes (${new Date().toISOString().slice(0, 10)}). Each works once.\n\n${codes!.join('\n')}\n`], { type: 'text/plain' })); a.download = 'tradepro-recovery-codes.txt'; a.click(); URL.revokeObjectURL(a.href); };
  return (
    <Section title="Two-factor sign-in" note={s.totp ? `On · ${s.recoveryLeft} recovery code${s.recoveryLeft === 1 ? '' : 's'} left` : 'Off'}>
      {codes ? (
        <div className="col" style={{ gap: 8 }}>
          <div className="banner warn" role="alert">Save these recovery codes now — they are shown only once. Each signs you in once if you lose your phone.</div>
          <pre className="mono" style={{ margin: 0, padding: 10, background: 'var(--raised)', borderRadius: 4, columns: 2, userSelect: 'text' }} aria-label="Recovery codes">{codes.join('\n')}</pre>
          <div className="row"><button className="btn" onClick={download}>Download as text</button><button className="btn" onClick={() => void navigator.clipboard?.writeText(codes.join('\n'))}>Copy</button><button className="btn on" onClick={() => setCodes(null)}>I have saved them</button></div>
        </div>
      ) : !s.required ? <div className="muted">Set a password first.</div> : !s.totp ? (
        setup ? (
          <div className="col" style={{ gap: 8 }}>
            <div className="muted">Scan with an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password, Aegis…), then type the 6-digit code it shows.</div>
            <div className="row" style={{ gap: 14, alignItems: 'flex-start' }}>
              <div role="img" aria-label="QR code for your authenticator app" style={{ width: 168, height: 168, background: '#fff', padding: 4, borderRadius: 4 }} dangerouslySetInnerHTML={{ __html: setup.qr }} />
              <div className="col" style={{ gap: 6 }}>
                <span className="src">Can't scan? Enter this key:</span>
                <span className="mono" style={{ userSelect: 'text', wordBreak: 'break-all', maxWidth: 260 }}>{setup.secret.replace(/(.{4})/g, '$1 ').trim()}</span>
                <input className="input mono" inputMode="numeric" autoComplete="one-time-code" aria-label="6-digit code" placeholder="123456" value={code} onChange={(e) => setCode(e.target.value)} style={{ userSelect: 'text', width: 120, letterSpacing: 2 }} />
                <div className="row"><button className="btn on" disabled={code.trim().length !== 6} onClick={() => void enable()}>Turn on</button><button className="btn" onClick={() => setSetup(null)}>Cancel</button></div>
              </div>
            </div>
          </div>
        ) : <div className="row"><span className="muted">Ask for a 6-digit code from your phone after the password.</span><span className="sp" /><button className="btn on" onClick={() => void begin()}>Set up</button></div>
      ) : (
        <div className="col" style={{ gap: 8 }}>
          <div className="muted">After the password, Trade Pro asks for a code from your authenticator app. Passkeys skip this: they are already two factors.</div>
          {mode === null && <div className="row"><button className="btn" onClick={() => { setMode('regen'); setPass(''); }}>New recovery codes…</button><button className="btn danger" onClick={() => { setMode('off'); setPass(''); setCode(''); }}>Turn off…</button></div>}
          {mode === 'regen' && <div className="row" style={{ gap: 6 }}>{pw(pass, setPass, 'Password')}<button className="btn on" disabled={!pass} onClick={() => void regen()}>Replace recovery codes</button><button className="btn" onClick={() => setMode(null)}>Cancel</button></div>}
          {mode === 'off' && <div className="row" style={{ gap: 6 }}>{pw(pass, setPass, 'Password')}<input className="input mono" aria-label="Code or recovery code" placeholder="Code" value={code} onChange={(e) => setCode(e.target.value)} style={{ userSelect: 'text', width: 140 }} /><button className="btn danger" disabled={!pass || code.trim().length < 6} onClick={() => void disable()}>Turn off two-factor</button><button className="btn" onClick={() => setMode(null)}>Cancel</button></div>}
        </div>
      )}
      {msg && <div className="banner warn" role="status">{msg}</div>}
    </Section>
  );
}

function Sessions({ s, reload }: { s: SecurityState; reload: () => void }) {
  const revoke = async (r: SessionRow) => { if (r.current) { feed.signOut(); return; } await feed.api('/api/security/sessions/revoke', { id: r.id }); reload(); };
  if (!s.required) return null;
  return (
    <Section title="Signed-in devices" note="Sessions end after 12 hours, on sign-out, or when the gateway restarts">
      <table className="grid" aria-label="Signed-in devices"><thead><tr><th>Device</th><th>Address</th><th>How</th><th>Signed in</th><th>Last active</th><th /></tr></thead>
        <tbody>{s.sessions.map((r) => (
          <tr key={r.id}><td>{r.device}{r.current && <span className="chip ok" style={{ marginLeft: 6 }}>this browser</span>}</td><td className="mono">{r.ip}</td><td>{METHOD[r.method] ?? r.method}</td><td>{when(r.created)}</td><td>{when(r.lastSeen)}</td>
            <td style={{ textAlign: 'right' }}><button className="btn" onClick={() => void revoke(r)}>Sign out</button></td></tr>))}
        </tbody></table>
    </Section>
  );
}

const EVENT: Record<string, string> = {
  'signin.ok': 'Signed in', 'signin.fail': 'Failed sign-in', 'signin.password-ok-code-needed': 'Password accepted, code requested', signout: 'Signed out', 'session.revoked': 'Session signed out remotely',
  'password.changed': 'Password changed', 'password.removed': 'Password removed', 'password.change-failed': 'Password change refused',
  '2fa.enabled': 'Two-factor turned on', '2fa.disabled': 'Two-factor turned off', '2fa.disable-failed': 'Two-factor off refused', '2fa.recovery-regenerated': 'New recovery codes',
  'passkey.added': 'Passkey added', 'passkey.removed': 'Passkey removed',
  'order.place': 'Order', 'order.cancel': 'Order cancelled', 'order.cancelAll': 'All orders cancelled', 'order.modify': 'Order modified', 'position.close': 'Position closed', 'position.reverse': 'Position reversed',
  'risk.set': 'Risk settings changed', 'risk.unlock': 'Risk lock released', 'broker.connect': 'Broker connected', 'broker.disconnect': 'Broker disconnected',
  'journal.import': 'Journal import', 'journal.import.undo': 'Import undone', 'journal.restore': 'Journal restored', 'coach.settings': 'Coach settings changed',
};
function Audit({ s }: { s: SecurityState }) {
  const a = s.audit;
  return (
    <Section title="Audit log" note={`${a.count} entr${a.count === 1 ? 'y' : 'ies'} · data/audit.jsonl`}>
      <div className={`banner ${a.ok && !a.problem ? 'info' : 'bad'}`} role="status">
        {a.ok && !a.problem ? 'Chain intact: every entry is linked to the one before it by a hash, so editing, deleting or reordering any past entry would show here.' : `Chain broken at ${a.problem ?? 'unknown line'} — the log was edited or damaged. Entries after that point cannot be trusted.`}
      </div>
      <div style={{ maxHeight: 320, overflow: 'auto' }}>
        <table className="grid" aria-label="Recent audit entries"><thead><tr><th>#</th><th>Time</th><th>Event</th><th>Address</th><th>Details</th></tr></thead>
          <tbody>{a.recent.map((e) => (
            <tr key={e.seq}><td className="mono">{e.seq}</td><td>{when(e.t)}</td><td className={/fail|refused|removed|disabled/.test(e.type) ? 'neg' : ''}>{EVENT[e.type] ?? e.type}</td><td className="mono">{e.ip ?? ''}</td>
              <td className="src">{e.detail ? Object.entries(e.detail).filter(([, v]) => v !== null && v !== '').map(([k, v]) => `${k}: ${v}`).join(' · ') : ''}</td></tr>))}
          </tbody></table>
      </div>
    </Section>
  );
}

export function Security() {
  const f = useFeed();
  const [s, setS] = useState<SecurityState | null>(null);
  const [info, setInfo] = useState<{ required: boolean; public: boolean; minLength: number } | null>(null);
  const reload = useCallback(() => {
    fetch('/api/auth').then((r) => r.json()).then((j: { required: boolean; public?: boolean; minLength?: number }) => setInfo({ required: j.required, public: j.public === true, minLength: j.minLength ?? 8 })).catch(() => setInfo(null));
    feed.api<SecurityState>('/api/security').then((j) => setS(j.ok ? j : null)).catch(() => setS(null));
  }, []);
  useEffect(reload, [reload, f.status]);
  const has = info?.required ?? false, pub = info?.public ?? false;
  return (
    <div className="col" style={{ gap: 12, maxWidth: 760 }}>
      {pub ? <div className="banner info">This Trade Pro is reachable on the internet over HTTPS, so a password is always required and cannot be removed here. Forgot it? Reset it on the server with <span className="mono">npm run set-password</span>. Repeated wrong passwords or codes are slowed down per address.</div>
        : <div className="banner info">The gateway only listens on this computer (127.0.0.1). A password adds a sign-in screen and is required before any data or order command is accepted. It is stored as a salted scrypt hash in <span className="mono">data/auth.json</span>.</div>}
      <div className="kv"><span>Status</span><span>{info == null ? '—' : has ? `Password required${s?.totp ? ' · two-factor on' : ''}${s?.passkeys.length ? ` · ${s.passkeys.length} passkey${s.passkeys.length > 1 ? 's' : ''}` : ''}` : 'No password set'}</span></div>
      <PasswordForm has={has} pub={pub} min={info?.minLength ?? 8} onDone={reload} />
      {s && <><Passkeys s={s} reload={reload} /><TwoFactor s={s} reload={reload} /><Sessions s={s} reload={reload} /><Audit s={s} /></>}
    </div>
  );
}
