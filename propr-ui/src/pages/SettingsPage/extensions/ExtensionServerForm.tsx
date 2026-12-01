import { useId, useRef, useState, type FormEvent } from 'react';
import type { ExtensionCatalogEntry, ExtensionLibraryServer, ExtensionSecretAcknowledgement, ExtensionSecretStatus } from '@propr/shared';
import { RuntimeCapabilityNote } from '../../../components/AgentExecutionRuntime';
import { ExtensionItemLimits } from './ExtensionItemLimits';
import { PackageServerFields } from './ExtensionPackageFields';
import { PACKAGE_TYPE, PYPI_PACKAGE_TYPE, PYPI_RUNTIME_NOTE, acknowledgedNames, acknowledgementCovers, acknowledgementScope, packageProblem, packageSecretsDropped, serverTypeValue, writeOnlyValues } from './packageServerUi';
import { CatalogServerDetails, ServerAccessFields, ServerEndpointField, ServerNameField, ServerToolsField } from './ExtensionServerFields';
import { buttonClass, inputClass, labelClass, ownEntry, primaryButtonClass, type ExtensionChoices } from './extensionUi';
import { serverDraftDirty, useServerFieldChecks } from './extensionValidation';
import { useDiscardGuard } from './useDiscardGuard';
import { PendingEntryProvider, usePendingEntries } from './pendingEntries';
import { ExtensionFormActions } from './ExtensionFormActions';
import { newHttpsServer, newPackageServer } from './libraryEdits';


const fromCatalog = (entry: ExtensionCatalogEntry, base: ExtensionLibraryServer): ExtensionLibraryServer => ({
  kind: 'catalog', name: base.name, catalogId: entry.id, digest: entry.digest, enabled: base.enabled, tools: [...entry.tools], capability: entry.capability,
  repositories: base.repositories, agents: base.agents, autoApply: base.autoApply,
});

/** The HTTPS endpoints saved in the library, and the tools saved for the draft's endpoint. */
const savedEndpoints = (servers: ExtensionLibraryServer[], draft: ExtensionLibraryServer) => ({
  endpoints: [...new Set(servers.flatMap(server => (server.kind === 'https' && server.url ? [server.url] : [])))],
  knownTools: draft.kind === 'https' ? servers.flatMap(server => (server.kind === 'https' && server.url === draft.url ? server.tools : [])) : [],
});

/** A token (or, for OAuth, a client secret) is stored for the saved HTTPS server. */
const httpsSecretConfigured = (saved: ExtensionLibraryServer | undefined, secrets: Record<string, ExtensionSecretStatus> | undefined) =>
  saved?.kind === 'https' && Boolean(ownEntry(secrets, saved.name)?.configured);

/** The name, endpoint, authentication or client changed, so the saved server's credential will not carry over. */
const credentialDropped = (saved: ExtensionLibraryServer | undefined, draft: ExtensionLibraryServer) => saved?.kind === 'https' && draft.kind === 'https'
  && (draft.name !== saved.name || draft.url !== saved.url || draft.authentication !== saved.authentication || draft.clientId !== saved.clientId);

/** The kind of a new server: an HTTPS endpoint, a local package or a preinstalled catalog entry. Its name and limits carry over. */
function ServerTypeSelect({ draft, servers, catalog, describedBy, onSelect }: {
  draft: ExtensionLibraryServer; servers: ExtensionLibraryServer[]; catalog: ExtensionCatalogEntry[]; describedBy?: string; onSelect: (server: ExtensionLibraryServer) => void;
}) {
  return (
    <label className={labelClass}>
      Server type
      <select className={inputClass} value={serverTypeValue(draft)} aria-describedby={describedBy} onChange={event => {
        const type = event.target.value;
        const entry = catalog.find(item => item.id === type);
        onSelect(entry ? fromCatalog(entry, draft)
          : type === PACKAGE_TYPE || type === PYPI_PACKAGE_TYPE ? { ...newPackageServer(servers, draft, type === PYPI_PACKAGE_TYPE ? 'pypi' : 'npm'), name: draft.name }
            : { ...newHttpsServer(servers, draft), name: draft.name });
      }}>
        <option value="">HTTPS endpoint</option>
        <option value={PACKAGE_TYPE}>Local package (npm)</option>
        <option value={PYPI_PACKAGE_TYPE}>Local package (PyPI)</option>
        {catalog.map(entry => <option key={entry.id} value={entry.id}>Preinstalled: {entry.id}</option>)}
      </select>
    </label>
  );
}

/**
 * Whether the secret-variable acknowledgement is given for the draft as it is now. The box is ticked for one scope (name,
 * package, version and secret variables), or carried from the saved revision for the saved one; it is never extended to a
 * changed scope, so editing any of them clears it until it is ticked again.
 */
function useScopedAcknowledgement(initial: ExtensionLibraryServer | undefined, saved: ExtensionSecretAcknowledgement | undefined, draft: ExtensionLibraryServer) {
  const [scope, setScope] = useState<string | null>(() => (initial && acknowledgementCovers(saved, initial) ? acknowledgementScope(initial) : null));
  const acknowledged = scope !== null && scope === acknowledgementScope(draft);
  return [acknowledged, (checked: boolean) => setScope(checked ? acknowledgementScope(draft) : null)] as const;
}

/**
 * Add or edit one MCP server: an HTTPS endpoint or an operator catalog entry,
 * its tools, capability, write-only Bearer token and limits. Saving writes the
 * library at once; the enabled state is changed only from the list.
 */
export function ExtensionServerForm({ initial, servers, catalog, secrets, acknowledgements, choices, redirectUri = null, showPypiRuntimeNote, onSave, onCancel }: {
  /** The saved server being edited; absent for a new one. */
  initial?: ExtensionLibraryServer;
  servers: ExtensionLibraryServer[];
  catalog: ExtensionCatalogEntry[];
  secrets?: Record<string, ExtensionSecretStatus>;
  /** Saved acknowledgements of local package servers' secret variables. */
  acknowledgements?: Record<string, ExtensionSecretAcknowledgement>;
  choices: ExtensionChoices;
  /** The OAuth redirect URI of this instance; null without a public base URL. */
  redirectUri?: string | null;
  showPypiRuntimeNote?: boolean;
  /** `secrets` are write-only values by replacement key; `acknowledged` names the server when its secret variables were acknowledged. */
  onSave: (server: ExtensionLibraryServer, secrets: Record<string, string>, acknowledged: string[]) => Promise<void>;
  onCancel: () => void;
}) {
  const titleId = useId();
  const runtimeNoteId = useId();
  const pypiNoteId = showPypiRuntimeNote ? runtimeNoteId : undefined;
  const formRef = useRef<HTMLFormElement>(null);
  const [draft, setDraft] = useState<ExtensionLibraryServer>(() => (initial ? { ...initial } : newHttpsServer(servers)));
  const [opened] = useState(() => JSON.stringify(draft));
  const [token, setToken] = useState('');
  const [secretValues, setSecretValues] = useState<Record<string, string>>({});
  const savedAcknowledgement = initial ? ownEntry(acknowledgements, initial.name) : undefined;
  const [acknowledged, setAcknowledged] = useScopedAcknowledgement(initial, savedAcknowledgement, draft);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  /**
   * A pending token or client secret is meant for the endpoint, authentication and client it was typed for: drop it when
   * any of them changes, including from one client id to another. Scopes and a client id exist only on OAuth servers; an
   * unset optional field is removed.
   */
  const change = (patch: Partial<ExtensionLibraryServer>) => {
    if (draft.kind === 'https' && (['authentication', 'url', 'clientId'] as const).some(key => key in patch && (patch as Record<string, unknown>)[key] !== draft[key])) setToken('');
    setDraft(value => {
      const next = { ...value, ...patch } as Record<string, unknown>;
      if (next.kind === 'https' && next.authentication !== 'oauth') { delete next.scopes; delete next.clientId; }
      for (const key of ['scopes', 'clientId']) if (next[key] === undefined) delete next[key];
      return next as ExtensionLibraryServer;
    });
  };
  const tokenDropped = credentialDropped(initial, draft);
  const others = servers.filter(server => server.name !== initial?.name);
  const { endpoints, knownTools } = savedEndpoints(servers, draft);
  const { problems, invalid, shownProblem, touch, touchAll } = useServerFieldChecks(draft, others);
  // Text typed into an entry field (another tool, repository or agent, or a new secret variable name) but not yet added.
  const entries = usePendingEntries();
  const guard = useDiscardGuard(formRef, !saving && (serverDraftDirty(draft, opened, token, secretValues) || entries.pending), onCancel);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (invalid) { touchAll(); return; }
    const problem = packageProblem(draft, acknowledged);
    if (problem) { setError(problem); return; }
    const values = writeOnlyValues(draft, token, secretValues);
    setSaving(true); setError('');
    try { await onSave(draft, values, acknowledgedNames(draft, acknowledged)); }
    catch (e) { setError((e as Error).message); setSaving(false); }
  };
  return (
    <form ref={formRef} aria-labelledby={titleId} onSubmit={event => void submit(event)} onKeyDown={guard.onKeyDown} data-testid="extension-server-form"
      noValidate className="space-y-4 rounded-md border border-teal-200 bg-white p-3 sm:p-4">
      <h5 id={titleId} className="text-sm font-semibold">{initial ? `Edit server ${initial.name}` : 'Add server'}</h5>
      <PendingEntryProvider value={entries.report}>
        <fieldset disabled={saving} className="min-w-0 space-y-4">
          {!initial && (
            <ServerTypeSelect draft={draft} servers={servers} catalog={catalog} describedBy={pypiNoteId} onSelect={next => {
              setToken(''); setSecretValues({}); setAcknowledged(false); setDraft(next);
            }} />
          )}
          {pypiNoteId && (
            <div id={pypiNoteId}><RuntimeCapabilityNote>{PYPI_RUNTIME_NOTE}</RuntimeCapabilityNote></div>
          )}
          <div className="grid gap-3 sm:grid-cols-2">
            <ServerNameField name={draft.name} problem={shownProblem('name')} onBlur={() => touch('name')} onChange={name => change({ name })} />
            <ServerEndpointField server={draft} endpoints={endpoints} problem={shownProblem('url')} onBlur={() => touch('url')} onChange={change} />
            <CatalogServerDetails server={draft} catalog={catalog} secrets={secrets} />
          </div>
          {draft.kind === 'package' && (
            <PackageServerFields key={draft.ecosystem} server={draft} status={ownEntry(secrets, initial?.name ?? '')} secretsDropped={packageSecretsDropped(initial, draft)} acknowledgement={draft.name === initial?.name ? savedAcknowledgement : undefined}
              secretValues={secretValues} onSecretValues={setSecretValues} acknowledged={acknowledged} onAcknowledged={setAcknowledged}
              problems={{ package: shownProblem('package'), version: shownProblem('version') }} onBlur={touch}
              onChange={patch => change(patch as Partial<ExtensionLibraryServer>)} />
          )}
          <ServerToolsField key={draft.kind === 'catalog' ? draft.catalogId : draft.kind} server={draft} catalog={catalog} knownTools={knownTools} urlValid={!problems.url} onChange={change} />
          <ServerAccessFields server={draft} configured={httpsSecretConfigured(initial, secrets)} token={token}
            tokenDropped={tokenDropped} redirectUri={redirectUri} urlValid={!problems.url} onChange={change} onToken={setToken} />
          <ExtensionItemLimits item={draft} choices={choices} onChange={change} />
        </fieldset>
      </PendingEntryProvider>
      {error && <p role="alert" className="rounded-md bg-red-50 p-2 text-sm text-red-800">{error}</p>}
      <ExtensionFormActions>
        <button type="submit" className={primaryButtonClass} disabled={saving || invalid}>{saving ? 'Saving…' : initial ? 'Save server' : 'Add server'}</button>
        <button type="button" className={buttonClass} disabled={saving} onClick={guard.requestClose}>Cancel</button>
      </ExtensionFormActions>
      {guard.dialog}
    </form>
  );
}
