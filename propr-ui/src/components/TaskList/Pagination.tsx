import React from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { formatCount } from '../../utils/dateFormat';

interface PaginationProps {
  hideFilters?: boolean;
  totalTasks: number;
  tasksPerPage: number;
  currentPage: number;
  setCurrentPage: (page: number | ((prev: number) => number)) => void;
  /** Tasks the page actually returned; the range ends there rather than at the page size. */
  returnedCount?: number;
  /** A footer pinned under the list stays there with a single page, or none: it still states the count. */
  pinned?: boolean;
}

/**
 * `Showing 1–25 of 1,842 tasks`: the slice and the whole, and nothing else.
 * The list pages by task (a pull request or issue), the same unit as its rows;
 * a task's runs come with it and are counted in its `N runs` chip, never here.
 */

const PAGE_BUTTON = 'ledger-control inline-flex min-h-9 min-w-9 items-center justify-center gap-1 px-2 text-sm font-medium hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-60 sm:px-3 touch:min-h-11 touch:min-w-11';

export const Pagination: React.FC<PaginationProps> = ({
  hideFilters,
  totalTasks,
  tasksPerPage,
  currentPage,
  setCurrentPage,
  returnedCount,
  pinned = false,
}) => {
  if (hideFilters || (!pinned && totalTasks <= tasksPerPage)) {
    return null;
  }

  const totalPages = Math.max(1, Math.ceil(totalTasks / tasksPerPage));
  // Convert from 0-based internal state to 1-based display
  const displayPage = currentPage + 1;
  const firstTask = Math.min(currentPage * tasksPerPage + 1, totalTasks);
  const lastTask = Math.min(currentPage * tasksPerPage + (returnedCount ?? tasksPerPage), totalTasks);

  return (
    <div className="flex items-center justify-between gap-2 px-4 py-2 [container-type:inline-size] sm:px-6">
      <span data-testid="pagination-summary" className="text-xs tabular-nums text-muted sm:text-sm">
        {totalTasks === 0 ? '0 tasks' : (
          <><span className="hidden sm:inline [@container(max-width:30rem)]:hidden">Showing </span>{formatCount(firstTask)}–{formatCount(lastTask)}<span> of {formatCount(totalTasks)}<span className="hidden sm:inline [@container(max-width:30rem)]:hidden"> tasks</span></span></>
        )}
      </span>
      <div className="flex flex-none items-center gap-1 sm:gap-2">
        <button
          type="button"
          aria-label="Previous"
          onClick={() => setCurrentPage(prev => Math.max(prev - 1, 0))}
          disabled={currentPage === 0}
          className={PAGE_BUTTON}
        >
          <ChevronLeft size={16} aria-hidden="true" />
          <span className="hidden sm:inline [@container(max-width:30rem)]:hidden">Previous</span>
        </button>
        <span className="px-1 text-xs tabular-nums text-muted sm:text-sm">
          <span className="sr-only">Page </span>{formatCount(displayPage)}<span aria-hidden="true"> / </span><span className="sr-only"> of </span>{formatCount(totalPages)}
        </span>
        <button
          type="button"
          aria-label="Next"
          onClick={() => setCurrentPage(prev => (prev + 1) * tasksPerPage < totalTasks ? prev + 1 : prev)}
          disabled={(currentPage + 1) * tasksPerPage >= totalTasks}
          className={PAGE_BUTTON}
        >
          <span className="hidden sm:inline [@container(max-width:30rem)]:hidden">Next</span>
          <ChevronRight size={16} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
};
