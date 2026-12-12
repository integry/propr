/** Freeze what the accepted plan selected, not whatever labels happen to be present when Redis delivers it. */
export function durablePlanSelectors(input: {
    current: string[]; models: string[]; triggeringLabel: string; autoMerge: boolean;
    epicLabel?: string | null; fallbackBranch: string; preserveIssueBases: boolean;
}) {
    const { current, models, triggeringLabel, epicLabel, autoMerge } = input;
    if (!models.length || !input.fallbackBranch) throw new Error('Missing durable plan routing');
    if (epicLabel && (!epicLabel.startsWith('base-') || epicLabel === 'base-')) throw new Error('Invalid epic base selector');
    const existingBases = input.preserveIssueBases ? current.filter(label => label.startsWith('base-')) : [];
    const bases = epicLabel ? [epicLabel] : existingBases.length ? existingBases : [`base-${input.fallbackBranch}`];
    const add = [...new Set([...models, ...(epicLabel ? [epicLabel] : []), ...(autoMerge ? ['auto-merge'] : []), triggeringLabel])];
    const remove = [...new Set([`${triggeringLabel}-processing`, `${triggeringLabel}-done`, ...current.filter(label =>
        (label.startsWith('llm-') && !models.includes(label)) || (label.startsWith('base-') && !bases.includes(label))
        || (!autoMerge && label === 'auto-merge'))])].filter(label => !add.includes(label));
    // Keep eligible custom model and reasoning labels. Only the model/base selectors that this start
    // replaces disappear. A fallback branch is routing-only; do not attach a synthetic base label to GitHub.
    const retained = current.filter(label => !label.startsWith('llm-') && !label.startsWith('base-') && !remove.includes(label));
    return { durableLabels: { add, remove }, durableRouteLabels: [...new Set([...retained, ...add, ...bases])] };
}
