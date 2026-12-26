import { isAccountGroupProvider } from '@propr/shared';
import type { AgentConfig } from '../../api/proprApi';
import { accountProviderName } from '../../utils/accountGroupLabel';

const names = new Intl.Collator('en', { sensitivity: 'base', numeric: true });
const compareName = (a: string, b: string) => names.compare(a, b) || a.localeCompare(b, 'en');

export interface ProviderSection {
  provider: AgentConfig['type'];
  agents: AgentConfig[];
}

/** Presentation order only. The stored agent array and its routing semantics are never changed. */
export function providerAccountSections(agents: AgentConfig[], savedProviders: readonly string[] = []): ProviderSection[] {
  const members = new Map<AgentConfig['type'], AgentConfig[]>();
  for (const agent of agents) {
    const group = members.get(agent.type) ?? [];
    group.push(agent);
    members.set(agent.type, group);
  }
  // An old automatic route still needs an off switch if members have been removed.
  for (const provider of savedProviders) {
    if (isAccountGroupProvider(provider) && !members.has(provider)) members.set(provider, []);
  }
  return [...members].map(([provider, group]) => ({
    provider,
    agents: group.sort((a, b) => compareName(a.alias, b.alias) || compareName(a.id, b.id)),
  })).sort((a, b) => compareName(accountProviderName(a.provider), accountProviderName(b.provider)));
}
