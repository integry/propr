import { readUsageConfigSnapshot } from './accountUsageConfigSnapshot.js';
import type { AgentStatusResponse } from './agentTankTypes.js';

export interface UsageReadGuard { key: string; matches(snapshot: Awaited<ReturnType<typeof readUsageConfigSnapshot>>): boolean }
// Observing history or evaluating login errors can suspend an API response after
// its rows were bound. Keep private witnesses on the original rows/scopes, not in JSON.
const witnesses = new WeakMap<object, Map<string, UsageReadGuard>>();

export function guardUsageResult<T extends object>(row: T, alias: string, guard?: UsageReadGuard): T {
    if (!guard) return row;
    let group = witnesses.get(row);
    if (!group) witnesses.set(row, group = new Map());
    group.set(alias, guard);
    return row;
}

export function inheritUsageReadGuard<T extends object>(original: object, copy: T): T {
    const group = witnesses.get(original);
    if (group) witnesses.set(copy, group);
    return copy;
}

export async function changedUsageResults(objects: readonly object[]): Promise<Set<string>> {
    const pins = objects.flatMap(object => [...(witnesses.get(object) ?? [])]);
    const changed = new Set<string>();
    if (!pins.length) return changed;
    const snapshot = await readUsageConfigSnapshot(pins.map(([, pin]) => pin.key)).catch(() => undefined);
    for (const [alias, pin] of pins) if (!snapshot || !pin.matches(snapshot)) changed.add(alias);
    return changed;
}

export function withheldUsageRow(row: AgentStatusResponse): AgentStatusResponse {
    return { name: row.name, accountProvider: row.accountProvider, accountState: 'unknown', identityUnverified: true, usage: {}, windows: [] };
}

export async function revalidateUsageRows(rows: Record<string, AgentStatusResponse>) {
    const changed = await changedUsageResults(Object.values(rows));
    if (!changed.size) return rows;
    const result = { ...rows };
    for (const alias of changed) result[alias] = withheldUsageRow(rows[alias]);
    return result;
}
