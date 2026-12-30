import { useEffect, useState } from 'react';
import { parseOrdinaryIssueQueueSettings, type OrdinaryIssueQueueSettings } from '@propr/shared';
import type { MonitoredRepo } from '../api/proprApi';

export type OrdinaryIssueQueueUpdate = (repoId: string, settings: OrdinaryIssueQueueSettings) => void;

export function RepositoryOrdinaryIssueQueueControl({ repo, onUpdate, isReadOnly }: {
  repo: MonitoredRepo;
  onUpdate?: OrdinaryIssueQueueUpdate;
  isReadOnly: boolean;
}) {
  const stored = parseOrdinaryIssueQueueSettings(repo.ordinaryIssueQueue);
  const storedLabels = stored.priorityLabels.join('\n');
  const [labels, setLabels] = useState(storedLabels);
  const [respectBlockedBy, setRespectBlockedBy] = useState(stored.respectBlockedBy);
  const [error, setError] = useState('');
  useEffect(() => {
    setLabels(storedLabels);
    setRespectBlockedBy(stored.respectBlockedBy);
    setError('');
  }, [repo.id, storedLabels, stored.respectBlockedBy]);
  if (isReadOnly || !onUpdate) return null;
  const changed = labels !== storedLabels || respectBlockedBy !== stored.respectBlockedBy;
  const commit = () => {
    try {
      const settings = parseOrdinaryIssueQueueSettings({ priorityLabels: labels.split('\n').map(label => label.trim()).filter(Boolean), respectBlockedBy });
      setError('');
      onUpdate(repo.id, settings);
    } catch (failure) { setError((failure as Error).message); }
  };
  return (
    <fieldset className="w-full min-w-0 border-t border-slate-200 pt-3 text-xs text-slate-600" onClick={event => event.stopPropagation()}>
      <legend className="font-medium text-slate-700">Ordinary issue queue</legend>
      <p className="mb-2 text-slate-500">Requires durable issue dispatch. Applies to waiting independent labelled issues, not plans, goals or retries. <a className="text-teal-700 underline" href="https://docs.propr.dev/docs/operations/configuration-reference#ordinary-issue-queue" target="_blank" rel="noopener noreferrer">Activation instructions</a></p>
      <label className="block">
        <span className="block mb-1">Priority labels (highest first)</span>
        <textarea rows={3} value={labels} onChange={event => setLabels(event.target.value)} aria-label={`Issue priority labels for ${repo.name}`} placeholder={'p1\np2\np3'} className="w-full rounded border border-slate-200 bg-white px-2 py-1.5" />
      </label>
      <p className="mb-2 text-slate-500">One GitHub label per line. Ties keep the original queue order. Empty means no priority ordering.</p>
      <label className="flex items-start gap-2 py-2">
        <input type="checkbox" checked={respectBlockedBy} onChange={event => setRespectBlockedBy(event.target.checked)} className="accent-teal-600" aria-label={`Respect blocked-by links for ${repo.name}`} />
        <span>Wait for GitHub blocked-by issues to close<span className="block text-slate-500">Unavailable dependency information also keeps the issue waiting.</span></span>
      </label>
      {error && <p role="alert" className="text-red-600">{error}</p>}
      <button type="button" disabled={!changed} onClick={commit} className="rounded border border-teal-600 px-2 py-1 text-teal-700 disabled:opacity-40">Save issue queue settings</button>
    </fieldset>
  );
}
