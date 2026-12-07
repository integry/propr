import React, { useEffect, useMemo, useState } from 'react';
import type { InstanceCatalogAgent } from '@propr/shared';
import { cancelPlanWaitingStart, listPrerequisiteCandidates, updatePlanPrerequisites } from '../../api/planPrerequisitesApi';
import type { DraftListItem, PlannerDraft, OnPrerequisitesLanded, PlanDeferredExecutionSettings, PlanDeferredGenerationProgress, PlanPrerequisite, PlanWaitingStart } from '../../api/plannerTypes';
import { PlanDeferredGenerationChoice } from './PlanDeferredGenerationChoice';

interface PlanPrerequisitesPanelProps {
  draftId: string;
  prerequisites: PlanPrerequisite[];
  waitingStart: PlanWaitingStart | null;
  /** Prerequisites can change only before the plan starts. */
  canEdit: boolean;
  isReadOnly?: boolean;
  /** Called after a change was saved or the waiting start was cancelled, so the plan is read again. */
  onChanged?: () => void;
  /** What happens when the last prerequisite lands; the choice is shown next to the prerequisites when given. */
  deferredGeneration?: {
    value: OnPrerequisitesLanded;
    executionSettings: PlanDeferredExecutionSettings | null;
    progress?: PlanDeferredGenerationProgress | null;
    /** The plan has a brief and no items yet. */
    canChoose: boolean;
    defaultModel?: string | null;
    /** The models the start can use, offered by their display names. */
    agents?: InstanceCatalogAgent[];
  };
}

const planLabel = (plan: { name: string | null; planId: string }) => plan.name?.trim() || plan.planId.slice(0, 8);
const draftLabel = (draft: DraftListItem) => draft.name?.trim() || draft.initial_prompt?.trim().slice(0, 60) || draft.draft_id.slice(0, 8);

/** "Waiting for: …" with a cancel action, shown in place of the running state while the plan waits. */
export const PlanWaitingStartNotice: React.FC<{ waitingStart: PlanWaitingStart | null; isReadOnly?: boolean; busy?: boolean; onCancel: () => void }> = ({
  waitingStart, isReadOnly = false, busy = false, onCancel,
}) => {
  if (!waitingStart) return null;
  const names = waitingStart.waitingFor.map(prerequisite => `${planLabel(prerequisite)} (${prerequisite.repository})`).join(', ');
  return (
    <div role="status" data-testid="plan-waiting-start" className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-sky-300 bg-sky-50 px-3 py-2 text-xs text-sky-900">
      <p>
        <strong>Waiting for: {names || 'its prerequisites'}</strong>
        <span className="ml-1">Nothing has started. The plan starts when {waitingStart.waitingFor.length > 1 ? 'the last of these lands' : 'it lands'}.</span>
      </p>
      <button type="button" onClick={onCancel} disabled={isReadOnly || busy}
        className="rounded border border-sky-300 bg-white px-2 py-1 font-medium text-sky-900 hover:bg-sky-100 disabled:cursor-not-allowed disabled:opacity-50">
        Cancel start
      </button>
    </div>
  );
};

/**
 * The plans this plan waits for before it starts: each with whether it has landed, and, before the
 * plan starts, controls to add one of the user's plans or remove one.
 */
export const PlanPrerequisitesPanel: React.FC<PlanPrerequisitesPanelProps> = ({
  draftId, prerequisites, waitingStart, canEdit, isReadOnly = false, onChanged, deferredGeneration,
}) => {
  const [current, setCurrent] = useState(prerequisites);
  const [waiting, setWaiting] = useState(waitingStart);
  const [adding, setAdding] = useState(false);
  const [candidates, setCandidates] = useState<DraftListItem[] | null>(null);
  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setCurrent(prerequisites); }, [prerequisites]);
  useEffect(() => { setWaiting(waitingStart); }, [waitingStart]);
  const editable = canEdit && !isReadOnly;

  // The user's plans are read only once they open the add control.
  useEffect(() => {
    if (!adding || candidates) return;
    let cancelled = false;
    listPrerequisiteCandidates()
      .then(drafts => { if (!cancelled) setCandidates(drafts); })
      .catch(loadError => { if (!cancelled) { setCandidates([]); setError((loadError as Error).message || 'Failed to load your plans'); } });
    return () => { cancelled = true; };
  }, [adding, candidates]);

  const save = async (planIds: string[]) => {
    setBusy(true);
    setError(null);
    try {
      setCurrent(await updatePlanPrerequisites(draftId, planIds));
      setSelected('');
      onChanged?.();
    } catch (saveError) {
      setError((saveError as Error).message || 'Failed to save the prerequisites');
    } finally {
      setBusy(false);
    }
  };

  const cancelStart = async () => {
    setBusy(true);
    setError(null);
    try {
      await cancelPlanWaitingStart(draftId);
      setWaiting(null);
      onChanged?.();
    } catch (cancelError) {
      setError((cancelError as Error).message || 'Failed to cancel the waiting start');
    } finally {
      setBusy(false);
    }
  };

  const options = (candidates ?? []).filter(draft => draft.draft_id !== draftId && !current.some(prerequisite => prerequisite.planId === draft.draft_id));
  if (!current.length && !waiting && !editable) return null;
  return (
    <section className="mb-4 flex flex-col gap-2 rounded-md border border-slate-200 p-3" aria-label="Prerequisites" data-testid="plan-prerequisites">
      <PlanWaitingStartNotice waitingStart={waiting} isReadOnly={isReadOnly} busy={busy} onCancel={() => { void cancelStart(); }} />
      <h3 className="text-xs font-semibold text-slate-700">Prerequisites</h3>
      {current.length ? (
        <ul className="flex flex-col gap-1 text-xs text-slate-700">
          {current.map(prerequisite => (
            <li key={prerequisite.planId} className="flex flex-wrap items-center gap-2" data-testid="plan-prerequisite">
              <span className="font-medium">{planLabel(prerequisite)}</span>
              <span className="text-slate-500">{prerequisite.repository}</span>
              <span className={prerequisite.landedAt
                ? 'rounded bg-emerald-50 px-1.5 py-0.5 text-emerald-800'
                : 'rounded bg-amber-50 px-1.5 py-0.5 text-amber-800'}>
                {prerequisite.landedAt ? 'Landed' : 'Not landed'}
              </span>
              {editable && (
                <button type="button" disabled={busy} aria-label={`Remove ${planLabel(prerequisite)}`}
                  onClick={() => { void save(current.filter(other => other.planId !== prerequisite.planId).map(other => other.planId)); }}
                  className="text-slate-500 underline hover:text-slate-800 disabled:opacity-50">
                  Remove
                </button>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-slate-500">This plan starts without waiting for other plans.</p>
      )}
      {deferredGeneration && (current.length > 0 || deferredGeneration.value !== 'none') && (
        <PlanDeferredGenerationChoice draftId={draftId} value={deferredGeneration.value} executionSettings={deferredGeneration.executionSettings}
          progress={deferredGeneration.progress} canChoose={deferredGeneration.canChoose && current.length > 0} isReadOnly={isReadOnly}
          defaultModel={deferredGeneration.defaultModel} agents={deferredGeneration.agents} onSaved={() => onChanged?.()} />
      )}
      {editable && !adding && (
        <button type="button" onClick={() => setAdding(true)}
          className="self-start rounded border border-slate-300 px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50">
          Add prerequisite
        </button>
      )}
      {editable && adding && (
        <form className="flex flex-wrap items-center gap-2 text-xs" onSubmit={event => { event.preventDefault(); if (selected) void save([...current.map(prerequisite => prerequisite.planId), selected]); }}>
          <label htmlFor={`plan-prerequisite-${draftId}`} className="text-slate-600">Wait for</label>
          <select id={`plan-prerequisite-${draftId}`} value={selected} disabled={busy || !candidates}
            onChange={event => setSelected(event.target.value)}
            className="max-w-xs rounded border border-slate-300 px-2 py-1 text-xs">
            <option value="">{candidates ? 'Choose a plan…' : 'Loading plans…'}</option>
            {options.map(draft => <option key={draft.draft_id} value={draft.draft_id}>{draftLabel(draft)} ({draft.repository})</option>)}
          </select>
          <button type="submit" disabled={busy || !selected}
            className="rounded border border-slate-300 px-2 py-1 font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50">
            Add
          </button>
        </form>
      )}
      {error && <p role="alert" className="text-xs text-red-700">{error}</p>}
    </section>
  );
};

/**
 * A saved draft's prerequisites, under its brief in the setup screen, with the choice of what happens when the
 * last one lands: wait only, generate the plan then, or generate, publish and start it. Nothing for a new plan.
 */
export const DraftPrerequisitesPanel: React.FC<{ draft?: PlannerDraft; hidden?: boolean; isReadOnly: boolean; busy?: boolean; defaultModel?: string | null; agents?: InstanceCatalogAgent[] }> = ({
  draft, hidden = false, isReadOnly, busy = false, defaultModel, agents,
}) => {
  const prerequisites = useMemo(() => draft?.dependsOnPlans ?? [], [draft?.dependsOnPlans]);
  if (!draft || hidden) return null;
  const canChoose = (draft.status ?? 'draft') === 'draft' && Boolean(draft.initial_prompt?.trim());
  return (
    <div className="mt-4 px-4 md:px-0">
      <PlanPrerequisitesPanel draftId={draft.draft_id} prerequisites={prerequisites} waitingStart={draft.waitingStart ?? null}
        canEdit={draft.status === 'draft'} isReadOnly={isReadOnly || busy}
        deferredGeneration={{ value: draft.onPrerequisitesLanded ?? 'none', executionSettings: draft.executionSettings ?? null,
          progress: draft.deferredGeneration ?? null, canChoose, defaultModel: defaultModel?.includes(':') ? defaultModel : null, agents }} />
    </div>
  );
};

export default PlanPrerequisitesPanel;
