import type { AgentType } from './modelDefinitions.js';

export const REASONING_LEVELS = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'ultracode',
  'auto',
] as const;

export type ReasoningLevel = typeof REASONING_LEVELS[number];
export type ModelReasoningLevel = ReasoningLevel | '';

export const CODEX_REASONING_LEVELS = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
] as const satisfies readonly ReasoningLevel[];

export const CLAUDE_REASONING_LEVELS = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultracode',
  'auto',
] as const satisfies readonly ReasoningLevel[];

// Pi clamps a requested thinking level to what the selected model supports.
export const PI_REASONING_LEVELS = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const satisfies readonly ReasoningLevel[];

export function isReasoningLevel(value: string): value is ReasoningLevel {
  return (REASONING_LEVELS as readonly string[]).includes(value);
}

export function normalizeModelReasoningLevel(raw: string): ModelReasoningLevel | null {
  const trimmed = raw.trim();
  if (trimmed === '') return raw.length === 0 ? '' : null;
  const normalized = trimmed.toLowerCase();
  return isReasoningLevel(normalized) ? normalized : null;
}

export type ReasoningLevelLabel = string | { name?: string | null } | null | undefined;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const REASONING_LEVEL_LABEL_PATTERN = new RegExp(`^level-(${REASONING_LEVELS.map(escapeRegExp).join('|')})$`, 'i');
const REASONING_LEVEL_LABEL_PRIORITY = [
  'ultracode',
  'ultra',
  'max',
  'xhigh',
  'high',
  'medium',
  'low',
  'auto',
] as const satisfies readonly ReasoningLevel[];

function getLabelName(label: ReasoningLevelLabel): string | null {
  if (typeof label === 'string') return label;
  if (label && typeof label.name === 'string') return label.name;
  return null;
}

export function isReasoningLevelLabel(label: ReasoningLevelLabel): boolean {
  const labelName = getLabelName(label);
  return labelName !== null && REASONING_LEVEL_LABEL_PATTERN.test(labelName);
}

export function parseReasoningLevelFromLabels(labels: readonly ReasoningLevelLabel[]): ReasoningLevel | undefined {
  const matchedLevels = new Set<ReasoningLevel>();

  for (const label of labels) {
    const labelName = getLabelName(label);
    if (!labelName) continue;

    const match = labelName.match(REASONING_LEVEL_LABEL_PATTERN);
    if (match) matchedLevels.add(match[1].toLowerCase() as ReasoningLevel);
  }

  return REASONING_LEVEL_LABEL_PRIORITY.find(level => matchedLevels.has(level));
}

export function getReasoningLevelsForAgentType(agentType: AgentType, model?: string): readonly ReasoningLevel[] {
  if (agentType === 'codex') return CODEX_REASONING_LEVELS;
  if (agentType === 'claude') return CLAUDE_REASONING_LEVELS;
  if (agentType === 'pi') return PI_REASONING_LEVELS;
  if (agentType === 'antigravity') {
    if (model?.includes('gpt-oss-120b')) return ['medium'];
    // Antigravity CLI serves Gemini 4 Hydrogen, Neon and Helium at XHigh too.
    if (model?.includes('gemini-4-hydrogen') || model?.includes('gemini-4-neon') || model?.replace(/^antigravity:/, '') === 'antigravity-gemini-helium') return ['low', 'medium', 'high', 'xhigh'];
    return ['low', 'medium', 'high'];
  }
  return [];
}

export function isReasoningLevelSupportedByAgentType(
  agentType: AgentType,
  level: ReasoningLevel
): boolean {
  return getReasoningLevelsForAgentType(agentType).includes(level);
}
