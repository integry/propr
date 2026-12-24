import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { CHAT_WEBHOOK_NAME_MAX, type ChatWebhookDestinationInput, type ChatWebhookDestinationList } from '@propr/shared';
import { PluginDestinationList } from './PluginDestinationList';
import { buttonClass, inputClass, primaryButtonClass } from './pluginUi';

export interface ChatWebhookActions {
  add: (value: ChatWebhookDestinationInput) => Promise<boolean>;
  remove: (id: string) => Promise<boolean>;
  clearError: () => void;
  busy: boolean;
  error: string;
}

function ChatWebhookForm({ busy, close, save }: { busy: boolean; close: () => void; save: (value: ChatWebhookDestinationInput) => Promise<boolean> }) {
  const formId = useId();
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const nameInput = useRef<HTMLInputElement | null>(null);
  useEffect(() => { nameInput.current?.focus(); }, []);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!busy && await save({ name: name.trim(), url: url.trim() })) close();
  };
  return <form aria-label="Add webhook destination" className="space-y-3 rounded-md border border-slate-200 p-3" onSubmit={event => void submit(event)}>
    <div>
      <label htmlFor={`${formId}-name`} className="font-medium text-slate-900">Destination name</label>
      <input id={`${formId}-name`} ref={nameInput}
        className={inputClass} required disabled={busy} maxLength={CHAT_WEBHOOK_NAME_MAX} value={name} onChange={event => setName(event.target.value)} />
    </div>
    <div>
      <label htmlFor={`${formId}-url`} className="font-medium text-slate-900">Webhook URL</label>
      <input id={`${formId}-url`} className={inputClass} type="password" inputMode="url" autoComplete="off" spellCheck={false} required disabled={busy}
        maxLength={4096} aria-describedby={`${formId}-secret`} value={url} onChange={event => setUrl(event.target.value)} />
      <p id={`${formId}-secret`} className="text-xs text-slate-600">This URL is a secret and won’t be shown again.</p>
    </div>
    <div className="flex flex-wrap gap-2">
      <button type="submit" className={primaryButtonClass} disabled={busy || !name.trim() || !url.trim()}>{busy ? 'Adding…' : 'Save destination'}</button>
      <button type="button" className={buttonClass} disabled={busy} onClick={close}>Cancel</button>
    </div>
  </form>;
}

export function ChatWebhookDestinations({ list, actions, mappings }: { list: ChatWebhookDestinationList; actions: ChatWebhookActions; mappings: unknown }) {
  const addButton = useRef<HTMLButtonElement | null>(null);
  const [adding, setAdding] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  const removeButton = useRef<HTMLButtonElement | null>(null);
  useEffect(() => { if (confirming) removeButton.current?.focus(); }, [confirming]);
  // Restore focus after the render that clears `busy` and closes the form, so
  // the add button is no longer disabled when focus lands on it.
  const restoreFocus = useRef(false);
  useLayoutEffect(() => {
    if (actions.busy || adding || confirming || !restoreFocus.current) return;
    restoreFocus.current = false;
    if (addButton.current && !addButton.current.disabled) addButton.current.focus();
    else Object.values(refs.current).find(button => button?.isConnected && !button.disabled)?.focus();
  }, [actions.busy, adding, confirming]);
  const focusAdd = () => { restoreFocus.current = true; };
  const closeForm = () => { setAdding(false); actions.clearError(); focusAdd(); };
  const routeCount = (id: string) => mappings && typeof mappings === 'object' && !Array.isArray(mappings)
    ? Object.values(mappings).filter(value => typeof value === 'string' && value.trim().toLowerCase() === id).length : 0;
  const remove = async (id: string) => {
    if (!actions.busy && await actions.remove(id)) { setConfirming(null); focusAdd(); }
  };
  const rows = list.destinations.map(({ id, name }) => {
    const count = routeCount(id);
    return <li key={id} className="space-y-2 rounded-md border border-slate-200 p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 font-medium text-slate-900 [overflow-wrap:anywhere]">{name}</p>
        <button type="button" className={buttonClass} ref={node => { refs.current[id] = node; }} disabled={actions.busy || confirming === id} aria-label={`Remove ${name}`}
          onClick={() => { actions.clearError(); setAdding(false); setConfirming(id); }}>Remove</button>
      </div>
      {confirming === id && <div role="group" aria-label={`Remove ${name}?`} className="space-y-2 text-sm text-slate-700">
        <p>{count ? `This stops deliveries for ${count} mapped ${count === 1 ? 'repository' : 'repositories'}. Their alerts won't go to Default.` : 'This removes the saved webhook URL.'}</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={buttonClass} ref={removeButton} disabled={actions.busy} onClick={() => void remove(id)}>{actions.busy ? 'Removing…' : 'Confirm removal'}</button>
          <button type="button" className={buttonClass} disabled={actions.busy} onClick={() => { actions.clearError(); setConfirming(null); requestAnimationFrame(() => refs.current[id]?.focus()); }}>Cancel</button>
        </div>
      </div>}
    </li>;
  });
  return <PluginDestinationList title="Additional webhook URLs"
    description="Add a named channel destination, then choose it in Repository destinations. Unlisted repositories still use Default."
    empty="No additional webhook URLs." rows={rows} limit={list.limit} addLabel="Add webhook URL"
    addButton={addButton} addDisabled={actions.busy || adding} onAdd={() => { actions.clearError(); setConfirming(null); setAdding(true); }}
    extra={<>
      {adding && <ChatWebhookForm busy={actions.busy} close={closeForm} save={actions.add} />}
      {actions.error && <p role="alert" className="text-sm text-red-800 [overflow-wrap:anywhere]">{actions.error}</p>}
    </>} />;
}
