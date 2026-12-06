import React, { useEffect, useState } from 'react';
import { updateExecutionSettings } from '../../api/plannerApi';
import type { PlanSpendCeiling } from '../../api/plannerTypes';
import { formatSpendUsd, type PlanPauseState, type PlanSpendRead } from './planSpend';
import { PlanSpendLine } from './PlanSpendLine';

interface PlanSpendCeilingPanelProps {
  draftId: string;
  ceiling: PlanSpendCeiling | null;
  pause: PlanPauseState | null;
  isReadOnly?: boolean;
  /** Called after the ceiling was saved, so the spend and pause state are read again. */
  onSaved?: () => void;
}

/** Why the plan is paused when its spend ceiling paused it, with both amounts. */
export const PlanSpendCeilingPausedNotice: React.FC<{ pause: PlanPauseState | null }> = ({ pause }) => {
  if (!pause?.paused || pause.reason !== 'spend_ceiling') return null;
  const amounts = pause.details
    ? <> It has spent <strong>{formatSpendUsd(pause.details.spentUsd)}</strong> of its <strong>{formatSpendUsd(pause.details.ceilingUsd)}</strong> spend ceiling.</>
    : null;
  return (
    <div role="status" data-testid="plan-spend-ceiling-paused"
      className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900">
      <p><strong>Plan paused: spend ceiling reached.</strong>{amounts}</p>
      <p className="mt-1">No new issue starts. Running tasks and open pull requests continue, so the final spend can go past the ceiling. Raise or clear the ceiling, then resume the plan.</p>
    </div>
  );
};

const inputValue = (ceiling: PlanSpendCeiling | null): string => (ceiling?.source === 'plan' ? String(ceiling.ceilingUsd) : '');

/**
 * The plan's spend ceiling in the Execution view: the amount that applies (the plan's own or the
 * instance default) with what is left, an input to set or clear the plan's own ceiling, and the
 * reason when the ceiling paused the plan.
 */
export const PlanSpendCeilingPanel: React.FC<PlanSpendCeilingPanelProps> = ({ draftId, ceiling, pause, isReadOnly = false, onSaved }) => {
  const [value, setValue] = useState(() => inputValue(ceiling));
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { if (!dirty) setValue(inputValue(ceiling)); }, [ceiling, dirty]);

  const trimmed = value.trim();
  const amount = trimmed ? Number(trimmed) : 0;
  const valid = Number.isFinite(amount) && amount >= 0;

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (isReadOnly || !valid) return;
    setSaving(true);
    setError(null);
    try {
      await updateExecutionSettings(draftId, { maxPlanCostUsd: amount > 0 ? amount : null });
      setDirty(false);
      onSaved?.();
    } catch (error) {
      setError((error as Error).message || 'Failed to save the spend ceiling');
    } finally {
      setSaving(false);
    }
  };

  const status = ceiling
    ? `${formatSpendUsd(ceiling.remainingUsd)} left of ${formatSpendUsd(ceiling.ceilingUsd)}${ceiling.source === 'instance_default' ? ' (instance default)' : ''}`
    : 'No spend ceiling';
  return (
    <div className="flex flex-col gap-2" data-testid="plan-spend-ceiling">
      <PlanSpendCeilingPausedNotice pause={pause} />
      <form className="flex flex-wrap items-center gap-2 text-xs text-slate-600" onSubmit={save}>
        <label htmlFor={`plan-spend-ceiling-${draftId}`} className="font-medium text-slate-700">Spend ceiling (USD)</label>
        <input id={`plan-spend-ceiling-${draftId}`} type="number" min={0} step="0.01" inputMode="decimal"
          className="w-28 rounded border border-slate-300 px-2 py-1 text-xs"
          placeholder={ceiling?.source === 'instance_default' ? `Default ${formatSpendUsd(ceiling.ceilingUsd)}` : 'No ceiling'}
          value={value} disabled={isReadOnly || saving}
          onChange={event => { setValue(event.target.value); setDirty(true); }}
          title="Once the plan's spend reaches this amount it pauses instead of starting its next issue. Empty or 0 clears it." />
        <button type="submit" disabled={isReadOnly || saving || !dirty || !valid}
          className="rounded border border-slate-300 px-2 py-1 font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50">
          {saving ? 'Saving…' : 'Save'}
        </button>
        <span data-testid="plan-spend-ceiling-status" className={ceiling?.reached ? 'font-medium text-amber-700' : undefined}>
          {ceiling?.reached ? `Reached: ${formatSpendUsd(ceiling.spentUsd)} spent of ${formatSpendUsd(ceiling.ceilingUsd)}` : status}
        </span>
      </form>
      {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
    </div>
  );
};

/** The Execution view's spend block: what the plan spent, its ceiling and, when it paused the plan, why. */
export const PlanSpendSection: React.FC<{ draftId: string; read: PlanSpendRead; isReadOnly?: boolean }> = ({ draftId, read, isReadOnly = false }) => {
  return (
    <>
      <PlanSpendLine spend={read.spend} ceiling={read.ceiling} />
      <PlanSpendCeilingPanel draftId={draftId} ceiling={read.ceiling} pause={read.pause} isReadOnly={isReadOnly}
        onSaved={read.reload} />
    </>
  );
};
