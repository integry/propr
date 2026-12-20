import { useCallback, useEffect, useRef, useState } from 'react';
import { getAgentUsageAccountRevision } from '../api/agentUsageEvents';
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
  // The POST cannot be recalled. Tag its visible state with the same revision
  // as the usage read, so switching accounts also releases the button.
  const [request, setRequest] = useState({ revision: accountRevision, pending: false, notice: '' });
  const refreshing = request.revision === accountRevision && request.pending;
  const refreshNotice = request.revision === accountRevision ? request.notice : '';

  const lastMeasured = useRef({ revision: accountRevision, at: '' });
  const newestMeasurement = Object.values(usage?.measuredAt ?? {}).sort().at(-1) ?? '';
  useEffect(() => {
    if (lastMeasured.current.revision !== accountRevision) {
      lastMeasured.current = { revision: accountRevision, at: '' };
    }
    if (newestMeasurement && newestMeasurement > lastMeasured.current.at) {
      lastMeasured.current.at = newestMeasurement;
      setRequest(previous => previous.revision === accountRevision && previous.notice === NO_NEW_READING
        ? { ...previous, notice: '' } : previous);
    }
  }, [accountRevision, newestMeasurement]);

  const handleManualRefresh = useCallback(async () => {
    const current = () => getAgentUsageAccountRevision() === accountRevision;
    if (!current()) return;
    setRequest({ revision: accountRevision, pending: true, notice: 'Refreshing usage…' });
    let notice = '';
    try {
      const result = await refreshAgentTank();
      if (result?.success === false) notice = NO_NEW_READING;
    } catch (err) {
      if (!current()) return;
      console.error('Failed to refresh Agent Tank usage:', err);
      notice = 'Could not refresh usage.';
    }
    if (!current()) return;
    setRequest({ revision: accountRevision, pending: true, notice });
    try {
      await refreshNow();
    } finally {
      if (current()) setRequest(previous => ({ ...previous, pending: false }));
    }
  }, [accountRevision, refreshNow]);

  return { refreshing, refreshNotice, handleManualRefresh };
}
