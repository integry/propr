import { useSyncExternalStore } from 'react';
import { getAgentUsageAccountRevision, subscribeAgentUsageAccountChange } from '../api/agentUsageEvents';

export function useAgentUsageAccountRevision(): number {
  return useSyncExternalStore(subscribeAgentUsageAccountChange, getAgentUsageAccountRevision);
}
