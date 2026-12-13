/**
 * The runner a task's run was placed on: kept on the task row
 * (`tasks.agent_runner`) and on its timeline (`agent.runner` events), so
 * liveness checks and follow-up deferral ask the runner the run is actually
 * on, not the one its agent prefers now.
 */
import type { Knex } from 'knex';
import logger from '../../utils/logger.js';

export interface AgentRunnerPlacementDetail {
    /** The run's name (its container or sandbox name). */
    run?: string;
    /** Listed runners skipped before this one, with why. */
    skipped?: ReadonlyArray<{ runner: string; reason: string }>;
    /**
     * Only replace a runner already recorded (a launch on an agent's single
     * runner): a task that only ever ran on one runner keeps no record, while
     * one an earlier listed placement recorded stays accurate.
     */
    replaceOnly?: boolean;
    /**
     * Estimated hourly list price of a run on each capable candidate, in
     * preference order (null where no rate is known or the rate depends on
     * usage not yet measured). Shown with the decision; it does not reorder runners.
     */
    estimates?: ReadonlyArray<{ runner: string; hourlyUsd: number | null }>;
    /** The run waited on the preferred runner `from` for `afterMs` and spilled to this one. */
    spilled?: { from: string; afterMs: number };
}

/** `1m 30s`, `45s`, `2h 5m`: how long a run waited before it spilled. */
export function formatSpillWait(ms: number): string {
    const seconds = Math.round(Math.max(0, ms) / 1000);
    if (seconds < 60) return `${seconds}s`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return seconds % 60 ? `${minutes}m ${seconds % 60}s` : `${minutes}m`;
    return minutes % 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${Math.floor(minutes / 60)}h`;
}

async function database(given?: Knex): Promise<Knex> {
    return given ?? (await import('../../db/connection.js')).db;
}

/** The timeline line of a placement: the runner, where it spilled from and after how long, and the runners skipped. */
function placementReason(runner: string, detail: AgentRunnerPlacementDetail): string {
    const spill = detail.spilled ? `; spilled from ${detail.spilled.from} after waiting ${formatSpillWait(detail.spilled.afterMs)}` : '';
    const skipped = detail.skipped ?? [];
    return skipped.length
        ? `Agent run placed on runner ${runner}${spill}; skipped ${skipped.map(entry => `${entry.runner} (${entry.reason})`).join(', ')}`
        : `Agent run placed on runner ${runner}${spill}`;
}

/**
 * Records `runner` as the runner of task `taskId`'s latest run. The timeline
 * gets an `agent.runner` event when the runner changes (or a listed runner was
 * skipped), not for every run on the same runner. With `replaceOnly`, a task
 * with no recorded runner is left without one.
 */
export async function recordTaskAgentRunner(taskId: string, runner: string, detail: AgentRunnerPlacementDetail = {}, given?: Knex): Promise<void> {
    const knex = await database(given);
    const row = await knex('tasks').where({ task_id: taskId }).first('agent_runner') as { agent_runner?: string | null } | undefined;
    if (!row || (detail.replaceOnly && !row.agent_runner)) return;
    const changed = row.agent_runner !== runner;
    if (changed) await knex('tasks').where({ task_id: taskId }).update({ agent_runner: runner });
    if (!changed && !detail.skipped?.length && !detail.spilled) return;
    const estimates = detail.estimates?.filter(entry => entry.hourlyUsd !== null) ?? [];
    const latest = await knex('task_history').where({ task_id: taskId }).orderBy('timestamp', 'desc').orderBy('history_id', 'desc').first('state') as { state?: string } | undefined;
    const skipped = detail.skipped ?? [];
    const reason = placementReason(runner, detail);
    await knex('task_history').insert({
        task_id: taskId,
        // Written as the run starts; it must not read as a lifecycle change.
        state: latest?.state ?? 'processing',
        timestamp: new Date().toISOString(),
        reason,
        metadata: JSON.stringify({ event: 'agent.runner', agentRunner: {
            runner, ...(detail.run ? { run: detail.run } : {}), ...(skipped.length ? { skipped } : {}),
            ...(estimates.length ? { estimates: detail.estimates } : {}),
            ...(detail.spilled ? { spilled: { from: detail.spilled.from, afterMs: Math.round(detail.spilled.afterMs) } } : {}),
        } }),
    });
}

/** The runner task `taskId`'s latest run was placed on, or undefined (no record, or older than placement). */
export async function taskAgentRunner(taskId: string, given?: Knex): Promise<string | undefined> {
    try {
        const knex = await database(given);
        const row = await knex('tasks').where({ task_id: taskId }).first('agent_runner') as { agent_runner?: string | null } | undefined;
        return row?.agent_runner || undefined;
    } catch (error) {
        logger.debug({ taskId, error: (error as Error).message }, 'Could not read the agent runner recorded on the task');
        return undefined;
    }
}

/**
 * The runtime of the runner task `taskId`'s latest run was placed on, for
 * liveness checks; undefined when none is recorded or this process does not
 * know that runner (callers then ask the runner the agent prefers).
 */
export async function taskAgentRunnerRuntime(taskId: string, given?: Knex) {
    const runner = await taskAgentRunner(taskId, given);
    if (!runner) return undefined;
    const { getAgentRunnerRuntime } = await import('./registry.js');
    return getAgentRunnerRuntime(runner);
}
