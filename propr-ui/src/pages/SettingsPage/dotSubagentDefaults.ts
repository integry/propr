import type { AgentConfig, DotSubagentDefaults } from '../../api/proprTypes';

export const DOT_SUBAGENT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

type DotDefaultsConfig = Pick<AgentConfig, 'type' | 'dotSubagentDefaults'>;

export function normalizeDotSubagentDefaults({ type, dotSubagentDefaults }: DotDefaultsConfig): DotSubagentDefaults | undefined {
  if (type !== 'dot' || !dotSubagentDefaults) return undefined;
  const model = dotSubagentDefaults.model?.trim();
  const reasoningEffort = dotSubagentDefaults.reasoningEffort;
  if (!model && !reasoningEffort) return undefined;
  return { ...(model && { model }), ...(reasoningEffort && { reasoningEffort }) };
}

/** Older clients omit the field; send an empty object only after editing both preferences away. */
export function submittedDotSubagentDefaults(config: DotDefaultsConfig): DotSubagentDefaults | undefined {
  return normalizeDotSubagentDefaults(config)
    ?? (config.type === 'dot' && config.dotSubagentDefaults !== undefined ? {} : undefined);
}

export function validateDotSubagentModel(config: DotDefaultsConfig): Record<string, string> {
  const model = normalizeDotSubagentDefaults(config)?.model;
  if (model && (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(model) || /^(?:sk-|propr_dot_|ghp_|gho_|github_pat_|xox[baprs]-)/.test(model))) {
    return { dotSubagentModel: 'Enter a lowercase model ID, not an API key. Use up to 64 letters, numbers, dots, underscores or hyphens.' };
  }
  return {};
}
