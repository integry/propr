import { useEffect, useRef, useState, type FormEvent } from 'react';
import { RelativeTime } from '../../components/ui/RelativeTime';
import { parseDate } from '../../utils/dateFormat';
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
    const next = { connectionId: worker.connectionId, generation: worker.generation, enabled: draft.enabled, recipient: draft.recipient.trim(), label: draft.label.trim() };
    try {
      await putDotWakeEmail(next, controller.signal);
      if (!controller.signal.aborted) { setDraft({ ...worker, ...next }); onSaved({ ...worker, ...next }); setNotice('Connection saved.'); }
    } catch {
      if (!controller.signal.aborted) setError('Couldn’t save. Check the address, SMTP settings and wake mode. Reopen this panel if the connection changed.');
    } finally { if (!controller.signal.aborted) setBusy(false); }
  }
  const lastCheckedAt = parseDate(worker.lastCheckedAt);
  return <form onSubmit={save} aria-label={`Wake settings for connection ${worker.connectionId}`} className="rounded border border-slate-200 p-3">
    <fieldset disabled={busy} className="min-w-0 space-y-2">
      <legend className="max-w-full break-words font-semibold">{worker.label || 'Unnamed Dot'}</legend>
      <p className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-slate-600"><span>Connection code: <code>{worker.connectionId.slice(0, 8)}</code></span>
        <span>{lastCheckedAt
          ? <>Last checked for work: <RelativeTime value={lastCheckedAt} /></>
          : 'Last work check unknown'}</span></p>
      <details className="text-xs"><summary className="cursor-pointer">Full connection ID</summary><code className="break-all">{worker.connectionId}</code></details>
      <label className="block">Display name <input className="block w-full min-w-0 rounded border px-2 py-1" value={draft.label}
        maxLength={80} onChange={e => change({ label: e.target.value })} /></label>
      <details className="text-sm"><summary className="cursor-pointer">Wake email (optional)</summary>
      {!canEnable && !draft.enabled && <p className="mt-1 text-xs">Configure the server’s SMTP sender and turn off single-address wake before enabling this connection.</p>}
      <label className="mt-2 block">Wake email address <input type="email" className="block w-full min-w-0 rounded border px-2 py-1"
        required={draft.enabled} autoComplete="off" maxLength={254} value={draft.recipient} onChange={e => change({ recipient: e.target.value })} /></label>
      <label className="flex items-center gap-2"><input type="checkbox" checked={draft.enabled} disabled={!canEnable && !draft.enabled}
        onChange={e => change({ enabled: e.target.checked })} />Enable wake for this Dot</label></details>
      <button type="submit" className="rounded border px-3 py-1 disabled:opacity-50" disabled={!dirty}>Save connection</button>
    </fieldset>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
  </form>;
}
