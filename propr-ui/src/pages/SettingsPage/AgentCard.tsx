import { RuntimeBetaBadge } from '../../components/AgentExecutionRuntime';
import { getPiLoginProviders, isAgentLoginSupported, runtimeLabel, isBetaAgentRuntime } from '@propr/shared';
import { formatModelName, getModelDisplayName } from '../../utils/modelDisplay';
import React, { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, ChevronUp, LogIn, MoreHorizontal, Pencil, Trash2 } from 'lucide-react';
import type { AgentCliVersionState, AgentConfig } from '../../api/proprApi';
import { type AgentType, MODEL_INFO_MAP } from '../../config/modelDefinitions';
import { ProviderLogo } from '../../components/ui/ProviderLogo';
import { useAnchoredPopover } from '../../components/TaskPlanner/useAnchoredPopover';
import './AgentCard.css';
import type { AgentHealthState } from './useAgentHealth';
import AgentHealthFeedback from './AgentHealthFeedback';
import AgentCliVersionStatus from './AgentCliVersionStatus';

const AliasChip: React.FC<{ alias: string; modelId: string }> = ({ alias, modelId }) => {
  const [copyStatus, setCopyStatus] = useState<'copied' | 'failed' | null>(null);

  useEffect(() => {
    if (!copyStatus) return;
    const timeout = setTimeout(() => setCopyStatus(null), 2000);
    return () => clearTimeout(timeout);
  }, [copyStatus]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(alias);
      setCopyStatus('copied');
    } catch {
      setCopyStatus('failed');
    }
  };

  return (
    <div className="min-w-0 text-right">
      <button
        type="button"
        onClick={() => void handleCopy()}
        aria-label={`Copy ${alias}`}
        title={`${formatModelName(modelId)} — Click to copy ${alias}`}
        className="max-w-full truncate rounded-sm border border-slate-200 bg-slate-100 px-1.5 py-0.5 align-middle font-mono text-[10px] leading-4 text-slate-700 transition-colors hover:bg-slate-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
      >
        {copyStatus === 'copied' ? 'Copied' : copyStatus === 'failed' ? 'Copy failed' : alias}
      </button>
      <span role="status" className="sr-only">
        {copyStatus === 'copied' ? `Copied ${alias}` : copyStatus === 'failed' ? `Could not copy ${alias}` : ''}
      </span>
    </div>
  );
};

// The catalog is ordered for capability rather than release date, so unknown
// and custom model IDs intentionally stay visible.
const LEGACY_MODEL_IDS: Partial<Record<AgentType, ReadonlySet<string>>> = {
  claude: new Set([
    'claude-fable-5-1', 'claude-fable-5', 'claude-opus-5', 'claude-sonnet-5', 'claude-opus-4-8',
    'claude-opus-4-7', 'claude-opus-4-6', 'claude-sonnet-4-6',
    'claude-opus-4-5-20251101', 'claude-sonnet-4-5-20250929', 'claude-haiku-4-5-20251001',
  ]),
  codex: new Set([
    'gpt-6.2-astra', 'gpt-6-astra', 'gpt-6.1-sol',
    'gpt-5.5', 'gpt-5.5-pro', 'gpt-5.4', 'gpt-5.4-pro', 'gpt-5.4-mini', 'gpt-5.4-nano',
    'gpt-5.3-codex', 'gpt-5.3-codex-spark', 'gpt-5.2', 'gpt-5-mini', 'gpt-5-nano',
  ]),
  pi: new Set(['pi-openai-codex/gpt-6.2-astra']),
};

const isLegacyModel = (agentType: AgentType, modelId: string) =>
  LEGACY_MODEL_IDS[agentType]?.has(modelId) ?? false;

const MODEL_CREDENTIAL_STATUS = {
  ready: { label: 'Ready', className: 'text-emerald-700' },
  not_ready: { label: 'Needs login', className: 'text-amber-700' },
  invalid: { label: 'Invalid credentials', className: 'text-red-700' },
};

const ModelRow: React.FC<{
  modelId: string;
  modelInfo: typeof MODEL_INFO_MAP[string] | undefined;
  isDefault: boolean;
  customLabel?: string;
  agentAlias: string;
  onSelect?: () => void;
  selectionDisabled?: boolean;
  credentialStatus?: (typeof MODEL_CREDENTIAL_STATUS)[keyof typeof MODEL_CREDENTIAL_STATUS];
}> = ({
  modelId,
  modelInfo,
  isDefault,
  customLabel,
  agentAlias,
  onSelect,
  selectionDisabled = false,
  credentialStatus,
}) => (
  <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,30%)] items-center gap-2 px-2 py-1 text-sm transition-colors hover:bg-slate-50">
    <div className="flex items-center gap-1.5 flex-1 min-w-0">
      <button
        type="button"
        onClick={onSelect}
        disabled={selectionDisabled || !onSelect}
        aria-label={`Select ${getModelDisplayName(modelId)}${customLabel ? ` (${customLabel})` : ''} from ${agentAlias} in Playground${credentialStatus ? `. ${credentialStatus.label}` : ''}`}
        className="flex min-w-0 items-center gap-1.5 rounded-sm text-left enabled:cursor-pointer enabled:hover:text-teal-700 enabled:focus-visible:outline-none enabled:focus-visible:ring-2 enabled:focus-visible:ring-teal-500 disabled:cursor-default"
      >
        <span title={getModelDisplayName(modelId)} className={`truncate text-[13px] ${isDefault ? 'font-medium text-gray-900' : 'text-gray-700'}`}>
          {getModelDisplayName(modelId)}
        </span>
        {customLabel && (
          <span className="px-1 py-0.5 bg-amber-50 text-amber-700 border border-amber-200 text-[9px] rounded font-medium flex-shrink-0">
            {customLabel}
          </span>
        )}
        {isDefault && (
          <span className="px-1 py-0.5 bg-teal-50 text-teal-700 border border-teal-200 text-[8px] rounded uppercase font-semibold tracking-wide flex-shrink-0">
            Default
          </span>
        )}
      </button>
    </div>

    <div className="text-right font-mono text-[11px] text-slate-500">
      {modelInfo?.contextWindow && (
        <span title={`${modelInfo.contextWindow} context window`}>
          {modelInfo.contextWindow}<span className="sr-only"> context</span>
        </span>
      )}
    </div>

    {modelInfo?.shortAlias && <AliasChip alias={modelInfo.shortAlias} modelId={modelId} />}
    {credentialStatus && (
      <span className={`col-span-3 -mt-2 text-[10px] font-medium ${credentialStatus.className}`}>
        {credentialStatus.label}
      </span>
    )}
  </div>
);

const LegacyModelsToggle: React.FC<{
  count: number;
  expanded: boolean;
  onToggle: () => void;
}> = ({ count, expanded, onToggle }) => {
  if (count === 0) return null;

  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={expanded}
      className="flex min-h-8 w-full cursor-pointer items-center justify-center gap-1.5 border-y border-dashed border-slate-200 bg-transparent py-2 text-[11px] font-medium text-slate-500 transition-colors hover:border-slate-300 hover:bg-slate-50 hover:text-slate-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-teal-500"
    >
      {expanded
        ? <ChevronUp className="h-3.5 w-3.5" aria-hidden="true" />
        : <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />}
      {expanded
        ? 'Hide legacy models'
        : `Show ${count} legacy ${count === 1 ? 'model' : 'models'}`}
    </button>
  );
};

interface AgentCardProps {
  agent: AgentConfig;
  executionRuntime?: string;
  onLogin: () => void;
  onEdit: () => void;
  onEditModels?: () => void;
  onDiscoverModels?: () => void;
  onDelete: () => void;
  onToggle: () => void;
  onSelectModel?: (agentId: string, modelId: string) => void;
  readOnly?: boolean;
  health?: AgentHealthState;
  onRecheck?: () => void;
  cliVersionState?: AgentCliVersionState;
  cliVersionBecameReady?: boolean;
}

function getAgentActions({ agent, health, onLogin, onEdit, onEditModels, onDiscoverModels, onDelete }: AgentCardProps) {
  const modelActions = [];
  if (agent.type === 'pi' && onEditModels) modelActions.push({ label: 'Edit models', run: onEditModels, icon: Pencil });
  if (agent.type === 'pi' && onDiscoverModels) modelActions.push({ label: 'Discover models', run: onDiscoverModels, icon: Pencil });

  const login = { label: 'Log in', run: onLogin, icon: LogIn };
  const showLogin = isAgentLoginSupported(agent.type) && !(health?.status === 'error' && health.errorCode === 'rate_limit');
  const menuActions = [
    ...(showLogin ? [login] : []),
    ...modelActions,
    { label: 'Edit agent', run: onEdit, icon: Pencil },
    { label: 'Delete provider', run: onDelete, icon: Trash2, destructive: true },
  ];
  const quickActions = modelActions.length && !agent.supportedModels.length ? [login, ...modelActions] : modelActions;
  return { menuActions, quickActions };
}

function showHealthFeedback(agent: AgentConfig, health?: AgentHealthState): health is AgentHealthState {
  return agent.enabled && (health?.status === 'error' || health?.status === 'preparing');
}

function getPiHealthCredentials(agent: AgentConfig, health?: AgentHealthState) {
  if (!agent.enabled || agent.type !== 'pi' || health?.status === 'checking') return undefined;
  return health?.credentials;
}

function readyAgentStatus(health: Exclude<AgentHealthState, { status: 'checking' }>, type: AgentConfig['type']) {
  if (type === 'dot') return {
    label: 'Configured',
    title: health.detail || 'Dot worker configured. ProPR checks the connection when a task is claimed.',
  };
  return { label: 'Ready', title: health.detail ? `Ready on ${health.detail}` : `Checked with ${formatModelName(health.model || '')}` };
}

const AgentHeaderStatus: React.FC<{ enabled: boolean; type: AgentConfig['type']; health?: AgentHealthState }> = ({ enabled, type, health }) => {
  if (!enabled || health?.status === 'disabled') return (
    <span role="status" className="inline-flex items-center gap-1 text-[11px] text-slate-400">
      <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full border border-slate-400" />
      Inactive
    </span>
  );
  if (health?.status !== 'ready' && health?.status !== 'checking') return null;
  const ready = health.status === 'ready' ? readyAgentStatus(health, type) : undefined;
  return (
    <span role="status" title={ready?.title ?? 'Checking agent…'} className="inline-flex shrink-0 items-center gap-1 text-[11px] text-slate-500">
      <span aria-hidden="true" className={`h-1.5 w-1.5 rounded-full ${ready ? 'bg-emerald-500' : 'animate-pulse bg-slate-400'}`} />
      {ready ? ready.label : <><span aria-hidden="true">Checking…</span><span className="sr-only">Checking agent…</span></>}
    </span>
  );
};

function AgentRuntimeLabel({ runtime }: { runtime?: string }) {
  if (!runtime || !isBetaAgentRuntime(runtime)) return null;
  return <p className="mt-1 text-xs text-slate-500">
    {runtimeLabel(runtime)} <RuntimeBetaBadge runtime={runtime} />
  </p>;
}

const AgentCard: React.FC<AgentCardProps> = (props) => {
  const {
    agent, executionRuntime, onLogin, onToggle, onSelectModel, readOnly = false,
    health, onRecheck, cliVersionState, cliVersionBecameReady = false,
  } = props;
  const { menuActions, quickActions } = getAgentActions(props);
  const [expanded, setExpanded] = useState(agent.type === 'claude' || agent.type === 'codex');
  const [showLegacyModels, setShowLegacyModels] = useState(false);
  const { open: menuOpen, position, toggle, close, containerRef, popoverRef } = useAnchoredPopover({ outsideEvent: 'pointerdown' });
  const modelsId = useId();
  const menuId = useId();
  const menuButtonRef = useRef<HTMLButtonElement>(null);

  // The top layer escapes the scrolling pane while preserving the trigger's
  // DOM tab order and blur boundary. Reveal before the hook measures the menu.
  const attachMenu = React.useCallback((menu: HTMLDivElement | null) => {
    popoverRef.current = menu;
    if (menu && typeof menu.showPopover === 'function') {
      menu.popover = 'manual';
      menu.showPopover();
    }
  }, [popoverRef]);

  useEffect(() => {
    if (menuOpen) popoverRef.current?.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true });
  }, [menuOpen, popoverRef]);

  const runAction = (action: () => void) => {
    close();
    menuButtonRef.current?.focus();
    action();
  };

  const handleMenuKeyDown = (event: React.KeyboardEvent) => {
    const items = Array.from(popoverRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);
    if (!items.length) return;
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    let nextIndex: number;
    switch (event.key) {
      case 'ArrowDown': nextIndex = (index + 1) % items.length; break;
      case 'ArrowUp': nextIndex = (index - 1 + items.length) % items.length; break;
      case 'Home': nextIndex = 0; break;
      case 'End': nextIndex = items.length - 1; break;
      default: return;
    }
    event.preventDefault();
    items[nextIndex].focus();
  };
  const currentModels = agent.supportedModels.filter(modelId => !isLegacyModel(agent.type, modelId));
  const legacyModels = agent.supportedModels.filter(modelId => isLegacyModel(agent.type, modelId));

  const credentials = getPiHealthCredentials(agent, health);
  const modelCredentialStatus = (modelId: string) => {
    const provider = credentials && getPiLoginProviders([modelId])[0];
    if (!provider) return;
    if (provider === credentials?.checkedProvider) return credentials.status;
    if (credentials?.providerStatuses?.[provider] === 'ready') return 'ready';
  };
  const unavailableModels = currentModels.filter(modelId => {
    const status = modelCredentialStatus(modelId);
    return status === 'not_ready' || status === 'invalid';
  });
  const renderModelRow = (modelId: string) => {
    const status = modelCredentialStatus(modelId);
    return (
      <ModelRow
        key={modelId}
        modelId={modelId}
        modelInfo={MODEL_INFO_MAP[modelId]}
        isDefault={agent.defaultModel === modelId}
        customLabel={agent.modelCustomLabels?.[modelId]}
        agentAlias={agent.alias}
        onSelect={() => onSelectModel?.(agent.id, modelId)}
        selectionDisabled={!agent.enabled || !onSelectModel || status === 'not_ready' || status === 'invalid'}
        credentialStatus={status ? MODEL_CREDENTIAL_STATUS[status] : undefined}
      />
    );
  };

  return (
    <div className="coding-agent-card relative border-b border-slate-100 py-4 first:pt-0">
      <div className="coding-agent-header grid items-center gap-x-2 gap-y-1">
        <button
          type="button"
          onClick={() => setExpanded(current => !current)}
          aria-expanded={expanded}
          aria-controls={modelsId}
          aria-label={`${expanded ? 'Collapse' : 'Expand'} ${agent.alias} models`}
          className="coding-agent-name flex min-h-8 min-w-0 items-center gap-2 rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
        >
          {expanded
            ? <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />
            : <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-500" aria-hidden="true" />}
          <ProviderLogo provider={agent.type} className="h-5 w-5 shrink-0 text-slate-700" />
          <span className="flex min-w-0 flex-wrap items-center gap-x-2">
            <span className="truncate font-semibold text-slate-900" title={agent.alias}>{agent.alias}</span>
            <span className="whitespace-nowrap text-[11px] text-slate-500">
              ({currentModels.length} {currentModels.length === 1 ? 'model' : 'models'})
            </span>
          </span>
        </button>

        <div className="coding-agent-actions flex items-center justify-end gap-2">
          <label className={`relative inline-flex items-center ${readOnly ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'}`}>
            <input
              type="checkbox"
              aria-label={`Enable ${agent.alias}`}
              checked={agent.enabled}
              onChange={onToggle}
              disabled={readOnly}
              className="sr-only peer"
            />
            <div className="w-8 h-4 bg-gray-200 peer-focus:outline-none peer-focus:ring-2 peer-focus:ring-primary-500 rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-3 after:w-3 after:transition-all peer-checked:bg-primary-600"></div>
          </label>

          <div
            ref={containerRef}
            className="relative"
            onBlur={event => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) close();
            }}
          >
            <button
              ref={menuButtonRef}
              type="button"
              onClick={toggle}
              aria-label={`More actions for ${agent.alias}`}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-controls={menuOpen ? menuId : undefined}
              className="flex h-8 w-8 items-center justify-center rounded text-slate-500 hover:bg-slate-100 hover:text-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
            >
              <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
            </button>
            {position && (
              <div
                ref={attachMenu}
                style={position}
                id={menuId}
                role="menu"
                aria-label={`Actions for ${agent.alias}`}
                onKeyDown={handleMenuKeyDown}
                className="fixed inset-auto z-50 m-0 w-44 overflow-y-auto rounded-md border border-slate-200 bg-white p-1 shadow-lg"
              >
                {menuActions.map(({ label, run, icon: Icon, destructive }) => (
                  <button key={label} type="button" role="menuitem" disabled={readOnly} onClick={() => runAction(run)} className={`flex min-h-9 w-full items-center gap-2 rounded px-2 text-left text-xs focus:bg-slate-50 focus:outline-none disabled:cursor-not-allowed disabled:text-slate-300 ${destructive ? 'text-red-600 hover:bg-red-50' : 'text-slate-700 hover:bg-slate-50'}`}>
                    <Icon className="h-3.5 w-3.5" aria-hidden="true" />{label}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        {agent.type === 'dot' ? <span className="coding-agent-path text-[11px] text-slate-500">External worker</span> : <code className="coding-agent-path min-w-0 truncate font-mono text-[11px] text-slate-500" title={agent.configPath}>
          {agent.configPath}
        </code>}
        <div className="coding-agent-status min-w-0">
          <AgentHeaderStatus enabled={agent.enabled} type={agent.type} health={health} />
        </div>
      </div>

      {showHealthFeedback(agent, health) && (
        <AgentHealthFeedback agent={agent} health={health} onLogin={onLogin} onRecheck={onRecheck} readOnly={readOnly} />
      )}

      {agent.type !== 'dot' && <AgentRuntimeLabel runtime={executionRuntime} />}
      {agent.type !== 'dot' && agent.enabled && <AgentCliVersionStatus state={cliVersionState} becameReady={cliVersionBecameReady} />}

      {quickActions.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-2">
          {quickActions.map(action => (
            <button key={action.label} type="button" onClick={action.run} disabled={readOnly} className="rounded border border-slate-300 px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50">{action.label}</button>
          ))}
        </div>
      )}

      <div id={modelsId} hidden={!expanded} className="mt-2">
        {currentModels.filter(id => !unavailableModels.includes(id)).map(renderModelRow)}
        {unavailableModels.length > 0 && (
          <details className="mt-2">
            <summary className="cursor-pointer rounded bg-slate-50 px-2 py-1 text-xs font-medium text-slate-700">
              Available after login ({unavailableModels.length})
            </summary>
            {unavailableModels.map(renderModelRow)}
          </details>
        )}
        <LegacyModelsToggle
          count={legacyModels.length}
          expanded={showLegacyModels}
          onToggle={() => setShowLegacyModels(current => !current)}
        />
        {showLegacyModels && legacyModels.map(renderModelRow)}
      </div>
    </div>
  );
};

export default AgentCard;
