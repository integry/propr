import { useEffect, useRef, useState, type FormEvent } from 'react';
import { putDotWakeEmail, type DotWakeWorker } from '../../api/dotWakeEmailApi';

export function DotWakeWorkerForm({ worker, canEnable, onSaved }: {
  worker: DotWakeWorker; canEnable: boolean; onSaved: (worker: DotWakeWorker) => void;
}) {
  const [draft, setDraft] = useState(worker);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const dirty = draft.label !== worker.label || draft.recipient !== worker.recipient || draft.enabled !== worker.enabled;
  const change = (patch: Partial<DotWakeWorker>) => { setDraft({ ...draft, ...patch }); setNotice(''); setError(''); };
  async function save(e: FormEvent) {
    e.preventDefault();
    if (busy || !dirty) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true); setError(''); setNotice('');
    const next = { ...draft, recipient: draft.recipient.trim(), label: draft.label.trim() };
    try {
      await putDotWakeEmail(next, controller.signal);
      if (!controller.signal.aborted) { setDraft(next); onSaved(next); setNotice('Connection saved.'); }
    } catch {
      if (!controller.signal.aborted) setError('Couldn’t save. Check the address, SMTP settings and wake mode. Reopen this panel if the connection changed.');
    } finally { if (!controller.signal.aborted) setBusy(false); }
  }
  return <form onSubmit={save} aria-label={`Wake settings for connection ${worker.connectionId}`} className="rounded border border-slate-200 p-3">
    <fieldset disabled={busy} className="min-w-0 space-y-2">
      <legend className="font-semibold">{worker.label || 'Dot worker'}</legend>
      <p className="break-all text-xs">Connection ID: <code>{worker.connectionId}</code></p>
      <label className="block">Display name <input className="block w-full rounded border px-2 py-1" value={draft.label}
        maxLength={80} onChange={e => change({ label: e.target.value })} /></label>
      <label className="block">Wake email address <input type="email" className="block w-full rounded border px-2 py-1"
        required={draft.enabled} autoComplete="off" maxLength={254} value={draft.recipient} onChange={e => change({ recipient: e.target.value })} /></label>
      <label className="flex items-center gap-2"><input type="checkbox" checked={draft.enabled} disabled={!canEnable && !draft.enabled}
        onChange={e => change({ enabled: e.target.checked })} />Enable wake for this Dot</label>
      <button type="submit" className="rounded border px-3 py-1 disabled:opacity-50" disabled={!dirty}>Save connection</button>
    </fieldset>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
  </form>;
}
