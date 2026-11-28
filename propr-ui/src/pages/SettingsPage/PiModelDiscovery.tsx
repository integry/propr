import React, { useMemo, useState } from 'react';
import { Loader2, RefreshCw, Search } from 'lucide-react';
import { getPiProviderInfo } from '@propr/shared';
import { discoverPiModels, type PiModelDiscoveryResult } from '../../api/piModelDiscoveryApi';
import { describePiDiscoveredModelRef, describePiModel, groupPiDiscoveredModels } from './piAgentFieldsUtils';

interface PiModelDiscoveryProps {
  /** The saved agent; discovery runs with its stored credentials. */
  agentId?: string;
  supportedModels: string[];
  result: PiModelDiscoveryResult | null;
  onResult: (result: PiModelDiscoveryResult) => void;
  onAddModel: (modelId: string) => void;
}

/** Long lists (OpenRouter) render a page at a time; the filter narrows them. */
const MAX_VISIBLE_MODELS = 200;

const badgeClass = 'rounded border px-1.5 py-0.5 text-[10px] font-medium';

const PiModelDiscovery: React.FC<PiModelDiscoveryProps> = ({ agentId, supportedModels, result, onResult, onAddModel }) => {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const groups = useMemo(() => groupPiDiscoveredModels(result?.models ?? [], query), [result, query]);
  const needsLogin = (result?.catalog ?? []).filter(entry => !entry.credentialed);
  const needsLoginProviders = [...new Set(needsLogin.map(entry => entry.provider))];
  let remaining = MAX_VISIBLE_MODELS;
  const shownCount = groups.reduce((total, group) => total + group.models.length, 0);

  const discover = async (refresh: boolean) => {
    if (!agentId) return;
    setLoading(true);
    setError(null);
    try {
      onResult(await discoverPiModels(agentId, refresh));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Could not discover models');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div data-testid="pi-model-discovery">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="text-sm font-medium text-gray-700">Models from this agent's credentials</span>
        <button
          type="button"
          onClick={() => void discover(result !== null)}
          disabled={!agentId || loading}
          className="inline-flex items-center gap-1.5 rounded-md bg-gray-100 px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-200 disabled:cursor-not-allowed disabled:text-gray-400"
        >
          {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : result ? <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" /> : null}
          {result ? 'Refresh models' : 'Discover models'}
        </button>
      </div>
      {!agentId && <p className="text-xs text-gray-500">Save the agent first: discovery lists the models its saved credentials can use.</p>}
      {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
      {result && (
        <div className="space-y-2">
          {needsLoginProviders.length > 0 && (
            <p className="rounded-md border border-amber-200 bg-amber-50 px-2 py-1.5 text-xs text-amber-800">
              No credentials for {needsLoginProviders.map(provider => getPiProviderInfo(provider)?.label ?? provider).join(', ')}:
              {' '}{needsLogin.map(entry => describePiModel(entry.id)).join(', ')}{needsLogin.length === 1 ? ' needs a login or API key before it can run.' : ' need a login or API key before they can run.'}
            </p>
          )}
          {result.models.length === 0 ? (
            <p className="text-xs text-gray-500">Pi lists no models for this agent's credentials. Log in to a provider or add its API key.</p>
          ) : (
            <>
              <div className="relative">
                <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-gray-400" aria-hidden="true" />
                <label className="sr-only" htmlFor="pi-discovered-filter">Filter discovered models</label>
                <input
                  id="pi-discovered-filter"
                  value={query}
                  onChange={event => setQuery(event.target.value)}
                  placeholder={`Filter ${result.models.length} models`}
                  autoComplete="off"
                  spellCheck={false}
                  className="w-full rounded-md border border-gray-300 bg-gray-50 py-1.5 pl-7 pr-3 text-sm text-gray-900 focus:border-primary-500 focus:ring-2 focus:ring-primary-500"
                />
              </div>
              <div className="max-h-72 overflow-y-auto rounded-md border border-gray-300 bg-gray-50">
                {groups.length === 0 && <p className="px-3 py-2 text-xs text-gray-500">No discovered model matches the filter.</p>}
                {groups.map(group => {
                  const visible = group.models.slice(0, Math.max(0, remaining));
                  remaining -= visible.length;
                  if (visible.length === 0) return null;
                  return (
                    <section key={group.provider} aria-label={group.label}>
                      <h4 className="sticky top-0 border-b border-gray-200 bg-gray-100 px-3 py-1 text-xs font-semibold text-gray-600">
                        {group.label} <span className="font-normal text-gray-400">({group.models.length})</span>
                      </h4>
                      <ul>
                        {visible.map(model => {
                          const added = supportedModels.includes(model.id);
                          const detail = describePiDiscoveredModelRef(model.model);
                          return (
                            <li key={model.id} className="flex items-center gap-2 px-3 py-1.5 hover:bg-gray-100">
                              <div className="min-w-0 flex-1">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="text-sm text-gray-900">{model.shortName}</span>
                                  {model.contextWindowLabel && <span className={`${badgeClass} border-blue-200 bg-blue-50 text-blue-700`}>{model.contextWindowLabel}</span>}
                                  {model.thinking && <span className={`${badgeClass} border-gray-200 bg-white text-gray-600`}>thinking</span>}
                                  {model.images && <span className={`${badgeClass} border-gray-200 bg-white text-gray-600`}>images</span>}
                                </div>
                                {detail && <div className="truncate text-[11px] text-gray-500">{detail}</div>}
                              </div>
                              <button
                                type="button"
                                onClick={() => onAddModel(model.id)}
                                disabled={added}
                                aria-label={added ? `${model.shortName} added` : `Add ${model.shortName} (${group.label})`}
                                className="rounded-md bg-white px-2 py-1 text-xs font-medium text-primary-700 ring-1 ring-gray-300 hover:bg-primary-50 disabled:cursor-default disabled:text-gray-400 disabled:ring-gray-200"
                              >
                                {added ? 'Added' : 'Add'}
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    </section>
                  );
                })}
              </div>
              <p className="text-xs text-gray-500">
                {shownCount > MAX_VISIBLE_MODELS ? `Showing ${MAX_VISIBLE_MODELS} of ${shownCount}; filter to narrow the list. ` : ''}
                Listed by Pi for the providers this agent has credentials for.{result.cached ? ' Cached result; refresh to ask Pi again.' : ''}
              </p>
            </>
          )}
        </div>
      )}
    </div>
  );
};

export default PiModelDiscovery;
