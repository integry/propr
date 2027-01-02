import { useEffect, useState } from 'react';
import type { AgentType } from '@propr/shared';
import type { AgentConfig } from '../../api/proprApi';
import { getAuthenticatedApiReadScopeGeneration } from '../../api/apiClient';
import { setAgentCredential } from '../../api/agentCredentialApi';
import AgentConfigModal from './AgentConfigModal';
import AgentLoginModal from './AgentLoginModal';
import type { PendingAgentCredential } from './AgentPastedCredentials';
import type { useAgentHealth } from './useAgentHealth';

export type CredentialMessage = { type: 'success' | 'error'; text: string };

interface AgentListEditorOptions {
  agents: AgentConfig[];
  saving: boolean;
  onSaveAgents: (agents: AgentConfig[]) => Promise<AgentConfig[] | undefined>;
  showAddModal?: boolean;
  initialAddType?: AgentType;
  onboarding?: boolean;
  onCloseAddModal?: () => void;
  readOnly?: boolean;
  recheck: ReturnType<typeof useAgentHealth>['recheck'];
  health?: ReturnType<typeof useAgentHealth>['health'];
  getReturnFocusFallback?: () => HTMLElement | null;
}

/** One owner for direct-agent dialogs, independent of the visible list layout. */
export function useAgentListEditor({
  agents, saving, onSaveAgents, showAddModal = false, initialAddType, onboarding, onCloseAddModal, readOnly = false, recheck, health, getReturnFocusFallback,
}: AgentListEditorOptions) {
  const [showModal, setShowModal] = useState(false);
  const [addDismissed, setAddDismissed] = useState(false);
  const [editingAgent, setEditingAgent] = useState<AgentConfig | null>(null);
  const [editMode, setEditMode] = useState<'agent' | 'models' | 'discover'>('agent');
  const [loginAgent, setLoginAgent] = useState<AgentConfig | null>(null);
  const [savingCredential, setSavingCredential] = useState(false);
  const [credentialMessage, setCredentialMessage] = useState<CredentialMessage | null>(null);

  const adding = showAddModal && !readOnly && !addDismissed;

  useEffect(() => {
    if (!showAddModal) setAddDismissed(false);
    if (adding) {
      setEditingAgent(null);
      setEditMode('agent');
    }
  }, [adding, showAddModal]);

  const closeEditor = () => {
    if (showAddModal) setAddDismissed(true);
    setShowModal(false);
    setEditingAgent(null);
    onCloseAddModal?.();
  };

  const handleEditAgent = (agent: AgentConfig, mode: typeof editMode = 'agent') => {
    setEditingAgent(agent);
    setEditMode(mode);
    setShowModal(true);
  };

  const handleSaveAgent = async (
    agent: AgentConfig,
    options?: { loginAfterSave: boolean; credential?: PendingAgentCredential },
  ) => {
    let updatedAgents: AgentConfig[];
    const existingIndex = agents.findIndex(a => a.id === agent.id);

    if (existingIndex >= 0) {
      // Update existing agent
      updatedAgents = [...agents];
      updatedAgents[existingIndex] = agent;
    } else {
      // Add new agent
      updatedAgents = [...agents, agent];
    }

    const scope = getAuthenticatedApiReadScopeGeneration();
    const savedAgents = await onSaveAgents(updatedAgents);
    if (!savedAgents || scope !== getAuthenticatedApiReadScopeGeneration()) return;
    closeEditor();
    setCredentialMessage(null);
    if (options?.credential) {
      setSavingCredential(true);
      try {
        await setAgentCredential(agent.id, options.credential.kind, options.credential.value);
        setCredentialMessage({ type: 'success', text: `Credential saved for ${agent.alias}.` });
      } catch (credentialError) {
        setCredentialMessage({ type: 'error', text: `The agent was saved, but its credential was not: ${(credentialError as Error).message}` });
      }
      setSavingCredential(false);
      if (scope !== getAuthenticatedApiReadScopeGeneration()) return;
      recheck(agent.id);
    }
    if (options?.loginAfterSave) {
      setLoginAgent(savedAgents.find(saved => saved.id === agent.id) ?? agent);
    } else if (agent.type === 'pi' && existingIndex < 0) {
      handleEditAgent(savedAgents.find(saved => saved.id === agent.id) ?? agent, 'discover');
    }
  };

  const existingAliases = agents
    .filter(a => !editingAgent || a.id !== editingAgent.id)
    .map(a => a.alias);

  const savedDot = editingAgent?.type === 'dot' ? editingAgent : undefined;
  const dialogs = (
    <>
      {(showModal || adding) && (
        <AgentConfigModal
          agent={editingAgent}
          initialType={adding ? initialAddType : undefined}
          onboarding={adding && onboarding}
          modelsOnly={editMode !== 'agent'}
          refreshPiModels={editMode === 'discover'}
          existingAliases={existingAliases}
          onClose={closeEditor}
          getReturnFocusFallback={getReturnFocusFallback}
          onSave={handleSaveAgent}
          onStoredCredentialRemoved={recheck}
          saving={saving}
          dotHealth={savedDot && health?.(savedDot)}
          onDotRecheck={savedDot && !readOnly ? () => recheck(savedDot.id, true, true) : undefined}
        />
      )}

      {loginAgent && (
        <AgentLoginModal
          key={loginAgent.id}
          agent={loginAgent}
          onPiLoginSucceeded={() => {
            setLoginAgent(null);
            recheck(loginAgent.id, false);
            handleEditAgent(agents.find(agent => agent.id === loginAgent.id) ?? loginAgent, 'discover');
          }}
          onClose={() => {
            recheck(loginAgent.id, loginAgent.type !== 'pi');
            setLoginAgent(null);
          }}
        />
      )}
    </>
  );
  return { dialogs, savingCredential, credentialMessage, handleEditAgent, setLoginAgent };
}
