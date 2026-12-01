import type { Request, Response } from 'express';
import {
  buildAgentExecutionCapabilities, db, effectiveAgentRuntimeName, getAuthenticatedOctokit, getConfigWithClient, loadAgents,
  loadInstanceNetworkPolicy, resolveNetworkPolicy, saveConfig,
} from '@propr/core';
import type { AgentExecutionRuntimeCapability } from '@propr/shared';
import { prepareRepositoryWorkflow } from '../../../src/jobs/repositoryWorkflow.js';

export function createAgentExecutionCapabilityRoutes({
  load = loadAgents,
  defaultRuntime = () => effectiveAgentRuntimeName(null),
  loadPolicy = loadInstanceNetworkPolicy,
  readDismissal = (key: string) => getConfigWithClient(key, false, db, true),
  saveDismissal = (key: string) => saveConfig(key, true, db),
  environment = process.env,
} = {}) {
  const dismissalKey = (userId: string) => `user_fly_beta_dismissed_${userId}`;

  return {
    async get(req: Request, res: Response) {
      res.setHeader('Cache-Control', 'no-store');
      if (!req.user?.id) return void res.status(401).json({ error: 'Authentication required' });
      try {
        const [agents, runtime, policy] = await Promise.all([load(), defaultRuntime(), loadPolicy()]);
        const summary = buildAgentExecutionCapabilities(agents, runtime, environment, policy.mode);
        const flyBetaDismissed = summary.flyBeta && await readDismissal(dismissalKey(req.user.id));
        res.json({ ...summary, flyBetaDismissed });
      } catch {
        res.status(503).json({ error: 'Agent runtime capabilities could not be loaded' });
      }
    },
    async dismiss(req: Request, res: Response) {
      if (!req.user?.id) return void res.status(401).json({ error: 'Authentication required' });
      try {
        await saveDismissal(dismissalKey(req.user.id));
        res.json({ success: true });
      } catch {
        res.status(503).json({ error: 'Fly.io beta dismissal could not be saved' });
      }
    },
  };
}

/** An advisory hint can be omitted if GitHub or the network policy is unavailable. */
export async function previewRuntimeNetworkMode(
  descriptor: AgentExecutionRuntimeCapability | undefined, repository: string, baseBranch: string | undefined,
  getOctokit: typeof getAuthenticatedOctokit,
) {
  if (!descriptor || descriptor.restrictedNetwork === 'proxy') return undefined;
  try {
    const instance = await loadInstanceNetworkPolicy();
    if (instance.mode === 'restricted' && instance.enforced) return 'restricted';
    const [repoOwner, repoName] = repository.split('/');
    const workflow = await prepareRepositoryWorkflow({ octokit: await getOctokit(), repoOwner, repoName, baseBranch });
    return resolveNetworkPolicy(instance, workflow?.config.network).mode;
  } catch {
    return undefined;
  }
}
