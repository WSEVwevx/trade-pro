/** Infrastructure planner: converges from nothing, second run is a no-op, refuses anything not Always Free. */
import { describe, expect, it } from 'vitest';
import { FREE_SHAPE, INGRESS, LIFECYCLE, converge, instanceName, lifecycleStatement, planInfra, type Actual, type Config, type Step , fenceStatement} from '../shared/infra/plan';

const cfg: Config = { region: 'eu-frankfurt-1', compartment: 'ocid1.tenancy.oc1..x', compartmentIsTenancy: true, nodes: ['a', 'b'] };

/** An in-memory tenancy that applies steps the way OCI would. */
function fakeCloud(start?: Partial<Actual>) {
  const s: Actual = { vcn: null, igw: null, routeRules: [], ingress: [{ protocol: '6', source: '0.0.0.0/0', tcpOptions: { destinationPortRange: { min: 22, max: 22 } } }], subnet: null, instances: [], bucket: false, lifecycle: [], policyStatements: null, groupRule: null, ...start };
  let n = 0;
  const calls: Step['kind'][] = [];
  return {
    state: s, calls,
    read: async () => structuredClone(s),
    exec: async (st: Step) => {
      calls.push(st.kind);
      switch (st.kind) {
        case 'create-vcn': s.vcn = { id: `vcn${++n}`, defaultRouteTableId: 'rt1', defaultSecurityListId: 'sl1' }; break;
        case 'create-igw': s.igw = { id: `igw${++n}` }; break;
        case 'set-routes': s.routeRules = st.rules; break;
        case 'set-ingress': s.ingress = st.ingress; break;
        case 'create-subnet': s.subnet = { id: `sub${++n}` }; break;
        case 'launch': s.instances.push({ id: `inst${++n}`, name: instanceName(st.node), state: 'RUNNING', shape: FREE_SHAPE, publicIp: `130.61.0.${n}`, bootGb: 50 }); break;
        case 'create-bucket': s.bucket = true; break;
        case 'set-lifecycle': s.lifecycle = st.items; break;
        case 'create-policy': s.policyStatements = st.statements; break;
        case 'set-group': s.groupRule = st.rule; break;
        case 'start': s.instances.find((i) => i.id === st.instanceId)!.state = 'RUNNING'; break;
      }
    },
  };
}

describe('infrastructure planner', () => {
  it('builds everything from an empty tenancy, then a second run changes nothing', async () => {
    const c = fakeCloud();
    const first = await converge(cfg, c);
    expect(first.problems).toEqual([]);
    expect(first.ran.map((s) => s.kind)).toEqual(['create-vcn', 'create-igw', 'set-routes', 'set-ingress', 'create-subnet', 'launch', 'launch', 'set-group', 'create-policy', 'create-bucket', 'set-lifecycle']);
    expect(c.state.ingress).toEqual(INGRESS);
    expect(c.state.policyStatements).toEqual([lifecycleStatement('eu-frankfurt-1', 'tenancy'), fenceStatement('tenancy')]);
    const second = await converge(cfg, c);
    expect(second).toEqual({ ran: [], problems: [] });
  });
  it('recreating one server only launches that server', async () => {
    const c = fakeCloud();
    await converge(cfg, c);
    c.state.instances = c.state.instances.map((i) => (i.name === 'tradepro-b' ? { ...i, state: 'TERMINATED' } : i));
    const r = await converge(cfg, c);
    expect(r.ran).toEqual([{ kind: 'launch', node: 'b', subnetId: c.state.subnet!.id }]);
  });
  it('repairs drift: an extra open port or a changed expiry rule is put back', async () => {
    const c = fakeCloud();
    await converge(cfg, c);
    c.state.ingress = [...INGRESS, { protocol: '6', source: '0.0.0.0/0', tcpOptions: { destinationPortRange: { min: 8787, max: 8787 } } }];
    c.state.lifecycle = LIFECYCLE.map((i) => (i.name === 'tradepro-hourly' ? { ...i, timeAmount: 1 } : i));
    expect((await converge(cfg, c)).ran.map((s) => s.kind)).toEqual(['set-ingress', 'set-lifecycle']);
  });
  it('refuses to create anything when a non-free shape or a third instance exists', () => {
    const base = { vcn: null, igw: null, routeRules: [], ingress: [], subnet: null, bucket: false, lifecycle: [], policyStatements: null, groupRule: null };
    const paid = planInfra(cfg, { ...base, instances: [{ id: '1', name: 'tradepro-a', state: 'RUNNING', shape: 'VM.Standard.E4.Flex', publicIp: null, bootGb: 50 }] });
    expect(paid.steps).toEqual([]);
    expect(paid.problems[0]).toContain('not Always Free');
    const three = planInfra(cfg, { ...base, instances: ['a', 'b', 'c'].map((x) => ({ id: x, name: `tradepro-${x}`, state: 'RUNNING', shape: FREE_SHAPE, publicIp: null, bootGb: 50 })) });
    expect(three.steps).toEqual([]);
    expect(three.problems.join(' ')).toMatch(/Unexpected instance tradepro-c/);
  });
  it('a compartment other than the tenancy gets a compartment-scoped policy', () => {
    expect(lifecycleStatement('us-ashburn-1', 'ocid1.compartment.oc1..abc')).toBe('Allow service objectstorage-us-ashburn-1 to manage object-family in compartment id ocid1.compartment.oc1..abc');
  });
  it('starts a stopped (fenced) server again, and only that', async () => {
    const c = fakeCloud();
    await converge(cfg, c);
    c.state.instances[0].state = 'STOPPED';
    const r = await converge(cfg, c);
    expect(r.ran).toEqual([{ kind: 'start', node: 'a', instanceId: c.state.instances[0].id }]);
    expect(c.state.instances.every((i) => i.state === 'RUNNING')).toBe(true);
  });
});
