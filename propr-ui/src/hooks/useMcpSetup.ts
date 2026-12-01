import { useEffect, useState } from 'react';
import { API_BASE_URL } from '../api/apiClient';
import { getMcpSetup, type McpSetup } from '../api/mcpSetupApi';

export function useMcpSetup(userId?: string) {
  const key = userId && JSON.stringify([API_BASE_URL, userId]);
  const [result, setResult] = useState<{ key: string; data?: McpSetup }>();

  useEffect(() => {
    if (!key) return;
    let active = true;
    const refresh = () => {
      void getMcpSetup().then(
        data => { if (active) setResult({ key, data }); },
        () => { if (active) setResult({ key }); },
      );
    };
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      active = false;
      window.removeEventListener('focus', refresh);
    };
  }, [key]);

  return result?.key === key ? result : undefined;
}
