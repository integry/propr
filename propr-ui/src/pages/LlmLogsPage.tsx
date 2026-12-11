import { formatModelName } from '../utils/modelDisplay';
import { PageHeading } from '../components/ui/PageHeading';
import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { getLlmLogs, LlmLogEntry, LlmLogsPagination } from '../api/llmLogsApi';
import { Filter, Cpu, Zap, X } from 'lucide-react';
import { formatType } from './llmLogsUtils';
import { PaginationFooter, LlmLogsBlockingState } from './LlmLogsPageComponents';
import { LlmLogTable } from './LlmLogsTable';
import { useCurrentUser, userHasPermission } from '../contexts/AuthContext';
import { useAgentTankSuggestion } from '../hooks/useAgentTankSuggestion';

const DEFAULT_PAGE_SIZE = 20;
const selectClass = 'min-h-10 w-full min-w-0 max-w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-700 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700 md:w-auto';

type LlmLogsScopeState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; logs: LlmLogEntry[]; refreshError: string | null };

function resolveLlmLogsScopeState(
  loadedScope: string | null,
  queryScope: string,
  logs: LlmLogEntry[],
  error: { scope: string; message: string } | null,
): LlmLogsScopeState {
  const currentError = error?.scope === queryScope ? error.message : null;
  if (loadedScope !== queryScope) return currentError ? { kind: 'error', message: currentError } : { kind: 'loading' };
  if (currentError && logs.length === 0) return { kind: 'error', message: currentError };
  return { kind: 'ready', logs, refreshError: currentError };
}

const LlmLogsPage: React.FC = () => {
  useDocumentTitle('LLM Log');
  const currentUser = useCurrentUser();
  const canManageAgents = userHasPermission(currentUser, 'instance.manage_agents');
  const [searchParams, setSearchParams] = useSearchParams();

  // Derive state from URL parameters
  const typeFilter = searchParams.get('type') || 'all';
  const modelFilter = searchParams.get('model') || 'all';
  const statusFilter = searchParams.get('status') || 'all';
  const workTypeFilter = searchParams.get('work_type') || 'all';
  const currentPage = Math.max(1, parseInt(searchParams.get('page') || '1', 10));

  const [logs, setLogs] = useState<LlmLogEntry[]>([]);
  const [pagination, setPagination] = useState<LlmLogsPagination | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadedScope, setLoadedScope] = useState<string | null>(null);
  const [error, setError] = useState<{ scope: string; message: string } | null>(null);
  const [expandedRows, setExpandedRows] = useState<Set<number>>(new Set());
  const requestIdRef = useRef(0);
  const queryScope = useMemo(
    () => JSON.stringify([currentPage, typeFilter, modelFilter, statusFilter, workTypeFilter]),
    [currentPage, modelFilter, statusFilter, typeFilter, workTypeFilter]
  );

  const {
    dismissSuggestion: dismissAgentTankSuggestion,
    showSuggestion: showAgentTankSuggestion,
  } = useAgentTankSuggestion(canManageAgents);

  // Extract unique values for filters
  const [availableTypes, setAvailableTypes] = useState<string[]>([]);
  const [availableModels, setAvailableModels] = useState<string[]>([]);

  // Helper to update URL params
  const updateSearchParams = useCallback((updates: Record<string, string | null>) => {
    setSearchParams(prev => {
      const newParams = new URLSearchParams(prev);
      Object.entries(updates).forEach(([key, value]) => {
        if (value === null || value === 'all' || value === '') {
          newParams.delete(key);
        } else {
          newParams.set(key, value);
        }
      });
      return newParams;
    }, { replace: true });
  }, [setSearchParams]);

  const loadLogs = useCallback(async (page: number, showLoading = true) => {
    const requestId = ++requestIdRef.current;
    if (showLoading) setLoading(true);
    setError(current => current?.scope === queryScope ? null : current);
    try {
      const params: Record<string, unknown> = {
        page,
        limit: DEFAULT_PAGE_SIZE,
      };
      if (typeFilter !== 'all') {
        params.execution_type = typeFilter;
      }
      if (modelFilter !== 'all') {
        params.model = modelFilter;
      }
      if (statusFilter !== 'all') {
        params.success = statusFilter === 'success';
      }
      if (workTypeFilter !== 'all') {
        params.work_type = workTypeFilter;
      }

      const data = await getLlmLogs(params as Parameters<typeof getLlmLogs>[0]);
      if (requestId !== requestIdRef.current) return;
      setLogs(data.logs);
      setPagination(data.pagination);
      setLoadedScope(queryScope);

      // Extract unique types and models from current page for filter options
      // For a more complete solution, you'd fetch all unique values from a dedicated endpoint
      const types = [...new Set(data.logs.map(l => l.executionType).filter(Boolean))];
      const models = [...new Set(data.logs.map(l => l.modelName).filter(Boolean))] as string[];

      setAvailableTypes(prev => [...new Set([...prev, ...types])].sort());
      setAvailableModels(prev => [...new Set([...prev, ...models])].sort());

      setError(null);
    } catch (err) {
      if (requestId !== requestIdRef.current) return;
      setError({ scope: queryScope, message: (err as Error).message || 'Failed to load LLM logs' });
    } finally {
      if (requestId === requestIdRef.current) {
        setLoading(false);
      }
    }
  }, [modelFilter, queryScope, statusFilter, typeFilter, workTypeFilter]);

  // Initial load and when filters/page change
  useEffect(() => {
    loadLogs(currentPage);
  }, [currentPage, loadLogs]);

  // Filter change handlers using URL params
  const handleTypeFilterChange = (value: string) => {
    updateSearchParams({ type: value, page: '1' });
  };

  const handleModelFilterChange = (value: string) => {
    updateSearchParams({ model: value, page: '1' });
  };

  const handleStatusFilterChange = (value: string) => {
    updateSearchParams({ status: value, page: '1' });
  };

  const handleWorkTypeFilterChange = (value: string) => {
    updateSearchParams({ work_type: value, page: '1' });
  };

  const handlePageChange = (newPage: number) => {
    updateSearchParams({ page: newPage.toString() });
  };

  // Toggle row expansion
  const toggleRowExpansion = (logId: number) => {
    setExpandedRows(prev => {
      const newSet = new Set(prev);
      if (newSet.has(logId)) {
        newSet.delete(logId);
      } else {
        newSet.add(logId);
      }
      return newSet;
    });
  };

  const scopeState = resolveLlmLogsScopeState(loadedScope, queryScope, logs, error);
  if (scopeState.kind !== 'ready') {
    return <LlmLogsBlockingState error={scopeState.kind === 'error' ? scopeState.message : undefined} />;
  }

  const { logs: visibleLogs, refreshError: currentError } = scopeState;
  const totalPages = pagination?.totalPages || 1;

  return (
    <div className="flex flex-col h-full">
      {/* Anchored Header - compact on mobile */}
      <div className="flex-shrink-0 bg-slate-50 border-b border-gray-200 px-4 sm:px-6 py-2 sm:py-4">
        <div className="flex min-w-0 flex-col gap-2.5 md:flex-row md:flex-wrap md:items-center md:justify-between md:gap-4">
          <PageHeading className="flex-shrink-0">LLM Log</PageHeading>
          <div role="group" aria-label="LLM log filters" className="grid min-w-0 grid-cols-2 gap-2 md:flex md:flex-wrap md:items-center">
            <Filter size={16} aria-hidden="true" className="hidden text-slate-500 md:block" />

            {/* Status Filter */}
            <select
              aria-label="Call status"
              value={statusFilter}
              onChange={(e) => handleStatusFilterChange(e.target.value)}
              className={selectClass}
            >
              <option value="all">All Status</option>
              <option value="success">Success</option>
              <option value="failed">Failed</option>
            </select>

            {/* Work Type Filter */}
            <select
              aria-label="Work type"
              value={workTypeFilter}
              onChange={(e) => handleWorkTypeFilterChange(e.target.value)}
              className={selectClass}
            >
              <option value="all">All Work</option>
              <option value="task">Tasks</option>
              <option value="plan">Plans</option>
              <option value="repository">Repository</option>
            </select>

            {/* Execution type filter */}
            {availableTypes.length > 0 && (
              <select
                aria-label="Execution type"
                value={typeFilter}
                onChange={(e) => handleTypeFilterChange(e.target.value)}
                className={selectClass}
              >
                <option value="all">All Types</option>
                {availableTypes.map(type => (
                  <option key={type} value={type}>{formatType(type)}</option>
                ))}
              </select>
            )}

            {/* Model filter */}
            {availableModels.length > 0 && (
              <select
                aria-label="Model"
                value={modelFilter}
                onChange={(e) => handleModelFilterChange(e.target.value)}
                className={selectClass}
              >
                <option value="all">All Models</option>
                {availableModels.map(model => (
                  <option key={model} value={model}>{formatModelName(model)}</option>
                ))}
              </select>
            )}
          </div>
        </div>
      </div>

      {/* Scrollable Content Area */}
      <div className="min-w-0 flex-1 overflow-auto bg-slate-50">
        {currentError && <div className="mx-4 mt-4 border-l-2 border-red-500 bg-red-50 p-3 text-sm text-red-700 sm:mx-6">Couldn’t refresh logs: {currentError}</div>}
        {/* Agent Tank Suggestion Banner */}
        {canManageAgents && showAgentTankSuggestion && (
          <div className="mx-4 sm:mx-6 mt-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 flex items-start gap-3">
            <Zap size={16} className="text-amber-500 mt-0.5 flex-shrink-0" />
            <div className="flex-1 min-w-0">
              <p className="text-sm font-medium text-amber-800">Track your LLM usage limits</p>
              <p className="text-xs text-amber-700 mt-0.5">
                Install{' '}
                <a
                  href="https://agenttank.io"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="underline font-medium hover:text-amber-900"
                >
                  Agent Tank
                </a>{' '}
                to monitor active session and rate limit usage for Claude, Antigravity, and Codex CLI tools.
                Enable it in Settings to see usage deltas per LLM call.
              </p>
            </div>
            <button
              onClick={dismissAgentTankSuggestion}
              className="p-1 hover:bg-amber-100 rounded transition-colors flex-shrink-0"
              title="Dismiss"
            >
              <X className="w-3.5 h-3.5 text-amber-400 hover:text-amber-600" />
            </button>
          </div>
        )}

        {visibleLogs.length === 0 ? (
          <div className="mx-4 my-4 rounded-xl border border-slate-200 bg-white px-5 py-10 text-center sm:mx-6 sm:my-6">
            <div className="mb-4">
              <Cpu className="w-16 h-16 mx-auto text-gray-400" />
            </div>
            <p className="text-gray-500">No LLM calls yet — once an agent runs a plan or reviews a PR, every model call appears here with its cost and token usage.</p>
          </div>
        ) : (
          <LlmLogTable logs={visibleLogs} expandedRows={expandedRows} onToggle={toggleRowExpansion} />
        )}
      </div>

      {/* Anchored Footer - compact on mobile */}
      {visibleLogs.length > 0 && totalPages > 1 && pagination && (
        <PaginationFooter
          currentPage={currentPage}
          totalPages={totalPages}
          pageSize={DEFAULT_PAGE_SIZE}
          pagination={pagination}
          loading={loading}
          onPageChange={handlePageChange}
        />
      )}
    </div>
  );
};

export default LlmLogsPage;
