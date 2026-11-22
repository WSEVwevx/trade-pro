import { describe, expect, it } from 'vitest';
import { budgetCheck, changelogEntry, deployPlan, rollbackPlan, type DStep, type NodeView } from '../shared/ops/deploy';

const R = 'f'.repeat(64), OLD = 'e'.repeat(64);
const pair = (a: Partial<NodeView> = {}, b: Partial<NodeView> = {}): NodeView[] => [
  { node: 'a', reachable: true, role: 'primary', release: OLD, ...a },
  { node: 'b', reachable: true, role: 'standby', release: OLD, ...b },
];
const kinds = (s: DStep[]) => s.map((x) => `${x.kind}${'node' in x ? ':' + x.node : 'target' in x ? ':' + x.target : 'from' in x ? `:${x.from}>${x.to}` : ''}`);

describe('blue-green deploy plan', () => {
  it('installs on the standby first, switches, then installs on the old primary', () => {
    const p = deployPlan(pair(), R);
    expect(p.mode).toBe('blue-green');
    expect(kinds(p.steps)).toEqual(['upload:b', 'activate:b', 'check:b', 'smoke:b', 'switch:a>b', 'check:b', 'smoke:public', 'upload:a', 'activate:a', 'check:a', 'smoke:a']);
    // Nothing touches the primary before the standby has passed its smoke test.
    const firstA = p.steps.findIndex((s) => 'node' in s && s.node === 'a' && s.kind !== 'check');
    expect(firstA).toBeGreaterThan(p.steps.findIndex((s) => s.kind === 'switch'));
  });
  it('follows the roles, whichever server is primary', () => {
    const p = deployPlan(pair({ role: 'standby' }, { role: 'primary' }), R);
    expect(kinds(p.steps).slice(0, 5)).toEqual(['upload:a', 'activate:a', 'check:a', 'smoke:a', 'switch:b>a']);
  });
  it('is a no-op when both servers already run the release', () => {
    expect(deployPlan(pair({ release: R }, { release: R }), R).steps).toEqual([]);
  });
  it('refuses while both claim primary, or during a failover', () => {
    expect(deployPlan(pair({}, { role: 'primary' }), R).problems[0]).toMatch(/Both servers/);
    expect(deployPlan(pair({}, { role: 'fenced' }), R).problems[0]).toMatch(/fenced/);
    expect(deployPlan(pair({ reachable: false }, { reachable: false }), R).problems[0]).toMatch(/No server/);
  });
  it('deploys to one server with a downtime warning when the other is down', () => {
    const p = deployPlan(pair({}, { reachable: false }), R);
    expect(p.mode).toBe('single');
    expect(kinds(p.steps)).toEqual(['upload:a', 'activate:a', 'check:a', 'smoke:public']);
    expect(p.warnings[0]).toMatch(/downtime/);
  });
});

describe('rollback plan', () => {
  const plan = deployPlan(pair(), R).steps;
  const at = (i: number) => rollbackPlan(plan.slice(0, i), plan[i]);
  it('a failure before the switch rolls back the standby only: users never saw it', () => {
    expect(kinds(at(1))).toEqual(['rollback:b']);           // activate on b failed
    expect(kinds(at(3))).toEqual(['rollback:b']);           // smoke on b failed
  });
  it('a failed switch makes the old primary primary again, then restores the standby', () => {
    expect(kinds(at(4))).toEqual(['switch:b>a', 'check:a', 'rollback:b', 'check:b']);
  });
  it('a failure after the switch restores the old primary first, hands back, then the other', () => {
    expect(kinds(at(6))).toEqual(['switch:b>a', 'check:a', 'rollback:b', 'check:b']); // public smoke failed: a still has the old release
    expect(kinds(at(8))).toEqual(['rollback:a', 'check:a', 'switch:b>a', 'check:a', 'rollback:b', 'check:b']); // activate on a failed
    expect(kinds(at(10))).toEqual(['rollback:a', 'check:a', 'switch:b>a', 'check:a', 'rollback:b', 'check:b']); // smoke on a failed
  });
});

describe('bundle budget and changelog', () => {
  it('fails on more than 10% growth', () => {
    expect(budgetCheck({ 'index.js': 1000 }, { 'index.js': 1100 }).ok).toBe(true);
    const r = budgetCheck({ 'index.js': 1000 }, { 'index.js': 1000, 'chunk.js': 101 });
    expect(r.ok).toBe(false); expect(r.growthPct).toBe(10.1);
  });
  it('groups conventional commits', () => {
    const e = changelogEntry(R, '2026-11-21', [{ hash: 'abcdef123', subject: 'feat(journal): tags' }, { hash: '123456789', subject: 'fix: rounding' }, { hash: '999999999', subject: 'Phase 2' }]);
    expect(e).toContain('### Added\n- tags (abcdef1)');
    expect(e).toContain('### Fixed\n- rounding (1234567)');
    expect(e).toContain('### Changes\n- Phase 2 (9999999)');
  });
});
