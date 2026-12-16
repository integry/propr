import { useAgentExecutionCapabilities } from '../../hooks/useAgentExecutionCapabilities';
import React, { useState } from 'react';
import type { AgentCliVersionState, AgentConfig } from '../../api/proprApi';
import Alert from './Alert';
import AgentConfigModal from './AgentConfigModal';
import AgentCard from './AgentCard';
import AgentLoginModal from './AgentLoginModal';
import type { PendingAgentCredential } from './AgentPastedCredentials';
import { setAgentCredential } from '../../api/agentCredentialApi';
import { useAgentHealth } from './useAgentHealth';

// --- Icons ---

const RobotIcon: React.FC<{ className?: string }> = ({ className = "w-12 h-12" }) => (
  <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9.75 17L9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
  </svg>
);

const PlusIcon: React.FC<{ className?: string }> = ({ className = "w-4 h-4" }) => (
  <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
  </svg>
);

// --- Components ---

interface AgentsListSectionProps {
  agents: AgentConfig[];
  loading: boolean;
  saving: boolean;
  error: string | null;
  success: string | null;
  warning: string | null;
  onSaveAgents: (agents: AgentConfig[]) => Promise<AgentConfig[] | undefined>;
  showAddModal?: boolean;
  editorActive?: boolean;
  onCloseAddModal?: () => void;
  onAddClick?: () => void;
  onSelectModel?: (agentId: string, modelId: string) => void;
  readOnly?: boolean;
  agentHealth?: ReturnType<typeof useAgentHealth>;
  cliVersionStateFor?: (agentId: string) => AgentCliVersionState | undefined;
  cliVersionBecameReady?: ReadonlySet<string>;
}

type CredentialMessage = { type: 'success' | 'error'; text: string };

function AgentListNotices({
  readOnly, error, warning, success, credentialMessage,
}: Pick<AgentsListSectionProps, 'readOnly' | 'error' | 'warning' | 'success'> & {
  credentialMessage: CredentialMessage | null;
}) {
  return (
    <>
      {readOnly && (
        <div className="mb-4 rounded-md border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
          Demo mode is read-only. Agent configuration can be inspected but not changed.
        </div>
      )}
      {error && <Alert message={error} type="error" />}
      {warning && <Alert message={warning} type="warning" />}
      {success && <Alert message={success} type="success" />}
      {credentialMessage && <Alert message={credentialMessage.text} type={credentialMessage.type} />}
    </>
  );
}

const AgentsListSection: React.FC<AgentsListSectionProps> = ({
  agents,
  loading,
  saving,
  error,
  success,
  warning,
  onSaveAgents,
  showAddModal = false,
  editorActive = true,
  onCloseAddModal,
  onAddClick,
  onSelectModel,
  readOnly = false,
  agentHealth,
  cliVersionStateFor,
  cliVersionBecameReady,
}) => {
  const runtimeData = useAgentExecutionCapabilities(!loading);
  const [showModal, setShowModal] = useState(false);
  const [addDismissed, setAddDismissed] = useState(false);
  const [editingAgent, setEditingAgent] = useState<AgentConfig | null>(null);
  const [editMode, setEditMode] = useState<'agent' | 'models' | 'discover'>('agent');
  const [loginAgent, setLoginAgent] = useState<AgentConfig | null>(null);
  const [credentialMessage, setCredentialMessage] = useState<CredentialMessage | null>(null);

  const localHealth = useAgentHealth(agents, loading || readOnly || Boolean(agentHealth));
  const { health, recheck } = agentHealth ?? localHealth;

  const adding = showAddModal && editorActive && !readOnly && !addDismissed;

  // Only the visible layout handles a header request for the portalled editor.
  React.useEffect(() => {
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

  const handleDeleteAgent = (agent: AgentConfig) => {
    if (confirm(`Are you sure you want to delete the agent "${agent.alias}"?`)) {
      const updatedAgents = agents.filter(a => a.id !== agent.id);
      onSaveAgents(updatedAgents);
    }
  };

  const handleToggleAgent = (agent: AgentConfig) => {
    const updatedAgents = agents.map(a =>
      a.id === agent.id ? { ...a, enabled: !a.enabled } : a
    );
    onSaveAgents(updatedAgents);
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

    const savedAgents = await onSaveAgents(updatedAgents);
    if (!savedAgents) return;
    closeEditor();
    setCredentialMessage(null);
    if (options?.credential) {
      try {
        await setAgentCredential(agent.id, options.credential.kind, options.credential.value);
        setCredentialMessage({ type: 'success', text: `Credential saved for ${agent.alias}.` });
      } catch (credentialError) {
        setCredentialMessage({ type: 'error', text: `The agent was saved, but its credential was not: ${(credentialError as Error).message}` });
      }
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

  return (
    <div>
      <AgentListNotices {...{ readOnly, error, warning, success, credentialMessage }} />

      {loading ? (
        <p className="text-gray-600">Loading agents...</p>
      ) : (
        <div>
          {agents.map(agent => (
            <AgentCard
              key={agent.id}
              agent={agent}
              executionRuntime={agent.runtime?.trim().toLowerCase() || runtimeData?.defaultRuntime}
              health={health(agent)}
              onRecheck={() => recheck(agent.id)}
              onLogin={() => setLoginAgent(agent)}
              onEdit={() => handleEditAgent(agent)}
              onEditModels={() => handleEditAgent(agent, 'models')}
              onDiscoverModels={() => handleEditAgent(agent, 'discover')}
              onDelete={() => handleDeleteAgent(agent)}
              onToggle={() => handleToggleAgent(agent)}
              onSelectModel={onSelectModel}
              readOnly={readOnly}
              cliVersionState={cliVersionStateFor?.(agent.id)}
              cliVersionBecameReady={cliVersionBecameReady?.has(agent.id)}
            />
          ))}
          {agents.length === 0 && (
            <div className="text-center py-12 px-4">
              <div className="flex justify-center mb-4">
                <div className="w-16 h-16 rounded-full bg-gray-100 flex items-center justify-center">
                  <RobotIcon className="w-8 h-8 text-gray-400" />
                </div>
              </div>
              <h3 className="text-gray-900 font-medium text-base mb-2">No agents configured</h3>
              <p className="text-gray-500 text-sm mb-6 max-w-sm mx-auto">
                Configure AI agents to connect to providers like OpenAI, Anthropic, or other LLM services.
              </p>
              <button
                onClick={onAddClick}
                disabled={readOnly}
                className={`inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white rounded-md transition-colors focus:outline-none focus:ring-2 focus:ring-primary-500 focus:ring-offset-2 ${readOnly ? 'cursor-not-allowed bg-gray-300' : 'bg-primary-600 hover:bg-primary-700'}`}
              >
                <PlusIcon className="w-4 h-4" />
                Add first agent
              </button>
            </div>
          )}
        </div>
      )}

      {saving && (
        <p className="text-gray-600 mt-4">Saving agents...</p>
      )}

      {editorActive && (showModal || adding) && (
        <AgentConfigModal
          agent={editingAgent}
          modelsOnly={editMode !== 'agent'}
          refreshPiModels={editMode === 'discover'}
          existingAliases={existingAliases}
          onClose={closeEditor}
          onSave={handleSaveAgent}
          onStoredCredentialRemoved={recheck}
          saving={saving}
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
    </div>
  );
};

export default AgentsListSection;
