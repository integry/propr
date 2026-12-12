import { formatDateTime, formatRelativeTime } from '../utils/dateFormat';
import React from 'react';
import { GitBranch, Github } from 'lucide-react';
import { RepositoryIndexingStatus, MonitoredRepo } from '../api/proprApi';
import { getRepoStatusKey } from '../api/repoIndexingApi';
import { RepositoryIcon } from './RepositoryIcon';

type RepoStatusType = 'indexed' | 'indexing' | 'failed' | 'idle';

// Status dot with pulsing animation for indexing
const StatusDot: React.FC<{ status: RepoStatusType; className?: string }> = ({ status, className = "" }) => {
  const dotColors = {
    indexed: 'bg-teal-500',
    indexing: 'bg-blue-500 animate-pulse',
    failed: 'bg-red-500',
    idle: 'bg-slate-300'
  };
  return <span className={`inline-block w-2 h-2 shrink-0 rounded-full ${dotColors[status]} ${className}`} />;
};

// Calculate progress text for indexing status
const getProgressText = (status: RepositoryIndexingStatus): string => {
  const progress = status.progress;
  if (!progress) return 'Starting...';

  if (progress.phase === 'directories') {
    const dirPercent = progress.totalDirectories > 0
      ? Math.round((progress.processedDirectories / progress.totalDirectories) * 100)
      : 0;
    return `${dirPercent}%`;
  }
  return `${progress.percentComplete || 0}%`;
};

// Get status info from indexing status
const getStatusInfo = (status: RepositoryIndexingStatus | undefined): {
  statusType: RepoStatusType;
  statusText: string;
  progressText?: string;
} => {
  if (!status) {
    return { statusType: 'idle', statusText: 'Not indexed' };
  }

  switch (status.indexing_status) {
    case 'indexing':
      return { statusType: 'indexing', statusText: 'Indexing', progressText: getProgressText(status) };
    case 'completed':
      return { statusType: 'indexed', statusText: 'Indexed' };
    case 'failed':
      return { statusType: 'failed', statusText: 'Failed' };
    case 'idle':
    default:
      return { statusType: 'idle', statusText: 'Not indexed' };
  }
};

const getRepositoryListItemClassName = (isSelected: boolean) => (
  `cursor-pointer border-b border-slate-200 transition-colors ${isSelected ? 'bg-teal-50 shadow-[inset_3px_0_0_0_theme(colors.teal.600)]' : 'hover:bg-slate-50'}`
);

const getStatusTextClassName = (statusType: RepoStatusType) => {
  const colorClass = {
    indexed: 'text-teal-700',
    indexing: 'text-blue-600',
    failed: 'text-red-600',
    idle: 'text-slate-500'
  };

  return `inline-flex shrink-0 items-center gap-1.5 ${colorClass[statusType]}`;
};

interface RepositoryListItemProps {
  repo: MonitoredRepo;
  indexingStatuses: Record<string, RepositoryIndexingStatus>;
  isSelected?: boolean;
  onSelect?: (repoId: string) => void;
}

export const RepositoryListItem: React.FC<RepositoryListItemProps> = ({
  repo,
  indexingStatuses,
  isSelected = false,
  onSelect,
}) => {
  // Get indexing status for this repo
  const repoStatus = indexingStatuses[getRepoStatusKey(repo.name, repo.baseBranch)];
  const { statusType, statusText, progressText } = getStatusInfo(repoStatus);
  const itemClassName = getRepositoryListItemClassName(isSelected);
  const statusClassName = getStatusTextClassName(statusType);

  return (
    <div
      className={itemClassName}
      onClick={() => onSelect?.(repo.id)}
    >
      <div className="space-y-1 px-4 py-2.5 sm:px-6">
        <div className="flex min-w-0 items-center gap-2">
          <RepositoryIcon
            repository={repo.name}
            iconPath={repoStatus?.icon_path}
            revision={repoStatus?.last_indexed_hash || repo.baseBranch || 'HEAD'}
            className="h-5 w-5 shrink-0"
            fallbackClassName="text-slate-400"
          />
          <button
            type="button"
            className="touch-hit min-w-0 flex-1 text-left text-sm font-semibold text-slate-900 rounded focus-visible:outline-teal-500"
            title={repo.alias ? `${repo.alias} (${repo.name})` : repo.name}
            aria-label={`Select ${repo.name}`}
            aria-pressed={isSelected}
          >
            {/* The label truncates, not the button: overflow on the button would clip its touch hit box. */}
            <span className="block truncate">{repo.alias || repo.name}</span>
          </button>
          {!repo.enabled && <span className="shrink-0 text-xs text-slate-500">Disabled</span>}
          <a
            href={`https://github.com/${repo.name}`}
            target="_blank"
            rel="noopener noreferrer"
            className="touch-hit flex h-6 w-6 shrink-0 items-center justify-center rounded text-slate-500 hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-teal-600"
            title="View on GitHub"
            aria-label={`View ${repo.name} on GitHub`}
            onClick={(e) => e.stopPropagation()}
          >
            <Github className="h-4 w-4" />
          </a>
        </div>
        <div className="flex min-h-5 flex-wrap items-center gap-x-2 gap-y-1 pl-7 text-xs tabular-nums text-slate-500">
          <span className={statusClassName} title={statusText}>
            <StatusDot status={!repo.enabled || repo.hidden ? 'idle' : statusType} />
            {statusText}
            {progressText && <span>({progressText})</span>}
          </span>
          {repo.baseBranch && (
            <span className="inline-flex min-w-0 max-w-[40%] items-center gap-1" title={repo.baseBranch}>
              <GitBranch className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span className="truncate">{repo.baseBranch}</span>
            </span>
          )}
          {repoStatus?.last_indexed_hash && (
            <code className="text-slate-600" title={repoStatus.last_indexed_hash}>
              {repoStatus.last_indexed_hash.slice(0, 7)}
            </code>
          )}
          {repoStatus?.last_indexed_at && (
            <time dateTime={repoStatus.last_indexed_at} title={`Last indexed: ${formatDateTime(repoStatus.last_indexed_at)}`} className="ml-auto">
              {formatRelativeTime(repoStatus.last_indexed_at)}
            </time>
          )}
        </div>
      </div>
    </div>
  );
};
