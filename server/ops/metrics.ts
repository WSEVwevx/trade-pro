/**
 * The gateway's own metrics: requests, 5xx errors and handling time per minute, bytes sent over every socket
 * (HTTP and WebSocket), CPU and memory. Everything is measured inside this process — Caddy, TLS overhead,
 * SSH and other programs on the VM are not included, and the admin page says so.
 */
import { promises as fs, readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import type { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { addBytes, bump, monthKey, percentile, type Bandwidth, type MinutePoint } from '../../shared/ops/health';

export interface CpuPoint { t: number; cpu: number; rssMb: number }

export class Metrics {
  series: MinutePoint[] = [];
  cpu: CpuPoint[] = [];
  bandwidth: Bandwidth;
  /** Handling times (ms) with their time, for response-time percentiles over the last hour. */
  private times: { t: number; ms: number }[] = [];
  private sockets = new Map<Socket, number>();
  private lastCpu = process.cpuUsage();
  private lastCpuAt = Date.now();
  readonly startedAt = Date.now();
  private file: string;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'ops', 'metrics.json');
    this.bandwidth = { month: monthKey(Date.now()), bytes: 0 };
    try {
      const saved = JSON.parse(readFileSync(this.file, 'utf8')) as { bandwidth?: Bandwidth };
      if (saved.bandwidth && typeof saved.bandwidth.bytes === 'number' && typeof saved.bandwidth.month === 'string') this.bandwidth = addBytes(saved.bandwidth, Date.now(), 0);
    } catch { /* first run */ }
  }

  /** Counts bytes on every socket the HTTP server accepts (WebSocket upgrades keep the same socket). */
  attach(server: Server): void {
    server.on('connection', (s: Socket) => {
      this.sockets.set(s, 0);
      s.once('close', () => { this.collect(s); this.sockets.delete(s); });
    });
  }

  private collect(s: Socket, now = Date.now()): void {
    const seen = this.sockets.get(s) ?? 0;
    const n = s.bytesWritten - seen;
    if (n > 0) { this.sockets.set(s, s.bytesWritten); this.bandwidth = addBytes(this.bandwidth, now, n); bump(this.series, now, { bytes: n }); }
  }

  request(ms: number, status: number, now = Date.now()): void {
    bump(this.series, now, { req: 1, err: status >= 500 ? 1 : 0, msSum: ms });
    this.times.push({ t: now, ms });
    if (this.times.length > 5000) this.times.splice(0, 1000);
  }

  /** A handler threw: counted as an error even if a reply was already on its way. */
  error(now = Date.now()): void { bump(this.series, now, { err: 1 }); }

  responseMs(now = Date.now()) {
    const recent = this.times.filter((x) => now - x.t < 3_600_000).map((x) => x.ms);
    const r = (v: number | null) => (v === null ? null : Math.round(v * 10) / 10);
    return { p50: r(percentile(recent, 50)), p95: r(percentile(recent, 95)), samples: recent.length };
  }

  /** Called once a minute: folds open-socket byte counts in, samples CPU/RSS, and saves the month's total. */
  async tick(now = Date.now()): Promise<void> {
    for (const s of this.sockets.keys()) this.collect(s, now);
    const u = process.cpuUsage(this.lastCpu);
    const wall = (now - this.lastCpuAt) * 1000;
    this.lastCpu = process.cpuUsage(); this.lastCpuAt = now;
    this.cpu.push({ t: now, cpu: wall > 0 ? Math.round(((u.user + u.system) / wall) * 1000) / 10 : 0, rssMb: Math.round(process.memoryUsage().rss / 1048576) });
    if (this.cpu.length > 24 * 60) this.cpu.splice(0, this.cpu.length - 24 * 60);
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(this.file + '.tmp', JSON.stringify({ bandwidth: this.bandwidth, savedAt: now }));
    await fs.rename(this.file + '.tmp', this.file);
  }
}

/** Host-level readings. Disk is the filesystem holding the data folder. */
export async function systemInfo(dataDir: string) {
  let disk: { totalGb: number; freeGb: number; used: number } | null = null;
  try {
    const s = await fs.statfs(dataDir);
    const total = s.blocks * s.bsize, free = s.bavail * s.bsize;
    disk = { totalGb: round(total / 1e9), freeGb: round(free / 1e9), used: total ? round(1 - free / total, 3) : 0 };
  } catch { /* statfs unsupported here */ }
  const m = process.memoryUsage();
  return {
    host: os.hostname().split('.')[0], platform: `${os.platform()} ${os.release()}`, node: process.version,
    cores: os.cpus().length, load: os.loadavg().map((x) => round(x)), hostUptimeS: Math.round(os.uptime()),
    memory: { totalMb: Math.round(os.totalmem() / 1048576), freeMb: Math.round(os.freemem() / 1048576), rssMb: Math.round(m.rss / 1048576), heapMb: Math.round(m.heapUsed / 1048576) },
    disk,
  };
}
const round = (x: number, d = 2) => Math.round(x * 10 ** d) / 10 ** d;
