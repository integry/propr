/** Only server-declared routing targets get this label. Provider aliases are user-chosen. */
export function accountGroupLabel(agent: { alias: string; kind?: string; type?: string }): string | undefined {
  if (agent.kind !== 'provider_group') return undefined;
  const provider = agent.type === 'codex' ? 'Codex' : agent.type === 'claude' ? 'Claude' : agent.type;
  return provider ? `${provider} accounts (automatic)` : `${agent.alias} (automatic)`;
}
