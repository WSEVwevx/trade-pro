/**
 * Settings → System: the gateway's own health and metrics (GET /api/admin, signed-in only). Every number here is
 * measured by the Trade Pro process itself; Caddy, TLS overhead and other programs on the server are not included.
 */
import { useCallback, useEffect, useState } from 'react';
import { feed } from '../data/feed';
import { Seg } from '../ui/bits';

interface Point { t: number; req: number; err: number; bytes: number; avgMs: number }
interface Repl {
  node: string; role: string; epoch: number; writable: boolean; peerConfigured: boolean;
  peer: { ok: boolean; role?: string; epoch?: number; error?: string } | null;
  lag: { p50: number | null; p95: number | null; max: number | null; n: number; lastAckAgoMs?: number | null };
  lastPushError: string | null; fencing: boolean; dns: boolean; peerDownSince: number | null;
  log: { t: string; node: string; role: string; epoch: number; text: string }[];
}
interface Admin {
  now: number; since: number; clients: number; repl: Repl | null;
  status: { overall: 'ok' | 'degraded'; problems: string[]; server: { name: string; role: string; uptimeS: number; hostUptimeS: number }; responseMs: { p50: number | null; p95: number | null; samples: number }; feed: { name: string; status: string; simulated: boolean; lastDataAgeS: number | null }; deploy: { version: string; at: string | null; source: string }; backup: { lastAt: string | null; verifiedAt: string | null; verifyOk: boolean | null }; cert: { daysLeft: number | null } };
  system: { host: string; platform: string; node: string; cores: number; load: number[]; memory: { totalMb: number; freeMb: number; rssMb: number; heapMb: number }; disk: { totalGb: number; freeGb: number; used: number } | null };
  eventLoopMs: { p50: number; p99: number; max: number };
  bandwidth: { month: string; bytes: number; allowance: number; share: number };
  lastHour: { points: Point[]; req: number; err: number; errorRate: number; avgMs: number };
  lastDay: { points: Point[]; req: number; err: number; errorRate: number; avgMs: number };
  cpu: { t: number; cpu: number; rssMb: number }[];
  watchdog: { budgets: Record<string, { restarts: number; paused: boolean }>; restarts: { at: number; piece: string; why: string; result: string }[] };
  alerts: { at: number; key: string; title: string; delivered: boolean }[];
  cert: { validTo: number | null; checkedAt: number | null; error: string; host: string | null };
}

const bytes = (n: number) => (n >= 1e12 ? `${(n / 1e12).toFixed(2)} TB` : n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${(n / 1e3).toFixed(1)} KB` : `${n} B`);
const dur = (s: number) => (s < 90 ? `${s} s` : s < 5400 ? `${Math.round(s / 60)} min` : s < 172800 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} days`);
const hm = (t: number) => new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
const when = (t: number | string | null) => (t ? new Date(t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
const pct = (x: number, d = 0) => `${(x * 100).toFixed(d)}%`;

function Tile({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: 'ok' | 'warn' | 'bad' }) {
  return (
    <div className="card" style={{ padding: '10px 12px' }}>
      <div className="label">{label}</div>
      <div className="mono" style={{ fontSize: '1.35rem', fontWeight: 600, marginTop: 4, color: tone === 'bad' ? 'var(--down)' : tone === 'warn' ? 'var(--warn)' : 'var(--text)' }}>{value}</div>
      {sub && <div className="src" style={{ whiteSpace: 'normal', marginTop: 2 }}>{sub}</div>}
    </div>
  );
}

/** A meter: used share of a capacity, with an optional alert threshold marker. */
function Meter({ share, alertAt, label }: { share: number; alertAt?: number; label: string }) {
  const over = alertAt !== undefined && share >= alertAt;
  return (
    <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share * 100)} style={{ position: 'relative', height: 8, background: 'var(--raised)', borderRadius: 4, overflow: 'hidden' }}>
      <div style={{ width: `${Math.min(100, Math.max(share > 0 ? 0.6 : 0, share * 100))}%`, height: '100%', background: over ? 'var(--warn)' : 'var(--accent)', borderRadius: 4 }} />
      {alertAt !== undefined && <div title={`Alert at ${pct(alertAt)}`} style={{ position: 'absolute', left: `${alertAt * 100}%`, top: 0, bottom: 0, width: 2, background: 'var(--muted)' }} />}
    </div>
  );
}

/** Single-series bars with a hover readout (one hue; the title names the series). */
function Bars({ title, points, value, fmt, color = 'var(--accent)', step }: { title: string; points: { t: number }[]; value: (i: number) => number; fmt: (v: number) => string; color?: string; step: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const n = points.length;
  const vals = points.map((_, i) => value(i));
  const max = Math.max(...vals, 0);
  const W = 600, H = 96, gap = n > 90 ? 1 : 2, bw = W / Math.max(1, n);
  const total = vals.reduce((a, b) => a + b, 0);
  const shown = hover ?? null;
  return (
    <div className="card" style={{ minWidth: 0 }}>
      <div className="card-h" style={{ gap: 8 }}>
        <h3 style={{ margin: 0, fontSize: 13 }}>{title}</h3><span className="src">per {step}</span><span className="sp" />
        <span className="mono" style={{ fontSize: '.85rem', color: 'var(--muted)' }} aria-live="polite">
          {shown !== null ? `${hm(points[shown].t)} · ${fmt(vals[shown])}` : `peak ${fmt(max)}`}
        </span>
      </div>
      <div className="card-b" style={{ paddingTop: 8 }}>
        <svg viewBox={`0 0 ${W} ${H + 1}`} width="100%" height={H + 1} style={{ display: 'block' }} preserveAspectRatio="none" role="img" aria-label={`${title}: total ${fmt(total)}, peak ${fmt(max)}`}
          onMouseLeave={() => setHover(null)}
          onMouseMove={(e) => { const r = e.currentTarget.getBoundingClientRect(); const i = Math.floor(((e.clientX - r.left) / r.width) * n); setHover(i >= 0 && i < n ? i : null); }}>
          <line x1={0} x2={W} y1={H + 0.5} y2={H + 0.5} stroke="var(--border-strong)" strokeWidth={1} vectorEffect="non-scaling-stroke" />
          {vals.map((v, i) => {
            if (!(v > 0) || max <= 0) return null;
            const h = Math.max(2, (v / max) * (H - 4));
            return <rect key={i} x={i * bw + gap / 2} y={H - h} width={Math.max(1, bw - gap)} height={h} rx={Math.min(2, (bw - gap) / 2)} fill={color} opacity={hover === null || hover === i ? 1 : 0.45} />;
          })}
          {hover !== null && <rect x={hover * bw} y={0} width={bw} height={H} fill="var(--text)" opacity={0.06} />}
        </svg>
        <div className="row src" style={{ marginTop: 2 }}><span>{n ? hm(points[0].t) : ''}</span><span className="sp" /><span>{n ? hm(points[n - 1].t) : ''}</span></div>
      </div>
    </div>
  );
}

const ms = (v: number | null | undefined) => (v == null ? '—' : v < 1000 ? `${Math.round(v)} ms` : `${(v / 1000).toFixed(1)} s`);
/** Two-server mode: who is primary, how far behind the standby is, and what the failover logic last did. */
function Servers({ r }: { r: Repl }) {
  const other = r.node === 'a' ? 'b' : 'a';
  const tone = (role?: string) => (role === 'primary' ? 'ok' : role === 'standby' ? '' : 'bad');
  return (
    <div className="card"><div className="card-h" style={{ gap: 8 }}><h3 style={{ margin: 0, fontSize: 13 }}>Servers</h3><span className="sp" /><span className="src">replication and failover, as seen by server {r.node}</span></div>
      <div className="card-b col" style={{ gap: 8 }}>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <span className={`chip ${tone(r.role)}`}>SERVER {r.node.toUpperCase()} · {r.role.toUpperCase()}</span>
          {r.peer?.ok ? <span className={`chip ${tone(r.peer.role)}`}>SERVER {other.toUpperCase()} · {String(r.peer.role).toUpperCase()}</span>
            : <span className="chip bad">SERVER {other.toUpperCase()} · NOT ANSWERING{r.peer?.error ? ` (${r.peer.error})` : ''}</span>}
          <span className="src">epoch {r.epoch} · fencing {r.fencing ? 'set up' : 'NOT set up'} · DNS repoint {r.dns ? 'set up' : 'NOT set up'}</span>
        </div>
        {r.role === 'primary' && (
          <span className="src" style={{ whiteSpace: 'normal' }}>
            Replication lag (time from a change here to the standby confirming it, last {r.lag.n} copies): median {ms(r.lag.p50)}, 95th percentile {ms(r.lag.p95)}, worst {ms(r.lag.max)}.
            {r.lastPushError ? ` Last copy FAILED: ${r.lastPushError}.` : ''}
          </span>
        )}
        {r.peerDownSince && <div className="banner warn" role="status">▲ Server {other} has not answered since {new Date(r.peerDownSince).toLocaleTimeString()}{r.role === 'standby' ? ' — this server takes over after 2 minutes, once the other is confirmed stopped.' : ' — replication is paused.'}</div>}
        {r.log.length > 0 && (
          <table className="grid"><thead><tr><th>When</th><th>Role</th><th>What happened</th></tr></thead>
            <tbody>{[...r.log].reverse().map((l, i) => <tr key={i}><td className="mono">{l.t.replace('T', ' ').slice(5, 19)}</td><td>{l.role} · e{l.epoch}</td><td style={{ whiteSpace: 'normal' }}>{l.text}</td></tr>)}</tbody></table>
        )}
        <span className="src" style={{ whiteSpace: 'normal' }}>From this server’s failover log (failover.log.jsonl). Measured by the gateway, not estimated.</span>
      </div>
    </div>
  );
}

export function System() {
  const [d, setD] = useState<Admin | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [range, setRange] = useState<'hour' | 'day'>('hour');
  const [table, setTable] = useState(false);
  const load = useCallback(() => {
    feed.api<Admin & { ok?: boolean; reason?: string }>('/api/admin').then((j) => { if (j.ok === false) setErr(j.reason ?? 'Not available'); else { setD(j); setErr(null); } }).catch((e: Error) => setErr(e.message));
  }, []);
  useEffect(() => { load(); const t = setInterval(load, 15_000); return () => clearInterval(t); }, [load]);

  if (err) return <div className="banner bad" role="alert">Could not load system metrics: {err}</div>;
  if (!d) return <div className="src">Loading…</div>;
  const s = d.status, sys = d.system;
  const series = range === 'hour' ? d.lastHour : d.lastDay;
  const step = range === 'hour' ? 'minute' : '30 min';
  const memUsed = 1 - sys.memory.freeMb / sys.memory.totalMb;
  const lastCpu = d.cpu[d.cpu.length - 1];
  // CPU samples placed on the same 60-minute grid as the other charts (empty minutes stay empty).
  const cpuByMin = new Map(d.cpu.map((c) => [Math.floor(c.t / 60_000) * 60_000, c.cpu]));
  const cpuGrid = d.lastHour.points.map((p) => cpuByMin.get(p.t) ?? 0);

  return (
    <div className="col" style={{ gap: 14 }}>
      <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
        <span className={`chip ${s.overall === 'ok' ? 'ok' : 'sim'}`}>{s.overall === 'ok' ? '● ALL NORMAL' : '▲ DEGRADED'}</span>
        <span className="src">{s.server.name} · {s.server.role} · {sys.platform} · Node {sys.node}</span>
        <span className="sp" />
        <a className="btn" href="/status" target="_blank" rel="noreferrer">Public status page ↗</a>
      </div>
      {s.problems.map((p) => <div key={p} className="banner warn" role="status">▲ {p}</div>)}

      <div className="cards" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))' }}>
        <Tile label="Gateway uptime" value={dur(s.server.uptimeS)} sub={`machine up ${dur(s.server.hostUptimeS)}`} />
        <Tile label="Response time" value={s.responseMs.p50 === null ? '—' : `${s.responseMs.p50} ms`} sub={s.responseMs.p95 === null ? 'no requests in the last hour' : `median · 95th pct ${s.responseMs.p95} ms · ${s.responseMs.samples} requests (1 h)`} />
        <Tile label="Error rate" value={series.req ? pct(series.errorRate, 2) : '—'} sub={`${series.err} server errors (5xx) of ${series.req} requests, last ${range === 'hour' ? 'hour' : '24 h'}`} tone={series.errorRate > 0.01 ? 'bad' : undefined} />
        <Tile label="Live connections" value={String(d.clients)} sub="WebSocket clients now" />
        <Tile label="Event-loop delay" value={`${d.eventLoopMs.p99} ms`} sub={`99th pct · median ${d.eventLoopMs.p50} ms · max ${d.eventLoopMs.max} ms`} tone={d.eventLoopMs.p99 > 200 ? 'warn' : undefined} />
        <Tile label="Market data" value={s.feed.status} sub={`${s.feed.name}${s.feed.simulated ? ' · SIMULATED' : ''}${s.feed.lastDataAgeS !== null ? ` · last contact ${dur(s.feed.lastDataAgeS)} ago` : ''}`} tone={s.problems.includes('Market data is not updating') ? 'warn' : undefined} />
      </div>

      <div className="cards" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))' }}>
        <div className="card"><div className="card-h"><h3 style={{ margin: 0, fontSize: 13 }}>Bandwidth this month</h3><span className="sp" /><span className="src">{d.bandwidth.month} (UTC)</span></div>
          <div className="card-b col" style={{ gap: 8 }}>
            <div className="mono" style={{ fontSize: '1.2rem', fontWeight: 600 }}>{bytes(d.bandwidth.bytes)} <span className="src">of 10 TB free outbound ({pct(d.bandwidth.share, 4)})</span></div>
            <Meter share={d.bandwidth.share} alertAt={0.5} label="Bandwidth used of the free allowance" />
            <span className="src" style={{ whiteSpace: 'normal' }}>Bytes the gateway sent (HTTP + WebSocket, compressed). Caddy’s TLS overhead, SSH and other programs are not counted. Phone alert at 50%.</span>
          </div>
        </div>
        <div className="card"><div className="card-h"><h3 style={{ margin: 0, fontSize: 13 }}>Disk</h3><span className="sp" /><span className="src">data folder’s filesystem</span></div>
          <div className="card-b col" style={{ gap: 8 }}>
            {sys.disk ? <>
              <div className="mono" style={{ fontSize: '1.2rem', fontWeight: 600 }}>{pct(sys.disk.used)} used <span className="src">{sys.disk.freeGb} GB free of {sys.disk.totalGb} GB</span></div>
              <Meter share={sys.disk.used} alertAt={0.8} label="Disk used" />
              <span className="src">Phone alert at 80%.</span>
            </> : <span className="src">Not available on this system.</span>}
          </div>
        </div>
        <div className="card"><div className="card-h"><h3 style={{ margin: 0, fontSize: 13 }}>Memory and CPU</h3></div>
          <div className="card-b col" style={{ gap: 8 }}>
            <div className="mono" style={{ fontSize: '1.2rem', fontWeight: 600 }}>{sys.memory.rssMb} MB <span className="src">Trade Pro (heap {sys.memory.heapMb} MB) · machine {pct(memUsed)} of {Math.round(sys.memory.totalMb / 1024 * 10) / 10} GB used</span></div>
            <Meter share={memUsed} label="Machine memory used" />
            <span className="src" style={{ whiteSpace: 'normal' }}>CPU: Trade Pro {lastCpu ? `${lastCpu.cpu}% of one core (last minute)` : 'first sample after 1 minute'} · {sys.cores} cores{sys.load.some((x) => x > 0) ? ` · load ${sys.load.join(' / ')}` : ''}</span>
          </div>
        </div>
      </div>

      <div className="row" style={{ gap: 10 }}>
        <Seg value={range} onChange={setRange} options={[['hour', 'Last hour'], ['day', 'Last 24 h']] as const} label="Chart range" />
        <span className="sp" />
        <button className="btn" onClick={() => setTable((x) => !x)} aria-pressed={table}>{table ? 'Show charts' : 'Show as table'}</button>
      </div>
      {table ? (
        <div style={{ maxHeight: 320, overflow: 'auto' }}>
          <table className="grid"><thead><tr><th>Time</th><th>Requests</th><th>5xx errors</th><th>Avg ms</th><th>Sent</th></tr></thead>
            <tbody>{[...series.points].reverse().map((p) => <tr key={p.t}><td>{hm(p.t)}</td><td className="mono" style={{ textAlign: 'right' }}>{p.req}</td><td className="mono" style={{ textAlign: 'right' }}>{p.err}</td><td className="mono" style={{ textAlign: 'right' }}>{p.avgMs}</td><td className="mono" style={{ textAlign: 'right' }}>{bytes(p.bytes)}</td></tr>)}</tbody></table>
        </div>
      ) : (
        <div className="cards" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))' }}>
          <Bars title="Requests" points={series.points} value={(i) => series.points[i].req} fmt={(v) => `${v} req`} step={step} />
          <Bars title="5xx errors" points={series.points} value={(i) => series.points[i].err} fmt={(v) => `${v} errors`} color="var(--down)" step={step} />
          <Bars title="Data sent" points={series.points} value={(i) => series.points[i].bytes} fmt={bytes} step={step} />
          {range === 'hour' && <Bars title="CPU" points={d.lastHour.points} value={(i) => cpuGrid[i]} fmt={(v) => `${v}% of a core`} step="minute" />}
        </div>
      )}
      <span className="src" style={{ whiteSpace: 'normal' }}>Measured inside the gateway since {when(d.since)}. Charts restart empty when the gateway restarts; the month’s bandwidth total is saved to disk every minute.</span>

      {d.repl?.peerConfigured && <Servers r={d.repl} />}
      <div className="cards" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))' }}>
        <div className="card"><div className="card-h"><h3 style={{ margin: 0, fontSize: 13 }}>Self-healing</h3></div>
          <div className="card-b col" style={{ gap: 8 }}>
            {Object.entries(d.watchdog.budgets).map(([k, b]) => (
              <div key={k} className="row" style={{ gap: 8 }}><span className={`chip ${b.paused ? 'bad' : 'ok'}`}>{b.paused ? 'PAUSED' : 'WATCHING'}</span><span>{k}</span><span className="src">{b.restarts} automatic restarts in the last 10 min (limit 3)</span></div>
            ))}
            {d.watchdog.restarts.length ? (
              <table className="grid"><thead><tr><th>When</th><th>What</th><th>Why</th><th>Result</th></tr></thead>
                <tbody>{d.watchdog.restarts.map((r) => <tr key={r.at}><td>{when(r.at)}</td><td>{r.piece}</td><td>{r.why}</td><td>{r.result}</td></tr>)}</tbody></table>
            ) : <span className="src">No automatic restarts since the gateway started.</span>}
            <span className="src" style={{ whiteSpace: 'normal' }}>A crashed or frozen gateway is restarted by the server itself (systemd + a 1-minute probe), outside this page.</span>
          </div>
        </div>
        <div className="card"><div className="card-h"><h3 style={{ margin: 0, fontSize: 13 }}>Phone alerts</h3><span className="sp" /><span className="src">via ntfy</span></div>
          <div className="card-b col" style={{ gap: 8 }}>
            {d.alerts.length ? (
              <table className="grid"><thead><tr><th>When</th><th>Alert</th><th>Delivered</th></tr></thead>
                <tbody>{d.alerts.map((a) => <tr key={`${a.at}${a.key}`}><td>{when(a.at)}</td><td>{a.title}</td><td>{a.delivered ? <span className="chip ok">YES</span> : <span className="chip">NOT SENT</span>}</td></tr>)}</tbody></table>
            ) : <span className="src">No alerts sent by the gateway.</span>}
            <span className="src" style={{ whiteSpace: 'normal' }}>Certificate: {d.cert.host ? (d.cert.validTo ? `${d.cert.host} expires ${when(d.cert.validTo)}` : d.cert.error ? `check failed: ${d.cert.error}` : 'not checked yet') : 'checked only when Trade Pro runs on its web address'} · Backup: {s.backup.lastAt ? `last ${when(s.backup.lastAt)}` : 'none recorded here'}{s.backup.verifiedAt ? ` · check ${s.backup.verifyOk ? 'passed' : 'FAILED'} ${when(s.backup.verifiedAt)}` : ''} · Running {s.deploy.version} ({s.deploy.source})</span>
          </div>
        </div>
      </div>
    </div>
  );
}
