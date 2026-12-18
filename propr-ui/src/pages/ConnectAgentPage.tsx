import { useRef, useState, type KeyboardEvent } from 'react';
import { Link } from 'react-router-dom';
import { CircleHelp, Copy, ExternalLink, Plug, Terminal } from 'lucide-react';
import { API_BASE_URL } from '../api/apiClient';
import type { McpSetup } from '../api/mcpSetupApi';
import { useCurrentUser, userHasPermission } from '../contexts/AuthContext';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { useMcpSetup } from '../hooks/useMcpSetup';
import { PageHeading } from '../components/ui/PageHeading';
import { formatDateTime, formatRelativeTime } from '../utils/dateFormat';
import { mcpClients } from './mcpClientSetup';

const prompts = [
  'Create a task to fix issue #12 with Codex',
  'What’s running right now?',
  'Review PR #34 and summarize any findings',
  'Plan this feature as issues',
];

const linkClass = 'font-medium text-primary-700 hover:underline';

function CopyText({ value, label }: { value: string; label: string }) {
  const [feedback, setFeedback] = useState('');
  return (
    <div className="min-w-0 overflow-hidden rounded-lg border border-slate-200 bg-slate-50">
      <div className="flex items-center justify-between gap-3 border-b border-slate-200 px-4 py-1.5">
        <span className="min-w-0 break-all font-mono text-xs font-medium text-slate-600">{label}</span>
        <button type="button" aria-label={`Copy ${label}`} className="ledger-control touch-hit inline-flex shrink-0 items-center gap-1.5 px-2 py-1 text-xs font-medium" onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setFeedback('Copied');
          } catch {
            setFeedback('Select the text to copy it');
          }
        }}>
          <Copy className="h-3.5 w-3.5" aria-hidden="true" /> Copy
        </button>
      </div>
      <pre className="select-text whitespace-pre-wrap break-all px-4 py-3 text-[13px] leading-5 text-slate-900"><code>{value}</code></pre>
      <p className={feedback ? 'px-4 pb-2 text-xs text-slate-600' : 'sr-only'} role="status">{feedback}</p>
    </div>
  );
}

function ConnectionStatus({ setup, canManage }: { setup: McpSetup; canManage: boolean }) {
  const isPublic = setup.reachability === 'public';
  const reachability = isPublic ? 'Public HTTPS URL configured'
    : setup.reachability === 'local-only' ? 'Local only' : 'ProPR Connect pending';
  return (
    <div className="rounded-lg border border-slate-200 bg-white px-4 py-3 text-sm text-slate-600">
      <p className="flex items-center gap-2 font-semibold text-slate-900" role="status">
        <span className={`h-2 w-2 rounded-full ${setup.enabled && isPublic ? 'bg-emerald-500' : 'bg-amber-500'}`} aria-hidden="true" />
        {setup.enabled ? 'MCP enabled' : 'MCP disabled'}{(setup.enabled || setup.reachability !== 'connect-pending') && ` · ${reachability}`}
      </p>
      {setup.reachability === 'local-only' && <p className="mt-1">This instance has no public MCP address. For a local or desktop instance, configure a public HTTPS URL or enable ProPR Connect through a hosted UI tunnel for remote clients.</p>}
      {!setup.enabled && (
        <p className="mt-1">
          {canManage ? <>Enable MCP in <Link className={linkClass} to="/settings?tab=integrations">Settings → Integrations → MCP server</Link>.</>
            : <>Ask an administrator to enable MCP in Settings → Integrations → MCP server.</>}
        </p>
      )}
    </div>
  );
}

function ConnectedApps({ setup }: { setup?: McpSetup }) {
  return (
    <section aria-labelledby="connected-apps-heading" className="min-w-0">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 id="connected-apps-heading" className="text-base font-semibold text-slate-900">Connected apps</h2>
        {setup?.connectedAppsUrl && <a className={`inline-flex items-center gap-1.5 text-sm ${linkClass}`} href={setup.connectedAppsUrl} target="_blank" rel="noreferrer">Manage access <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" /></a>}
      </div>
      {setup?.managedByConnect ? <p className="mt-2 text-sm text-slate-600">View your apps, their activity, and revoke access in ProPR Connect.</p>
        : !!setup?.apps.length ? (
          <ul className="ledger-panel mt-2 divide-y divide-hairline">
            {setup.apps.map(app => (
              <li key={app.id} className="flex items-start gap-2.5 px-3 py-2.5 text-sm">
                <Plug className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
                <div className="flex min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
                  <p className="min-w-0 flex-[1_1_7rem] [overflow-wrap:anywhere] font-medium text-ink">{app.name}</p>
                  <p className="text-xs tabular-nums text-slate-600">
                    {app.lastUsedAt ? <>Last used <time dateTime={app.lastUsedAt} title={formatDateTime(app.lastUsedAt)}>{formatRelativeTime(app.lastUsedAt)}</time></>
                      : app.lastUsedAt === null ? 'No recorded activity' : 'Activity unavailable'}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        ) : setup && !setup.moreApps && <p className="mt-2 text-sm text-slate-600">No connected apps.</p>}
      {setup?.moreApps && <p className="mt-2 text-sm text-slate-600">Open Manage access to see all connected apps.</p>}
    </section>
  );
}

export default function ConnectAgentPage() {
  useDocumentTitle('Connect via MCP');
  const user = useCurrentUser();
  const result = useMcpSetup(user?.id);
  const setup = result?.data;
  const [activeIndex, setActiveIndex] = useState(0);
  const tabList = useRef<HTMLDivElement>(null);
  const client = mcpClients[activeIndex];
  const url = setup?.resource ?? (!setup?.managedByConnect && `${new URL(API_BASE_URL || window.location.origin, window.location.origin).origin}/api/mcp`);

  const onTabKeyDown = (event: KeyboardEvent) => {
    let next: number;
    if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = mcpClients.length - 1;
    else if (event.key === 'ArrowRight') next = (activeIndex + 1) % mcpClients.length;
    else if (event.key === 'ArrowLeft') next = (activeIndex + mcpClients.length - 1) % mcpClients.length;
    else return;
    event.preventDefault();
    setActiveIndex(next);
    tabList.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  };

  return (
    <div className="min-h-full bg-white px-4 py-6 sm:px-8 sm:py-8">
      <div className="mx-auto max-w-5xl space-y-6">
        <header className="flex items-start gap-3">
          <span className="grid h-10 w-10 shrink-0 place-items-center rounded-lg bg-primary-50 text-primary-700"><Plug className="h-5 w-5" aria-hidden="true" /></span>
          <div>
            <PageHeading>Connect via MCP</PageHeading>
            <p className="mt-1 text-sm leading-6 text-slate-600">Connect ChatGPT, Codex, or another MCP client to ProPR. Clients can check progress and request actions within the permissions you grant.</p>
            <p className="text-sm leading-6 text-slate-600">Agents that run ProPR jobs are configured separately{userHasPermission(user, 'instance.manage_agents') && <> under <Link className={linkClass} to="/ai-agents">Coding agents</Link></>}.</p>
          </div>
        </header>

        {!user ? <p className="text-sm text-slate-600"><Link className={linkClass} to="/login" state={{ from: '/connect-agent' }}>Sign in</Link> to view the MCP status and connect a client.</p>
          : setup ? <ConnectionStatus setup={setup} canManage={userHasPermission(user, 'instance.manage_settings')} />
          : result ? <p role="alert" className="text-sm text-slate-600">Couldn’t load the MCP status or connected apps.</p>
            : <p role="status" className="text-sm text-slate-600">Loading MCP status…</p>}

        <section aria-label="Client setup" className="ledger-panel overflow-hidden">
          <div ref={tabList} role="tablist" aria-label="MCP clients" onKeyDown={onTabKeyDown} className="flex flex-wrap gap-x-4 border-b border-slate-200 bg-slate-50 px-4 sm:px-5">
            {mcpClients.map((item, index) => (
              <button key={item.id} id={`client-${item.id}`} type="button" role="tab" aria-selected={index === activeIndex} aria-controls="client-setup" tabIndex={index === activeIndex ? 0 : -1} onClick={() => setActiveIndex(index)} className={`border-b-2 py-3 text-sm font-medium ${index === activeIndex ? 'border-primary-600 text-primary-700' : 'border-transparent text-slate-600 hover:text-slate-950'}`}>
                {item.name}
              </button>
            ))}
          </div>
          <div id="client-setup" role="tabpanel" aria-labelledby={`client-${client.id}`} tabIndex={0} className="space-y-3 p-4 text-sm leading-6 sm:p-5">
            <p className="text-slate-700">{client.instruction}</p>
            {client.requiresPublicUrl && <p className="text-slate-600">Claude’s remote connector requires a publicly reachable HTTPS URL on port 443, including when you use Claude Desktop.</p>}
            {setup && url && client.snippets.map(item => <CopyText key={`${client.id}:${item.label}:${url}`} label={item.label} value={item.content(url)} />)}
            {setup && !url && <p className="text-slate-600">The connection URL appears when ProPR Connect is available.</p>}
            <p className="text-slate-700">{client.signIn}</p>
            {client.docs && client.version && <p className="text-xs text-slate-500">Syntax checked against <a className={linkClass} href={client.docs} target="_blank" rel="noreferrer">{client.version}</a></p>}
          </div>
        </section>

        <div className="grid gap-6 lg:grid-cols-2">
          <section aria-labelledby="starter-prompts-heading">
            <h2 id="starter-prompts-heading" className="text-base font-semibold text-slate-900">Starter prompts</h2>
            <ul className="mt-2 divide-y divide-slate-100 border-y border-slate-100">
              {prompts.map(prompt => <li key={prompt} className="flex items-center gap-2.5 py-2.5 text-sm text-slate-700"><Terminal className="h-4 w-4 shrink-0 text-primary-700" aria-hidden="true" />{prompt}</li>)}
            </ul>
          </section>
          <div className="min-w-0 space-y-5">
            <section aria-labelledby="sign-in-heading">
              <h2 id="sign-in-heading" className="text-base font-semibold text-slate-900">Sign-in and permissions</h2>
              <p className="mt-1 text-sm leading-6 text-slate-600">Sign in with GitHub in your browser using OAuth. On the consent screen, choose the permissions and repositories the client can use. Revoke access any time under Connected apps.</p>
            </section>
            <ConnectedApps setup={setup} />
          </div>
        </div>

        <div className="flex items-start gap-2.5 rounded-lg bg-slate-50 px-4 py-3 text-sm leading-6 text-slate-700">
          <CircleHelp className="mt-1 h-4 w-4 shrink-0 text-slate-500" aria-hidden="true" />
          <p><strong className="font-semibold text-slate-900">Test connection.</strong> After signing in, ask your client “What’s running right now?” and check that it uses ProPR to answer.</p>
        </div>
      </div>
    </div>
  );
}
