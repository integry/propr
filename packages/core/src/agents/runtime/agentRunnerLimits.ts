/**
 * The effective limit of a runner: the lower of what the runner infers
 * (`AgentRuntime.capacity()`) and what the operator set on its definition.
 * Undefined when neither bounds it.
 */
export function effectiveAgentRunnerLimit(inferred: number | null | undefined, operator: number | undefined): number | undefined {
    const limits = [inferred, operator].filter((limit): limit is number => typeof limit === 'number' && Number.isFinite(limit));
    return limits.length ? Math.max(0, Math.min(...limits)) : undefined;
}
