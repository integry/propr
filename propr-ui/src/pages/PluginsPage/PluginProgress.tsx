import { CircleCheck } from 'lucide-react';
import type { PluginStepStatus } from './pluginSteps';

/**
 * The setup progress in one row: Install → Connect → Configure → Enable → Use it. Each item opens its step; the first
 * step still to do is marked as the current one (`aria-current="step"`). Five equal columns fit a 390px-wide phone.
 */
export function PluginProgress({ steps, current, onOpen }: {
  steps: PluginStepStatus[];
  current: PluginStepStatus | null;
  onOpen: (step: PluginStepStatus) => void;
}) {
  return (
    <nav aria-label="Setup progress">
      <ol data-testid="plugin-progress" className="grid grid-cols-5 gap-1">
        {steps.map(step => {
          const isCurrent = current?.key === step.key;
          const state = step.done ? 'done' : isCurrent ? 'next' : 'to do';
          return (
            <li key={step.key} data-testid="plugin-progress-step" data-state={state} className="min-w-0">
              <button type="button" aria-current={isCurrent ? 'step' : undefined} aria-label={`${step.number}. ${step.title}: ${state}`}
                onClick={() => onOpen(step)}
                className={`flex min-h-11 w-full flex-col items-center gap-1 rounded-md border px-1 py-1.5 text-center text-[11px] leading-tight font-medium sm:flex-row sm:justify-center sm:text-xs ${
                  isCurrent ? 'border-teal-600 bg-teal-50 text-teal-900' : step.done ? 'border-slate-200 bg-white text-teal-800' : 'border-slate-200 bg-white text-slate-500'}`}>
                {step.done
                  ? <CircleCheck aria-hidden="true" className="h-4 w-4 shrink-0" />
                  : <span aria-hidden="true" className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full border text-[10px] ${isCurrent ? 'border-teal-700' : 'border-slate-400'}`}>{step.number}</span>}
                <span className="min-w-0 [overflow-wrap:normal]">{step.title}</span>
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
