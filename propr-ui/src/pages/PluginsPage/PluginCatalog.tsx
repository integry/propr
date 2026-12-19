import { useId, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { PLUGIN_CATEGORIES } from '@propr/shared';
import type { PluginView } from '../../api/pluginsApi';
import { PluginBrandAttributions, PluginCategory, NotionIntegrationBadge, PluginMark, PluginProviderName, PluginStateBadge } from './PluginBits';
import { pluginPresentation } from './pluginPresentation';
import { CATEGORY_LABELS, inputClass, pluginPath } from './pluginUi';

function PluginCard({ view }: { view: PluginView }) {
  const manifest = view.manifest;
  const name = manifest?.name ?? view.id;
  const descriptionId = useId();
  return (
    <li data-testid="plugin-card" className="min-w-0">
      <Link to={pluginPath(view.id)} aria-label={`${name}: open`} aria-describedby={descriptionId}
        className="ledger-panel block h-full p-4 transition-colors [overflow-wrap:anywhere] hover:border-teal-600 hover:bg-teal-50/30 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700">
        <span className="flex min-h-10 flex-wrap items-center gap-3">
          <PluginMark id={view.id} />
          <span className="min-w-0 flex-1 basis-28">
            <span className="block font-semibold text-ink"><PluginProviderName id={view.id} name={name} /></span>
            {manifest && <PluginCategory category={manifest.category} />}
          </span>
          <PluginStateBadge view={view} />
        </span>
        <span id={descriptionId} className="mt-3 block text-sm leading-5 text-slate-600">
          {manifest ? pluginPresentation(manifest).summary : 'No longer in this ProPR version. It can only be disabled or uninstalled.'}
        </span>
        {view.id === 'notion' && <span className="mt-2 block"><NotionIntegrationBadge /></span>}
      </Link>
    </li>
  );
}

/** Every available or installed plugin as cards, filtered by category and searched by name. */
export function PluginCatalog({ plugins }: { plugins: PluginView[] }) {
  const [category, setCategory] = useState('');
  const [search, setSearch] = useState('');
  const shown = useMemo(() => {
    const query = search.trim().toLowerCase();
    return plugins.filter(view => (!category || view.manifest?.category === category)
      && (!query || (view.manifest?.name ?? view.id).toLowerCase().includes(query) || view.id.includes(query)));
  }, [plugins, category, search]);
  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <label className="min-w-0 flex-1 text-sm font-medium text-slate-700">Search by name
          <input type="search" className={inputClass} value={search} onChange={event => setSearch(event.target.value)} />
        </label>
        <label className="text-sm font-medium text-slate-700 sm:w-56">Category
          <select className={inputClass} value={category} onChange={event => setCategory(event.target.value)}>
            <option value="">All categories</option>
            {PLUGIN_CATEGORIES.map(value => <option key={value} value={value}>{CATEGORY_LABELS[value]}</option>)}
          </select>
        </label>
      </div>
      {plugins.length === 0 && <p className="text-sm text-slate-500">No plugins are available in this ProPR version.</p>}
      {plugins.length > 0 && shown.length === 0 && <p role="status" className="text-sm text-slate-500">No plugin matches this search.</p>}
      <ul aria-label="Plugins" className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,23rem),1fr))] gap-4">
        {shown.map(view => <PluginCard key={view.id} view={view} />)}
      </ul>
      <PluginBrandAttributions ids={shown.map(view => view.id)} />
    </div>
  );
}
