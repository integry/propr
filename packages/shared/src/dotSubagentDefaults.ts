/** Advisory preferences for child work. They do not change the root Dot's model. */
export const DOT_SUBAGENT_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type DotSubagentReasoningEffort = typeof DOT_SUBAGENT_REASONING_EFFORTS[number];
export interface DotSubagentDefaults {
    model?: string;
    reasoningEffort?: DotSubagentReasoningEffort;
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
        throw new TypeError('Dot subagent reasoning effort must be low, medium, high, xhigh or max.');
    }
    return value as DotSubagentReasoningEffort;
}
