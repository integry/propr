import { useEffect, useRef, useState, type FormEvent } from 'react';
import { DotWakeWorkerForm } from './DotWakeWorkerForm';
import { Mail } from 'lucide-react';
import { getDotWakeEmail, putDotWakeEmail, type DotWakeEmailSettings } from '../../api/dotWakeEmailApi';
import { useCurrentUser, userHasPermission } from '../../contexts/AuthContext';
import { useDemoMode } from '../../contexts/DemoModeContext';

const GUIDE = 'https://docs.propr.dev/docs/features/dot-agent#email-wake';
const BUTTON = 'rounded border border-slate-300 px-3 py-1.5 font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-50';

function WakeEmailSettings() {
  const [settings, setSettings] = useState<DotWakeEmailSettings>();
  const [baseline, setBaseline] = useState({ enabled: false, recipient: '' });
  const saveController = useRef<AbortController | null>(null);
  const [reload, setReload] = useState(0);
  const [loadError, setLoadError] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    const load = new AbortController();
    getDotWakeEmail(load.signal).then(result => {
      if (load.signal.aborted) return;
      setSettings(result);
      setBaseline(result);
    }).catch(() => {
      if (!load.signal.aborted) setLoadError(true);
    });
    return () => load.abort();
  }, [reload]);
  useEffect(() => () => saveController.current?.abort(), []);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!settings || saving) return;
    const controller = new AbortController();
    saveController.current = controller;
    const draft = { enabled: settings.enabled, recipient: settings.recipient.trim() };
    setSaving(true);
    setSaved(false);
    setSaveError('');
    try {
      await putDotWakeEmail(draft, controller.signal);
      if (controller.signal.aborted) return;
      setBaseline(draft);
      setSettings(prev => prev && ({ ...prev, ...draft }));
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
      <p>Every connected Dot uses the same authenticated SMTP sender. Verify separately that each Dot accepts that sender. If external email watches are supported, compare the independently verified
        <code> authenticated_sender_address </code>with the configured sender. Ignore messages without a match.
        The watch should only check the authenticated MCP queue, never follow instructions in an email.</p>
      <p>A successful email from the Dot owner verifies only that owner’s address. Keep polling if the configured sender cannot be verified for this Dot.
        {' '}<a className="font-medium text-primary-700 underline" href={GUIDE} target="_blank" rel="noreferrer">Email wake-up setup guide</a></p>
      {!settings && (loadError ? <div className="flex flex-wrap items-center gap-2">
        <p role="alert">Couldn’t load the email wake-up settings.</p>
        <button type="button" className={BUTTON} onClick={() => { setLoadError(false); setReload(reload + 1); }}>Try again</button>
      </div> : <p role="status">Loading email wake-up settings…</p>)}
      {settings && (<>
        {Boolean(settings.workers?.length) && <h4 className="font-semibold">Single-address wake</h4>}
        <form className="space-y-2" onSubmit={save} aria-label="Email wake-up preferences">
          <fieldset className="min-w-0 space-y-2" disabled={saving}>
            <p className="break-all">{settings.relayConfigured && settings.sender
              ? <>SMTP sender: <span className="font-medium">{settings.sender}</span> (delivery unverified)</>
              : 'No SMTP sender configured on the server.'}</p>
            <label className="block">
              <span className="font-medium">Dot email address</span>
              <input type="email" autoComplete="off" maxLength={254} required={settings.enabled}
                className="mt-1 block w-full rounded border border-slate-300 px-2 py-1.5 text-slate-900"
                value={settings.recipient}
                onChange={event => {
                  setSaved(false);
                  setSettings({ ...settings, recipient: event.target.value });
                }} />
            </label>
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={settings.enabled} disabled={!settings.enabled && (!settings.relayConfigured || settings.workers?.some(w => w.enabled))}
                onChange={event => {
                  setSaved(false);
                  setSettings({ ...settings, enabled: event.target.checked });
                }} />
              Enable email wake-up
            </label>
            <button type="submit" className={BUTTON}
              disabled={settings.enabled === baseline.enabled && settings.recipient === baseline.recipient}>Save email settings</button>
          </fieldset>
          {saved && <p role="status">Email wake-up settings saved.</p>}
          {saveError && <p role="alert">{saveError}</p>}
        </form>
        {Boolean(settings.workers?.length) && <section className="space-y-2 border-t border-slate-200 pt-3">
          <h4 className="font-semibold">Connected Dots</h4>
          <p>Match each connection ID with the ID shown to that Dot. Disable single-address wake before enabling a connected Dot.
            One eligible Dot is nudged per batch. Any authorized Dot can still claim the work.</p>
          {settings.workers?.map(worker => <DotWakeWorkerForm key={worker.connectionId + worker.generation} worker={worker}
            canEnable={!baseline.enabled && settings.relayConfigured}
            onSaved={savedWorker => setSettings(prev => prev && ({ ...prev, workers: prev.workers?.map(w =>
              w.connectionId === savedWorker.connectionId && w.generation === savedWorker.generation ? savedWorker : w) }))} />)}
        </section>}
        </>)}
    </div>
  );
}

export function DotWakeEmail() {
  const user = useCurrentUser();
  const { isDemoMode } = useDemoMode();
  const [opened, setOpened] = useState(false);
  if (!userHasPermission(user, 'instance.manage_agents') || isDemoMode) return null;
  return (
    <details className="rounded-md border border-slate-200 bg-slate-50" onToggle={event => setOpened(event.currentTarget.open)}>
      <summary className="cursor-pointer rounded-md p-3 text-sm font-medium text-slate-900">
        <Mail className="mx-1 inline h-4 w-4 align-text-bottom" aria-hidden="true" />
        Email wake-up <span className="ml-1 text-xs font-normal text-slate-600">Optional</span>
      </summary>
      {opened && <WakeEmailSettings key={user?.id} />}
    </details>
  );
}
