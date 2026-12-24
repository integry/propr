import { ActiveRuntimeNotes, FlyBetaNotice } from '../components/AgentExecutionRuntime';
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { MessageSquare, Settings } from 'lucide-react';
import type { SyntheticAgentConfig } from '@propr/shared';
import { useDocumentTitle } from '../hooks/useDocumentTitle';
import { getAgents, saveAgents, getSyntheticAgents, saveSyntheticAgents, type AgentConfig } from '../api/proprApi';
import { AgentsList } from './SettingsPage/AgentsListSection';
import { useAgentListEditor } from './SettingsPage/useAgentListEditor';
import { useAgentHealth } from './SettingsPage/useAgentHealth';
import { useCliVersionStates } from './SettingsPage/useCliVersionStates';
import ChatPanel, { type AgentModelSelection } from '../components/AgentChat/ChatPanel';
import { usePlaygroundSession } from '../components/AgentChat/usePlaygroundSession';
import { useDemoMode } from '../contexts/DemoModeContext';
import { isCommittedConfigWriteError } from '../api/apiClient';
import { getAgentTankStatus } from '../api/revertApi';
import { useDesktopLayout } from '../hooks/useDesktopLayout';
import SyntheticPoolsSection from './SyntheticPoolsSection';
import AiAgentsDesktopWorkspace from './AiAgentsDesktopWorkspace';
import { PageHeading } from '../components/ui/PageHeading';

import { useCurrentUser, userHasPermission } from '../contexts/AuthContext';
import { useProviderAccountGroups } from './SettingsPage/useProviderAccountGroups';
import { useModelCatalog } from './SettingsPage/useModelCatalog';
import { ModelCatalogPanel } from './SettingsPage/ModelCatalogPanel';
import { CatalogInventoryContext } from './SettingsPage/CatalogInventoryContext';

type ConfigurationLayout = 'mobile' | 'desktop';

interface AddPoolRequest {
  id: number;
  owner: ConfigurationLayout;
}

const AiAgentsPage: React.FC = () => {
  useDocumentTitle('Coding agents');
  const { isDemoMode } = useDemoMode();
  const [agents, setAgents] = useState<AgentConfig[]>([]);
  const [agentsLoading, setAgentsLoading] = useState<boolean>(true);
  const [agentsSaving, setAgentsSaving] = useState<boolean>(false);
  const [agentsError, setAgentsError] = useState<string | null>(null);
  const [agentsSuccess, setAgentsSuccess] = useState<string | null>(null);
  const [agentsWarning, setAgentsWarning] = useState<string | null>(null);
  const user = useCurrentUser();
  const catalogOwner = !isDemoMode && userHasPermission(user, 'instance.manage_agents') ? user?.id ?? null : null;
  const catalog = useModelCatalog(catalogOwner);
  const accountGroups = useProviderAccountGroups(catalogOwner, JSON.stringify([agents, catalog.status?.installed.revision]));
  const cliVersions = useCliVersionStates();
  const { update: updateCliVersions } = cliVersions;
  const agentsReloadRequiredRef = useRef(false);
  const agentHealth = useAgentHealth(agents, agentsLoading || isDemoMode);
  const [syntheticAgents, setSyntheticAgents] = useState<SyntheticAgentConfig[]>([]);
  const [syntheticLoading, setSyntheticLoading] = useState(true);
  const [syntheticSaving, setSyntheticSaving] = useState(false);
  const [syntheticError, setSyntheticError] = useState<string | null>(null);
  const [syntheticWarning, setSyntheticWarning] = useState<string | null>(null);
  const [syntheticSuccess, setSyntheticSuccess] = useState<string | null>(null);
  const [syntheticReloadRequired, setSyntheticReloadRequired] = useState(true);
  const [agentTankAvailable, setAgentTankAvailable] = useState<boolean | null>(null);
  const [configView, setConfigView] = useState<'direct' | 'synthetic'>('direct');
  const [addPoolRequest, setAddPoolRequest] = useState<AddPoolRequest | null>(null);
  const addPoolRequestId = useRef(0);
  const isDesktopLayout = useDesktopLayout();

  // Mobile tab state: 'config' or 'playground'
  const [mobileTab, setMobileTab] = useState<'config' | 'playground'>('playground');
  const [selectedModels, setSelectedModels] = useState<AgentModelSelection[]>([]);
  // The page owns the Playground conversation: the mobile and desktop panels
  // and the mobile tabs are views of it, so layout changes keep the draft,
  // transcript and any pending response.
  const playgroundSession = usePlaygroundSession();

  useEffect(() => {
    const loadAgents = async () => {
      try {
        setAgentsLoading(true);
        setAgentsError(null);
        const data = await getAgents();
        setAgents(data.agents || []);
        updateCliVersions(data.cliVersionStates);
        agentsReloadRequiredRef.current = false;
      } catch (err) {
        setAgentsError((err as Error).message || 'Failed to load agents');
      } finally {
        setAgentsLoading(false);
      }
    };
    loadAgents();
  }, [updateCliVersions]);

  useEffect(() => {
    const loadPools = async () => {
      try {
        setSyntheticLoading(true);
        setSyntheticError(null);
        // Keeps the page compatible with older servers and isolated UI mocks.
        if (typeof getSyntheticAgents !== 'function') return;
        const data = await getSyntheticAgents();
        setSyntheticAgents(data.synthetic_agents ?? []);
        setSyntheticReloadRequired(false);
      } catch (err) {
        setSyntheticReloadRequired(true);
        setSyntheticError((err as Error).message || 'Failed to load synthetic pools');
      } finally {
        setSyntheticLoading(false);
      }
    };
    void loadPools();
  }, []);

  useEffect(() => {
    getAgentTankStatus()
      .then(status => setAgentTankAvailable(status.available))
      .catch(() => setAgentTankAvailable(false));
  }, []);

  const handleSaveSyntheticAgents = async (updated: SyntheticAgentConfig[]): Promise<SyntheticAgentConfig[] | undefined> => {
    if (isDemoMode) {
      setSyntheticError('Demo mode is read-only. Synthetic pools cannot be saved.');
      return undefined;
    }
    if (syntheticReloadRequired) {
      setSyntheticError('Reload the current synthetic pool configuration before saving again.');
      return undefined;
    }
    try {
      setSyntheticSaving(true);
      setSyntheticError(null);
      setSyntheticWarning(null);
      setSyntheticSuccess(null);
      const result = await saveSyntheticAgents(updated);
      const saved = result.synthetic_agents ?? updated;
      setSyntheticAgents(saved);
      setSyntheticReloadRequired(false);
      setSyntheticWarning(result.warnings?.join(' ') || null);
      setSyntheticSuccess('Synthetic pools updated successfully.');
      return saved;
    } catch (err) {
      if (isCommittedConfigWriteError(err)) {
        try {
          const current = await getSyntheticAgents();
          const saved = current.synthetic_agents ?? [];
          setSyntheticAgents(saved);
          setSyntheticReloadRequired(false);
          setSyntheticError(null);
          setSyntheticWarning(`${err.message} The saved synthetic pool configuration has been reloaded.`);
          return saved;
        } catch (refreshError) {
          setSyntheticReloadRequired(true);
          const refreshMessage = refreshError instanceof Error ? refreshError.message : String(refreshError);
          setSyntheticError(`${err.message} Automatic refresh failed (${refreshMessage}). Reload this page before editing synthetic pools again.`);
          return undefined;
        }
      }
      // Do not replace local configuration here: the editor intentionally stays
      // open with its unsaved draft when backend validation fails.
      setSyntheticError((err as Error).message || 'Failed to update synthetic pools');
      return undefined;
    } finally {
      setSyntheticSaving(false);
    }
  };

  const handleSaveAgents = async (updatedAgents: AgentConfig[]): Promise<AgentConfig[] | undefined> => {
    if (isDemoMode) {
      setAgentsError('Demo mode is read-only. Agent settings cannot be saved.');
      return undefined;
    }
    if (agentsReloadRequiredRef.current) {
      setAgentsError('Reload the current agent configuration before saving again.');
      return undefined;
    }
    try {
      setAgentsSaving(true);
      setAgentsError(null);
      setAgentsSuccess(null);
      setAgentsWarning(null);
      const result = await saveAgents(updatedAgents);
      setAgents(result.agents || updatedAgents);
      setAgentsWarning(result.warnings?.join(' ') || null);
      cliVersions.update(result.cliVersionStates);
      const preparing = result.cliVersionStates?.some(state => state.status !== 'ready');
      setAgentsSuccess(preparing
        ? 'Agents saved. A changed CLI version takes effect once the worker has prepared its agent image.'
        : 'Agents updated successfully! Changes are applied immediately.');
      return result.agents || updatedAgents;
    } catch (err) {
      if (isCommittedConfigWriteError(err)) {
        try {
          const current = await getAgents();
          setAgents(current.agents || []);
          cliVersions.update(current.cliVersionStates);
          agentsReloadRequiredRef.current = false;
        } catch (refreshError) {
          agentsReloadRequiredRef.current = true;
          const refreshMessage = refreshError instanceof Error ? refreshError.message : String(refreshError);
          setAgentsError(`${err.message} Automatic refresh failed (${refreshMessage}). Reload this page before editing agents again.`);
          return undefined;
        }
      }
      setAgentsError((err as Error).message || 'Failed to update agents');
      return undefined;
    } finally {
      setAgentsSaving(false);
    }
  };

  // Callback for Add Agent button in the header
  const [showAddModal, setShowAddModal] = useState(false);
  const handleAddAgentClick = useCallback(() => {
    if (isDemoMode) {
      setAgentsError('Demo mode is read-only. Agent configuration cannot be changed.');
      return;
    }
    setShowAddModal(true);
  }, [isDemoMode]);

  const handleAddClick = useCallback(() => {
    if (configView === 'synthetic') {
      if (isDemoMode) {
        setSyntheticError('Demo mode is read-only. Synthetic pool configuration cannot be changed.');
        return;
      }
      if (syntheticReloadRequired) {
        setSyntheticError('Reload the current synthetic pool configuration before editing again.');
        return;
      }
      addPoolRequestId.current += 1;
      setAddPoolRequest({
        id: addPoolRequestId.current,
        owner: isDesktopLayout ? 'desktop' : 'mobile',
      });
      return;
    }
    handleAddAgentClick();
  }, [configView, handleAddAgentClick, isDemoMode, isDesktopLayout, syntheticReloadRequired]);

  const handleAddPoolRequestConsumed = useCallback((requestId: number) => {
    setAddPoolRequest(current => current?.id === requestId ? null : current);
  }, []);

  const addDisabled = agentsLoading || agentsSaving || syntheticLoading || syntheticSaving || isDemoMode
    || (configView === 'synthetic' && syntheticReloadRequired);

  const handleCloseModal = useCallback(() => {
    setShowAddModal(false);
  }, []);

  const desktopFocusRef = useRef<HTMLDivElement>(null);
  const mobileFocusRef = useRef<HTMLButtonElement>(null);
  const getEditorReturnFocus = useCallback(() => {
    const mobileTarget = mobileFocusRef.current;
    return mobileTarget?.getClientRects().length ? mobileTarget : desktopFocusRef.current;
  }, []);
  const directAgentEditor = useAgentListEditor({
    agents,
    saving: agentsSaving,
    onSaveAgents: handleSaveAgents,
    showAddModal,
    onCloseAddModal: handleCloseModal,
    readOnly: isDemoMode,
    recheck: agentHealth.recheck,
    health: agentHealth.health,
    getReturnFocusFallback: getEditorReturnFocus,
  });

  const handleSelectModel = useCallback((agentId: string, modelId: string) => {
    const agent = agents.find(candidate => candidate.id === agentId);
    if (!agent?.enabled || !agent.supportedModels.includes(modelId)) return;

    setSelectedModels([{ agentId, modelId }]);
    setMobileTab('playground');
  }, [agents]);

  const renderConfiguration = (layout: ConfigurationLayout) => (
    <>
      <FlyBetaNotice />
      <ActiveRuntimeNotes feature="mcp" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2" />
      <div className="mb-4 flex rounded-md bg-slate-100 p-1 text-xs font-medium">
        <button type="button" aria-pressed={configView === 'direct'} onClick={() => setConfigView('direct')} className={`touch-hit flex-1 rounded border border-transparent px-2 py-1.5 focus-visible:outline focus-visible:outline-teal-700 ${configView === 'direct' ? 'bg-teal-50 text-teal-800' : 'text-slate-600 hover:bg-white'}`}>Direct agents</button>
        <button type="button" aria-pressed={configView === 'synthetic'} onClick={() => setConfigView('synthetic')} className={`touch-hit flex-1 rounded border border-transparent px-2 py-1.5 focus-visible:outline focus-visible:outline-teal-700 ${configView === 'synthetic' ? 'bg-teal-50 text-teal-800' : 'text-slate-600 hover:bg-white'}`}>Synthetic Pools</button>
      </div>
      {configView === 'direct' && catalogOwner && <ModelCatalogPanel catalog={catalog} />}
      {configView === 'direct' ? <AgentsList
        agents={agents}
        agentHealth={agentHealth}
        accountGroups={accountGroups}
        loading={agentsLoading}
        saving={agentsSaving}
        error={agentsError}
        success={agentsSuccess}
        warning={agentsWarning}
        onSaveAgents={handleSaveAgents}
        editor={directAgentEditor}
        onAddClick={handleAddAgentClick}
        onSelectModel={handleSelectModel}
        readOnly={isDemoMode}
        cliVersionStateFor={cliVersions.stateFor}
        cliVersionBecameReady={cliVersions.becameReady}
      /> : <SyntheticPoolsSection
        agents={agents}
        pools={syntheticAgents}
        loading={syntheticLoading}
        saving={syntheticSaving}
        error={syntheticError}
        success={syntheticSuccess}
        warning={syntheticWarning}
        agentTankAvailable={agentTankAvailable}
        readOnly={isDemoMode || syntheticReloadRequired}
        readOnlyMessage={syntheticReloadRequired ? 'Synthetic pool changes are blocked because the saved configuration could not be reloaded. Reload this page to continue.' : undefined}
        editorActive={layout === (isDesktopLayout ? 'desktop' : 'mobile')}
        addRequested={addPoolRequest?.owner === layout ? addPoolRequest.id : 0}
        onAddRequestConsumed={handleAddPoolRequestConsumed}
        onSave={handleSaveSyntheticAgents}
      />}
    </>
  );

  // Mobile layout
  const renderMobileLayout = () => (
    <div className="flex h-full min-w-0 flex-col overflow-hidden md:hidden">
      {/* Mobile Header with Tabs */}
      <div className="flex-shrink-0 border-b border-slate-200 bg-white">
        <div className="flex items-center justify-between px-4 py-2">
          <PageHeading>Coding agents</PageHeading>
          {mobileTab === 'config' && (
            <button
              onClick={handleAddClick}
              disabled={addDisabled}
              className={`px-2 py-1 text-xs font-medium rounded-md border transition-colors ${
                addDisabled
                  ? 'border-gray-200 text-gray-400 cursor-not-allowed'
                  : 'border-gray-300 text-gray-700 hover:bg-gray-50'
              }`}
            >
              {configView === 'synthetic' ? '+ Pool' : '+ Add'}
            </button>
          )}
        </div>
        {/* Tab Bar */}
        <div className="flex border-t border-slate-100">
          <button
            onClick={() => setMobileTab('playground')}
            className={`flex-1 flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium transition-colors ${
              mobileTab === 'playground'
                ? 'text-teal-600 border-b-2 border-teal-600 bg-teal-50'
                : 'text-gray-600 hover:text-gray-800 hover:bg-gray-50'
            }`}
          >
            <MessageSquare size={16} />
            Playground
          </button>
          <button
            ref={mobileFocusRef}
            onClick={() => setMobileTab('config')}
            className={`flex-1 flex items-center justify-center gap-2 px-4 py-2 text-sm font-medium transition-colors ${
              mobileTab === 'config'
                ? 'text-teal-600 border-b-2 border-teal-600 bg-teal-50'
                : 'text-gray-600 hover:text-gray-800 hover:bg-gray-50'
            }`}
          >
            <Settings size={16} />
            Configuration
          </button>
        </div>
      </div>

      {/* Mobile Content */}
      <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
        {mobileTab === 'playground' ? (
          <div className="flex h-full min-w-0 flex-col bg-[#F8FAFC]">
            <div className="min-h-0 min-w-0 flex-1">
              {!agentsLoading && (
                <ChatPanel
                  agents={agents}
                  syntheticAgents={syntheticAgents}
                  selectedModels={selectedModels}
                  onSelectedModelsChange={setSelectedModels}
                  session={playgroundSession}
                  disabled={isDemoMode}
                />
              )}
            </div>
          </div>
        ) : (
          <div
            className="h-full overflow-y-auto bg-white overscroll-contain"
            data-testid="ai-agents-mobile-configuration-scroll"
          >
            <div className="px-4 py-4">
              {renderConfiguration('mobile')}
            </div>
          </div>
        )}
      </div>
    </div>
  );

  // Desktop layout
  const renderDesktopLayout = () => (
    <div ref={desktopFocusRef} tabIndex={-1} role="region" aria-label="Coding agents workspace" className="hidden h-full md:block">
      <AiAgentsDesktopWorkspace
        addKind={configView === 'synthetic' ? 'pool' : 'agent'}
        addDisabled={addDisabled}
        onAdd={handleAddClick}
        configuration={renderConfiguration('desktop')}
        playground={!agentsLoading && (
          <ChatPanel
            agents={agents}
            syntheticAgents={syntheticAgents}
            selectedModels={selectedModels}
            onSelectedModelsChange={setSelectedModels}
            session={playgroundSession}
            disabled={isDemoMode}
          />
        )}
      />
    </div>
  );

  return (
    <CatalogInventoryContext.Provider value={{ agents: catalog.status?.installed.agents, stateFor: cliVersions.stateFor }}>
      {renderMobileLayout()}
      {renderDesktopLayout()}
      {directAgentEditor.dialogs}
    </CatalogInventoryContext.Provider>
  );
};

export default AiAgentsPage;
