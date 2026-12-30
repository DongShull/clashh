import { Proxy, ProxyGroup } from 'proxy_core';
import { DelayDisplayState } from './ProxyViewModel';

export interface HomeQuickProbeTarget {
  name: string;
  group: string;
}

export interface HomeQuickProbeState extends HomeQuickProbeTarget {
  key: string;
  state: DelayDisplayState;
  value: number;
}

/** Resolve the selected leaf through a concrete group chain. Never guess for
 * direct/reject, dynamic policies, cycles, missing or ambiguous members. */
export function resolveHomeQuickProbe(groups: ProxyGroup[], main: string, mode: string,
  proxyForGroup: (name: string, group: string) => Proxy | undefined): HomeQuickProbeTarget | undefined {
  if ((mode !== 'rule' && mode !== 'global') || main.length === 0) return undefined;
  const byName = new Map<string, ProxyGroup>();
  groups.forEach((group: ProxyGroup) => { byName.set(group.name, group); });
  const seen = new Set<string>();
  let current = main;
  while (!seen.has(current)) {
    seen.add(current);
    const group = byName.get(current);
    if (!group || !['Selector', 'URLTest', 'Fallback'].includes(group.type)) return undefined;
    const name = group.now ?? '';
    if (!name || !group.all.includes(name)) return undefined;
    // A provider leaf can share its name with a top-level group. Only the
    // current group's resolved member tells us whether to descend.
    const node = proxyForGroup(name, group.name);
    if (!node || !node.type) return undefined;
    if (Array.isArray(node.all)) {
      if (byName.get(name)?.type !== node.type) return undefined;
      current = name;
      continue;
    }
    if (['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS', 'GLOBAL'].includes(name) ||
      ['Direct', 'Reject', 'RejectDrop', 'Pass', 'PassRule', 'Compatible', 'Dns',
        'Selector', 'URLTest', 'Fallback', 'LoadBalance', 'Relay'].includes(node.type)) {
      return undefined;
    }
    return { name, group: group.name };
  }
  return undefined;
}
