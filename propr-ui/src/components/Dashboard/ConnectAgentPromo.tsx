import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, Plug, X } from 'lucide-react';
import { API_BASE_URL } from '../../api/apiClient';
import type { McpSetup } from '../../api/mcpSetupApi';

export function ConnectAgentPromo({ userId, setup }: { userId: string; setup?: McpSetup }) {
  const key = `propr:connect-agent-dismissed:${JSON.stringify([API_BASE_URL, userId])}`;
  const [dismissed, setDismissed] = useState(() => {
    try { return window.localStorage.getItem(key) === 'true'; }
    catch { return false; }
  });

  if (dismissed || !setup || setup.apps.length > 0 || setup.moreApps) return null;

  return (
    <div className="px-4 pb-4 pt-3 sm:px-6">
      <section aria-labelledby="connect-agent-promo" className="relative flex flex-wrap items-center gap-x-4 gap-y-3 rounded-lg border border-primary-200 bg-primary-50 px-4 py-3 pr-12">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <Plug className="mt-0.5 h-5 w-5 shrink-0 text-primary-700" aria-hidden="true" />
          <div>
            <h2 id="connect-agent-promo" className="text-sm font-semibold text-slate-900">Drive ProPR from your coding agent</h2>
            <p className="mt-1 text-sm text-slate-600">Create tasks, check progress, and review pull requests from your CLI or editor.</p>
          </div>
        </div>
        <Link to="/connect-agent" className="touch-hit inline-flex items-center gap-1.5 whitespace-nowrap text-sm font-semibold text-primary-700 hover:underline">Connect an agent <ArrowRight className="h-4 w-4" aria-hidden="true" /></Link>
        <button type="button" className="touch-hit absolute right-3 top-2.5 rounded p-1 text-slate-500 hover:bg-primary-100 hover:text-slate-900" aria-label="Dismiss Connect an agent card" onClick={() => {
          setDismissed(true);
          try { window.localStorage.setItem(key, 'true'); }
          catch { /* Dismiss for this visit when storage is unavailable. */ }
        }}><X className="h-4 w-4" aria-hidden="true" /></button>
      </section>
    </div>
  );
}
