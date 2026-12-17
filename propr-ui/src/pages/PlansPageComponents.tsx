import React from 'react';
import { Link } from 'react-router-dom';
import { FileText, Search, Filter, ChevronLeft, ChevronRight, Trash2 } from 'lucide-react';
import { DraftListItem } from '../api/proprApi';
import { getDraftDisplayName } from '../components/TaskPlanner/planDisplayName';
import { CreatorMarker } from '../components/CreatorMarker';
import { ListRepository } from '../components/ui/RepositoryChip';
import {
  getEffectiveStatus,
  renderStatusStrip,
  formatRelativeTime,
  getRepositoryShortName,
  hasMultipleRepositoryOwners,
  toSingleLinePlainText
} from './PlansPageUtils';

interface EmptyStateProps {
  type: 'no-plans' | 'no-search-results' | 'no-filter-results';
  searchQuery?: string;
  onCreatePlan: () => void;
  onClearSearch?: () => void;
  onClearFilter?: () => void;
}

export const EmptyState: React.FC<EmptyStateProps> = ({
  type,
  searchQuery,
  onCreatePlan,
  onClearSearch,
  onClearFilter
}) => {
  if (type === 'no-plans') {
    return (
      <div className="ledger-panel mx-4 my-4 px-4 py-10 text-center [overflow-wrap:anywhere] sm:mx-6 sm:py-14">
        <div className="mb-4">
          <FileText className="mx-auto h-10 w-10 text-teal-600" aria-hidden="true" />
        </div>
        <h3 className="text-lg font-semibold text-slate-900 mb-2">Welcome to Implementation Plans</h3>
        <p className="text-slate-600 mb-2">Ready to create your first plan?</p>
        <p className="text-slate-500 text-sm mb-6">
          Make sure you have at least one <Link to="/repositories" className="text-teal-600 hover:text-teal-700 underline">repository configured</Link> before getting started.
        </p>
        <button
          onClick={onCreatePlan}
          className="inline-block px-4 py-2 bg-teal-600 text-white rounded-md hover:bg-teal-700 transition-colors"
        >
          Create Your First Plan
        </button>
      </div>
    );
  }

  if (type === 'no-search-results') {
    return (
      <div className="ledger-panel mx-4 my-4 px-4 py-10 text-center [overflow-wrap:anywhere] sm:mx-6 sm:py-14">
        <div className="mb-4">
          <Search className="mx-auto h-10 w-10 text-slate-400" />
        </div>
        <p className="text-slate-600 mb-4">No plans found matching "{searchQuery}"</p>
        <button
          onClick={onClearSearch}
          className="inline-block px-4 py-2 bg-teal-600 text-white rounded-md hover:bg-teal-700 transition-colors"
        >
          Clear Search
        </button>
      </div>
    );
  }

  return (
    <div className="ledger-panel mx-4 my-4 px-4 py-10 text-center [overflow-wrap:anywhere] sm:mx-6 sm:py-14">
      <div className="mb-4">
        <Filter className="mx-auto h-10 w-10 text-slate-400" />
      </div>
      <p className="text-slate-600 mb-4">No plans found for the selected repository.</p>
      <button
        onClick={onClearFilter}
        className="inline-block px-4 py-2 bg-teal-600 text-white rounded-md hover:bg-teal-700 transition-colors"
      >
        Show All Plans
      </button>
    </div>
  );
};

// On a phone the title and metadata take the full first row, above the age and actions.
const planColumns = 'md:grid-cols-[minmax(0,18%)_minmax(0,1fr)_6rem_8.25rem] md:gap-x-3';

interface PlansListItemProps {
  draft: DraftListItem;
  readOnly?: boolean;
  abortingId: string | null;
  onDelete: (id: string, e: React.MouseEvent) => void;
  onAbort: (id: string, e: React.MouseEvent) => void;
  /** Show "owner/repo" because the listed plans span more than one owner. */
  showRepositoryOwner?: boolean;
}

export const PlansListItem: React.FC<PlansListItemProps> = ({
  draft,
  readOnly = false,
  abortingId,
  onDelete,
  onAbort,
  showRepositoryOwner = false
}) => {
  const effectiveStatus = getEffectiveStatus(draft.status, draft.issue_summary);
  const repoName = getRepositoryShortName(draft.repository, showRepositoryOwner);
  const title = toSingleLinePlainText(getDraftDisplayName(draft, draft.initial_prompt)) || 'Untitled Plan';

  const action = readOnly || effectiveStatus === 'merged' ? 'View'
    : (effectiveStatus === 'executed' || effectiveStatus === 'pr_created') ? 'Manage' : 'Resume';
  const canStop = !readOnly && draft.status === 'generating';
  const href = `/studio/${draft.draft_id}`;

  return (
    <div className={`group grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-y-1 border-b border-hairline px-4 py-2.5 transition-colors last:border-b-0 hover:bg-teal-50/50 sm:last:rounded-b-xl md:py-3 ${planColumns}`}>
      <Link to={href} className="hidden min-w-0 rounded leading-4 focus-visible:outline-teal-600 md:block">
        <ListRepository repository={draft.repository} label={repoName} />
      </Link>
      <Link to={href} className="col-span-2 min-w-0 rounded focus-visible:outline-teal-600 md:col-span-1">
        <div className="mb-1 min-w-0 leading-4 md:hidden">
          <ListRepository repository={draft.repository} label={repoName} />
        </div>
        <div className="mb-1 text-sm font-semibold text-slate-900 max-md:line-clamp-2 max-md:[overflow-wrap:anywhere] md:truncate" title={title}>
          {title}
        </div>
        <div className="flex flex-wrap items-center gap-1 text-xs tabular-nums">
          {renderStatusStrip(draft.issue_summary, effectiveStatus)}
          {draft.created_by && (
            <span className="ml-1.5 hidden min-w-0 items-center gap-2.5 sm:inline-flex">
              <span aria-hidden="true" className="text-slate-300">•</span>
              <CreatorMarker creator={draft.created_by} />
            </span>
          )}
        </div>
      </Link>
      <span className="text-xs tabular-nums text-slate-500 md:text-right">
        {formatRelativeTime(draft.updated_at)}
      </span>
      <div className="flex min-w-0 flex-wrap items-center justify-end gap-1">
        {!readOnly && (
          <button
            type="button"
            onClick={(e) => onDelete(draft.draft_id, e)}
            className="inline-flex h-10 w-10 items-center justify-center rounded-md text-slate-500 transition-colors hover:bg-red-50 hover:text-red-700 focus-visible:outline-teal-600 md:h-8 md:w-8"
            title="Delete"
            aria-label={`Delete ${title}`}
          >
            <Trash2 size={16} aria-hidden="true" />
          </button>
        )}
        {canStop && (
          <button
            type="button"
            onClick={(e) => onAbort(draft.draft_id, e)}
            disabled={abortingId === draft.draft_id}
            className="inline-flex min-h-10 items-center rounded-md border border-amber-200 bg-white px-2 text-xs font-medium text-amber-800 hover:bg-amber-50 focus-visible:outline-teal-600 disabled:opacity-50 md:min-h-8"
          >
            {abortingId === draft.draft_id ? 'Stopping...' : 'Stop'}
          </button>
        )}
        <Link
          to={href}
          className={`inline-flex h-10 min-w-10 items-center justify-center rounded-md border border-slate-200 bg-white px-2 text-xs font-medium text-slate-700 transition-colors hover:border-teal-300 hover:text-teal-700 focus-visible:outline-teal-600 md:h-8 md:min-w-8 ${canStop ? 'md:px-1' : 'gap-1 md:w-[5.5rem]'}`}
          title={action}
          aria-label={`${action} ${title}`}
        >
          {!canStop && <span>{action}</span>}
          <ChevronRight size={14} className="shrink-0" aria-hidden="true" />
        </Link>
      </div>
    </div>
  );
};

interface PaginationControlsProps {
  currentPage: number;
  totalPages: number;
  totalDrafts: number;
  pageSize: number;
  hasMore: boolean;
  loading: boolean;
  onPageChange: (page: number) => void;
}

export const PaginationControls: React.FC<PaginationControlsProps> = ({
  currentPage,
  totalPages,
  totalDrafts,
  pageSize,
  hasMore,
  loading,
  onPageChange
}) => {
  if (totalPages <= 1) return null;

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 tabular-nums sm:px-6">
      <span className="text-xs sm:text-sm text-slate-600">
        <span className="hidden sm:inline">Showing </span>{(currentPage - 1) * pageSize + 1}-{Math.min(currentPage * pageSize, totalDrafts)}<span className="hidden sm:inline"> of {totalDrafts} plans</span>
      </span>
      <div className="flex items-center gap-1 sm:gap-2">
        <button
          aria-label="Previous page"
          onClick={() => onPageChange(Math.max(1, currentPage - 1))}
          disabled={currentPage === 1 || loading}
          className="ledger-control inline-flex min-h-10 min-w-10 items-center justify-center gap-1 px-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-9 sm:px-3"
        >
          <ChevronLeft size={14} className="sm:w-4 sm:h-4" />
          <span className="hidden sm:inline">Previous</span>
        </button>
        <span className="text-xs sm:text-sm text-slate-600 px-1">
          {currentPage}/{totalPages}
        </span>
        <button
          aria-label="Next page"
          onClick={() => onPageChange(Math.min(totalPages, currentPage + 1))}
          disabled={!hasMore || loading}
          className="ledger-control inline-flex min-h-10 min-w-10 items-center justify-center gap-1 px-2 text-sm font-medium disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-9 sm:px-3"
        >
          <span className="hidden sm:inline">Next</span>
          <ChevronRight size={14} className="sm:w-4 sm:h-4" />
        </button>
      </div>
    </div>
  );
};

interface PlansListProps {
  drafts: DraftListItem[];
  /**
   * Every repository with plans (the filter's list). Deciding owner display from it rather than the
   * current page keeps one short name meaning the same repository on every page.
   */
  repositories?: string[];
  readOnly?: boolean;
  abortingId: string | null;
  onDelete: (id: string, e: React.MouseEvent) => void;
  onAbort: (id: string, e: React.MouseEvent) => void;
}

export const PlansList: React.FC<PlansListProps> = ({
  drafts,
  repositories = [],
  readOnly = false,
  abortingId,
  onDelete,
  onAbort
}) => {
  const showRepositoryOwner = hasMultipleRepositoryOwners([...repositories, ...drafts.map(draft => draft.repository)]);
  return (
    <div className="repository-list border-b border-hairline bg-white sm:mx-6 sm:my-4 sm:rounded-xl sm:border">
      <div aria-hidden="true" className={`ledger-header sticky top-0 z-10 hidden rounded-t-xl px-4 py-2.5 md:grid ${planColumns}`}>
        <span>Repository</span>
        <span>Plan</span>
        <span className="text-right">Updated</span>
        <span className="text-right">Actions</span>
      </div>
      {drafts.map((draft) => (
        <PlansListItem
          key={draft.draft_id}
          draft={draft}
          readOnly={readOnly}
          abortingId={abortingId}
          onDelete={onDelete}
          onAbort={onAbort}
          showRepositoryOwner={showRepositoryOwner}
        />
      ))}
    </div>
  );
};

// Keep backward compatibility alias
export const PlansTable = PlansList;
export const PlansTableRow = PlansListItem;
