import React from 'react';
import { ChevronRight, EyeOff, Plus } from 'lucide-react';
import { PageHeading } from './ui/PageHeading';

interface RepositoriesPageHeaderProps {
  selectedRepoName?: string;
  onAddRepository: () => void;
  showHiddenRepos: boolean;
  onToggleShowHidden: () => void;
  hiddenCount: number;
  readOnlyReason?: string;
}

export const RepositoriesPageHeader: React.FC<RepositoriesPageHeaderProps> = ({
  selectedRepoName,
  onAddRepository,
  showHiddenRepos,
  onToggleShowHidden,
  hiddenCount,
  readOnlyReason,
}) => {
  return (
    <header className="flex flex-none flex-wrap items-center gap-x-3 gap-y-1 border-b border-slate-200 bg-slate-50 px-4 py-2 sm:px-6 sm:py-4">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <PageHeading className="shrink-0">Repositories</PageHeading>
        {selectedRepoName && (
          <>
            <ChevronRight className="hidden h-4 w-4 shrink-0 text-slate-400 lg:block" aria-hidden="true" />
            <h2 className="hidden truncate text-sm font-medium text-slate-600 lg:block" title={selectedRepoName}>
              {selectedRepoName}
            </h2>
          </>
        )}
      </div>
      {hiddenCount > 0 && (
        <label className="order-last flex min-h-10 basis-full cursor-pointer items-center gap-2 text-sm text-slate-600 hover:text-slate-900 sm:order-none sm:min-h-9 sm:basis-auto">
          <input
            type="checkbox"
            checked={showHiddenRepos}
            onChange={onToggleShowHidden}
            disabled={readOnlyReason !== undefined}
            className="h-4 w-4 rounded border-slate-300 accent-teal-600 focus-visible:outline-teal-600"
          />
          <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Show hidden ({hiddenCount})</span>
        </label>
      )}
      <button
        type="button"
        onClick={onAddRepository}
        disabled={readOnlyReason !== undefined}
        title={readOnlyReason ?? 'Add Repository'}
        aria-label="+ Add Repository"
        className="inline-flex min-h-10 shrink-0 items-center gap-1.5 rounded-md bg-teal-600 px-3 text-sm font-medium text-white transition-colors hover:bg-teal-700 focus-visible:outline-offset-2 focus-visible:outline-teal-600 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-9"
      >
        <Plus size={16} aria-hidden="true" />Add<span className="hidden min-[380px]:inline">Repository</span>
      </button>
    </header>
  );
};
