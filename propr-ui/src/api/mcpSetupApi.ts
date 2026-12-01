import type { ProprApi } from '@propr/client';
import { API_BASE_URL, apiFetch, handleApiResponse, shareInFlightApiRead } from './apiClient';

export type McpSetup = ProprApi.McpSetup;

export function getMcpSetup(): Promise<McpSetup> {
  const url = `${API_BASE_URL}/api/instance/mcp/setup`;
  return shareInFlightApiRead(url, async signal => {
    const response = await apiFetch(url, { credentials: 'include', signal });
    await handleApiResponse(response);
    return response.json();
  });
}
