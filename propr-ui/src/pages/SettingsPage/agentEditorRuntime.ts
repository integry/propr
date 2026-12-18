import type { AgentExecutionCapabilities } from '@propr/shared';
import type { AgentConfig } from '../../api/proprApi';
import type { AgentFormData } from './agentCredentialSetupUtils';

export function runtimeFormState(runtimeData: AgentExecutionCapabilities | undefined, formData: AgentFormData, agent: AgentConfig | null) {
  const runtimeName = formData.runtime || runtimeData?.defaultRuntime;
  const runtime = runtimeData?.runtimes.find(item => item.runtime === runtimeName);
  const typeUnsupported = formData.type !== 'dot' && !!runtime && !runtime.agentTypes.includes(formData.type);
  const savedRuntime = runtimeData?.agents.find(item => item.id === agent?.id && item.runtime === runtimeName);
  const pinnedVersion = agent?.type === formData.type ? savedRuntime?.pinnedCliVersion : undefined;
  const cliRestriction = runtime?.cliVersion === 'pinned'
    ? 'Sprites uses the pinned CLI version'
    : runtime?.cliVersion === 'image' ? 'Fly Machines uses the CLI version in its agent image' : undefined;
  const savedCliSelection = agent && agent.type === formData.type
    && agent.cliVersionType === formData.cliVersionType && agent.cliVersion === formData.cliVersion;
  const refusal = savedCliSelection ? savedRuntime?.cliVersionRefusal || undefined : undefined;
  return { runtime, typeUnsupported, pinnedVersion, cliRestriction, refusal };
}
