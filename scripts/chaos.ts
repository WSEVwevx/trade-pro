/**
 * Weekly chaos drill on the STANDBY (GitHub Actions: .github/workflows/chaos.yml; or `npm run chaos`).
 * Runs deploy/chaos.sh on the standby through the deploy receiver (kill, cache, disk, then a 150 s total
 * network cut) while probing the public site every 2 s. Pass = every drill recovered, the public site never
 * failed, the standby never took over, and the primary raised the "server down" alert during the cut.
 * Writes chaos-report.md (also the GitHub job summary). Exit 1 on any failure.
 */
import { writeFileSync, appendFileSync } from 'node:fs';
import path from 'node:path';
import { ROOT, die, health, log, secrets, settings, sleep, ssh, Fail } from './remote';
import type { NodeId } from '../shared/ops/deploy';

interface Drill { drill: string; pass: boolean; recoveredS: number | null; detail: string }

async function probePublic(base: string, ms: number) {
  let ok = 0, bad = 0; const end = Date.now() + ms;
  while (Date.now() < end) {
    const good = await fetch(`${base}/api/repl/writable`, { signal: AbortSignal.timeout(5000) }).then((r) => r.status === 200).catch(() => false);
    if (good) ok++; else bad++;
    await sleep(2000);
  }
  return { ok, bad };
}

async function alertsSince(base: string, since: number, key: string | null): Promise<string[]> {
  if (!key) return [];
  const l = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: JSON.stringify({ smoke: key }) }).then((r) => r.json()).catch(() => ({})) as { token?: string };
  if (!l.token) return [];
  const a = await fetch(`${base}/api/admin`, { headers: { authorization: `Bearer ${l.token}`, origin: base } }).then((r) => r.json()).catch(() => ({})) as { alerts?: { at: number | string; key?: string; title: string }[] };
  await fetch(`${base}/api/logout`, { method: 'POST', headers: { authorization: `Bearer ${l.token}`, origin: base, 'content-type': 'application/json' }, body: '{}' }).catch(() => undefined);
  return (a.alerts ?? []).filter((x) => new Date(x.at).getTime() >= since).map((x) => x.title);
}

async function main() {
  const S = settings();
  const hosts = S.nodes as Record<NodeId, string>;
  const views = (['a', 'b'] as NodeId[]).map((n) => ({ n, h: hosts[n] ? health(hosts[n]) : null }));
  const standby = views.find((v) => v.h?.role === 'standby');
  const primary = views.find((v) => v.h?.role === 'primary');
  if (!standby || !primary) die(`Need one primary and one standby (saw ${views.map((v) => `${v.n}: ${v.h?.role ?? 'no answer'}`).join(', ')}). Not drilling.`);
  const host = hosts[standby!.n], base = `https://${S.publicName}`;
  log(`standby is ${standby!.n} (${host}); primary is ${primary!.n}`);
  const results: Drill[] = [];
  for (const d of ['kill', 'cache', 'disk']) {
    log(`drill ${d}…`);
    try { const r = JSON.parse(ssh(host, `drill ${d}`, undefined, 300_000).trim().split('\n').pop()!) as Drill; results.push(r); log(`${d}: ${r.pass ? 'PASS' : 'FAIL'} ${r.detail}`); }
    catch (e) { results.push({ drill: d, pass: false, recoveredS: null, detail: (e as Error).message }); }
    await sleep(15_000); // let replication settle between drills
  }
  log('drill net: total network cut on the standby for 150 s; probing the public site meanwhile');
  const cutAt = Date.now();
  ssh(host, 'drill net', undefined, 30_000);
  const p = await probePublic(base, 175_000);
  let net: Drill | null = null;
  for (let i = 0; i < 30 && !net; i++) {
    try { const all = ssh(host, 'drill report', undefined, 30_000).split('\n').map((l) => { try { return JSON.parse(l) as Drill & { at?: string }; } catch { return null; } }); const n = all.find((x) => x?.drill === 'net' && x.at && Date.parse(x.at) > cutAt); if (n) net = n; } catch { /* still cut */ }
    if (!net) await sleep(10_000);
  }
  results.push(net ?? { drill: 'net', pass: false, recoveredS: null, detail: 'no result from the standby after the cut' });
  const alerts = await alertsSince(base, cutAt, secrets().TRADEPRO_SMOKE_KEY);
  const alerted = alerts.some((t) => /down/i.test(t));
  results.push({ drill: 'net: primary unaffected', pass: p.bad === 0, recoveredS: null, detail: `${p.ok} public probes OK, ${p.bad} failed during the cut` });
  results.push({ drill: 'net: alert raised', pass: alerted, recoveredS: null, detail: alerts.length ? alerts.join('; ') : 'no alert recorded by the primary' });

  const pass = results.every((r) => r.pass);
  const md = [`# Chaos drill ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC: ${pass ? 'PASS' : 'FAIL'}`, '',
    `Standby drilled: server ${standby!.n} (${host}). Primary: server ${primary!.n}. Measured, not estimated.`, '',
    '| Drill | Result | Recovered in | Detail |', '|---|---|---|---|',
    ...results.map((r) => `| ${r.drill} | ${r.pass ? 'PASS' : '**FAIL**'} | ${r.recoveredS == null ? '—' : `${r.recoveredS} s`} | ${r.detail.replace(/\|/g, '/')} |`)].join('\n');
  writeFileSync(path.join(ROOT, 'chaos-report.md'), md + '\n');
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
  console.log(md);
  if (!pass) process.exit(1);
}
main().catch((e) => { console.error(`[chaos] ${e instanceof Fail ? e.message : (e as Error).stack}`); process.exit(1); });
