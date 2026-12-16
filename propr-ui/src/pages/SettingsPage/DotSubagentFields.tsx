import { useId } from 'react';
import type { DotSubagentDefaults } from '../../api/proprTypes';
import { DOT_SUBAGENT_EFFORTS } from './dotSubagentDefaults';
import { DotConnectionSteps } from './DotSetupGuide';

const controlClass = 'w-full rounded-md border border-gray-300 bg-gray-50 px-3 py-1.5 text-sm text-gray-900 focus:border-primary-500 focus:ring-2 focus:ring-primary-500';

export function DotSubagentFields({ value, error, onChange }: {
  value?: DotSubagentDefaults;
  error?: string;
  onChange: (value: DotSubagentDefaults) => void;
}) {
  const id = useId();
  return (
    <div className="space-y-3">
      <p className="text-xs text-gray-600">Dot uses an external MCP worker. A stock Dot agent is available automatically after an administrator connects a worker for an enabled repository.</p>
      <details className="text-xs text-slate-700">
        <summary className="cursor-pointer font-medium text-slate-900">How to connect a Dot worker</summary>
        <div className="mt-2"><DotConnectionSteps /></div>
      </details>
      <fieldset aria-describedby={`${id}-note`} className="min-w-0 space-y-2 rounded-md border border-slate-200 px-3 pb-3">
        <legend className="px-1 text-sm font-medium text-slate-900">Subagent defaults</legend>
        <p id={`${id}-note`} className="text-xs text-slate-600">
          Optional instructions for the connected worker’s subagents. The worker must support the requested model and effort. These preferences do not change the primary Dot model. Leave a field blank or inherited to let the worker choose.
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="min-w-0">
            <label htmlFor={`${id}-model`} className="mb-1 block text-sm font-medium text-slate-700">Subagent model ID</label>
            <input id={`${id}-model`} type="text" className={`${controlClass} font-mono`}
              value={value?.model ?? ''} maxLength={64} placeholder="Inherit worker model"
              autoCapitalize="none" autoComplete="off" spellCheck={false}
              aria-invalid={Boolean(error)} aria-describedby={error ? `${id}-error` : undefined}
              onChange={event => onChange({ ...value, model: event.target.value })} />
            {error && <p id={`${id}-error`} role="alert" className="mt-1 text-xs text-red-700">{error}</p>}
          </div>
          <div className="min-w-0">
            <label htmlFor={`${id}-effort`} className="mb-1 block text-sm font-medium text-slate-700">Subagent reasoning effort</label>
            <select id={`${id}-effort`} className={controlClass} value={value?.reasoningEffort ?? ''}
              onChange={event => onChange({ ...value, reasoningEffort: (event.target.value || undefined) as DotSubagentDefaults['reasoningEffort'] })}>
              <option value="">Inherit worker effort</option>
              {DOT_SUBAGENT_EFFORTS.map(effort => <option key={effort} value={effort}>{effort === 'xhigh' ? 'Extra high' : effort[0].toUpperCase() + effort.slice(1)}</option>)}
            </select>
          </div>
        </div>
      </fieldset>
    </div>
  );
}
