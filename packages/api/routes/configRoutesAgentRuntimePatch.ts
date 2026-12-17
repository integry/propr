import type { Request, Response } from 'express';
import type { AgentConfig } from '@propr/core';
import type { RedisClientType } from 'redis';
import { normalizeAgentRuntime, validateAgentRuntime } from './configAgentValidation.js';
import { SETTINGS_CONFIG_LOCK_KEY, withConfigLock, type ConfigLockContext } from './configHelpers.js';
import { AGENT_RUNNER_LOOKUP_UNAVAILABLE } from './configRoutesAgentsPreparation.js';
import type { AgentConfigStore, ApplyAgentsUpdateResult } from './configRoutesAgentsTypes.js';

interface RuntimePatchDeps {
  redisClient: RedisClientType;
  configStore: AgentConfigStore;
  knownAgentRunnerIds?: () => Promise<readonly string[] | undefined>;
  commit: (params: { previousAgents: AgentConfig[]; processedAgents: AgentConfig[] },
    username: string | undefined, lock: ConfigLockContext) => Promise<ApplyAgentsUpdateResult | undefined>;
}

export function createAgentRuntimePatch({ redisClient, configStore, knownAgentRunnerIds, commit }: RuntimePatchDeps) {
  return async (req: Request, res: Response): Promise<void> => {
    const alias = typeof req.params.alias === 'string' ? req.params.alias.trim().toLowerCase() : '';
    if (!/^[a-z0-9-]+$/.test(alias)) { res.status(400).json({ error: 'Invalid agent alias' }); return; }
    const body: unknown = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'runtime')) {
      res.status(400).json({ error: 'The request must contain only a runtime' });
      return;
    }
    const runtime = normalizeAgentRuntime((body as { runtime?: unknown }).runtime);
    if (typeof runtime !== 'string' && !(Array.isArray(runtime) && runtime.every(id => typeof id === 'string'))) {
      res.status(400).json({ error: 'A runner id or non-empty ordered list of runner ids is required' });
      return;
    }

    const result = await withConfigLock(redisClient, SETTINGS_CONFIG_LOCK_KEY, async (lock) => {
      // Use the same lock as full agent/settings writes and read only after acquiring it.
      const previousAgents = await configStore.loadAgents({ fresh: true });
      const target = previousAgents.find((agent) => agent.alias === alias);
      if (!target) return { status: 404, body: { error: `Agent '${alias}' was not found` } };
      const updated = { ...target, runtime };
      const malformed = validateAgentRuntime(updated);
      if (malformed) return { status: 400, body: { error: malformed } };
      const known = await knownAgentRunnerIds?.().catch(() => undefined);
      if (!known) return { status: 503, body: { error: AGENT_RUNNER_LOOKUP_UNAVAILABLE } };
      const error = validateAgentRuntime(updated, known);
      if (error) return { status: 400, body: { error } };

      const processedAgents = previousAgents.map((agent) => agent === target ? updated : agent);
      const failed = await commit({ previousAgents, processedAgents }, req.user?.username, lock);
      return failed ?? { status: 200, body: { success: true, alias, runtime } };
    });
    res.status(result.status).json(result.body);
  };
}
