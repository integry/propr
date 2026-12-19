import { z } from 'zod';
import { AGENT_RUNNER_ID_PATTERN } from '@propr/shared';
import { component } from './schemas.js';
import type { RouteDoc } from './types.js';

const runnerId = z.string().regex(AGENT_RUNNER_ID_PATTERN);
const runtimeUpdate = component('AgentRuntimeUpdate', z.object({
  runtime: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)])
    .describe('A runner id, a comma-separated list, or an array in preference order. IDs are trimmed, lowercased and deduplicated.'),
}).strict(), 'Change only one agent’s runner preference.');

const runtimeUpdated = component('AgentRuntimeUpdated', z.object({
  success: z.literal(true),
  alias: z.string(),
  runtime: z.union([runnerId, z.array(runnerId).min(2)]),
}).strict(), 'The normalized preference saved for the agent.');

export const AGENT_RUNTIME_ROUTE_DOCS: Readonly<Record<string, RouteDoc>> = {
  'PATCH /api/config/agents/:alias/runtime': {
    operationId: 'patchAgentRuntime',
    summary: 'Change a coding agent’s runner preference',
    description: 'Updates only the named agent’s runtime. Does not replace the agent list, change credentials, or start runs.',
    tags: ['Agents'],
    pathParams: { alias: 'The configured direct coding agent alias.' },
    requestBody: { schema: runtimeUpdate },
    responses: {
      200: { description: 'The updated runner preference.', schema: runtimeUpdated },
      400: { description: 'The alias, runtime or runner ID is invalid.' },
      404: { description: 'The configured agent does not exist.' },
      409: { description: 'A concurrent configuration write prevented confirmation.' },
      500: { description: 'The configuration update could not be applied or published.' },
      503: { description: 'The runner inventory could not be verified.' },
    },
  },
};
