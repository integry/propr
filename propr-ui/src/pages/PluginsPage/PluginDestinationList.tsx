import { useId, type ReactNode, type RefObject } from 'react';
import { Plus } from 'lucide-react';
import { primaryButtonClass } from './pluginUi';

/** Shared shell for a destination collection. It renders configured rows, never empty preallocated slots. */
export function PluginDestinationList({ title, description, empty, rows, limit, addLabel, addButton, addDisabled, onAdd, extra }: {
  title: string; description: string; empty: string; rows: ReactNode[]; limit: number;
  addLabel: string; addButton: RefObject<HTMLButtonElement | null>; addDisabled: boolean; onAdd: () => void; extra?: ReactNode;
}) {
  const titleId = useId();
  return <section aria-labelledby={titleId} className="min-w-0 space-y-3">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0">
        <h3 id={titleId} className="font-medium text-slate-950">{title}</h3>
        <p className="mt-1 text-sm text-slate-600">{description}</p>
      </div>
      <button type="button" ref={addButton} className={primaryButtonClass + ' inline-flex items-center gap-1.5 whitespace-nowrap'}
        disabled={addDisabled || rows.length >= limit} onClick={onAdd}>
        <Plus aria-hidden="true" size={16} /> {addLabel}
      </button>
    </div>
    {rows.length ? <ul role="list" aria-label={title} className="space-y-2">{rows}</ul> : <p className="text-sm text-slate-500">{empty}</p>}
    {extra}
    <p className="text-xs text-slate-600">{rows.length} configured · {limit > 0 ? `Limit: ${limit}` : 'New destinations unavailable'}.
      {rows.length >= limit && limit > 0 && ' Existing destinations are kept. Remove destinations or raise the limit in Settings → Integrations & MCP.'}</p>
  </section>;
}
