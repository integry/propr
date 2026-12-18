import { useId, useState } from 'react';
import { DOT_SUBAGENT_MODELS, getDotSubagentReasoningEfforts } from '@propr/shared';
import type { DotSubagentDefaults } from '../../api/proprTypes';

export const dotControlClass = 'w-full min-w-0 max-w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:border-primary-500 focus:ring-2 focus:ring-primary-500';
const CUSTOM_MODEL = ':custom';
const effortLabel = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max', ultra: 'Ultra' } as const;

export function DotSubagentFields({ value, error, onChange }: {
  value?: DotSubagentDefaults;
  error?: string;
  onChange: (value: DotSubagentDefaults) => void;
}) {
  const id = useId();
  const model = value?.model?.trim();
  const [custom, setCustom] = useState(() => Boolean(model && !DOT_SUBAGENT_MODELS.some(entry => entry.id === model)));
  const [notice, setNotice] = useState('');
  const effort = value?.reasoningEffort;
  const allowedEfforts = getDotSubagentReasoningEfforts(model);
  const legacyEffort = effort && !allowedEfforts.includes(effort);

  function changeModel(next: string | undefined) {
    const nextEffort = effort && getDotSubagentReasoningEfforts(next?.trim()).includes(effort) ? effort : undefined;
    setNotice(effort && !nextEffort ? `${effortLabel[effort]} is not supported by this model. Reasoning effort now inherits the worker default.` : '');
    onChange({ model: next, reasoningEffort: nextEffort });
  }

  return (
    <fieldset aria-describedby={`${id}-note`} className="min-w-0 space-y-2.5 rounded-md border border-slate-200 px-3 pb-3">
      <legend className="px-1 text-sm font-medium text-slate-900">Subagent defaults</legend>
      <p id={`${id}-note`} className="text-xs text-slate-600">
        Optional settings for child work. They do not change the primary Dot model. Your worker must support the requested settings.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="min-w-0">
          <label htmlFor={`${id}-model`} className="mb-1 block text-sm font-medium text-slate-700">Subagent model</label>
          <select id={`${id}-model`} className={dotControlClass} value={custom ? CUSTOM_MODEL : model ?? ''}
            onChange={event => {
              const next = event.target.value;
              setCustom(next === CUSTOM_MODEL);
              changeModel(next && next !== CUSTOM_MODEL ? next : undefined);
            }}>
            <option value="">Worker default</option>
            <optgroup label="Known Dot models">
              {DOT_SUBAGENT_MODELS.map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
            </optgroup>
            <optgroup label="Advanced"><option value={CUSTOM_MODEL}>Custom model ID…</option></optgroup>
          </select>
        </div>
        <div className="min-w-0">
          <label htmlFor={`${id}-effort`} className="mb-1 block text-sm font-medium text-slate-700">Subagent reasoning effort</label>
          <select id={`${id}-effort`} className={dotControlClass} value={effort ?? ''}
            onChange={event => {
              setNotice('');
              onChange({ ...value, reasoningEffort: (event.target.value || undefined) as DotSubagentDefaults['reasoningEffort'] });
            }}>
            <option value="">Worker default</option>
            {allowedEfforts.map(level => <option key={level} value={level}>{effortLabel[level]}</option>)}
            {legacyEffort && <option value={effort}>{effortLabel[effort]} (saved)</option>}
          </select>
        </div>
      </div>
      {custom && (
        <div className="min-w-0">
          <label htmlFor={`${id}-custom`} className="mb-1 block text-sm font-medium text-slate-700">Custom subagent model ID</label>
          <input id={`${id}-custom`} type="text" className={`${dotControlClass} font-mono`}
            value={value?.model ?? ''} maxLength={64} placeholder="Enter a model ID"
            autoCapitalize="none" autoComplete="off" spellCheck={false}
            aria-invalid={Boolean(error)} aria-describedby={error ? `${id}-error` : undefined}
            onChange={event => changeModel(event.target.value)} />
        </div>
      )}
      {legacyEffort && <p className="text-xs text-slate-600">The saved effort is not supported by this model. It stays until you change it.</p>}
      {error && <p id={`${id}-error`} role="alert" className="text-xs text-red-700">{error}</p>}
      <div aria-live="polite" className={notice ? 'text-xs text-slate-700' : 'sr-only'}>{notice}</div>
    </fieldset>
  );
}
