import { useEffect, useRef, useState, type FormEvent } from 'react';
import { putDotWakeEmail, type DotConnection, type DotWakeEmailSettings, type DotWakeWorker } from '../../api/dotWakeEmailApi';

const same = (a: DotConnection, b: DotConnection) => a.connectionId === b.connectionId && a.generation === b.generation;
const has = (list: readonly DotConnection[], key: DotConnection) => list.some(v => same(v, key));
const key = (v: DotConnection) => v.connectionId + ':' + v.generation;
const slim = ({ connectionId, generation }: DotConnection) => ({ connectionId, generation });

function RoutingEditor({ repository, repositories, onRepository, workers, baseline, onSaved }: {
  repository: string; repositories: string[]; onRepository: (repository: string) => void;
  workers: DotWakeWorker[]; baseline: DotConnection[]; onSaved: (v: DotConnection[]) => void;
}) {
  const [selected, setSelected] = useState(baseline);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  const dirty = baseline.length !== selected.length || selected.some(v => !has(baseline, v));
  const toggle = (v: DotConnection) => {
    setSelected(items => has(items, v) ? items.filter(item => !same(item, v)) : [...items, slim(v)]);
    setNotice(''); setError('');
  };
  async function save(e: FormEvent) {
    e.preventDefault();
    if (!dirty || saving) return;
    const controller = new AbortController();
    request.current = controller; setSaving(true); setNotice(''); setError('');
    try {
      await putDotWakeEmail({ repository, connections: selected.map(slim), expectedConnections: baseline.map(slim) }, controller.signal);
      if (!controller.signal.aborted) { onSaved(selected); setNotice('Routing saved.'); }
    } catch {
      if (!controller.signal.aborted) setError('Routing wasn’t saved. Reload connections, then try again.');
    } finally { if (!controller.signal.aborted) setSaving(false); }
  }
  return <form aria-label={'Routing for ' + repository} className="mt-2" onSubmit={save}>
    <label className="mb-2 block">Repository <select className="block w-full min-w-0 rounded border px-2 py-1" value={repository}
      disabled={saving || dirty} onChange={e => onRepository(e.target.value)}>
      {repositories.map(name => <option key={name}>{name}</option>)}</select></label>
    <fieldset disabled={saving} className="space-y-1">
      <legend className="mb-1 max-w-full break-all font-medium">Dots for {repository}</legend>
      {workers.map(w => <label key={key(w)} className="flex items-center gap-2">
        <input type="checkbox" checked={has(selected, w)} onChange={() => toggle(w)} />
        <span className="min-w-0 break-words">{w.label || 'Unnamed Dot'}</span> <code className="shrink-0 text-xs">{w.connectionId.slice(0, 8)}</code></label>)}
      {baseline.filter(v => !has(workers, v)).map(v => <label key={key(v)} className="flex items-center gap-2 text-amber-800">
        <input type="checkbox" checked={has(selected, v)} onChange={() => toggle(v)} />
        Unavailable connection <code className="text-xs">{v.connectionId.slice(0, 8)}</code> (uncheck to remove)</label>)}
      <p className="py-1 text-xs text-slate-600">{selected.length === 0 ? 'All eligible Dots take turns.'
        : selected.length === 1 ? 'Only this Dot can claim new work. Work waits if it’s unavailable.'
          : 'Only the selected Dots can claim new work. They take turns.'}</p>
      <button type="submit" className="rounded border px-3 py-1 disabled:opacity-50" disabled={!dirty}>Save routing</button>
      {dirty && <button type="button" className="ml-2 underline" onClick={() => { setSelected(baseline); setNotice(''); setError(''); }}>Discard changes</button>}
    </fieldset>
    {notice && <p role="status">{notice}</p>}{error && <p role="alert">{error}</p>}
  </form>;
}

export function DotRepositoryRouting({ settings, onSaved }: {
  settings: DotWakeEmailSettings; onSaved: (repo: string, connections: DotConnection[]) => void;
}) {
  const repositories = settings.repositories ?? [];
  const [current, setCurrent] = useState(repositories[0] ?? '');
  const repository = repositories.includes(current) ? current : repositories[0];
  return <section className="space-y-2 border-t border-slate-200 pt-3">
    <h4 className="font-semibold">Repository routing</h4>
    <p>Leave all Dots unchecked to share new work among eligible Dots. Select one to pin a repository, or several to share only among those Dots.</p>
    {!repository ? <p>No enabled monitored repositories.</p> :
      <RoutingEditor key={repository} repository={repository} repositories={repositories} onRepository={setCurrent}
        workers={settings.workers ?? []} baseline={settings.repoRouting?.[repository] ?? []}
        onSaved={connections => onSaved(repository, connections)} />}
  </section>;
}
