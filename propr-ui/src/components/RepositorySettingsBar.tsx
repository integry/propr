import { ActiveRuntimeNotes } from './AgentExecutionRuntime';
import { RelativeTime } from './ui/RelativeTime';
import { useDemoMode } from '../contexts/DemoModeContext';
import { Link } from 'react-router-dom';
import React, { useState } from 'react';
import { RefreshCw, Square, Trash2 } from 'lucide-react';
import type { RepositoryIndexingStatus } from '../api/proprApi';
import { IndexingStatusIndicator } from './IndexingStatusIndicator';
import { DeleteRepoDialog } from './DeleteRepoDialog';
import { RepositoryAutomationSettings, repositorySettingsToggleClassName, type RepositoryAutomationSettingsProps } from './RepositoryAutomationSettings';

interface RepositorySettingsBarProps extends RepositoryAutomationSettingsProps {
  indexingStatus: RepositoryIndexingStatus | undefined;
  onToggle: (repoId: string) => void;
  onRemove: (repoId: string) => void | Promise<void>;
  onStopIndexing: (repoName: string, baseBranch?: string) => void;
  onReindex: (repoName: string, baseBranch?: string) => void;
  onToggleStar: (repoId: string) => void;
  onToggleHidden: (repoId: string) => void;
  onToggleNotifications: (repoId: string) => void;
}

export const RepositorySettingsBar: React.FC<RepositorySettingsBarProps> = (props) => {
  const { repo, indexingStatus, onToggle, onRemove, onStopIndexing, onReindex,
    onToggleStar, onToggleHidden, onToggleNotifications, isReadOnly } = props;
  const { isDemoMode } = useDemoMode();
  const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const isIndexing = indexingStatus?.indexing_status === 'indexing';

  const handleDeleteConfirm = async () => {
    if (isReadOnly) return;
    setIsDeleting(true);
    try {
      await onRemove(repo.id);
    } finally {
      setIsDeleting(false);
      setIsDeleteDialogOpen(false);
    }
  };

  return (
    <section
      aria-label={`Settings for ${repo.name}`}
      className="h-full overflow-y-auto scrollbar-stealth bg-white"
    >
      <div className="w-full max-w-3xl px-4 py-3 sm:px-6">
        {!isDemoMode && <Link to="/tasks/new" state={{ initialRepository: repo.name }} className="mb-5 inline-flex rounded-md bg-teal-600 px-4 py-2 text-sm font-medium text-white">New task</Link>}
        <div>
          <h3 className="mb-2 text-[10px] uppercase font-bold tracking-widest text-slate-500">Repository</h3>
          <ActiveRuntimeNotes feature="repository-network" />
          <label className="flex items-center justify-between gap-4 py-2 text-xs text-slate-600">
            <span className="min-w-0">
              <span className="block">Monitor repository</span>
              <span className="mt-1 block text-slate-500">Process new issues in this repository.</span>
            </span>
            <input type="checkbox" checked={repo.enabled} onChange={() => onToggle(repo.id)} disabled={isReadOnly} aria-label={`Monitor ${repo.name}`} className="sr-only peer" />
            <span className={repositorySettingsToggleClassName} />
          </label>
          <label className="flex items-center justify-between gap-4 py-2 text-xs text-slate-600">
            <span className="min-w-0">Star repository</span>
            <input type="checkbox" checked={repo.starred === true} onChange={() => onToggleStar(repo.id)} disabled={isReadOnly} aria-label="Star repository" className="sr-only peer" />
            <span className={repositorySettingsToggleClassName} />
          </label>
          <label className="flex items-center justify-between gap-4 py-2 text-xs text-slate-600">
            <span className="min-w-0">Hide repository</span>
            <input type="checkbox" checked={repo.hidden === true} onChange={() => onToggleHidden(repo.id)} disabled={isReadOnly} aria-label="Hide repository" className="sr-only peer" />
            <span className={repositorySettingsToggleClassName} />
          </label>
        </div>

        <div className="mt-8 border-t border-slate-200 pt-6">
          <h3 className="mb-2 text-[10px] uppercase font-bold tracking-widest text-slate-500">Notifications</h3>
          <label className="flex items-center justify-between gap-4 py-2 text-xs text-slate-600">
            <span className="min-w-0">
              <span className="block">Notifications</span>
              <span className="mt-1 block text-slate-500">Generate Inbox and push notifications for this repository. Turning this off silences plan, task, review, pull request, and indexing notifications without changing automation.</span>
            </span>
            <input type="checkbox" checked={repo.notificationsEnabled !== false} onChange={() => onToggleNotifications(repo.id)} disabled={isReadOnly} aria-label={`Notifications for ${repo.name}`} className="sr-only peer" />
            <span className={repositorySettingsToggleClassName} />
          </label>
        </div>

        <RepositoryAutomationSettings {...props} />

        <div className="mt-8 border-t border-slate-200 pt-6">
          <h3 className="mb-2 text-[10px] uppercase font-bold tracking-widest text-slate-500">Indexing</h3>
          <dl className="text-xs text-slate-600">
            <div className="flex items-center justify-between gap-4 py-2">
              <dt className="shrink-0">Current Branch</dt>
              <dd className="min-w-0 break-all rounded-sm bg-slate-100 px-1.5 py-0.5 font-mono text-slate-700">{repo.baseBranch || 'HEAD'}</dd>
            </div>
            <div className="flex items-start justify-between gap-4 py-2">
              <dt className="shrink-0">Last Indexed</dt>
              <dd className="flex min-w-0 flex-wrap items-center justify-end gap-2 text-right">
                {indexingStatus?.last_indexed_hash && (
                  <a
                    href={`https://github.com/${repo.name}/commit/${indexingStatus.last_indexed_hash}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={indexingStatus.last_indexed_commit_message || indexingStatus.last_indexed_hash}
                    className="rounded-sm bg-slate-100 px-1.5 py-0.5 font-mono text-slate-700 hover:text-teal-700"
                  >
                    {indexingStatus.last_indexed_hash.slice(0, 7)}
                  </a>
                )}
                {indexingStatus?.last_indexed_at ? (
                  <RelativeTime value={indexingStatus.last_indexed_at} className="text-slate-500" />
                ) : <span className="text-slate-500">Never</span>}
              </dd>
            </div>
            {indexingStatus?.indexing_status !== 'completed' && (
              <div className="flex items-start justify-between gap-4 py-2">
                <dt className="shrink-0">Status</dt>
                <dd className="min-w-0">
                  {indexingStatus ? <IndexingStatusIndicator status={indexingStatus} /> : <span className="text-slate-500">Not indexed</span>}
                </dd>
              </div>
            )}
          </dl>
          <div className="flex items-center justify-between gap-4 py-2 text-xs text-slate-600">
            <span className="min-w-0">Reindex</span>
            <div className="flex flex-wrap justify-end gap-2">
              <button
                type="button"
                aria-label="Reindex repository"
                onClick={() => onReindex(repo.name, repo.baseBranch)}
                disabled={isIndexing || isReadOnly}
                className="inline-flex items-center gap-2 rounded border border-slate-200 px-3 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${isIndexing ? 'animate-spin' : ''}`} />
                Reindex
              </button>
              {isIndexing && (
                <button
                  type="button"
                  onClick={() => onStopIndexing(repo.name, repo.baseBranch)}
                  disabled={isReadOnly}
                  className="inline-flex items-center gap-2 rounded border border-red-200 px-3 py-2 text-xs font-medium text-red-600 hover:bg-red-50 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Square className="h-3.5 w-3.5" />
                  Stop indexing
                </button>
              )}
            </div>
          </div>
        </div>

        <div className="mt-8 border-t border-slate-200 pt-6">
          <button
            type="button"
            onClick={() => setIsDeleteDialogOpen(true)}
            disabled={isReadOnly}
            aria-describedby={`remove-repository-description-${repo.id}`}
            className="inline-flex items-center gap-2 rounded-md border border-red-200 bg-red-50/50 px-4 py-2 text-left text-xs font-medium text-red-600 hover:bg-red-50 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Trash2 className="h-3.5 w-3.5 shrink-0" />
            Remove repository from ProPR
          </button>
          <p id={`remove-repository-description-${repo.id}`} className="mt-2 ml-[39px] text-xs text-slate-500">
            This only stops tracking the repository in ProPR. It will not affect the repository on GitHub.
          </p>
        </div>
      </div>
      <DeleteRepoDialog
        isOpen={isDeleteDialogOpen}
        repoName={repo.name}
        onClose={() => setIsDeleteDialogOpen(false)}
        onConfirm={handleDeleteConfirm}
        isLoading={isDeleting}
      />
    </section>
  );
};
