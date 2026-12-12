import React, { useMemo } from 'react';
import { Star } from 'lucide-react';
import { RepositoryIndexingStatus, MonitoredRepo } from '../api/proprApi';
import { RepositoryListItem } from './RepositoryListItem';
import { EmptyRepositoryState } from './EmptyRepositoryState';
import { RepositoriesLoadingState } from './RepositoriesLoadingState';
import { RepositoriesErrorState } from './RepositoriesErrorState';

const SectionHeading: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <h2 className="flex items-center gap-1.5 border-b border-slate-200 bg-slate-50 px-4 py-2 text-xs font-semibold tracking-wide text-slate-600 sm:px-6">
    {children}
  </h2>
);

interface RepositoryListContentProps {
  repos: MonitoredRepo[];
  loading: boolean;
  error: string | null;
  indexingStatuses: Record<string, RepositoryIndexingStatus>;
  selectedRepoId: string | null;
  onSelect: (repoId: string) => void;
  onRetry: () => void;
}

export const RepositoryListContent: React.FC<RepositoryListContentProps> = ({
  repos,
  loading,
  error,
  indexingStatuses,
  selectedRepoId,
  onSelect,
  onRetry,
}) => {
  // Separate starred and non-starred repos
  const { starredRepos, unstarredRepos } = useMemo(() => {
    const starred: MonitoredRepo[] = [];
    const unstarred: MonitoredRepo[] = [];
    repos.forEach(repo => {
      if (repo.starred) {
        starred.push(repo);
      } else {
        unstarred.push(repo);
      }
    });
    return { starredRepos: starred, unstarredRepos: unstarred };
  }, [repos]);

  // Group non-starred repositories by organization (owner) - must be called unconditionally
  const groupedRepos = useMemo(() => {
    const groups: Record<string, MonitoredRepo[]> = {};
    unstarredRepos.forEach(repo => {
      const [org] = repo.name.split('/');
      if (!groups[org]) {
        groups[org] = [];
      }
      groups[org].push(repo);
    });
    return groups;
  }, [unstarredRepos]);

  const orgNames = Object.keys(groupedRepos);

  if (loading && repos.length === 0) {
    return <RepositoriesLoadingState />;
  }

  if (error && repos.length === 0 && !loading) {
    return <RepositoriesErrorState error={error} onRetry={onRetry} />;
  }

  // Helper function to render a repository list item with all props
  const renderRepoItem = (repo: MonitoredRepo) => (
    <RepositoryListItem
      key={repo.id}
      repo={repo}
      indexingStatuses={indexingStatuses}
      isSelected={repo.id === selectedRepoId}
      onSelect={onSelect}
    />
  );

  const hasStarred = starredRepos.length > 0;

  return (
    <div className="flex flex-col">
      {/* Starred repositories section */}
      {hasStarred && (
        <div>
          <SectionHeading>
            <Star className="h-3.5 w-3.5 fill-amber-400 text-amber-500" aria-hidden="true" />
            Starred
          </SectionHeading>
          {starredRepos.map(renderRepoItem)}
        </div>
      )}

      {/* Non-starred repositories */}
      {orgNames.length > 1 ? (
        // Multiple organizations - show grouped with headers
        orgNames.map((org) => (
          <div key={org}>
            <SectionHeading><span className="truncate" title={org}>{org}</span></SectionHeading>
            {groupedRepos[org].map(renderRepoItem)}
          </div>
        ))
      ) : (
        // Single organization or no repos - don't show header for unstarred
        unstarredRepos.map(renderRepoItem)
      )}
      {repos.length === 0 && <EmptyRepositoryState />}
    </div>
  );
};
