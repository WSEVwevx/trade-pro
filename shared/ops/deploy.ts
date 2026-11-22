/**
 * Blue-green deploy plan for two servers, and the rollback for any failure point. Pure: scripts/deploy.ts
 * (and the GitHub Actions workflow, which runs it) executes the steps over SSH.
 *
 * Order, so users never see a broken release:
 *   1. the STANDBY gets the release, must come back healthy as standby and pass the smoke test by its own name
 *   2. switch: the primary hands over to the standby (planned switchover, a few seconds of write pause)
 *   3. smoke test against the public name, while the old primary still runs the old release
 *   4. the old primary, now standby, gets the release and the same smoke test
 * A failure before step 2 rolls back the standby only: users were never on it.
 */
export type NodeId = 'a' | 'b';
export type DeployRole = 'primary' | 'standby' | 'fenced' | 'single';
export interface NodeView { node: NodeId; reachable: boolean; role: DeployRole | null; release: string | null }

export type DStep =
  | { kind: 'upload'; node: NodeId }
  | { kind: 'activate'; node: NodeId }
  | { kind: 'check'; node: NodeId; role: DeployRole }
  | { kind: 'smoke'; target: NodeId | 'public' }
  | { kind: 'switch'; from: NodeId; to: NodeId }
  | { kind: 'rollback'; node: NodeId };

export interface DeployPlan { steps: DStep[]; problems: string[]; warnings: string[]; mode: 'blue-green' | 'single' | 'none' }

const other = (n: NodeId): NodeId => (n === 'a' ? 'b' : 'a');
const install = (n: NodeId, role: DeployRole): DStep[] => [{ kind: 'upload', node: n }, { kind: 'activate', node: n }, { kind: 'check', node: n, role }];

export function deployPlan(views: NodeView[], release: string, only?: NodeId): DeployPlan {
  const problems: string[] = [], warnings: string[] = [];
  const up = views.filter((v) => v.reachable);
  const primaries = up.filter((v) => v.role === 'primary' || v.role === 'single');
  if (!up.length) return { steps: [], problems: ['No server answered. Nothing was changed.'], warnings, mode: 'none' };
  if (primaries.length > 1) return { steps: [], problems: ['Both servers report primary. Fix that first (docs/OPERATIONS.md "Both servers primary"); a deploy now could lose data.'], warnings, mode: 'none' };
  if (up.some((v) => v.role === 'fenced')) problems.push('A server is fenced (failover in progress). Wait for it to finish, then deploy.');
  if (problems.length) return { steps: [], problems, warnings, mode: 'none' };

  if (only) {
    const v = views.find((x) => x.node === only);
    if (!v?.reachable) return { steps: [], problems: [`Server ${only} did not answer.`], warnings, mode: 'none' };
    if (v.release === release) return { steps: [], problems, warnings: [`Server ${only} already runs ${release.slice(0, 12)}.`], mode: 'none' };
    if (v.role === 'primary' && up.length > 1) warnings.push(`Server ${only} is the primary: installing restarts it, which hands over to the other server (roles swap).`);
    return { steps: [...install(only, v.role === 'primary' && up.length > 1 ? 'standby' : v.role ?? 'single'), { kind: 'smoke', target: v.role === 'primary' && up.length === 1 ? 'public' : only }], problems, warnings, mode: 'single' };
  }

  const p = primaries[0];
  const s = up.find((v) => v.node !== p?.node && v.role === 'standby');
  if (!p) return { steps: [], problems: ['No server is primary. Wait for failover to finish (2 minutes) or follow docs/OPERATIONS.md "Failover blocked".'], warnings, mode: 'none' };
  if (!s) {
    // One server only (the other is down, or single-server mode): unavoidable short restart.
    if (views.length > 1) warnings.push(`Server ${other(p.node)} is not available as standby: deploying to ${p.node} alone, which restarts it (about 10-20 s of downtime).`);
    if (p.release === release) return { steps: [], problems, warnings: [...warnings, `Already running ${release.slice(0, 12)}.`], mode: 'none' };
    return { steps: [...install(p.node, p.role ?? 'single'), { kind: 'smoke', target: 'public' }], problems, warnings, mode: 'single' };
  }
  const steps: DStep[] = [];
  if (s.release !== release) steps.push(...install(s.node, 'standby'));
  steps.push({ kind: 'smoke', target: s.node });
  steps.push({ kind: 'switch', from: p.node, to: s.node }, { kind: 'check', node: s.node, role: 'primary' });
  // Public smoke test before the old primary is touched: if the new release only breaks as primary, rolling back
  // is one switch to a server that still has the old release.
  steps.push({ kind: 'smoke', target: 'public' });
  if (p.release !== release) steps.push(...install(p.node, 'standby'), { kind: 'smoke', target: p.node });
  if (p.release === release && s.release === release) return { steps: [], problems, warnings: ['Both servers already run this release.'], mode: 'none' };
  return { steps, problems, warnings, mode: 'blue-green' };
}

/**
 * What to run after `failed` went wrong, given the steps that completed before it. Puts back the release users
 * had and the original primary, in an order that always leaves one working primary.
 * A switch step means "make `to` the primary" and is a no-op when it already is, so the same plan covers a
 * switch that failed before or after it took effect.
 */
export function rollbackPlan(done: DStep[], failed: DStep): DStep[] {
  const ran = [...done, failed];
  const activated = (n: NodeId) => ran.some((s) => s.kind === 'activate' && s.node === n);
  const sw = ran.find((s): s is Extract<DStep, { kind: 'switch' }> => s.kind === 'switch');
  if (!sw) return (['a', 'b'] as NodeId[]).filter(activated).map((node) => ({ kind: 'rollback', node }));
  const out: DStep[] = [];
  // The old primary is only touched after the switch, so if it was activated it is the standby now.
  if (activated(sw.from)) out.push({ kind: 'rollback', node: sw.from }, { kind: 'check', node: sw.from, role: 'standby' });
  out.push({ kind: 'switch', from: sw.to, to: sw.from }, { kind: 'check', node: sw.from, role: 'primary' });
  if (activated(sw.to)) out.push({ kind: 'rollback', node: sw.to }, { kind: 'check', node: sw.to, role: 'standby' });
  return out;
}

export function describeDStep(s: DStep): string {
  switch (s.kind) {
    case 'upload': return `upload the release to server ${s.node}`;
    case 'activate': return `install it on server ${s.node} (data snapshot first)`;
    case 'check': return `check server ${s.node} is healthy as ${s.role}`;
    case 'smoke': return s.target === 'public' ? 'smoke test the public site' : `smoke test server ${s.target} by its own name`;
    case 'switch': return `switch: server ${s.from} hands over to server ${s.to}`;
    case 'rollback': return `roll server ${s.node} back to its previous release`;
  }
}

/** Bundle-size budget: fail when the client grows more than `pct` percent over the recorded baseline. */
export function budgetCheck(baseline: Record<string, number>, now: Record<string, number>, pct = 10): { ok: boolean; total: number; base: number; growthPct: number; lines: string[] } {
  const sum = (r: Record<string, number>) => Object.values(r).reduce((a, b) => a + b, 0);
  const total = sum(now), base = sum(baseline);
  const growthPct = base ? ((total - base) / base) * 100 : 0;
  const lines = Object.keys({ ...baseline, ...now }).sort().map((k) => `${k}: ${baseline[k] ?? 0} -> ${now[k] ?? 0} bytes`);
  return { ok: !base || growthPct <= pct, total, base, growthPct: Math.round(growthPct * 10) / 10, lines };
}

/** Changelog entry from commit subjects (newest first), grouped by a conventional prefix when present. */
export function changelogEntry(release: string, date: string, commits: { hash: string; subject: string }[]): string {
  const groups: Record<string, string[]> = {};
  for (const c of commits) {
    const m = /^(feat|fix|perf|docs|chore|refactor|test|ci|build)(\([^)]*\))?!?:\s*(.*)$/i.exec(c.subject);
    const g = m ? ({ feat: 'Added', fix: 'Fixed', perf: 'Faster' } as Record<string, string>)[m[1].toLowerCase()] ?? 'Other' : 'Changes';
    (groups[g] ??= []).push(`- ${m ? m[3] : c.subject} (${c.hash.slice(0, 7)})`);
  }
  const order = ['Added', 'Fixed', 'Faster', 'Changes', 'Other'];
  const body = order.filter((g) => groups[g]).map((g) => `### ${g}\n${groups[g].join('\n')}`).join('\n\n');
  return `## ${date} · release ${release.slice(0, 12)}\n\n${body || '_No new commits since the previous release (configuration or rebuild only)._'}\n`;
}
