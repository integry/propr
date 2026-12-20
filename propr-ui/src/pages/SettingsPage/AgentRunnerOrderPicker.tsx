import { useEffect, useId, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, X } from 'lucide-react';
import type { AgentExecutionCapabilities } from '@propr/shared';
import { getRunnersStatus, type RunnerStatus } from '../../api/runnersApi';
import { useCurrentUser } from '../../contexts/AuthContext';
import { canManageRunners } from './settingsPermissions';
import { runnerOptions } from './agentRunnerOptions';
import { RuntimeBetaBadge } from '../../components/AgentExecutionRuntime';

/** The runners status for the picker; null when it cannot be read (no permission, or an older server). */
function useKnownRunners(): RunnerStatus[] | null {
  const user = useCurrentUser();
  const allowed = canManageRunners(user);
  const [runners, setRunners] = useState<RunnerStatus[] | null>(null);
  useEffect(() => {
    if (!allowed) return;
    const controller = new AbortController();
    getRunnersStatus(controller.signal)
      .then(data => { if (!controller.signal.aborted) setRunners(data.runners); })
      .catch(() => { /* Fall back to the execution capabilities. */ });
    return () => controller.abort();
  }, [allowed]);
  return runners;
}

const iconButton = 'inline-flex h-7 w-7 items-center justify-center rounded-sm text-slate-500 hover:bg-slate-100 hover:text-slate-800 disabled:cursor-not-allowed disabled:opacity-30 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500';

/**
 * The agent's runners in order of preference: a run goes to the first listed
 * runner with a free slot and spills down the list when it waits. Runners are
 * added from the known runner ids and moved up, down or removed.
 */
export function AgentRunnerOrderPicker({ capabilities, value, onChange }: {
  capabilities?: AgentExecutionCapabilities;
  value: string[];
  onChange: (ids: string[]) => void;
}) {
  const runners = useKnownRunners();
  const labelId = useId();
  const addId = useId();
  const options = useMemo(() => runnerOptions(runners, capabilities, value), [runners, capabilities, value]);
  const available = options.filter(option => !value.includes(option.id));
  const [adding, setAdding] = useState('');
  const detailOf = (id: string) => options.find(option => option.id === id)?.detail;
  if (!runners && !capabilities && value.length === 0) return null;

  const move = (index: number, offset: number) => {
    const next = [...value];
    const [item] = next.splice(index, 1);
    next.splice(index + offset, 0, item);
    onChange(next);
  };
  const add = () => {
    const id = adding || available[0]?.id;
    if (!id || value.includes(id)) return;
    onChange([...value, id]);
    setAdding('');
  };

  return (
    <div data-testid="agent-runner-order">
      <span id={labelId} className="mb-1 block text-sm font-medium text-gray-700">Runners{(value[0] ?? capabilities?.defaultRuntime) && <> <RuntimeBetaBadge runtime={value[0] ?? capabilities!.defaultRuntime} /></>}</span>
      {value.length === 0 ? (
        <p className="mb-2 text-xs text-slate-500">
          Instance default{capabilities?.defaultRuntime ? <> (<span className="font-mono">{capabilities.defaultRuntime}</span>)</> : null}. Add runners to choose where this agent runs, in order of preference.
        </p>
      ) : (
        <ol aria-labelledby={labelId} className="mb-2 divide-y divide-slate-100 rounded-sm border border-slate-200">
          {value.map((id, index) => (
            <li key={id} className="flex items-center gap-2 px-2 py-1" data-testid="agent-runner-order-item" data-runner-id={id}>
              <span className="w-4 text-right font-mono text-[11px] text-slate-400">{index + 1}</span>
              <span className="rounded-sm bg-slate-100 px-1.5 py-0.5 font-mono text-xs text-slate-800">{id}</span>
              {detailOf(id) && <span className="min-w-0 flex-1 truncate text-[11px] text-slate-500">{detailOf(id)}</span>}
              <span className="ml-auto flex items-center">
                <button type="button" className={iconButton} disabled={index === 0} onClick={() => move(index, -1)} aria-label={`Move ${id} up`}>
                  <ArrowUp className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
                <button type="button" className={iconButton} disabled={index === value.length - 1} onClick={() => move(index, 1)} aria-label={`Move ${id} down`}>
                  <ArrowDown className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
                <button type="button" className={iconButton} onClick={() => onChange(value.filter(entry => entry !== id))} aria-label={`Remove ${id}`}>
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </span>
            </li>
          ))}
        </ol>
      )}
      {available.length > 0 && (
        <div className="flex items-center gap-2">
          <label htmlFor={addId} className="sr-only">Runner to add</label>
          <select id={addId} value={adding || available[0].id} onChange={event => setAdding(event.target.value)}
            className="min-w-0 rounded-md border border-gray-300 bg-gray-50 px-2 py-1.5 font-mono text-sm">
            {available.map(option => (
              <option key={option.id} value={option.id}>{option.id}{option.detail ? ` — ${option.detail}` : ''}</option>
            ))}
          </select>
          <button type="button" onClick={add} className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50">
            Add runner
          </button>
        </div>
      )}
      {value.length > 1 && (
        <p className="mt-1 text-xs text-slate-500">A run takes the first listed runner with a free slot, and spills to the next when it waits too long.</p>
      )}
    </div>
  );
}
