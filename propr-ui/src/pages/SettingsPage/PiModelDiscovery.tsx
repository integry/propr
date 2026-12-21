import React, { useEffect, useState } from 'react';
import { Loader2, Search } from 'lucide-react';
import { PI_MODELS } from '@propr/shared';
import { discoverPiModels, type PiModelDiscoveryResult } from '../../api/piModelDiscoveryApi';
import { getModelDisplayName } from '../../utils/modelDisplay';
import ModelSelector, { type ModelGroup, type ModelSelectorProps } from './ModelSelector';
import PiAgentFields from './PiAgentFields';
import { groupPiDiscoveredModels, isPiModelReady, piModelProvider } from './piAgentFieldsUtils';

interface PiModelDiscoveryProps {
  agentId?: string;
  refreshOnOpen: boolean;
  result: PiModelDiscoveryResult | null;
  waitingForKeyEvidence: boolean;
  onResult: (result: PiModelDiscoveryResult | null) => void;
  selector: ModelSelectorProps;
  envVars?: Record<string, string>;
  savedEnvVars?: Record<string, string>;
}

const MAX_VISIBLE_MODELS = 200;

/**
 * A saved/loaded catalog is inventory only. Credentials and the actual
 * provider listing still come from this agent's discovery or a draft key.
 */
function catalogCredentialStates(result: PiModelDiscoveryResult | null, ids: readonly string[]) {
  const states = new Map(result?.catalog?.map(entry => [entry.id, entry]));
  const providers = new Set(result?.providers);
  for (const id of ids) {
    if (states.has(id)) continue;
    const provider = piModelProvider(id);
    if (provider) states.set(id, { id, provider, credentialed: providers.has(provider) });
  }
  return [...states.values()];
}

function getDiscoveryGroups(
  result: PiModelDiscoveryResult | null,
  query: string,
  selector: Pick<ModelSelectorProps, 'supportedModels' | 'defaultModel' | 'catalogRows'>,
  isReady: (id: string) => boolean,
  showUnconfirmedSelection: boolean,
) {
  const { supportedModels, defaultModel } = selector;
  const selectedIds = [...new Set([...supportedModels, ...(defaultModel ? [defaultModel] : [])])];
  const unconfirmedIds: string[] = [];
  const discovered = result?.models ?? [];
  const discoveredIds = new Set(discovered.map(model => model.id));
  const presetRows = selector.catalogRows ?? PI_MODELS;
  const presetNames = new Map(presetRows.map(row => [row.id, row.name]));
  const modelName = (id: string) => presetNames.get(id) ?? getModelDisplayName(id);
  const extraPresets = selector.catalogRows || !result ? [...presetNames.keys()] : [];
  const catalog = catalogCredentialStates(result, extraPresets);
  const newlyReady = catalog
    .filter(entry => !entry.credentialed && !discoveredIds.has(entry.id) && isReady(entry.id))
    .map(entry => ({ ...entry, model: entry.id, name: modelName(entry.id) }));
  const matches = groupPiDiscoveredModels([...discovered, ...newlyReady], query).flatMap(group => group.models);
  const visible = new Map<string, { id: string; provider: string; model: string; name: string }>();
  const unavailable = new Set(catalog.filter(entry => !isReady(entry.id)).map(entry => entry.id));

  for (const model of matches.slice(0, MAX_VISIBLE_MODELS)) {
    if (isReady(model.id)) visible.set(model.id, model);
    else unavailable.add(model.id);
  }

  for (const id of selectedIds) {
    const provider = piModelProvider(id);
    if (!provider || !isReady(id)) {
      if (showUnconfirmedSelection) {
        unconfirmedIds.push(id);
        unavailable.delete(id);
      } else {
        unavailable.add(id);
      }
      continue;
    }
    unavailable.delete(id);
    if (!visible.has(id)) visible.set(id, { id, provider, model: id, name: modelName(id) });
  }

  const groups: ModelGroup[] = groupPiDiscoveredModels([...visible.values()], '')
    .map(group => ({ label: group.label, modelIds: group.models.map(model => model.id) }));
  if (unconfirmedIds.length) groups.push({ label: 'Selected models', modelIds: unconfirmedIds, disableDefaults: true });
  if (unavailable.size) groups.push({ label: 'Available after login', modelIds: [...unavailable], unavailable: true });

  return { groups, matchCount: matches.length };
}

function getDefaultSuggestion(result: PiModelDiscoveryResult | null, selector: ModelSelectorProps, isReady: (id: string) => boolean) {
  const { supportedModels, defaultModel } = selector;
  if (!result || !defaultModel) return;
  const readySelection = supportedModels.find(isReady) ?? result.models.find(model => isReady(model.id))?.id;
  if (!isReady(defaultModel) && readySelection) return { defaultModel, readySelection };
}

const PiModelDiscovery: React.FC<PiModelDiscoveryProps> = ({
  agentId, refreshOnOpen, result, waitingForKeyEvidence, onResult, selector, envVars, savedEnvVars,
}) => {
  const [query, setQuery] = useState('');
  const [request, setRequest] = useState(0);
  const [loading, setLoading] = useState(Boolean(agentId));
  const [error, setError] = useState<string>();

  useEffect(() => {
    if (!agentId) return;
    let active = true;
    setLoading(true);
    setError(undefined);
    void discoverPiModels(agentId, refreshOnOpen || request > 0).then(found => {
      if (active) onResult(found);
    }).catch(caught => {
      if (active) setError(caught instanceof Error ? caught.message : 'Could not discover models');
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [agentId, refreshOnOpen, request, onResult]);

  const isReady = (id: string) => isPiModelReady(id, envVars, savedEnvVars, result);
  const { groups, matchCount } = getDiscoveryGroups(result, query, selector, isReady, !result && !waitingForKeyEvidence);
  const suggestion = getDefaultSuggestion(result, selector, isReady);
  const discovered = result?.models ?? [];

  return (
    <div data-testid="pi-model-discovery" className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-sm font-medium text-gray-700">Pi models</h4>
        {agentId && (
          <button
            type="button"
            onClick={() => {
              // A new probe supersedes the previous result for default selection.
              onResult(null);
              setRequest(current => current + 1);
            }}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-md bg-gray-100 px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-200 disabled:text-gray-400"
          >
            {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />}
            {result ? 'Refresh models' : 'Discover models'}
          </button>
        )}
      </div>
      {loading && <p role="status" className="text-sm text-gray-600">Checking models…</p>}
      {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
      {result && discovered.length === 0 && !selector.supportedModels.some(isReady) && (
        <p className="text-sm text-gray-600">Log in to a provider to discover its models.</p>
      )}
      {suggestion && (
        <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          <p>{getModelDisplayName(suggestion.defaultModel)} needs a provider login.</p>
          <button type="button" className="mt-1 font-medium underline" onClick={() => selector.onDefaultModelChange(suggestion.readySelection)}>
            Make {getModelDisplayName(suggestion.readySelection)} the default
          </button>
        </div>
      )}
      {discovered.length > 0 && (
        <label className="relative block">
          <Search className="pointer-events-none absolute left-2 top-2 h-3.5 w-3.5 text-gray-400" aria-hidden="true" />
          <span className="sr-only">Filter discovered models</span>
          <input
            value={query}
            onChange={event => setQuery(event.target.value)}
            placeholder={`Filter ${discovered.length} models`}
            className="w-full rounded-md border border-gray-300 bg-gray-50 py-1.5 pl-7 pr-3 text-sm text-gray-900"
          />
        </label>
      )}
      {query && !matchCount && <p className="text-xs text-gray-500">No discovered models match the filter.</p>}
      {matchCount > MAX_VISIBLE_MODELS && <p className="text-xs text-gray-500">Showing the first {MAX_VISIBLE_MODELS} matches. Filter to narrow the list.</p>}
      <ModelSelector
        {...selector}
        groups={groups}
        modelDetails={Object.fromEntries(discovered.map(model => [model.id, { contextWindow: model.contextWindowLabel }]))}
      />
    </div>
  );
};

interface PiModelEditorProps extends PiModelDiscoveryProps {
  showApiKeys: boolean;
  onEnvVarChange: (name: string, value: string) => void;
  onAddModel: (id: string) => void;
}

export function PiModelEditor({ envVars, showApiKeys, onEnvVarChange, onAddModel, ...discovery }: PiModelEditorProps) {
  return (
    <>
      <PiModelDiscovery {...discovery} envVars={envVars} />
      <PiAgentFields
        supportedModels={discovery.selector.supportedModels}
        defaultModel={discovery.selector.defaultModel}
        envVars={envVars || {}}
        showApiKeys={showApiKeys}
        onEnvVarChange={onEnvVarChange}
        onAddModel={onAddModel}
        discovery={discovery.result}
      />
    </>
  );
}

export default PiModelDiscovery;
