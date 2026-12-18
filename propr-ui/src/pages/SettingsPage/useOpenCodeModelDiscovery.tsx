import { useEffect, useState } from 'react';
import { getOpenCodeModels } from '../../api/proprApi';
import type { AgentType } from '../../config/modelDefinitions';

export function useOpenCodeModelDiscovery(type: AgentType, agentId?: string) {
  const [models, setModels] = useState<string[]>([]);
  const [state, setState] = useState<{ loading?: boolean; error?: string }>({});
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    setModels([]);
    if (type !== 'opencode') {
      setState({});
      return;
    }

    let cancelled = false;
    setState({ loading: true });
    getOpenCodeModels(agentId)
      .then(data => {
        if (cancelled) return;
        setModels(data.models);
        setState({});
      })
      .catch(error => {
        if (!cancelled) setState({
          error: error instanceof Error ? error.message : 'OpenCode model discovery is unavailable.',
        });
      });

    return () => { cancelled = true; };
  }, [type, agentId, attempt]);

  let notice = null;
  if (type === 'opencode' && state.loading) {
    notice = <p role="status" className="text-sm text-slate-600">Checking for OpenCode provider models…</p>;
  } else if (type === 'opencode' && state.error) {
    notice = (
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm text-slate-600">
        <p role="status">{state.error} Built-in models are still available.</p>
        <button type="button" className="text-primary-700 underline"
          onClick={() => setAttempt(value => value + 1)}>Retry model discovery</button>
      </div>
    );
  }
  return { models, notice };
}
