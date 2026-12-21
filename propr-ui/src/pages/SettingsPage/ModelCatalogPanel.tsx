import type { useModelCatalog } from './useModelCatalog';

const button = 'touch-hit shrink-0 rounded border border-slate-300 px-2.5 py-1 text-xs font-medium text-slate-800 hover:bg-slate-50 focus-visible:outline focus-visible:outline-teal-700 disabled:opacity-50';
function dateLabel(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'Unknown' : date.toLocaleString();
}

export function ModelCatalogPanel({ catalog }: { catalog: ReturnType<typeof useModelCatalog> }) {
  const { status, busy, error, notice } = catalog;
  const update = status?.check === 'available' && status.available;
  const heading = update ? 'New model list available' : 'Model catalog';
  const date = update ? update.changedAt : status?.installed.changedAt;
  return <section aria-label="Model catalog updates" className="mb-3 rounded-md border border-slate-200 bg-white p-3 text-xs">
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div className="min-w-0">
        <h3 className="font-semibold text-slate-900">{heading}</h3>
        <p role="status" className="mt-1 break-words text-slate-600">{busy === 'apply' ? 'Updating model list…' : busy ? 'Checking for model updates…'
          : error ? 'Could not confirm catalog status.' : notice || (update ? 'Update the list, then choose models in Edit agent.'
          : status?.check === 'current' ? 'Model list is up to date.' : 'Update check unavailable. Your installed models are unchanged.')}</p>
        {status?.installed.reconciledWithBundled && <p className="mt-1 text-slate-600">Includes compatibility adjustments for this ProPR version.</p>}
        {date && <p className="mt-1 text-slate-600">Last catalog change: <time dateTime={date}>{dateLabel(date)}</time></p>}
      </div>
      <div className="flex flex-wrap gap-2">
        {update && !error && <button className={button} type="button" disabled={!!busy} onClick={() => void catalog.apply()}>Update model list</button>}
        <button className={button} type="button" disabled={!!busy} onClick={() => void catalog.check()}>Check for updates</button>
      </div>
    </div>
    {error && <p role="alert" className="mt-1 break-words text-red-700">{error} Check for updates again before retrying.</p>}
    {update && <p className="mt-2 text-slate-600">Updating adds model choices. It won’t change your enabled models, defaults or agent image.</p>}
  </section>;
}
