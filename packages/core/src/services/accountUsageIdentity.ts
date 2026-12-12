import type { AgentStatusResponse } from './agentTankTypes.js';

const credentialRoots = new WeakMap<AgentStatusResponse, string>();
/** Private provenance stays on this response object: never serialize credential paths or scope hashes. */
export function bindAccountUsageIdentity(status: AgentStatusResponse, scope: string, credentialRoot?: string): AgentStatusResponse {
  Object.defineProperty(status, 'accountScope', { value: scope });
  if (credentialRoot) credentialRoots.set(status, credentialRoot);
  return status;
}
export function localUsageCredentialRoot(status: AgentStatusResponse): string | undefined { return credentialRoots.get(status); }
