import { useEffect, useState } from 'react';
import { getRunnersStatus, type RunnerStatus } from '../../api/runnersApi';
import type { PluginView } from '../../api/pluginsApi';

/** The runners a runner-provider plugin backs, as `GET /api/admin/runners/status` reads them. */
export interface PluginRunners {
  /** Null until read, and for a plugin with no runner type. */
  runners: RunnerStatus[] | null;
  /** Set when the runners could not be read. */
  error: string;
}

/**
 * The runners created from this plugin's runner types (`provider.plugin`), each with the enabled agents that list it
 * (`usedBy`). Read only for an installed plugin with a runner type, again when it is switched on or off, and when the
 * window regains focus (the administrator may come back from Settings → Runners).
 */
export function usePluginRunners(view: PluginView | null): PluginRunners {
  const id = view?.id;
  const wanted = Boolean(view?.installation && view.manifest?.contributes.runnerProviders?.length);
  const enabled = Boolean(view?.installation?.enabled);
  const [state, setState] = useState<PluginRunners>({ runners: null, error: '' });
  useEffect(() => {
    if (!wanted || !id) { setState({ runners: null, error: '' }); return; }
    let controller: AbortController | null = null;
    const read = () => {
      controller?.abort();
      const current = new AbortController();
      controller = current;
      void getRunnersStatus(current.signal)
        .then(status => { if (!current.signal.aborted) setState({ runners: status.runners.filter(runner => runner.provider?.plugin === id), error: '' }); })
        .catch(error => { if (!current.signal.aborted) setState({ runners: null, error: error instanceof Error ? error.message : 'Runners unavailable.' }); });
    };
    read();
    window.addEventListener('focus', read);
    return () => { window.removeEventListener('focus', read); controller?.abort(); };
  }, [wanted, id, enabled]);
  return state;
}
