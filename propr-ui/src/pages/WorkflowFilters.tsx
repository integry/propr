import type { ReactNode } from 'react';
import { RepositorySelector, type RepoOption } from '../components/RepositorySelector';

interface WorkflowFiltersProps {
  kind: 'goals' | 'plans';
  status: string;
  onStatusChange: (value: string) => void;
  repository: string;
  onRepositoryChange: (value: string) => void;
  repositories?: RepoOption[];
  children: ReactNode;
}

/** Keep the two controls aligned in the list header. The repository takes the remaining width on phones. */
export function WorkflowFilters({
  kind, status, onStatusChange, repository, onRepositoryChange, repositories, children,
}: WorkflowFiltersProps) {
  return (
    <div className="flex min-w-0 flex-1 items-center justify-end gap-2 sm:max-w-[480px]">
      <select
        value={status}
        onChange={event => onStatusChange(event.target.value)}
        aria-label={`Filter ${kind} by status`}
        className="ledger-control h-[38px] w-[120px] flex-none px-2 text-sm max-[380px]:w-[110px] max-[380px]:px-1 sm:w-auto sm:px-3"
      >
        {children}
      </select>
      {repositories && (
        <div role="group" aria-label={`Filter ${kind} by repository`} className="min-w-0 max-w-[220px] flex-1 sm:max-w-[320px]">
          <RepositorySelector
            repos={repositories}
            selectedRepo={repository}
            onRepoChange={onRepositoryChange}
            labelLayout="stacked"
            className="w-full min-w-0"
          />
        </div>
      )}
    </div>
  );
}
