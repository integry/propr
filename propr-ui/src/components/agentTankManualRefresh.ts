import { useCallback, useEffect, useRef, useState } from 'react';
import { refreshAgentTank, type AgentTankUsageResponse } from '../api/revertApi';

const NO_NEW_READING = 'No new usage reading yet.';

export interface ManualUsageRefresh {
  refreshing: boolean;
  refreshNotice: string;
  handleManualRefresh: () => Promise<void>;
}

// The Refresh button only reports completion for a proven fresh measurement:
// a refresh request the backend accepted without a new reading leaves a notice
// until a newer `measuredAt` arrives, and an account switch clears it.
export function useManualUsageRefresh(
  accountRevision: number,
  usage: AgentTankUsageResponse | null | undefined,
  refreshNow: () => Promise<void>,
): ManualUsageRefresh {
  const [refreshing, setRefreshing] = useState(false);
  const [refreshNotice, setRefreshNotice] = useState('');
  useEffect(() => setRefreshNotice(''), [accountRevision]);

  const lastMeasured = useRef('');
  const newestMeasurement = Object.values(usage?.measuredAt ?? {}).sort().at(-1) ?? '';
  useEffect(() => {
    if (newestMeasurement && newestMeasurement > lastMeasured.current) {
      lastMeasured.current = newestMeasurement;
      setRefreshNotice(previous => previous === NO_NEW_READING ? '' : previous);
    }
  }, [newestMeasurement]);

  const handleManualRefresh = useCallback(async () => {
    setRefreshing(true);
    setRefreshNotice('Refreshing usage…');
    try {
      // The button asks the backend to re-probe the providers; the immediate
      // read keeps it responsive instead of waiting for the published event.
      const result = await refreshAgentTank();
      setRefreshNotice(result?.success === false ? NO_NEW_READING : '');
    } catch (err) {
      console.error('Failed to refresh Agent Tank usage:', err);
      setRefreshNotice('Could not refresh usage.');
    } finally {
      await refreshNow();
      setRefreshing(false);
    }
  }, [refreshNow]);

  return { refreshing, refreshNotice, handleManualRefresh };
}
