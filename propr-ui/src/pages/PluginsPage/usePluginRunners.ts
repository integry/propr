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

const NO_RUNNERS: PluginRunners = { runners: null, error: '' };

/**
 * The runners matching this plugin and one of its current provider IDs, with the enabled agents that list each
 * one (`usedBy`). Re-read when the plugin is switched on or off and when the window regains focus.
 */
export function usePluginRunners(view: PluginView | null): PluginRunners {
  const id = view?.id.trim();
  const providers = new Set(view?.manifest?.contributes.runnerProviders?.map(provider => provider.id.trim()));
  const wanted = Boolean(view?.available && view.installation && providers.size);
  const enabled = Boolean(view?.installation?.enabled);
  const [state, setState] = useState<(PluginRunners & { plugin: string }) | null>(null);
  useEffect(() => {
    if (!wanted || !id) { setState(null); return; }
    let controller: AbortController | null = null;
    const read = () => {
      controller?.abort();
      const current = new AbortController();
      controller = current;
      void getRunnersStatus(current.signal)
        .then(status => { if (!current.signal.aborted) setState({ plugin: id, runners: status.runners.filter(runner => runner.provider?.plugin.trim() === id), error: '' }); })
        .catch(error => { if (!current.signal.aborted) setState({ plugin: id, runners: null, error: error instanceof Error ? error.message : 'Runners unavailable.' }); });
    };
    read();
    window.addEventListener('focus', read);
    return () => { window.removeEventListener('focus', read); controller?.abort(); };
  }, [wanted, id, enabled]);
  if (!wanted || !state || state.plugin !== id) return NO_RUNNERS;
  // Match the current manifest at render time: an in-flight response or a cached status may list a retired type.
  return { runners: state.runners?.filter(runner => runner.provider && providers.has(runner.provider.provider.trim())) ?? null, error: state.error };
}
