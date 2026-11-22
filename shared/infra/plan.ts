/**
 * Oracle Cloud infrastructure for Trade Pro as data: what should exist, what does exist, and the next step.
 *
 * The runner (scripts/infra.ts) reads the tenancy, asks `planInfra` for the steps, runs the first one, reads
 * again and repeats until nothing is left. Running it twice therefore changes nothing on the second run,
 * because every step is derived from what already exists, never from a script's memory.
 *
 * Hard caps (Always Free only, see docs/DECISIONS.md):
 *   - shape VM.Standard.E2.1.Micro only, at most 2 instances (Always Free allows exactly 2),
 *   - boot volumes of 50 GB (2 × 50 = 100 GB of the 200 GB Always Free block storage),
 *   - one bucket, Standard tier, with lifecycle rules so backups expire.
 * Anything else named tradepro-* is reported as a problem and nothing is created.
 */

export const FREE_SHAPE = 'VM.Standard.E2.1.Micro';
export const BOOT_GB = 50;
export const MAX_INSTANCES = 2;
export const VCN_CIDR = '10.0.0.0/16';
export const SUBNET_CIDR = '10.0.1.0/24';
export const NAMES = { vcn: 'tradepro-vcn', igw: 'tradepro-igw', subnet: 'tradepro-public', bucket: 'tradepro-backups', policy: 'tradepro-backup-lifecycle', par: 'tradepro-backup-writer', group: 'tradepro-servers' } as const;
export const NODES = ['a', 'b'] as const;
export type NodeId = (typeof NODES)[number];
export const instanceName = (n: NodeId) => `tradepro-${n}`;

export interface PortRule { protocol: '6'; source: string; tcpOptions: { destinationPortRange: { min: number; max: number } } }
export interface IcmpRule { protocol: '1'; source: string; icmpOptions: { type: number; code?: number } }
export type IngressRule = PortRule | IcmpRule;
export interface RouteRule { destination: string; destinationType: 'CIDR_BLOCK'; networkEntityId: string }
export interface LifecycleItem { name: string; action: 'DELETE'; timeAmount: number; timeUnit: 'DAYS'; isEnabled: boolean; objectNameFilter: { inclusionPrefixes: string[] } }

/**
 * Only TCP 22 (SSH, key-only), 80 (certificate challenges, redirect) and 443 are reachable from the internet.
 * The two ICMP rules are Oracle's defaults, kept so path-MTU discovery and in-network errors still work.
 */
export const INGRESS: IngressRule[] = [
  ...[22, 80, 443].map((p): PortRule => ({ protocol: '6', source: '0.0.0.0/0', tcpOptions: { destinationPortRange: { min: p, max: p } } })),
  { protocol: '1', source: '0.0.0.0/0', icmpOptions: { type: 3, code: 4 } },
  { protocol: '1', source: VCN_CIDR, icmpOptions: { type: 3 } },
];
/** Backups: hourly kept 2 days (48), daily 30 days, monthly 365 days (12). Matches decision 63. */
export const LIFECYCLE: LifecycleItem[] = [['hourly', 2], ['daily', 30], ['monthly', 365]].map(([p, d]) => ({
  name: `tradepro-${p}`, action: 'DELETE', timeAmount: d as number, timeUnit: 'DAYS', isEnabled: true, objectNameFilter: { inclusionPrefixes: [`${p}/`] },
}));
/** Object Storage needs permission to delete objects on its own for lifecycle rules to run. */
export const lifecycleStatement = (region: string, compartment: 'tenancy' | string) =>
  `Allow service objectstorage-${region} to manage object-family in ${compartment === 'tenancy' ? 'tenancy' : `compartment id ${compartment}`}`;

/** Fencing: the servers (and only instances in the Trade Pro compartment) may read and power instances there. */
export const groupRule = (compartment: string) => `ALL {instance.compartment.id = '${compartment}'}`;
export const fenceStatement = (compartment: 'tenancy' | string) =>
  `Allow dynamic-group ${NAMES.group} to use instance-family in ${compartment === 'tenancy' ? 'tenancy' : `compartment id ${compartment}`} where any {request.permission='INSTANCE_POWER_ACTIONS', request.permission='INSTANCE_READ', request.permission='INSTANCE_INSPECT'}`;

export interface Instance { id: string; name: string; state: string; shape: string; publicIp: string | null; bootGb: number | null }
export interface Actual {
  vcn: { id: string; defaultRouteTableId: string; defaultSecurityListId: string } | null;
  igw: { id: string } | null;
  routeRules: RouteRule[];
  ingress: IngressRule[];
  subnet: { id: string } | null;
  /** Every non-terminated instance in the compartment whose name starts with tradepro-. */
  instances: Instance[];
  bucket: boolean;
  lifecycle: LifecycleItem[];
  policyStatements: string[] | null;
  /** Matching rule of the tradepro-servers dynamic group, or null if it does not exist. */
  groupRule: string | null;
}
export interface Config { region: string; compartment: string; compartmentIsTenancy: boolean; nodes: NodeId[] }

export type Step =
  | { kind: 'create-vcn' }
  | { kind: 'create-igw'; vcnId: string }
  | { kind: 'set-routes'; routeTableId: string; rules: RouteRule[] }
  | { kind: 'set-ingress'; securityListId: string; ingress: IngressRule[] }
  | { kind: 'create-subnet'; vcnId: string; routeTableId: string; securityListId: string }
  | { kind: 'launch'; node: NodeId; subnetId: string }
  | { kind: 'start'; node: NodeId; instanceId: string }
  | { kind: 'create-bucket' }
  | { kind: 'set-lifecycle'; items: LifecycleItem[] }
  | { kind: 'set-group'; rule: string; exists: boolean }
  | { kind: 'create-policy'; statements: string[] };

const live = (i: Instance) => !['TERMINATED', 'TERMINATING'].includes(i.state);
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** A canonical form of ingress rules, so order and absent optional fields don't count as drift. */
export const ruleKey = (r: IngressRule) => r.protocol === '6'
  ? `tcp ${r.source} ${r.tcpOptions?.destinationPortRange?.min}-${r.tcpOptions?.destinationPortRange?.max}`
  : r.protocol === '1' ? `icmp ${r.source} ${r.icmpOptions?.type}/${r.icmpOptions?.code ?? '*'}` : `other ${(r as { protocol: string }).protocol} ${(r as { source: string }).source}`;
const rulesOf = (r: IngressRule[]) => r.map(ruleKey).sort().join('|');

export interface Plan { steps: Step[]; problems: string[] }

/** The steps that move `actual` to the desired state, in dependency order. Empty steps = nothing to do. */
export function planInfra(cfg: Config, a: Actual): Plan {
  const problems: string[] = [];
  const mine = a.instances.filter(live);
  for (const i of mine) {
    if (i.shape !== FREE_SHAPE) problems.push(`${i.name} uses shape ${i.shape}, which is not Always Free. Nothing will be created until it is removed.`);
    if (!NODES.some((n) => instanceName(n) === i.name)) problems.push(`Unexpected instance ${i.name}. Only tradepro-a and tradepro-b are managed.`);
  }
  for (const n of NODES) if (mine.filter((i) => i.name === instanceName(n)).length > 1) problems.push(`More than one ${instanceName(n)} exists.`);
  if (mine.length > MAX_INSTANCES) problems.push(`${mine.length} Trade Pro instances exist; Always Free allows ${MAX_INSTANCES}.`);
  if (problems.length) return { steps: [], problems };

  const steps: Step[] = [];
  if (!a.vcn) return { steps: [{ kind: 'create-vcn' }], problems };
  if (!a.igw) steps.push({ kind: 'create-igw', vcnId: a.vcn.id });
  else {
    const rules: RouteRule[] = [{ destination: '0.0.0.0/0', destinationType: 'CIDR_BLOCK', networkEntityId: a.igw.id }];
    if (!sameJson(a.routeRules, rules)) steps.push({ kind: 'set-routes', routeTableId: a.vcn.defaultRouteTableId, rules });
  }
  if (rulesOf(a.ingress) !== rulesOf(INGRESS)) steps.push({ kind: 'set-ingress', securityListId: a.vcn.defaultSecurityListId, ingress: INGRESS });
  if (!a.subnet) steps.push({ kind: 'create-subnet', vcnId: a.vcn.id, routeTableId: a.vcn.defaultRouteTableId, securityListId: a.vcn.defaultSecurityListId });
  else for (const n of cfg.nodes) if (!mine.some((i) => i.name === instanceName(n))) steps.push({ kind: 'launch', node: n, subnetId: a.subnet.id });
  // A stopped server (fenced after a failover, or stopped by Oracle) is started again. It boots fenced and
  // rejoins as standby once it sees the newer primary, so starting it can never create a second writer.
  for (const n of cfg.nodes) { const i = mine.find((x) => x.name === instanceName(n) && x.state === 'STOPPED'); if (i) steps.push({ kind: 'start', node: n, instanceId: i.id }); }

  const where = cfg.compartmentIsTenancy ? 'tenancy' : cfg.compartment;
  const rule = groupRule(cfg.compartment);
  if (a.groupRule !== rule) steps.push({ kind: 'set-group', rule, exists: a.groupRule !== null });
  const statements = [lifecycleStatement(cfg.region, where), fenceStatement(where)];
  if (!a.policyStatements || statements.some((x) => !a.policyStatements!.includes(x))) steps.push({ kind: 'create-policy', statements });
  if (!a.bucket) steps.push({ kind: 'create-bucket' });
  else if (!sameJson(normLifecycle(a.lifecycle), normLifecycle(LIFECYCLE))) steps.push({ kind: 'set-lifecycle', items: LIFECYCLE });
  return { steps, problems };
}

function normLifecycle(items: LifecycleItem[]) {
  return [...items].map((i) => ({ name: i.name, action: i.action, timeAmount: i.timeAmount, timeUnit: String(i.timeUnit).toUpperCase(), isEnabled: i.isEnabled, prefixes: [...(i.objectNameFilter?.inclusionPrefixes ?? [])].sort() })).sort((x, y) => x.name.localeCompare(y.name));
}

/** One-line description of a step, for the run log. */
export function describeStep(s: Step): string {
  switch (s.kind) {
    case 'create-vcn': return `create network ${NAMES.vcn} (${VCN_CIDR})`;
    case 'create-igw': return `create internet gateway ${NAMES.igw}`;
    case 'set-routes': return 'route 0.0.0.0/0 through the internet gateway';
    case 'set-ingress': return 'allow only TCP 22, 80 and 443 from the internet';
    case 'create-subnet': return `create public subnet ${NAMES.subnet} (${SUBNET_CIDR})`;
    case 'launch': return `launch ${instanceName(s.node)} (${FREE_SHAPE}, Ubuntu 24.04, ${BOOT_GB} GB boot volume)`;
    case 'start': return `start ${instanceName(s.node)} (it was stopped)`;
    case 'create-bucket': return `create bucket ${NAMES.bucket} (Standard tier)`;
    case 'set-lifecycle': return 'set backup expiry: hourly 2 days, daily 30 days, monthly 365 days';
    case 'set-group': return `${s.exists ? 'update' : 'create'} dynamic group ${NAMES.group} (the two servers, for fencing)`;
    case 'create-policy': return `allow Object Storage to expire backups and each server to stop the other (policy ${NAMES.policy})`;
  }
}

/** Applies steps until none are left. `read` and `exec` talk to the cloud (or a fake in tests). */
export async function converge(cfg: Config, io: { read: () => Promise<Actual>; exec: (s: Step) => Promise<void>; log?: (line: string) => void }, maxSteps = 20): Promise<{ ran: Step[]; problems: string[] }> {
  const ran: Step[] = [];
  for (let i = 0; i < maxSteps; i++) {
    const p = planInfra(cfg, await io.read());
    if (p.problems.length) return { ran, problems: p.problems };
    if (!p.steps.length) return { ran, problems: [] };
    io.log?.(`→ ${describeStep(p.steps[0])}`);
    await io.exec(p.steps[0]);
    ran.push(p.steps[0]);
  }
  return { ran, problems: [`Still not converged after ${maxSteps} steps; the last read did not reflect the changes.`] };
}
