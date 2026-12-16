import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  getPiLoginProviders,
  PI_MODELS,
  getPiProviderInfo,
  isValidAgentLoginProvider,
  type AgentLoginOptions,
} from '@propr/shared';
import type { AgentConfig } from '../../api/proprApi';
import { getAgentCredentials } from '../../api/agentCredentialApi';
import { ProviderLogo } from '../../components/ui/ProviderLogo';
import { getModelDisplayName } from '../../utils/modelDisplay';
import { piLoginProviderChoices, piProviderLabel } from './piAgentFieldsUtils';
import { PI_BUILT_IN_LOGIN_PROVIDERS, PI_LOGIN_CATALOG_VERSION } from './piBuiltInLoginProviders';
import { AGENT_DEFAULTS } from '../../config/modelDefinitions';

interface PiLoginOptionsDialogProps {
  agent: AgentConfig;
  onStart: (options: AgentLoginOptions) => void;
  onClose: () => void;
}

const OTHER_PROVIDER = '__other__';
const CREDENTIAL_SETUP_PROVIDERS = new Set(['amazon-bedrock', 'google-vertex']);

function getUnlockedModels(agent: AgentConfig, provider: string, defaultModel?: string): string[] {
  const configured = [...new Set([...(defaultModel ? [defaultModel] : []), ...agent.supportedModels])]
    .filter(model => getPiLoginProviders([model])[0] === provider);
  const models = configured.length ? configured : PI_MODELS
    .filter(model => getPiLoginProviders([model.id])[0] === provider).map(model => model.id);
  return models.map(model => getModelDisplayName(model));
}

function getBuiltInLoginCatalog(agent: AgentConfig) {
  const shippedVersion = !agent.cliVersionType || agent.cliVersionType === 'default';
  const cliVersion = shippedVersion ? (agent.cliVersionResolved || AGENT_DEFAULTS.pi.defaultCliVersion)
    : (agent.cliVersionResolved || (agent.cliVersionType === 'tag' ? undefined : agent.cliVersion));
  const hasCatalog = cliVersion === PI_LOGIN_CATALOG_VERSION;
  return hasCatalog ? PI_BUILT_IN_LOGIN_PROVIDERS : undefined;
}

function getProviderSuggestion(
  agent: AgentConfig, loggedIn: string[], choices: string[], lastProvider?: string,
) {
  const defaultModel = agent.defaultModel || agent.supportedModels[0];
  const modelProviders = getPiLoginProviders(agent.supportedModels, defaultModel);
  const defaultProvider = modelProviders[0];
  const suggestedProvider = lastProvider ?? modelProviders.find(id => !loggedIn.includes(id))
    ?? loggedIn[0] ?? choices[0] ?? OTHER_PROVIDER;
  return { defaultModel, defaultProvider, suggestedProvider };
}

type ProviderMethodChoice = { provider: string; apiKey: boolean };

function getProviderMethod(
  provider: string,
  info: ReturnType<typeof getPiProviderInfo>,
  catalog: ReadonlyArray<(typeof PI_BUILT_IN_LOGIN_PROVIDERS)[number]>,
  methodChoice?: ProviderMethodChoice,
) {
  const methods = catalog.find(([id]) => id === provider)?.[2];
  // ProPR already forces the key flow for older known key-only IDs on the
  // server. Do not offer a choice the server cannot honor.
  const keyOnly = (info !== undefined && !info.accountLogin) || methods === 'key';
  const accountOnly = methods === 'account' && !keyOnly;
  const apiKey = keyOnly || (!accountOnly && methodChoice?.provider === provider && methodChoice.apiKey);
  return { keyOnly, accountOnly, apiKey };
}

const PiLoginOptionsDialog: React.FC<PiLoginOptionsDialogProps> = ({ agent, onStart, onClose }) => {
  const [loggedIn, setLoggedIn] = useState<string[]>([]);
  const [selectedProvider, setSelected] = useState<string>();
  const [customProvider, setCustomProvider] = useState('');
  const [lastProvider] = useState(() => {
    try {
      const provider = localStorage.getItem(`pi-last-login:${agent.id}`);
      return provider && isValidAgentLoginProvider(provider) ? provider : undefined;
    } catch { return undefined; }
  });
  const builtInProviders = getBuiltInLoginCatalog(agent);
  const hasCatalog = Boolean(builtInProviders);
  const catalog = builtInProviders ?? [];
  const choices = useMemo(() => [...new Set([
    ...piLoginProviderChoices(agent), ...loggedIn, ...(lastProvider ? [lastProvider] : []),
  ])], [agent, loggedIn, lastProvider]);
  const additionalProviders = catalog.filter(([id]) => !choices.includes(id));
  const providerLabel = (id: string) => getPiProviderInfo(id)?.label
    ?? catalog.find(([providerId]) => providerId === id)?.[1] ?? piProviderLabel(id);
  const { defaultModel, defaultProvider, suggestedProvider } = getProviderSuggestion(agent, loggedIn, choices, lastProvider);
  const selected = selectedProvider ?? suggestedProvider;
  const provider = (selected === OTHER_PROVIDER ? customProvider : selected).trim().toLowerCase();
  const info = getPiProviderInfo(provider);
  const unlockedModels = getUnlockedModels(agent, provider, defaultModel);
  // The method follows the resolved provider (a listed one or a typed custom
  // id): a choice made for one provider never carries over to another.
  // Providers without an account sign-in only take an API key.
  const [methodChoice, setMethodChoice] = useState<ProviderMethodChoice>();
  const { keyOnly, accountOnly, apiKey } = getProviderMethod(provider, info, catalog, methodChoice);
  const externalCredentials = hasCatalog && CREDENTIAL_SETUP_PROVIDERS.has(provider);
  const setApiKey = (value: boolean) => setMethodChoice({ provider, apiKey: value });
  const dialogRef = useRef<HTMLDivElement>(null);
  const valid = isValidAgentLoginProvider(provider);

  useEffect(() => {
    let active = true;
    void getAgentCredentials(agent.id).then(result => {
      if (active) setLoggedIn(result.piProviders ?? []);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [agent.id]);

  useEffect(() => {
    dialogRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  const changeProvider = (next: string) => setSelected(next);

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    if (!valid) return;
    onStart({ provider, ...(apiKey && { apiKey: true }) });
  };

  return (
    <div
      data-testid="agent-login-backdrop"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="pi-login-title"
        tabIndex={-1}
        className="flex w-full max-w-lg flex-col overflow-hidden rounded-lg bg-white shadow-xl"
      >
        <form onSubmit={submit}>
          <div className="flex items-center gap-3 border-b border-gray-200 px-5 py-4">
            <ProviderLogo provider="pi" className="h-6 w-6 flex-shrink-0 text-gray-700" />
            <div className="min-w-0">
              <h2 id="pi-login-title" className="truncate text-lg font-semibold text-gray-900">
                Log in to {agent.alias}
              </h2>
              <p className="truncate text-xs text-gray-500">Credentials are saved to {agent.configPath}</p>
            </div>
          </div>

          <div className="space-y-4 p-5">
            <div>
              <label htmlFor="pi-login-provider" className="mb-1.5 block text-sm font-medium text-gray-700">
                Provider
              </label>
              <select
                id="pi-login-provider"
                aria-describedby={provider ? 'pi-login-provider-models' : undefined}
                value={selected}
                onChange={event => changeProvider(event.target.value)}
                className="w-full rounded-md border border-gray-300 bg-gray-50 px-3 py-1.5 text-sm text-gray-900 focus:border-primary-500 focus:ring-2 focus:ring-primary-500"
              >
                {choices.map(id => (
                  <option key={id} value={id}>
                    {providerLabel(id)}{loggedIn.includes(id) && ' · Logged in'}{id === defaultProvider && ' (default model provider)'}
                  </option>
                ))}
                {additionalProviders.length > 0 && (
                  <optgroup label="More built-in providers">
                    {additionalProviders.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                  </optgroup>
                )}
                <option value={OTHER_PROVIDER}>Other provider…</option>
              </select>
              <p className="mt-1.5 text-xs text-slate-600">
                {hasCatalog ? `Built-in providers for Pi ${PI_LOGIN_CATALOG_VERSION}. Use Other provider for installed extensions.`
                  : `The full catalog is verified for Pi ${PI_LOGIN_CATALOG_VERSION}. Use Other provider for IDs supported by your installed version or extensions.`}
              </p>
              {selected === OTHER_PROVIDER && (
                <input
                  aria-label="Pi provider id"
                  value={customProvider}
                  onChange={event => setCustomProvider(event.target.value)}
                  placeholder="e.g. your-provider-id"
                  autoComplete="off"
                  spellCheck={false}
                  className="mt-2 w-full rounded-md border border-gray-300 bg-gray-50 px-3 py-1.5 font-mono text-sm text-gray-900 focus:border-primary-500 focus:ring-2 focus:ring-primary-500"
                />
              )}
              {provider && (
                <div id="pi-login-provider-models" className="mt-2 space-y-1 text-xs text-gray-600" aria-live="polite">
                  <p>{unlockedModels.length ? `Unlocks ${unlockedModels.join(', ')}.` : `Discovers the models available through ${providerLabel(provider)}.`}</p>
                  {defaultModel && defaultProvider && provider !== defaultProvider && !loggedIn.includes(defaultProvider) && (
                    <p>The default model, {getModelDisplayName(defaultModel)}, requires a login for {piProviderLabel(defaultProvider)}.</p>
                  )}
                </div>
              )}
            </div>

            <fieldset>
              <legend className="mb-1.5 block text-sm font-medium text-gray-700">Login method</legend>
              <div className="grid grid-cols-2 gap-2">
                {[
                  { value: false, label: 'Sign in with an account', hint: 'Device code or a pasted redirect URL' },
                  { value: true, label: externalCredentials ? 'Configure cloud credentials' : 'Save an API key', hint: 'Entered in the login terminal' },
                ].map(option => (
                  <button
                    key={option.label}
                    type="button"
                    aria-pressed={apiKey === option.value}
                    disabled={option.value ? accountOnly : keyOnly}
                    onClick={() => setApiKey(option.value)}
                    className={`rounded-md border px-3 py-2 text-left text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                      apiKey === option.value
                        ? 'border-primary-500 bg-primary-50 text-primary-700'
                        : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50'
                    }`}
                  >
                    {option.label}
                    <span className="mt-0.5 block text-xs font-normal text-gray-500">{option.hint}</span>
                  </button>
                ))}
              </div>
            </fieldset>
          </div>

          <div className="flex justify-end gap-2 border-t border-gray-200 px-5 py-3">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!valid}
              className="rounded-md bg-primary-600 px-4 py-2 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:bg-gray-300"
            >
              Start login
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

export default PiLoginOptionsDialog;
