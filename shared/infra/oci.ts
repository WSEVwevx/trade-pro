/**
 * Translation between the OCI CLI's JSON (kebab-case output, camelCase input) and the planner's types.
 * Pure: scripts/infra.ts runs the CLI; tests feed recorded output shapes.
 */
import { BOOT_GB, FREE_SHAPE, NAMES, SUBNET_CIDR, VCN_CIDR, instanceName, type IngressRule, type Instance, type LifecycleItem, type RouteRule, type Step } from './plan';

type J = Record<string, unknown>;
const arr = (x: unknown): J[] => (Array.isArray(x) ? (x as J[]) : []);
const s = (x: unknown) => (typeof x === 'string' ? x : '');

export function routeRulesFrom(rt: J): RouteRule[] {
  return arr(rt['route-rules']).map((r) => ({ destination: s(r.destination), destinationType: (s(r['destination-type']) || 'CIDR_BLOCK') as 'CIDR_BLOCK', networkEntityId: s(r['network-entity-id']) }));
}

export function ingressFrom(sl: J): IngressRule[] {
  return arr(sl['ingress-security-rules']).map((r): IngressRule => {
    const tcp = r['tcp-options'] as J | null, icmp = r['icmp-options'] as J | null;
    if (s(r.protocol) === '6') { const pr = (tcp?.['destination-port-range'] ?? {}) as J; return { protocol: '6', source: s(r.source), tcpOptions: { destinationPortRange: { min: Number(pr.min), max: Number(pr.max) } } }; }
    if (s(r.protocol) === '1') return { protocol: '1', source: s(r.source), icmpOptions: { type: Number(icmp?.type), ...(icmp?.code != null ? { code: Number(icmp.code) } : {}) } };
    return { protocol: s(r.protocol), source: s(r.source) } as unknown as IngressRule;
  });
}

export function lifecycleFrom(p: J | null): LifecycleItem[] {
  return arr(p?.items).map((i) => ({
    name: s(i.name), action: 'DELETE', timeAmount: Number(i['time-amount']), timeUnit: String(i['time-unit']).toUpperCase() as 'DAYS', isEnabled: i['is-enabled'] === true,
    objectNameFilter: { inclusionPrefixes: arr((i['object-name-filter'] as J | null)?.['inclusion-prefixes']).map(String) },
  }));
}

export function instancesFrom(list: J[], ips: Record<string, string | null>): Instance[] {
  return list.filter((i) => s(i['display-name']).startsWith('tradepro-')).map((i) => ({
    id: s(i.id), name: s(i['display-name']), state: s(i['lifecycle-state']), shape: s(i.shape), publicIp: ips[s(i.id)] ?? null, bootGb: null,
  }));
}

/** Context the runner resolves once per step (ids that the planner does not track). */
export interface LaunchCtx { availabilityDomain: string; imageId: string; sshKeyFile: string; userDataFile: string }

/** The OCI CLI arguments for one step. JSON arguments are camelCase, as the CLI expects for complex input. */
export function argsFor(step: Step, c: { compartment: string; tenancy: string; namespace: string }, launch?: LaunchCtx): string[][] {
  const C = ['--compartment-id', c.compartment];
  switch (step.kind) {
    case 'create-vcn': return [['network', 'vcn', 'create', ...C, '--cidr-blocks', JSON.stringify([VCN_CIDR]), '--display-name', NAMES.vcn, '--dns-label', 'tradepro', '--wait-for-state', 'AVAILABLE']];
    case 'create-igw': return [['network', 'internet-gateway', 'create', ...C, '--vcn-id', step.vcnId, '--is-enabled', 'true', '--display-name', NAMES.igw, '--wait-for-state', 'AVAILABLE']];
    case 'set-routes': return [['network', 'route-table', 'update', '--rt-id', step.routeTableId, '--route-rules', JSON.stringify(step.rules), '--force', '--wait-for-state', 'AVAILABLE']];
    case 'set-ingress': return [['network', 'security-list', 'update', '--security-list-id', step.securityListId, '--ingress-security-rules', JSON.stringify(step.ingress), '--egress-security-rules', JSON.stringify([{ destination: '0.0.0.0/0', protocol: 'all' }]), '--force', '--wait-for-state', 'AVAILABLE']];
    case 'create-subnet': return [['network', 'subnet', 'create', ...C, '--vcn-id', step.vcnId, '--cidr-block', SUBNET_CIDR, '--display-name', NAMES.subnet, '--dns-label', 'pub', '--route-table-id', step.routeTableId, '--security-list-ids', JSON.stringify([step.securityListId]), '--wait-for-state', 'AVAILABLE']];
    case 'launch': {
      if (!launch) throw new Error('launch needs an availability domain and an image');
      return [['compute', 'instance', 'launch', ...C, '--availability-domain', launch.availabilityDomain, '--shape', FREE_SHAPE, '--image-id', launch.imageId, '--subnet-id', step.subnetId,
        '--display-name', instanceName(step.node), '--hostname-label', instanceName(step.node), '--assign-public-ip', 'true', '--boot-volume-size-in-gbs', String(BOOT_GB),
        '--ssh-authorized-keys-file', launch.sshKeyFile, '--user-data-file', launch.userDataFile, '--wait-for-state', 'RUNNING']];
    }
    case 'start': return [['compute', 'instance', 'action', '--instance-id', step.instanceId, '--action', 'START', '--wait-for-state', 'RUNNING', '--max-wait-seconds', '600']];
    case 'create-bucket': return [['os', 'bucket', 'create', ...C, '--namespace-name', c.namespace, '--name', NAMES.bucket, '--storage-tier', 'Standard']];
    case 'set-lifecycle': return [['os', 'object-lifecycle-policy', 'put', '--namespace-name', c.namespace, '--bucket-name', NAMES.bucket, '--items', JSON.stringify(step.items), '--force']];
    case 'set-group': return step.exists ? [] : [['iam', 'dynamic-group', 'create', '--name', NAMES.group, '--description', 'Trade Pro servers (fencing each other)', '--matching-rule', step.rule]];
    case 'create-policy': return [['iam', 'policy', 'create', '--compartment-id', c.tenancy, '--name', NAMES.policy, '--description', 'Lets Object Storage expire Trade Pro backups (lifecycle rules)', '--statements', JSON.stringify(step.statements)]];
  }
}
