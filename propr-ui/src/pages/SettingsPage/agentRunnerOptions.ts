import { runtimeLabel, type AgentExecutionCapabilities } from '@propr/shared';
import type { RunnerStatus } from '../../api/runnersApi';
import { CONNECTION_LABELS } from './runners/runnerFormat';

export interface RunnerOption {
  id: string;
  /** What the runner is, e.g. `remote · darwin/arm64 · Connected`. */
  detail?: string;
}

/** The value an agent's `runtime` saves: nothing (instance default), one id, or the ordered list. */
export const agentRuntimeValue = (ids: string[]): string | string[] | undefined =>
  (ids.length === 0 ? undefined : ids.length === 1 ? ids[0] : [...ids]);

const describeRunner = (runner: RunnerStatus): string =>
  [runner.kind, runner.os && runner.arch ? `${runner.os}/${runner.arch}` : null,
    runner.connection === 'not_applicable' ? null : CONNECTION_LABELS[runner.connection],
    runner.enabled ? null : 'disabled'].filter(Boolean).join(' · ');

/**
 * Runner ids an agent may list: the runners status when this viewer may read
 * it, plus every runtime the execution capabilities name (the status omits
 * unused built-in runtimes such as `sprites`, which must stay choosable); ids
 * the agent already lists are always kept so saving never drops one.
 */
export function runnerOptions(runners: RunnerStatus[] | null, capabilities: AgentExecutionCapabilities | undefined, selected: string[]): RunnerOption[] {
  const options = new Map<string, RunnerOption>();
  for (const runner of runners ?? []) options.set(runner.id, { id: runner.id, detail: describeRunner(runner) });
  if (capabilities) {
    for (const id of [capabilities.defaultRuntime, ...capabilities.activeRuntimes, ...capabilities.runtimes.map(entry => entry.runtime)]) {
      if (id && !options.has(id)) options.set(id, { id, detail: runtimeLabel(id) !== id ? runtimeLabel(id) : undefined });
    }
  }
  for (const id of selected) if (!options.has(id)) options.set(id, { id, detail: 'not currently known' });
  return [...options.values()];
}
