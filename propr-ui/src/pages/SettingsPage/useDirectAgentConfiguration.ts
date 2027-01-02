import { useEffect, useRef, useState } from 'react';
import { getAgents, saveAgents, type AgentConfig } from '../../api/proprApi';
import { isCommittedConfigWriteError } from '../../api/apiClient';
import { useCliVersionStates } from './useCliVersionStates';

/** Both settings and first-run edit the saved list using the same read/write and recovery path. */
export function useDirectAgentConfiguration(isDemoMode: boolean) {
  const [agents, setAgents] = useState<AgentConfig[]>([]);
  const [agentsLoading, setAgentsLoading] = useState<boolean>(true);
  const [agentsSaving, setAgentsSaving] = useState<boolean>(false);
  const [agentsError, setAgentsError] = useState<string | null>(null);
  const [agentsSuccess, setAgentsSuccess] = useState<string | null>(null);
  const [agentsWarning, setAgentsWarning] = useState<string | null>(null);
  const cliVersions = useCliVersionStates();
  const { update: updateCliVersions } = cliVersions;
  const agentsReloadRequiredRef = useRef(true);
  useEffect(() => {
    const loadAgents = async () => {
      try {
        setAgentsLoading(true);
        setAgentsError(null);
        const data = await getAgents();
        if (!Array.isArray(data.agents)) throw new Error('Could not read the saved agent list. Reload before editing.');
        setAgents(data.agents);
        updateCliVersions(data.cliVersionStates);
        agentsReloadRequiredRef.current = false;
      } catch (err) {
        agentsReloadRequiredRef.current = true;
        setAgentsError((err as Error).message || 'Failed to load agents');
      } finally {
        setAgentsLoading(false);
      }
    };
    loadAgents();
  }, [updateCliVersions]);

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
          if (!Array.isArray(current.agents)) throw new Error('Could not read the saved agent list.');
          setAgents(current.agents);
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

  return { agents, agentsLoading, agentsSaving, agentsError, agentsSuccess, agentsWarning, setAgentsError, handleSaveAgents, cliVersions };
}
