import type { Request, Response } from 'express';
import { buildAgentExecutionCapabilities, db, effectiveAgentRuntimeName, getConfigWithClient, loadAgents, saveConfig } from '@propr/core';

export function createAgentExecutionCapabilityRoutes({
  load = loadAgents,
  defaultRuntime = () => effectiveAgentRuntimeName(null),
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
        const [agents, runtime] = await Promise.all([load(), defaultRuntime()]);
        const summary = buildAgentExecutionCapabilities(agents, runtime, environment);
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

