import React, { useId } from 'react';
import { Link } from 'react-router-dom';
import { RepositorySelector, type RepoOption } from '../RepositorySelector';
import { useDecoratedRepoOptions } from '../../hooks/useDecoratedRepoOptions';
import { useIsMobile } from '../../hooks/useIsMobile';
import { ListSearchInput } from '../ListSearchInput';
import { TASK_SEARCH_MAX_LENGTH } from './searchLimits';
import { AssigneeFilter } from './AssigneeFilter';
import { ColumnPicker } from './ColumnPicker';
import type { TaskColumnSettings } from './useTaskColumns';
import './task-filters.css';
import { PageHeading } from '../ui/PageHeading';

interface FiltersProps {
  columnSettings?: TaskColumnSettings;
  hideFilters?: boolean;
  showViewAll?: boolean;
  filter: string;
  setFilter: (filter: string) => void;
  repoFilter: string;
  setRepoFilter: (repo: string) => void;
  availableRepos: RepoOption[];
  reposLoading: boolean;
  searchQuery: string;
  setSearchQuery: (query: string) => void;
  /** `all`, `me`, `unassigned`, or comma-separated logins. */
  assigneeFilter: string;
  setAssigneeFilter: (assignee: string) => void;
  /** Logins the filter lists before anything is typed; empty without a signed-in user. */
  assigneePeople: string[];
  /** Whether a user is signed in, so `Assigned to me` has someone to mean. */
  canFilterToMe: boolean;
}

const normalizeFilterValue = (filter: string): string => {
  switch (filter) {
    case 'implementing':
      return 'active';
    case 'pending':
      return 'waiting';
    default:
      return filter;
  }
};

const STATUSES = [
  ['all', 'All tasks'],
  ['attention', 'Needs attention'],
  ['active', 'Active'],
  ['completed', 'Completed'],
  ['failed', 'Failed'],
  ['waiting', 'Waiting'],
] as const;

/**
 * These look like tabs but filter the same list, not six different panels.
 * A native radio group gives them one tab stop and arrow-key navigation.
 * A phone uses a native picker instead of squeezing or scrolling the labels.
 */
const StatusFilter: React.FC<Pick<FiltersProps, 'filter' | 'setFilter'> & { compact: boolean }> = ({ filter, setFilter, compact }) => {
  const name = useId();
  const selected = normalizeFilterValue(filter);
  if (compact) {
    return (
      <select
        aria-label="Task status"
        data-testid="task-status-filter"
        value={selected}
        onChange={event => setFilter(event.target.value)}
        className={`ledger-control min-h-11 min-w-0 px-2 text-sm ${selected === 'all' ? '' : 'border-teal-300 bg-teal-50 text-teal-800'}`}
      >
        {STATUSES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
    );
  }
  return (
    <div role="radiogroup" aria-label="Task status" data-testid="task-status-filter" className="task-status-options border-b border-hairline">
      {STATUSES.map(([value, label]) => (
        <label key={value} className="group relative cursor-pointer">
          <input
            type="radio"
            name={name}
            value={value}
            checked={selected === value}
            onChange={() => setFilter(value)}
            className="peer absolute inset-0 h-full w-full cursor-pointer opacity-0"
          />
          <span className="flex min-h-10 items-center justify-center whitespace-nowrap border-b-2 border-transparent font-medium text-muted transition-colors group-hover:text-ink peer-checked:border-teal-600 peer-checked:text-teal-700 peer-focus-visible:rounded-sm peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-[-2px] peer-focus-visible:outline-teal-600">
            {label}
          </span>
        </label>
      ))}
    </div>
  );
};

const RepoFilter: React.FC<Pick<FiltersProps, 'repoFilter' | 'setRepoFilter' | 'availableRepos' | 'reposLoading'> & { compact: boolean }> = ({
  repoFilter, setRepoFilter, availableRepos, reposLoading, compact,
}) => {
  const repos = useDecoratedRepoOptions(availableRepos);
  return (
    <RepositorySelector
      repos={compact ? repos.map(repo => repo.name === 'all' ? { ...repo, displayName: 'All Repos' } : repo) : repos}
      selectedRepo={repoFilter}
      onRepoChange={setRepoFilter}
      isLoading={reposLoading}
      labelLayout="stacked"
      hideCountOnMobile
      className="task-repo-filter min-w-0"
    />
  );
};

export const Filters: React.FC<FiltersProps> = ({
  hideFilters,
  showViewAll,
  columnSettings,
  filter,
  setFilter,
  repoFilter,
  setRepoFilter,
  availableRepos,
  reposLoading,
  searchQuery,
  setSearchQuery,
  assigneeFilter,
  setAssigneeFilter,
  assigneePeople,
  canFilterToMe,
}) => {
  // Match the shell: its fixed bottom navigation reserves space up to md.
  const isMobile = useIsMobile(768);

  const viewAll = showViewAll && (
    <Link to="/tasks" className="ml-auto text-sm font-medium text-teal-700 hover:underline">
      View All Tasks
    </Link>
  );
  if (hideFilters) return viewAll ? <div className="flex">{viewAll}</div> : null;

  const status = <StatusFilter filter={filter} setFilter={setFilter} compact={isMobile} />;
  const search = (
    <ListSearchInput
      value={searchQuery}
      onChange={setSearchQuery}
      onClear={() => setSearchQuery('')}
      label="Search tasks"
      maxLength={TASK_SEARCH_MAX_LENGTH}
      className="task-search min-w-0 flex-1"
      touch={isMobile}
    />
  );
  const repository = (reposLoading || availableRepos.length > 1) && (
    <RepoFilter repoFilter={repoFilter} setRepoFilter={setRepoFilter} availableRepos={availableRepos} reposLoading={reposLoading} compact={isMobile} />
  );
  const assignee = (
    <AssigneeFilter
      assigneeFilter={assigneeFilter}
      setAssigneeFilter={setAssigneeFilter}
      people={assigneePeople}
      canFilterToMe={canFilterToMe}
      className="min-w-0"
      touch={isMobile}
    />
  );

  if (isMobile) {
    return (
      <div className="task-filters task-mobile-filters grid gap-2">
        <div className="task-mobile-scope flex min-w-0 items-center gap-2">
          <PageHeading className="mr-auto flex-none">Tasks</PageHeading>
          {status}
          {repository}
        </div>
        <div className="flex min-w-0 items-center gap-2">
          {search}
          {assignee}
        </div>
        {viewAll}
      </div>
    );
  }

  return (
    <div className="task-filters">
      <div className="task-filter-layout">
        <div className="task-filter-heading mb-2 flex items-center justify-between gap-2">
          <div>
            <PageHeading>Tasks</PageHeading>
            <p className="task-list-caption mt-1 text-sm text-muted">Track runs, reviews, and pull requests.</p>
          </div>
          {viewAll}
        </div>
        {status}
        <div className="task-query-tools mt-3 flex min-w-0 items-center gap-3">
          {search}
          {repository}
          {assignee}
          {columnSettings && <ColumnPicker {...columnSettings} />}
        </div>
      </div>
    </div>
  );
};
