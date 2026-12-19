import { useCallback, useEffect, useRef, useState } from 'react';
import { useOptionalSocket } from '../../../contexts/useSocket';
import {
  applyRunnerUpdate, getRunnersStatus, isRunnerUpdatePayload, RUNNER_SUBSCRIBE, RUNNER_UNSUBSCRIBE, RUNNER_UPDATE,
  type RunnersStatusResponse,
} from '../../../api/runnersApi';

/** A slow safety refresh: live updates carry every change, this only catches a missed one. */
export const RUNNERS_REFRESH_MS = 60_000;
/** Bursts of state changes (a machine starting, joining, a runner connecting) re-read once. */
export const RUNNERS_REFETCH_DEBOUNCE_MS = 500;

export interface RunnersStatusState {
  data: RunnersStatusResponse | null;
  /** The last read failed; with `data` set, the rows on screen are the last good read. */
  error: string | null;
  /** The live room refused this viewer (no `instance.manage_settings`). */
  liveForbidden: boolean;
  reload: () => Promise<void>;
  /** Replace one runner after an action answered with its new status. */
  replaceRunner: (runner: RunnersStatusResponse['runners'][number] | null | undefined) => void;
}

/**
 * The runners read model, kept current by `runner:update` on the shared
 * socket: counts and load are patched in place, any other change re-reads the
 * status (debounced), and a slow interval refresh covers a missed event.
 */
export function useRunnersStatus(): RunnersStatusState {
  const socket = useOptionalSocket()?.socket ?? null;
  const [data, setData] = useState<RunnersStatusResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [liveForbidden, setLiveForbidden] = useState(false);
  const dataRef = useRef<RunnersStatusResponse | null>(null);
  const requestRef = useRef(0);
  const mountedRef = useRef(true);

  const reload = useCallback(async () => {
    const request = ++requestRef.current;
    try {
      const next = await getRunnersStatus();
      if (!mountedRef.current || request !== requestRef.current) return;
      dataRef.current = next;
      setData(next);
      setError(null);
    } catch (reason) {
      if (!mountedRef.current || request !== requestRef.current) return;
      setError(reason instanceof Error ? reason.message : String(reason));
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void reload();
    const timer = window.setInterval(() => { void reload(); }, RUNNERS_REFRESH_MS);
    return () => {
      mountedRef.current = false;
      window.clearInterval(timer);
    };
  }, [reload]);

  useEffect(() => {
    if (!socket) return;
    let refetchTimer: number | undefined;
    const scheduleRefetch = () => {
      if (refetchTimer !== undefined) window.clearTimeout(refetchTimer);
      refetchTimer = window.setTimeout(() => { refetchTimer = undefined; void reload(); }, RUNNERS_REFETCH_DEBOUNCE_MS);
    };
    const subscribe = () => { socket.emit(RUNNER_SUBSCRIBE); };
    const onUpdate = (payload: unknown) => {
      if (!isRunnerUpdatePayload(payload)) return;
      const current = dataRef.current;
      const patched = current ? applyRunnerUpdate(current.runners, payload) : null;
      if (!current || !patched) { scheduleRefetch(); return; }
      if (patched === current.runners) return;
      const next = { ...current, runners: patched };
      dataRef.current = next;
      setData(next);
    };
    const onSubscriptionError = (payload: unknown) => {
      const event = (payload as { event?: unknown } | null)?.event;
      if (event === RUNNER_SUBSCRIBE) setLiveForbidden(true);
    };
    socket.on('connect', subscribe);
    socket.on(RUNNER_UPDATE, onUpdate);
    socket.on('subscription:error', onSubscriptionError);
    if (socket.connected) subscribe();
    return () => {
      if (refetchTimer !== undefined) window.clearTimeout(refetchTimer);
      socket.off('connect', subscribe);
      socket.off(RUNNER_UPDATE, onUpdate);
      socket.off('subscription:error', onSubscriptionError);
      if (socket.connected) socket.emit(RUNNER_UNSUBSCRIBE);
    };
  }, [socket, reload]);

  const replaceRunner = useCallback((runner: RunnersStatusResponse['runners'][number] | null | undefined) => {
    const current = dataRef.current;
    if (!runner || !current) { void reload(); return; }
    const exists = current.runners.some(entry => entry.id === runner.id);
    const next = {
      ...current,
      runners: exists ? current.runners.map(entry => (entry.id === runner.id ? runner : entry)) : [...current.runners, runner],
    };
    dataRef.current = next;
    setData(next);
  }, [reload]);

  return { data, error, liveForbidden, reload, replaceRunner };
}
