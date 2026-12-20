import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { PLUGIN_REPOSITORY_PATTERN, pluginHttpsUrlSettingProblem, type OutboundWebhookEndpoint,
  type OutboundWebhookEndpointInput, type OutboundWebhookEndpointList } from '@propr/shared';
import { ExtensionItemPicker } from '../SettingsPage/extensions/ExtensionItemPicker';
import { PendingEntryProvider, usePendingEntries } from '../SettingsPage/extensions/pendingEntries';
import { PluginDestinationList } from './PluginDestinationList';
import { buttonClass, dangerButtonClass, inputClass, primaryButtonClass } from './pluginUi';

export type OutboundEndpointActions = {
  error: string;
  onOpen?: () => void;
  onSave: (id: string | null, input: OutboundWebhookEndpointInput) => Promise<boolean>;
  onRemove: (id: string) => Promise<boolean>;
};

const rowLabel = (row: OutboundWebhookEndpoint) => row.url || 'Endpoint needs a URL';
function EndpointUrl({ endpoint }: { endpoint: OutboundWebhookEndpoint }) {
  const parts = /^(https:\/\/[^/]+)(.*)$/.exec(endpoint.url);
  return parts ? <>{parts[1]}<wbr />{parts[2]}</> : rowLabel(endpoint);
}

const usesAll = (count: number, selected: number) => count === selected ? 'All events' : selected + (selected === 1 ? ' event' : ' events');

function EndpointEditor({ endpoint, eventOptions, repositoryOptions, busy, error, onSave, onCancel }: {
  endpoint?: OutboundWebhookEndpoint; eventOptions: string[]; repositoryOptions: string[]; busy: boolean; error: string;
  onSave: (value: OutboundWebhookEndpointInput) => Promise<boolean>; onCancel: () => void;
}) {
  const [url, setUrl] = useState(endpoint?.url ?? '');
  const [events, setEvents] = useState(endpoint?.events ?? eventOptions);
  const [repositories, setRepositories] = useState(endpoint?.repositories ?? []);
  const [signingSecret, setSigningSecret] = useState('');
  const [problem, setProblem] = useState('');
  const first = useRef<HTMLInputElement>(null);
  const { pending, report } = usePendingEntries();
  useEffect(() => { first.current?.focus(); }, []);
  const hasSecret = Boolean(endpoint?.hasSigningSecret);
  const label = endpoint ? 'Edit endpoint' : 'Add endpoint';
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || pending) return;
    const urlValue = url.trim();
    const urlProblem = pluginHttpsUrlSettingProblem({}, urlValue);
    if (urlProblem) { setProblem('Endpoint URL ' + urlProblem); first.current?.focus(); return; }
    setProblem('');
    await onSave({ url: urlValue, events, repositories, ...(signingSecret ? { signingSecret } : {}) });
  }
  return <form aria-label={label} className="space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-3 sm:p-4" onSubmit={event => void submit(event)}>
    <h4 className="text-sm font-semibold text-slate-950">{label}</h4>
    <fieldset disabled={busy} className="min-w-0 space-y-3">
      <label className="block space-y-1 text-sm font-medium text-slate-900">
        <span>Endpoint URL</span>
        <input ref={first} type="url" className={inputClass} value={url} onChange={event => { setUrl(event.target.value); setProblem(''); }}
          placeholder="https://hooks.example.com/propr" maxLength={500} required autoCapitalize="none" spellCheck={false} aria-invalid={Boolean(problem)} />
      </label>
      <label className="block space-y-1 text-sm font-medium text-slate-900">
        <span>{hasSecret ? 'Replace signing secret' : 'Signing secret'}</span>
        <input type="password" autoComplete="new-password" className={inputClass} value={signingSecret}
          onChange={event => setSigningSecret(event.target.value)} minLength={32} maxLength={4096} required={!hasSecret} />
      </label>
      <p className="text-xs text-slate-600">{hasSecret ? 'Leave blank to keep the current secret.' : 'Use at least 32 characters and configure the same secret on your receiver.'} The saved secret is never shown.</p>
      <PendingEntryProvider value={report}>
        <ExtensionItemPicker label="Events" options={eventOptions} selected={events} onChange={setEvents} hint="Only selected events are sent." />
        <ExtensionItemPicker label="Repositories" options={repositoryOptions} selected={repositories} onChange={setRepositories}
          allowManual manualLabel="Add an unlisted repository" manualPlaceholder="owner/repo"
          hint="Leave empty to use the plugin’s repository scope. Instance-level events do not use this filter."
          validate={value => PLUGIN_REPOSITORY_PATTERN.test(value) ? null : 'Use owner/repo format.'} />
      </PendingEntryProvider>
    </fieldset>
    {(problem || error) && <p role="alert" className="break-words text-sm text-red-800">{problem || error}</p>}
    {pending && <p className="text-xs text-slate-600">Add or clear the typed repository before saving.</p>}
    <div className="flex flex-wrap gap-2">
      <button type="submit" className={primaryButtonClass} disabled={busy || pending}>{busy ? 'Saving…' : (endpoint ? 'Save changes' : 'Add endpoint')}</button>
      <button type="button" className={buttonClass} onClick={onCancel} disabled={busy}>Cancel</button>
    </div>
  </form>;
}

export function OutboundWebhookEndpoints({ list, repositoryOptions, busy, actions }: {
  list: OutboundWebhookEndpointList; repositoryOptions: string[]; busy: boolean; actions: OutboundEndpointActions;
}) {
  const [mode, setMode] = useState<{ type: 'add' } | { type: 'edit' | 'remove'; id: string } | null>(null);
  const plus = useRef<HTMLButtonElement>(null);
  const focusBack = useRef<HTMLButtonElement | null>(null);
  const restoreFocus = useRef<'row' | 'add' | null>(null);
  const managed = list.endpoints;
  useLayoutEffect(() => {
    if (busy || mode || !restoreFocus.current) return;
    const target = restoreFocus.current === 'row' && focusBack.current?.isConnected ? focusBack.current : plus.current;
    restoreFocus.current = null;
    target?.focus();
  }, [busy, mode]);
  const close = (stayOnRow: boolean) => {
    restoreFocus.current = stayOnRow ? 'row' : 'add';
    setMode(null);
  };
  const editor = (endpoint?: OutboundWebhookEndpoint) => <EndpointEditor endpoint={endpoint} eventOptions={list.eventOptions}
    repositoryOptions={repositoryOptions} busy={busy} error={actions.error} onCancel={() => close(Boolean(endpoint))}
    onSave={async data => { const ok = await actions.onSave(endpoint?.id ?? null, data); if (ok) close(Boolean(endpoint)); return ok; }} />;
  return <PluginDestinationList title="Webhook endpoints" description="Choose a URL, events, and signing secret for each endpoint."
    empty="No endpoints yet. Add one to start sending events." rows={managed.map(row => {
      const current = mode && mode.type !== 'add' && mode.id === row.id ? mode.type : null;
      return <li key={row.id} className="min-w-0 rounded-lg border border-slate-200 bg-white p-3">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1 basis-52">
            <p className="text-sm font-medium text-slate-950 [overflow-wrap:anywhere]"><EndpointUrl endpoint={row} /></p>
            <p className="mt-1 text-xs text-slate-600">{usesAll(list.eventOptions.length, row.events.length)} · {row.repositories.length ? row.repositories.length + (row.repositories.length === 1 ? ' repository' : ' repositories') : 'Plugin repository scope'}</p>
            <p className={'mt-1 text-xs ' + (row.hasSigningSecret ? 'text-teal-700' : 'text-amber-800')}>{row.hasSigningSecret ? 'Signing secret set' : 'Signing secret needed'}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={buttonClass} disabled={busy || Boolean(mode)} aria-label={'Edit ' + rowLabel(row)}
              onClick={event => { actions.onOpen?.(); focusBack.current = event.currentTarget; setMode({ type: 'edit', id: row.id }); }}>Edit</button>
            <button type="button" className={buttonClass} disabled={busy || Boolean(mode)} aria-label={'Remove ' + rowLabel(row)}
              onClick={event => { actions.onOpen?.(); focusBack.current = event.currentTarget; setMode({ type: 'remove', id: row.id }); }}>Remove</button>
          </div>
        </div>
        {current === 'edit' && <div className="mt-3">{editor(row)}</div>}
        {current === 'remove' && <div role="group" aria-label="Confirm endpoint removal" className="mt-3 space-y-2 border-t border-slate-200 pt-3">
          <p className="text-sm text-slate-700">Stop sending to this endpoint and delete its saved signing secret?</p>
          {actions.error && <p role="alert" className="break-words text-sm text-red-800">{actions.error}</p>}
          <div className="flex flex-wrap gap-2">
            <button type="button" className={dangerButtonClass} disabled={busy}
              onClick={() => void actions.onRemove(row.id).then(ok => { if (ok) close(false); })}>Remove endpoint</button>
            <button type="button" className={buttonClass} disabled={busy} onClick={() => close(true)}>Cancel</button>
          </div>
        </div>}
      </li>;
    })} limit={list.limit} addLabel="Add endpoint" addButton={plus} addDisabled={busy || Boolean(mode)}
    onAdd={() => { actions.onOpen?.(); setMode({ type: 'add' }); }} extra={mode?.type === 'add' ? editor() : undefined} />;
}
