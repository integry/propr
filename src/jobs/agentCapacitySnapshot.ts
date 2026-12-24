import type { AgentCapacityDeferralData } from '@propr/core';

/** Queue-only admission identity must not appear in historical snapshots or be inherited by a replacement task. */
export function jobDataForStorage<T extends AgentCapacityDeferralData>(data: T, purpose: 'history' | 'replacement') {
    const { agentCapacitySelections, ...rest } = data;
    if (!agentCapacitySelections) return rest;
    const visible = agentCapacitySelections
        .filter(row => purpose !== 'replacement' || !row.accountScope)
        .map(({ accountScope: _privateScope, ...selection }) => selection);
    return visible.length ? { ...rest, agentCapacitySelections: visible } : rest;
}
