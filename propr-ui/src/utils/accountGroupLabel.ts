import { formatModelName } from './modelDisplay';
/** Only server-declared routing targets get this label. Provider aliases are user-chosen. */
export function accountGroupLabel(agent: { alias: string; kind?: string; type?: string }): string | undefined {
  if (agent.kind !== 'provider_group') return undefined;
  const provider = agent.type === 'codex' ? 'Codex' : agent.type === 'claude' ? 'Claude' : agent.type;
  return provider ? `${provider} accounts (automatic)` : `${agent.alias} (automatic)`;
}

export function savedSelectionLabel(value: string) {
  const i = value.indexOf(':');
  const alias = i >= 0 ? value.slice(0, i) : value;
  const type = alias === 'accounts-codex' ? 'codex' : alias === 'accounts-claude' ? 'claude' : undefined;
  const label = type ? accountGroupLabel({ alias, kind: 'provider_group', type }) : alias;
  return i >= 0 ? `${label} - ${formatModelName(value.slice(i + 1))}` : label ?? alias;
}
