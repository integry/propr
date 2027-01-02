import { useEffect, useState } from 'react';
import type { AgentExecutionCapabilities } from '@propr/shared';
import { API_BASE_URL, apiFetch, handleApiResponse } from '../api/apiClient';

const capabilityPath = '/api/agent-runtime-capabilities';

export async function loadCapabilities(signal?: AbortSignal): Promise<AgentExecutionCapabilities> {
  const response = await apiFetch(`${API_BASE_URL}${capabilityPath}`, { credentials: 'include', cache: 'no-store', signal });
  await handleApiResponse(response);
  const data: AgentExecutionCapabilities = await response.json();
  if (!Array.isArray(data.runtimes) || !Array.isArray(data.agents) || !Array.isArray(data.activeRuntimes)) {
    throw new Error('Agent runtime capabilities unavailable');
  }
  return data;
}

export function useAgentExecutionCapabilities(enabled = true) {
  const [data, setData] = useState<AgentExecutionCapabilities>();
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    void loadCapabilities(controller.signal).then(result => {
      if (!controller.signal.aborted) setData(result);
    }).catch(() => {});
    return () => controller.abort();
  }, [enabled]);
  return data;
}

export async function dismissFlyBeta() {
  const response = await apiFetch(`${API_BASE_URL}${capabilityPath}/dismiss-fly-beta`, { method: 'POST', credentials: 'include' });
  await handleApiResponse(response);
}
