import React, { useEffect, useState } from 'react';
import { updatePlanDeferredGeneration } from '../../api/planPrerequisitesApi';
import type { OnPrerequisitesLanded, PlanDeferredExecutionSettings, PlanDeferredGenerationProgress } from '../../api/plannerTypes';

interface PlanDeferredGenerationChoiceProps {
  draftId: string;
  value: OnPrerequisitesLanded;
  executionSettings: PlanDeferredExecutionSettings | null;
  progress?: PlanDeferredGenerationProgress | null;
  /** The plan has a brief and no items: it can still be generated when its prerequisites land. */
  canChoose: boolean;
  isReadOnly?: boolean;
  /** `agent:model` a new set of execution settings starts with when none are stored. */
  defaultModel?: string | null;
  onSaved?: (value: OnPrerequisitesLanded) => void;
}

const CHOICES: Array<{ value: OnPrerequisitesLanded; label: string; hint: string }> = [
  { value: 'none', label: 'Wait only', hint: 'Nothing is generated; a start you request waits for them.' },
  { value: 'generate', label: 'Generate the plan', hint: 'Generated against the base branch as it is then, and left for your review.' },
  { value: 'generate_and_start', label: 'Generate and start', hint: 'Generated, published and started with the settings below.' },
];

const PROGRESS_LABELS: Record<PlanDeferredGenerationProgress['step'], string> = {
  generating: 'Generating now.', generated: 'Generated.', publishing: 'Publishing now.', published: 'Published.',
  start_requested: 'Generated, published and started.', done: 'Generated and ready for review.', stopped: 'Stopped.',
};

const modelLabel = (settings: PlanDeferredExecutionSettings | null, fallback?: string | null) =>
  settings?.models[0] ? `${settings.models[0].agent_alias}:${settings.models[0].model_name}` : fallback ?? '';

/** Parses `agent:model` into a model selection; null when either part is missing. */
function parseModel(value: string): { agent_alias: string; model_name: string } | null {
  const separator = value.indexOf(':');
  const agent = value.slice(0, separator).trim();
  const model = value.slice(separator + 1).trim();
  return separator > 0 && agent && model ? { agent_alias: agent, model_name: model } : null;
}

/**
 * The three-way choice of what happens when the plan's last prerequisite lands: wait only, generate the plan,
 * or generate, publish and start it. `generate_and_start` stores the model and the epic or auto-merge setting
 * the start uses (the start chains every issue, so one of them is on).
 */
export const PlanDeferredGenerationChoice: React.FC<PlanDeferredGenerationChoiceProps> = ({
  draftId, value, executionSettings, progress, canChoose, isReadOnly = false, defaultModel, onSaved,
}) => {
  const [current, setCurrent] = useState(value);
  const [selected, setSelected] = useState(value);
  const [model, setModel] = useState(modelLabel(executionSettings, defaultModel));
  const [useEpic, setUseEpic] = useState(executionSettings ? executionSettings.useEpic === true : true);
  const [autoMerge, setAutoMerge] = useState(executionSettings?.autoMerge === true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setCurrent(value); setSelected(value); }, [value]);
  useEffect(() => { if (!model && defaultModel) setModel(defaultModel); }, [defaultModel, model]);
  const disabled = !canChoose || isReadOnly || busy;

  const save = async (next: OnPrerequisitesLanded) => {
    setError(null);
    let settings: PlanDeferredExecutionSettings | undefined;
    if (next === 'generate_and_start') {
      const selection = parseModel(model);
      if (!selection) { setError('Enter the model as agent:model.'); return; }
      if (!useEpic && !autoMerge) { setError('Turn on the epic or auto-merge: the start chains every issue.'); return; }
      settings = { ...(executionSettings ?? {}), models: [selection], useEpic, autoMerge };
    }
    setBusy(true);
    try {
      const saved = await updatePlanDeferredGeneration(draftId, { onPrerequisitesLanded: next, ...(settings ? { executionSettings: settings } : {}) });
      setCurrent(saved.onPrerequisitesLanded);
      setSelected(saved.onPrerequisitesLanded);
      onSaved?.(saved.onPrerequisitesLanded);
    } catch (saveError) {
      setSelected(current);
      setError((saveError as Error).message || 'Failed to save the choice');
    } finally {
      setBusy(false);
    }
  };

  const choose = (next: OnPrerequisitesLanded) => {
    setSelected(next);
    // Generate and start needs its settings first; the other choices save at once.
    if (next !== 'generate_and_start') void save(next);
  };

  return (
    <fieldset className="flex flex-col gap-1 text-xs text-slate-700" data-testid="plan-deferred-generation" disabled={disabled}>
      <legend className="mb-1 font-semibold text-slate-700">When they land</legend>
      <div role="radiogroup" aria-label="When the prerequisites land" className="flex flex-wrap gap-1">
        {CHOICES.map(choice => (
          <label key={choice.value} title={choice.hint}
            className={`flex cursor-pointer items-center gap-1 rounded border px-2 py-1 ${selected === choice.value ? 'border-sky-400 bg-sky-50 text-sky-900' : 'border-slate-300 bg-white'}`}>
            <input type="radio" name={`plan-deferred-generation-${draftId}`} value={choice.value} checked={selected === choice.value}
              onChange={() => choose(choice.value)} className="h-3 w-3" />
            {choice.label}
          </label>
        ))}
      </div>
      <p className="text-slate-500">{CHOICES.find(choice => choice.value === selected)?.hint}</p>
      {!canChoose && <p className="text-slate-500">Only a plan that has not been generated yet can be generated when they land.</p>}
      {selected === 'generate_and_start' && (
        <form className="flex flex-wrap items-center gap-2" onSubmit={event => { event.preventDefault(); void save('generate_and_start'); }}>
          <label htmlFor={`plan-deferred-model-${draftId}`} className="text-slate-600">Start with model</label>
          <input id={`plan-deferred-model-${draftId}`} value={model} onChange={event => setModel(event.target.value)} placeholder="agent:model"
            className="w-44 rounded border border-slate-300 px-2 py-1 text-xs" />
          <label className="flex items-center gap-1"><input type="checkbox" checked={useEpic} onChange={event => setUseEpic(event.target.checked)} className="h-3 w-3" />Epic</label>
          <label className="flex items-center gap-1"><input type="checkbox" checked={autoMerge} onChange={event => setAutoMerge(event.target.checked)} className="h-3 w-3" />Auto-merge</label>
          <button type="submit" className="rounded border border-slate-300 px-2 py-1 font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50">
            {current === 'generate_and_start' ? 'Update' : 'Save'}
          </button>
        </form>
      )}
      {progress && current !== 'none' && (
        <p className="text-slate-600" data-testid="plan-deferred-generation-progress">
          {PROGRESS_LABELS[progress.step]}{progress.step === 'stopped' && progress.failedStep ? ` The ${progress.failedStep} step failed: ${progress.reason ?? ''}` : ''}
        </p>
      )}
      {error && <p role="alert" className="text-red-700">{error}</p>}
    </fieldset>
  );
};

export default PlanDeferredGenerationChoice;
