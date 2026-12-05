import { formatDateTime, formatRelativeTime, toDateTimeAttribute } from '../../utils/dateFormat';
import { useState } from 'react';
import { Link, useInRouterContext } from 'react-router-dom';
import { useCurrentUser } from '../../contexts/AuthContext';
import { canManagePlugins } from './settingsPermissions';
import type { ExtensionLibraryRevision } from '@propr/shared';
import { extensionLibraryHistory, validateExtensionLibrary, type ExtensionValidationResult } from '../../api/extensionProfilesApi';
import { SettingsSection } from './SettingsLayout';
import { AgentExtensionsDescription } from './AgentExtensionsGuide';
import { ExtensionServersList } from './extensions/ExtensionServersList';
import { ExtensionSkillsList } from './extensions/ExtensionSkillsList';
import { buttonClass } from './extensions/extensionUi';
import { useExtensionLibrary, type ExtensionLibraryState } from './extensions/useExtensionLibrary';

const AUTHENTICATION_LABELS = { none: 'no authentication', bearer: 'Bearer token', oauth: 'OAuth' } as const;
/** One server's check result: reachability, then for a reached URL server its session mode and authentication. */
const describeValidationResult = (r: ExtensionValidationResult) => {
  if (r.status === 'not_validated' || r.reachable === null) return `${r.name}: not tested`;
  const details = [r.reachable && r.session ? `${r.session} session` : null, r.authentication ? AUTHENTICATION_LABELS[r.authentication] : null].filter(Boolean);
  return `${r.name}: ${r.reachable ? 'reachable' : 'not reachable'}${details.length ? ` (${details.join(', ')})` : ''}`;
};
const describeValidation = (results: ExtensionValidationResult[]) =>
  results.map(describeValidationResult).join(' · ') || 'No enabled MCP servers.';

/** Placeholder rows while the library loads. */
const LibrarySkeleton = () => (
  <div data-testid="extension-library-skeleton" aria-busy="true" aria-label="Loading skills and MCP servers" className="space-y-3 border-t border-slate-200 py-4">
    {['h-4 w-2/5', 'h-12 w-full', 'h-12 w-full', 'h-4 w-1/3', 'h-12 w-full'].map((size, index) => (
      <div key={index} className={`animate-pulse rounded bg-slate-200/70 ${size}`} />
    ))}
  </div>
);

/** Connection test, reload and the revision history (when the library changed, and who changed it). */
function LibraryTools({ state, library }: { state: ExtensionLibraryState; library: ExtensionLibraryRevision }) {
  const [history, setHistory] = useState<ExtensionLibraryRevision[]>([]);
  const [busy, setBusy] = useState(false);
  const run = (work: () => Promise<void>) => {
    setBusy(true); state.setError(''); state.setNotice('');
    void work().catch(e => state.setError((e as Error).message)).finally(() => setBusy(false));
  };
  return (
    <div className="space-y-3 border-t border-slate-200 pt-4">
      <div className="flex flex-wrap gap-2">
        <button type="button" className={buttonClass} disabled={busy} onClick={() => run(async () => { await state.reload(); setHistory([]); state.setNotice('Library reloaded.'); })}>Reload</button>
        {library.revision > 0 && (
          <>
            <button type="button" className={buttonClass} disabled={busy}
              onClick={() => run(async () => state.setNotice(describeValidation((await validateExtensionLibrary()).results)))}>Test connections</button>
            <button type="button" className={buttonClass} disabled={busy}
              onClick={() => run(async () => setHistory((await extensionLibraryHistory()).revisions))}>Revision history</button>
          </>
        )}
      </div>
      {history.length > 0 && (
        <ul aria-label="Revision history" className="space-y-1 text-[12px] leading-5 text-slate-600">
          {history.map(revision => (
            <li key={revision.revision}><time dateTime={toDateTimeAttribute(revision.updatedAt)} title={formatDateTime(revision.updatedAt)}>{formatRelativeTime(revision.updatedAt)}</time> · {revision.auditActor}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Instance Settings links administrators to the Plugins page, which adds managed items here. */
function PluginsLink() {
  const user = useCurrentUser();
  const routed = useInRouterContext();
  if (!routed || !canManagePlugins(user)) return null;
  return (
    <p data-testid="settings-plugins-link" className="text-sm text-slate-700">
      Plugins add MCP servers, skills and automation templates in one place, with their connections.{' '}
      <Link to="/plugins" className="font-medium text-primary-600 underline hover:text-primary-700">Open Plugins</Link>
    </p>
  );
}

/** Instance Settings → Skills & MCP servers: the extension library as two flat lists. */
export default function AgentExtensionsSection() {
  const state = useExtensionLibrary();
  const { library } = state;
  return (
    <SettingsSection title="Skills & MCP servers" description={<AgentExtensionsDescription />}>
      <div className="max-w-4xl space-y-5">
        <PluginsLink />
        {state.error && <p role="alert" className="rounded-md bg-red-50 p-3 text-sm text-red-800">{state.error}</p>}
        {state.notice && <p role="status" className="text-sm text-teal-800">{state.notice}</p>}
        {!library && !state.error && <LibrarySkeleton />}
        {library && (
          // One pane divided by rules, not a box: status, servers, skills and the library tools each own a band.
          <div data-testid="extension-library" className="divide-y divide-slate-200 border-y border-slate-200 [&>*]:py-4">
            <p data-testid="extension-library-status" data-revision={library.revision} className="text-[12px] leading-5 text-slate-500">
              {library.revision > 0 && `Last changed ${formatRelativeTime(library.updatedAt)}. `}Changes apply to new runs.
            </p>
            {/* Reloading remounts the lists, closing forms opened on the earlier settings. */}
            <ExtensionServersList key={`servers-${state.loads}`} state={state} />
            <ExtensionSkillsList key={`skills-${state.loads}`} state={state} />
            <LibraryTools state={state} library={library} />
          </div>
        )}
      </div>
    </SettingsSection>
  );
}
