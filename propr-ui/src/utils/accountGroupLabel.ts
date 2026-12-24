import { AGENT_DISPLAY, GROUPABLE_ACCOUNT_PROVIDERS, providerAccountAlias, type AgentType } from '@propr/shared';
import { formatModelName } from './modelDisplay';

export function accountProviderName(type: string): string {
  return type === 'codex' ? 'Codex' : AGENT_DISPLAY[type as AgentType]?.label ?? type;
}

export function groupProviderFromAlias(alias: string) {
  return GROUPABLE_ACCOUNT_PROVIDERS.find(provider => providerAccountAlias(provider) === alias);
}

export function unavailableAccountName(id: string): string {
  const type = GROUPABLE_ACCOUNT_PROVIDERS.find(provider => id === `provider-accounts/${provider}`);
  return type ? `${accountProviderName(type)} accounts` : 'Unavailable account';
}

/** Only server-declared routing targets get this label. Provider aliases are user-chosen. */
export function accountGroupLabel(agent: { alias: string; kind?: string; type?: string }): string | undefined {
  if (agent.kind !== 'provider_group') return undefined;
  const provider = agent.type ? accountProviderName(agent.type) : undefined;
  return provider ? `${provider} accounts (automatic)` : `${agent.alias} (automatic)`;
}

export function savedSelectionLabel(value: string) {
  const i = value.indexOf(':');
  const alias = i >= 0 ? value.slice(0, i) : value;
  const type = groupProviderFromAlias(alias);
  const label = type ? accountGroupLabel({ alias, kind: 'provider_group', type }) : alias;
  return i >= 0 ? `${label} - ${formatModelName(value.slice(i + 1))}` : label ?? alias;
}
