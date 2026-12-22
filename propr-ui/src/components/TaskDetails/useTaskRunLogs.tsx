import { useEffect, useState } from 'react';
import { useLogFilesData } from './hooks';
import LogFilesModal from './LogFilesModal';
import { RunGitHubAccessDiagnostics } from './RunGitHubAccessDiagnostics';
import { RunProgressDiagnostics } from './RunProgressDiagnostics';
import type { HistoryItem, TaskInfo } from './types';

interface RunLogsOptions {
  taskId?: string;
  taskInfo?: TaskInfo | null;
  history: HistoryItem[];
  runNumber?: number;
  logsPath?: string;
  closePrompt: () => void;
}

const rejectedMessage = 'GitHub rejected the push because of authentication or permissions.';

/** The viewer is scoped to the inspected task ID, not to the newest run in its group. */
export function useTaskRunLogs({ taskId, taskInfo, history, runNumber, logsPath, closePrompt }: RunLogsOptions) {
  const files = useLogFilesData();
  const [viewer, setViewer] = useState<{ taskId?: string; showGitHub: boolean } | null>(null);
  useEffect(() => { setViewer(null); }, [taskId]);

  function close() {
    setViewer(null);
    files.closeLogFiles();
  }

  function open(path?: string, showGitHub = false) {
    closePrompt();
    files.closeLogFiles();
    setViewer({ taskId, showGitHub });
    if (path) void files.fetchLogFilesData(path);
  }

  const scopes = taskInfo?.githubGrants;
  const hasGrants = Boolean(scopes?.entries.length);
  const connectorBlocks = history.filter(item => item.metadata?.event === 'agent.mcp_policy' && item.metadata.accountConnectors === 'blocked').length;
  const progress = history.filter(item => {
    if (item.metadata?.event === 'agent.mcp_policy') return false;
    return item.metadata?.event === 'github.token_scope' ? !hasGrants : item.state?.toUpperCase() === 'PROCESSING';
  });
  const authRejected = history.some(item => item.metadata?.pushFailure?.diagnosis.classification === 'auth');
  const latestScopes = scopes?.entries.filter((scope, index, entries) => entries.findIndex(entry => entry.kind === scope.kind) === index);
  const scopeLimited = latestScopes?.some(scope => scope.droppedOptionalPermissions.length > 0) ?? false;
  const hasDiagnostics = hasGrants || progress.length > 0 || authRejected || connectorBlocks > 0;
  const warning = (authRejected || scopeLimited) && (
    <div className="mt-2 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs text-amber-900">
      <span>{authRejected ? rejectedMessage : 'Some optional GitHub permissions were unavailable for this run.'}</span>
      <button type="button" className="min-h-8 rounded px-1 font-medium underline underline-offset-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500" onClick={() => open(logsPath, true)}>
        View GitHub access
      </button>
    </div>
  );

  const diagnostics = hasDiagnostics ? (
    <section aria-label="Run diagnostics" className="space-y-2">
      {authRejected && <p className="rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">{rejectedMessage}</p>}
      <RunGitHubAccessDiagnostics scopes={scopes} defaultOpen={viewer?.showGitHub} />
      {connectorBlocks > 0 && (
        <details className="rounded-md border border-slate-200 px-3 py-2 text-sm text-slate-700">
          <summary className="cursor-pointer font-medium">Diagnostics · MCP access</summary>
          <p className="mt-2 text-xs">Claude.ai account connectors: <strong>Blocked by launch policy</strong></p>
          <p className="mt-1 text-xs text-slate-500">{connectorBlocks} confirmed {connectorBlocks === 1 ? 'Claude launch' : 'Claude launches'}. This confirms ProPR supplied the block, not which connectors Claude exposed. It does not affect MCP servers configured separately by ProPR.</p>
        </details>
      )}
      <RunProgressDiagnostics events={progress} taskInfo={taskInfo} />
    </section>
  ) : undefined;
  const modal = viewer && viewer.taskId === taskId && (
    <LogFilesModal
      logFiles={files.logFiles}
      showWithoutFiles
      runNumber={runNumber}
      diagnostics={diagnostics}
      selectedLogFile={files.selectedLogFile}
      loadingLogFile={files.loadingLogFile}
      searchQuery={files.searchQuery}
      searchMatches={files.searchMatches}
      currentMatchIndex={files.currentMatchIndex}
      onClose={close}
      onSelectFile={files.fetchLogFile}
      onSearchChange={files.setSearchQuery}
      onPrevMatch={() => files.setCurrentMatchIndex(prev => (prev - 1 + files.searchMatches.length) % files.searchMatches.length)}
      onNextMatch={() => files.setCurrentMatchIndex(prev => (prev + 1) % files.searchMatches.length)}
      logContentRef={files.logContentRef}
    />
  );
  return { close, open, hasDiagnostics, warning, modal };
}
