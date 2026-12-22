import { useCallback, useEffect, useRef, useState } from 'react';
import { applyModelCatalog, readModelCatalog, type CatalogStatus, type ModelInventory } from '../../api/modelCatalogApi';
import type { AgentType } from '../../config/modelDefinitions';

function summarizeChanges(before: ModelInventory, after: ModelInventory): string {
  const added: string[] = [], legacy: string[] = [];
  for (const [type, rows] of Object.entries(after)) {
    const old = new Map((before[type as AgentType] ?? []).map(row => [row.id, row.lifecycle]));
    for (const row of rows) {
      if (!old.has(row.id)) added.push(row.name);
      else if (old.get(row.id) !== 'legacy' && row.lifecycle === 'legacy') legacy.push(row.name);
    }
  }
  const list = (items: string[]) => items.length <= 6 ? items.join(', ') : `${items.slice(0, 6).join(', ')} and ${items.length - 6} more`;
  return [added.length && `Added: ${list(added)}.`, legacy.length && `Moved to legacy: ${list(legacy)}.`].filter(Boolean).join(' ');
}

export function useModelCatalog(identity: string | null) {
  const controller = useRef<AbortController | null>(null);
  const [state, setState] = useState<{ owner: string | null; status?: CatalogStatus; busy?: 'check' | 'apply'; error?: string; notice?: string }>({ owner: null });
  const status = state.owner === identity ? state.status : undefined;
  const request = useCallback(async (revision?: string, before?: CatalogStatus) => {
    if (!identity || controller.current) return;
    const run = new AbortController();
    controller.current = run;
    setState({ owner: identity, status: before, busy: revision ? 'apply' : 'check' });
    try {
      const result = revision ? await applyModelCatalog(revision, run.signal) : await readModelCatalog(run.signal);
      if (run.signal.aborted) return;
      if (revision && result.installed.revision !== revision) throw new Error('The requested revision was not confirmed.');
      const changes = revision && before && summarizeChanges(before.installed.agents, result.installed.agents);
      setState({ owner: identity, status: result, notice: revision ? ['Catalog updated.', changes].filter(Boolean).join(' ') : undefined });
    } catch (error) {
      if (!run.signal.aborted) setState({ owner: identity, status: before, error: error instanceof Error ? error.message : 'Request failed.' });
    } finally {
      if (controller.current === run) controller.current = null;
    }
  }, [identity]);
  useEffect(() => {
    void request();
    return () => { controller.current?.abort(); controller.current = null; };
  }, [request]);
  const visible = state.owner === identity ? state : { owner: identity, busy: undefined, error: undefined, notice: undefined };
  return { ...visible, status, check: () => request(undefined, status),
    apply: () => status?.check === 'available' && status.available && !visible.error ? request(status.available.revision, status) : undefined };
}
