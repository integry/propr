import { type AgentType } from '@propr/shared';
import { useState } from 'react';
import { useCurrentUser, userHasPermission } from '../../contexts/AuthContext';
import { useDemoMode } from '../../contexts/DemoModeContext';
import { useDirectAgentConfiguration } from '../../pages/SettingsPage/useDirectAgentConfiguration';
import { useAgentListEditor } from '../../pages/SettingsPage/useAgentListEditor';
import { CatalogInventoryContext } from '../../pages/SettingsPage/CatalogInventoryContext';
import { useModelCatalog } from '../../pages/SettingsPage/useModelCatalog';
import { secondary } from './firstRunModel';

/** Only mounted after the administrator chooses to edit. No fleet-wide health probes. */
export default function FirstRunAgentEditor({ onDone, initialType }: { onDone: () => void; initialType?: AgentType }) {
  const user = useCurrentUser();
  const { isDemoMode } = useDemoMode();
  const readOnly = isDemoMode || !userHasPermission(user, 'instance.manage_agents');
  const config = useDirectAgentConfiguration(readOnly);
  const catalog = useModelCatalog(readOnly ? null : user?.id ?? null);
  const [adding, setAdding] = useState(!!initialType);
  const editor = useAgentListEditor({
    agents: config.agents, saving: config.agentsSaving, onSaveAgents: config.handleSaveAgents,
    showAddModal: adding && !config.agentsLoading && !config.agentsError, initialAddType: initialType, onboarding: true, onCloseAddModal: () => setAdding(false), readOnly,
    recheck: () => {}, // The user explicitly runs the single-agent check in setup.
  });
  return <CatalogInventoryContext.Provider value={{ agents: catalog.status?.installed.agents, stateFor: config.cliVersions.stateFor }}>
    <div className="space-y-3">
      <p>Choose an account to edit, or add Claude Code, Codex or another provider.</p>
      {config.agentsLoading ? <p role="status">Loading agent settings…</p> : <div className="flex flex-wrap gap-2">
        {config.agents.map(agent => <button key={agent.id} type="button" className={secondary} disabled={readOnly || config.agentsSaving}
          onClick={() => editor.handleEditAgent(agent)}>Edit {agent.alias}</button>)}
        <button type="button" disabled={readOnly || !!config.agentsError || config.agentsSaving} className={secondary} onClick={() => setAdding(true)}>Add coding agent</button>
      </div>}
      {config.agentsError && <p role="alert">{config.agentsError}</p>}
      {config.agentsWarning && <p role="status">{config.agentsWarning}</p>}
      {config.agentsSuccess && <p role="status">Agent settings saved.</p>}
      {editor.credentialMessage && <p role="status">{editor.credentialMessage.text}</p>}
      <button type="button" className={secondary} disabled={config.agentsSaving || editor.savingCredential} onClick={onDone}>Return to setup</button>
      {editor.dialogs}
    </div>
  </CatalogInventoryContext.Provider>;
}
