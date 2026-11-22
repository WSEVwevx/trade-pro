/** Failover state machine: single writer under every interleaving we can think of. */
import { describe, expect, it } from 'vitest';
import { FAIL_AFTER_MS, RESUME_WINDOW_MS, SYNC_WINDOW_MS, bootRole, decide, fenced, initialState, takeoverBlock, type NodeState, type Observation, type Role } from '../shared/ops/failover';

const opts = (node: 'a' | 'b', canFence = true) => ({ peerConfigured: true, node, canFence });
const up = (role: Role, epoch: number): Observation => ({ ok: true, role, epoch });
const down: Observation = { ok: false, error: 'timeout' };
const kinds = (a: { kind: string }[]) => a.map((x) => x.kind);

/** Runs ticks every 10 s with the same observation until `ms` has passed. */
function run(s: NodeState, obs: Observation, from: number, ms: number, node: 'a' | 'b', canFence = true) {
  const all: { kind: string }[] = [];
  for (let t = from; t <= from + ms; t += 10_000) { const r = decide(s, obs, t, opts(node, canFence)); s = r.state; all.push(...r.actions); }
  return { s, all };
}

describe('failover', () => {
  it('standby does nothing while the primary answers', () => {
    const r = run(initialState('standby', 3), up('primary', 3), 0, 600_000, 'b');
    expect(r.all).toEqual([]);
    expect(r.s.role).toBe('standby');
  });

  it('standby fences, then promotes, then repoints DNS after 2 minutes of failed checks', () => {
    let { s, all } = run(initialState('standby', 3), down, 0, FAIL_AFTER_MS - 10_000, 'b');
    expect(all).toEqual([]);
    let r = decide(s, down, FAIL_AFTER_MS, opts('b'));
    expect(kinds(r.actions)).toEqual(['log', 'fence-peer']);
    s = fenced(r.state, true);
    r = decide(s, down, FAIL_AFTER_MS + 10_000, opts('b'));
    expect(kinds(r.actions)).toEqual(['promote', 'repoint-dns', 'alert']);
    expect(r.state).toMatchObject({ role: 'primary', epoch: 4 });
    all = r.actions;
    expect((all[0] as unknown as { epoch: number }).epoch).toBe(4);
  });

  it('never promotes when the fence fails; retries each minute and alerts once', () => {
    let s = decide(run(initialState('standby', 1), down, 0, FAIL_AFTER_MS - 10_000, 'b').s, down, FAIL_AFTER_MS, opts('b')).state;
    s = fenced(s, false);
    // Every retried fence fails too.
    const r = { s, all: [] as { kind: string }[] };
    for (let t = FAIL_AFTER_MS + 10_000; t <= FAIL_AFTER_MS + 310_000; t += 10_000) {
      const d = decide(r.s, down, t, opts('b'));
      r.s = d.actions.some((x) => x.kind === 'fence-peer') ? fenced(d.state, false) : d.state;
      r.all.push(...d.actions);
    }
    expect(r.s.role).toBe('standby');
    expect(kinds(r.all).filter((k) => k === 'promote')).toEqual([]);
    expect(r.all.filter((a) => a.kind === 'alert')).toHaveLength(1);
    expect(kinds(r.all).filter((k) => k === 'fence-peer').length).toBeGreaterThanOrEqual(4);
  });

  it('without fencing configured it refuses to take over and says what to do', () => {
    const r = run(initialState('standby', 1), down, 0, 600_000, 'b', false);
    expect(r.s.role).toBe('standby');
    expect(r.all.filter((a) => a.kind === 'alert').map((a) => (a as unknown as { text: string }).text)[0]).toMatch(/will not take over/);
  });

  it('a primary that loses the standby keeps running and alerts once', () => {
    const r = run(initialState('primary', 2), down, 0, 900_000, 'a');
    expect(r.s.role).toBe('primary');
    expect(r.all.filter((a) => a.kind === 'alert')).toHaveLength(1);
  });

  it('an old primary that comes back after a failover steps down (boots fenced, sees newer epoch)', () => {
    const boot = bootRole({ role: 'primary', epoch: 3 }, 'a', true);
    expect(boot.role).toBe('fenced');
    const r = decide(initialState(boot.role, boot.epoch), up('primary', 4), 0, opts('a'));
    expect(r.state).toMatchObject({ role: 'standby', epoch: 4 });
    expect(kinds(r.actions)).toEqual(['demote']);
  });

  it('a primary rebooting while the standby is up resumes as primary (peer confirms it is not writing)', () => {
    const boot = bootRole({ role: 'primary', epoch: 5 }, 'b', true);
    const r = decide(initialState(boot.role, boot.epoch), up('standby', 5), 0, opts('b'));
    expect(r.state).toMatchObject({ role: 'primary', epoch: 6 });
  });

  it('fresh install: node a becomes primary once b answers as standby; b stays standby', () => {
    const a = bootRole(null, 'a', true), b = bootRole(null, 'b', true);
    expect(decide(initialState(a.role, a.epoch), up(b.role, b.epoch), 0, opts('a')).state.role).toBe('primary');
    expect(decide(initialState(b.role, b.epoch), up(a.role, a.epoch), 0, opts('b')).state.role).toBe('standby');
  });

  it('two primaries (should never happen): exactly one steps down', () => {
    const ra = decide(initialState('primary', 7), up('primary', 7), 0, opts('a'));
    const rb = decide(initialState('primary', 7), up('primary', 7), 0, opts('b'));
    expect([ra.state.role, rb.state.role]).toEqual(['primary', 'standby']);
    expect(kinds(rb.actions)).toContain('alert');
    expect(decide(initialState('primary', 7), up('primary', 8), 0, opts('a')).state.role).toBe('standby');
  });

  it('a new server without data never fences or promotes, whatever it sees', () => {
    const o = { peerConfigured: true, node: 'a' as const, canFence: true, hasData: false };
    for (const role of ['standby', 'fenced'] as const) {
      let s = initialState(role, 0);
      for (let t = 0; t < 1_800_000; t += 10_000) { const r = decide(s, down, t, o); s = r.state; expect(kinds(r.actions)).not.toContain('fence-peer'); expect(kinds(r.actions)).not.toContain('promote'); }
      expect(decide(s, up('standby', 0), 0, o).state.role).toBe(role);
      expect(decide(s, { ok: true, role: 'standby', epoch: 0, hasData: false }, 0, o).state.role).toBe(role);
    }
  });

  it('when nobody is primary the server with data wins, even against a rebuilt server with the preferred name', () => {
    const r = decide(initialState('standby', 4), { ok: true, role: 'fenced', epoch: 4, hasData: false }, 0, { ...opts('b'), hasData: true });
    expect(r.state).toMatchObject({ role: 'primary', epoch: 5 });
    // With data on both, the newer epoch still wins.
    expect(decide(initialState('standby', 4), { ok: true, role: 'fenced', epoch: 5, hasData: true }, 0, { ...opts('b'), hasData: true }).state.role).toBe('standby');
  });

  it('a server whose data may be old does not fence or promote; it alerts once', () => {
    let s = initialState('standby', 3); const all: string[] = [];
    for (let t = 0; t < 900_000; t += 10_000) { const r = decide(s, down, t, { ...opts('b'), hasData: true, blocked: 'its copy is old' }); s = r.state; all.push(...kinds(r.actions)); }
    expect(all).toEqual(['alert']);
  });

  it('takeoverBlock: data must be recent enough to promote', () => {
    const base = { role: 'standby' as Role, hasData: true, lastSyncedAt: 1_000_000, peerDownSince: 1_010_000, downBeforeBootMs: null };
    expect(takeoverBlock(base)).toBeNull();
    expect(takeoverBlock({ ...base, hasData: false })).toMatch(/no copy/);
    expect(takeoverBlock({ ...base, lastSyncedAt: null })).toMatch(/not confirmed/);
    expect(takeoverBlock({ ...base, peerDownSince: 1_000_000 + SYNC_WINDOW_MS + 1 })).toMatch(/last confirmed/);
    const f = { ...base, role: 'fenced' as Role };
    expect(takeoverBlock({ ...f, downBeforeBootMs: 30_000 })).toBeNull();
    expect(takeoverBlock({ ...f, downBeforeBootMs: RESUME_WINDOW_MS + 1 })).toMatch(/newer data/);
    expect(takeoverBlock(f)).toMatch(/cannot tell/);
    expect(RESUME_WINDOW_MS).toBeLessThan(FAIL_AFTER_MS); // else an ex-primary could resume after the peer took over
  });

  it('simulated runs never have two writers at once', () => {
    // Random partitions and crashes; each node only sees the other's last real state.
    let seed = 42; const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    for (let trial = 0; trial < 200; trial++) {
      const n = { a: initialState('primary', 1), b: initialState('standby', 1) } as Record<'a' | 'b', NodeState>;
      const alive = { a: true, b: true }; let link = true; let fenceWorks = rnd() > 0.3;
      for (let t = 0; t < 1_800_000; t += 10_000) {
        if (rnd() < 0.02) alive.a = !alive.a;
        if (rnd() < 0.02) link = !link;
        if (rnd() < 0.01) fenceWorks = !fenceWorks;
        for (const me of ['a', 'b'] as const) {
          if (!alive[me]) continue;
          const other = me === 'a' ? 'b' : 'a';
          const obs: Observation = alive[other] && link ? up(n[other].role, n[other].epoch) : down;
          const r = decide(n[me], obs, t, opts(me));
          n[me] = r.state;
          if (r.actions.some((x) => x.kind === 'fence-peer')) {
            // Fencing stops the peer's VM if the cloud API works.
            if (fenceWorks) { alive[other] = false; n[other] = { ...n[other], role: 'fenced' }; }
            n[me] = fenced(n[me], fenceWorks);
          }
          if (alive[other] === false && n[other].role === 'primary') n[other] = { ...n[other] };
        }
        const writers = (['a', 'b'] as const).filter((x) => alive[x] && n[x].role === 'primary');
        expect(writers.length).toBeLessThanOrEqual(1);
      }
    }
  });
});
