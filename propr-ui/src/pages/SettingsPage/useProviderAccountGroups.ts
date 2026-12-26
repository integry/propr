import { useState, useCallback, useEffect, useRef } from 'react';
import { readAccountGroups, saveAccountGroup, type SwitchingProvider, type GroupSettings } from '../../api/providerAccountGroupsApi';

interface Snapshot extends Partial<GroupSettings> {
  owner: string | null;
  busy?: 'load' | SwitchingProvider;
  error?: string;
  errorProvider?: SwitchingProvider;
}

/** One owner and request across both responsive layouts. Never overwrite another provider's setting. */
export function useProviderAccountGroups(owner: string | null, revision = "") {
  const active = useRef<AbortController | null>(null);
  const seenRevision = useRef(revision);
  const [snapshot, setSnapshot] = useState<Snapshot>({ owner: null });
  const request = useCallback(async (change?: { provider: SwitchingProvider; enabled: boolean }) => {
    if (!owner || active.current) return;
    const run = new AbortController();
    active.current = run;
    setSnapshot(prev => ({ owner, providers: prev.owner === owner ? prev.providers : undefined, busy: change?.provider ?? 'load' }));
    try {
      const settings = change
        ? await saveAccountGroup(change.provider, change.enabled, run.signal)
        : await readAccountGroups(run.signal);
      if (change && settings.providers.includes(change.provider) !== change.enabled) throw new Error('The server did not confirm the change.');
      if (!run.signal.aborted) setSnapshot({ owner, ...settings });
    } catch (error) {
      // If a write reached the server but its response was lost, don't issue a second
      // write based on stale state. A read is safe; don't revert any physical account.
      if (!run.signal.aborted) setSnapshot(prev => ({
        owner, providers: prev.owner === owner ? prev.providers : undefined,
        errorProvider: change?.provider,
        error: error instanceof Error ? error.message : 'Account switching settings unavailable.',
      }));
    } finally {
      if (active.current === run) active.current = null;
    }
  }, [owner]);
  useEffect(() => {
    void request();
    return () => { active.current?.abort(); active.current = null; };
  }, [request]);
  useEffect(() => {
    if (seenRevision.current !== revision && !active.current && owner && snapshot.owner === owner) {
      seenRevision.current = revision;
      void request();
    }
  }, [revision, owner, snapshot.owner, snapshot.busy, request]);
  const current: Snapshot = owner === snapshot.owner ? { ...snapshot, coverage: seenRevision.current === revision ? snapshot.coverage : undefined } : { owner };
  const enabled = Boolean(owner && !current.busy && !current.error && current.providers);
  return { ...current, reload: () => request(), set: (provider: SwitchingProvider, value: boolean) => {
    if (enabled) void request({ provider, enabled: value });
  } };
}

export type ProviderAccountGroups = ReturnType<typeof useProviderAccountGroups>;
