import { useId } from 'react';
import { DOT_MODELS } from '@propr/shared';
import { dotControlClass } from './DotSubagentFields';
import { getModelGithubLabel } from './modelSelectionHelpers';

export function DotPrimaryModelSummary({ alias, customTrigger, onChange }: {
  alias: string;
  customTrigger?: string;
  onChange: (label: string) => void;
}) {
  const id = useId();
  const defaultTrigger = getModelGithubLabel('dot', alias, DOT_MODELS[0]);
  return (
    <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
      <p className="text-sm text-slate-600">
        <span className="font-medium text-slate-900">Primary Dot model</span><span> · Chosen by the worker</span>
      </p>
      <details className="min-w-0 text-xs open:basis-full">
        <summary className="cursor-pointer rounded py-1 font-medium text-primary-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-teal-600">GitHub trigger</summary>
        <label htmlFor={id} className="mt-2 block text-sm font-medium text-slate-700">Custom GitHub trigger</label>
        <input id={id} className={`${dotControlClass} mt-1 font-mono`} type="text" value={customTrigger ?? ''}
          onChange={event => onChange(event.target.value)} aria-describedby={`${id}-hint`} />
        <p id={`${id}-hint`} className="mt-1 break-all text-slate-600">Leave blank to use <code>{defaultTrigger}</code>.</p>
      </details>
    </div>
  );
}
