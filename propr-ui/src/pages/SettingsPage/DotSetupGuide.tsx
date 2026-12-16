import type { AgentHealthResult } from '../../api/agentHealthApi';

const DOT_SETUP_DOCS = 'https://docs.propr.dev/docs/features/dot-agent#connect-a-trusted-worker-once';

export function DotConnectionSteps() {
  return (
    <div className="space-y-2">
      <ol className="list-decimal space-y-1 pl-4">
        <li>Enable this instance’s MCP endpoint over HTTPS.</li>
        <li>Register a trusted Dot worker for at least one enabled, monitored repository.</li>
        <li>Connect your external MCP client to this instance’s <code>/api/mcp</code> endpoint and start its worker loop.</li>
      </ol>
      <p>Run a check after setup. It verifies the registration and repository coverage, not whether the client is polling.</p>
      <a href={DOT_SETUP_DOCS} target="_blank" rel="noopener noreferrer"
        className="inline-block font-medium text-primary-700 underline underline-offset-2">Dot worker setup guide</a>
    </div>
  );
}

export function DotSetupNotice({ status, onRecheck, readOnly }: {
  status?: AgentHealthResult['dotSetupStatus'];
  onRecheck?: () => void;
  readOnly: boolean;
}) {
  const title = status === 'worker_not_configured' ? 'Dot worker setup required'
    : status === 'repository_not_configured' ? 'No enabled repository for this Dot worker' : 'Could not verify Dot worker setup';
  return (
    <div className="mt-2 min-w-0 space-y-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-950">
      <p role="status" className="font-semibold">{title}</p>
      <DotConnectionSteps />
      {onRecheck && <button type="button" onClick={onRecheck} disabled={readOnly}
        className="min-h-9 rounded-md border border-slate-300 bg-white px-3 py-1.5 font-medium text-slate-700 hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500 disabled:cursor-not-allowed">Check again</button>}
    </div>
  );
}
