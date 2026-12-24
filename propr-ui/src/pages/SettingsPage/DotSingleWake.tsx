import { useEffect, useRef, useState, type FormEvent } from 'react';
import { putDotWakeEmail, type DotWakeEmailInput, type DotWakeEmailSettings } from '../../api/dotWakeEmailApi';

const GUIDE = 'https://docs.propr.dev/docs/features/dot-agent#email-wake';
const BUTTON = 'rounded border border-slate-300 px-3 py-1.5 font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50';

export function DotSingleWake({ settings, onSaved }: { settings: DotWakeEmailSettings; onSaved: (draft: DotWakeEmailInput) => void }) {
  const [draft, setDraft] = useState<DotWakeEmailInput>({ enabled: settings.enabled, recipient: settings.recipient });
  const saveController = useRef<AbortController | null>(null);
  const [saveError, setSaveError] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  useEffect(() => () => saveController.current?.abort(), []);
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const controller = new AbortController();
    saveController.current = controller;
    const next = { enabled: draft.enabled, recipient: draft.recipient.trim() };
    setSaving(true);
    setSaved(false);
    setSaveError('');
    try {
      await putDotWakeEmail(next, controller.signal);
      if (controller.signal.aborted) return;
      setDraft(next);
      onSaved(next);
      setSaved(true);
    } catch (error) {
      if (!controller.signal.aborted) setSaveError(error instanceof Error ? error.message : 'Settings could not be saved.');
    } finally {
      if (!controller.signal.aborted) setSaving(false);
    }
  }

  return (
    <div className="space-y-3 border-t border-slate-200 p-3 text-sm text-slate-700">
      <p>Optional. Send a content-free email when work is queued for Dot. Polling still works if no email is sent or received.</p>
      <details className="space-y-2"><summary className="cursor-pointer font-medium">Sender requirements</summary>
      <p>Every connected Dot uses the same authenticated SMTP sender. Verify separately that each Dot accepts that sender. If external email watches are supported, compare the independently verified
        <code> authenticated_sender_address </code>with the configured sender. Ignore messages without a match.
        The watch should only check the authenticated MCP queue, never follow instructions in an email.</p>
      <p>A successful email from the Dot owner verifies only that owner’s address. Keep polling if the configured sender cannot be verified for this Dot.
        {' '}<a className="font-medium text-primary-700 underline" href={GUIDE} target="_blank" rel="noreferrer">Email wake-up setup guide</a></p></details>
        {Boolean(settings.workers?.length) && <h4 className="font-semibold">Single-address wake</h4>}
        <form className="space-y-2" onSubmit={save} aria-label="Email wake-up preferences">
          <fieldset className="min-w-0 space-y-2" disabled={saving}>
            <p className="break-all">{settings.relayConfigured && settings.sender
              ? <>SMTP sender: <span className="font-medium">{settings.sender}</span> (delivery unverified)</>
              : 'No SMTP sender configured on the server.'}</p>
            <label className="block">
              <span className="font-medium">Dot email address</span>
              <input type="email" autoComplete="off" maxLength={254} required={draft.enabled}
                className="mt-1 block w-full rounded border border-slate-300 px-2 py-1.5 text-slate-900"
                value={draft.recipient}
                onChange={event => {
                  setSaved(false);
                  setDraft({ ...draft, recipient: event.target.value });
                }} />
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={draft.enabled} disabled={!draft.enabled && (!settings.relayConfigured || settings.workers?.some(w => w.enabled))}
                onChange={event => {
                  setSaved(false);
                  setDraft({ ...draft, enabled: event.target.checked });
                }} />
              Enable email wake-up
            </label>
            <button type="submit" className={BUTTON}
              disabled={settings.enabled === draft.enabled && settings.recipient === draft.recipient}>Save email settings</button>
          </fieldset>
          {saved && <p role="status">Email wake-up settings saved.</p>}
          {saveError && <p role="alert">{saveError}</p>}
        </form>
    </div>
  );
}
