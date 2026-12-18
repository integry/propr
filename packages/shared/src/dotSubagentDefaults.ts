import { CODEX_MODELS } from './modelDefinitions.js';

/** Advisory preferences for child work. They do not change the root Dot's model. */
export const DOT_SUBAGENT_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
export type DotSubagentReasoningEffort = typeof DOT_SUBAGENT_REASONING_EFFORTS[number];
export interface DotSubagentDefaults {
    model?: string;
    reasoningEffort?: DotSubagentReasoningEffort;
}

export interface DotSubagentModel {
    readonly id: string;
    readonly name: string;
    readonly reasoningEfforts: readonly DotSubagentReasoningEffort[];
}

// Verified Dot request capabilities are an explicit allowlist, not the Codex catalog
// and not a probe of any particular connected worker. Reuse its display names only.
const modelEffortCaps = [
    ['gpt-6.3-astra', 'ultra'], ['gpt-6.2-astra', 'ultra'], ['gpt-6.2-sol', 'ultra'],
    ['gpt-6.1-terra', 'ultra'], ['gpt-6.1-sol', 'ultra'], ['gpt-6-astra', 'ultra'], ['gpt-6-sol', 'ultra'],
    ['gpt-6-luna', 'max'], ['gpt-5.6-luna', 'max'], ['gpt-5.5', 'xhigh'],
] as const satisfies readonly (readonly [string, DotSubagentReasoningEffort])[];

export const DOT_SUBAGENT_MODELS: readonly DotSubagentModel[] = modelEffortCaps.map(([id, cap]) => ({
    id,
    name: CODEX_MODELS.find(model => model.id === id)?.name ?? id,
    reasoningEfforts: DOT_SUBAGENT_REASONING_EFFORTS.slice(0, DOT_SUBAGENT_REASONING_EFFORTS.indexOf(cap) + 1),
}));

/** Unknown/custom or worker-default model: the protocol vocabulary, not a capability claim. */
export function getDotSubagentReasoningEfforts(model?: string): readonly DotSubagentReasoningEffort[] {
    return DOT_SUBAGENT_MODELS.find(candidate => candidate.id === model)?.reasoningEfforts ?? DOT_SUBAGENT_REASONING_EFFORTS;
}

// Accept one bounded identifier, not credentials, paths, URLs, or instructions.
export function isDotSubagentModelId(value: string): boolean {
    return /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value) &&
        !/^(?:sk-|propr_dot_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|xox[baprs]-)/.test(value);
}

/** Normalize optional settings and never echo rejected values in errors. */
export function normalizeDotSubagentDefaults(value: unknown): DotSubagentDefaults | undefined {
    if (value === undefined) return;
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).some(key => key !== 'model' && key !== 'reasoningEffort')) {
        throw new TypeError('Dot subagent defaults must contain only model and reasoningEffort.');
    }
    const { model: rawModel, reasoningEffort } = value as { model?: unknown; reasoningEffort?: unknown };
    const model = parseModel(rawModel);
    const effort = parseEffort(reasoningEffort);
    if (!model && !effort) return;
    return { ...(model && { model }), ...(effort && { reasoningEffort: effort }) };
}

function parseModel(value: unknown): string | undefined {
    if (value === undefined) return;
    const model = typeof value === 'string' ? value.trim() : null;
    if (model === null || (model && !isDotSubagentModelId(model))) {
        throw new TypeError('Dot subagent model must be a lowercase model identifier of at most 64 characters, not a credential.');
    }
    return model || undefined;
}

function parseEffort(value: unknown): DotSubagentReasoningEffort | undefined {
    if (value === undefined) return;
    if (!DOT_SUBAGENT_REASONING_EFFORTS.includes(value as DotSubagentReasoningEffort)) {
        throw new TypeError('Dot subagent reasoning effort must be low, medium, high, xhigh, max, or ultra.');
    }
    return value as DotSubagentReasoningEffort;
}
