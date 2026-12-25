import { z } from 'zod';
import { component } from './schemas.js';
import type { RouteDoc } from './types.js';

const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const sourceDecisionInput = component('RepositoryImageSourceDecisionInput', z.discriminatedUnion('action', [
  z.object({ action: z.literal('approve'), expectedGeneration: z.number().int().nonnegative(), sourceKey: digest }).strict(),
  z.object({ action: z.literal('revoke'), expectedGeneration: z.number().int().positive() }).strict(),
]));
const state = z.object({
  generation: z.number().int().nonnegative(), lastDecision: z.enum(['approve', 'revoke']).nullable(),
  actorId: z.string().nullable(), decidedAt: z.string().nullable(), authorizesBuildOrLaunch: z.literal(false),
});
const status = component('RepositoryImageSourceDecision', state);
const source = component('RepositoryImageSourceInspection', state.extend({
  matchesLastSourceApproval: z.boolean(),
  source: z.object({ repositoryId: z.string(), repositoryNodeId: z.string(), installationId: z.string(), baseBranch: z.string(),
    monitoredRepositoryId: z.string(), repository: z.string(), path: z.literal('.propr/Dockerfile'),
    commit: z.string(), tree: z.string(), blob: z.string(), sourceDigest: digest, sourceKey: digest, reviewUrl: z.string() }),
}));
const common = {
  tags: ['Agents'], pathParams: { id: 'The exact monitored repository entry ID, not its name or a PR ref.' },
  description: 'Requires a signed-in browser session with a durable instance administrator role. Browser writes require the exact configured frontend Origin. No build, activation or runtime change is performed.',
};
export const IMAGE_SOURCE_ROUTE_DOCS: Readonly<Record<string, RouteDoc>> = {
  'GET /api/agent-runtime/repository-image-sources/:id': { ...common,
    operationId: 'inspectRepositoryImageSource', summary: 'Inspect the exact monitored branch Dockerfile',
    responses: { 200: { description: 'Immutable review link, provenance and source-only decision.', schema: source },
      403: { description: 'Not authorized for this repository.' }, 404: { description: 'No recipe at this path.' },
      409: { description: 'A unique enabled source with an attested installation could not be established.' } },
  },
  'GET /api/agent-runtime/repository-image-sources/:id/decision': { ...common,
    operationId: 'readRepositoryImageSourceDecision', summary: 'Read the source decision generation without contacting GitHub',
    responses: { 200: { description: 'Latest generation and actor; no current-source assertion.', schema: status } },
  },
  'POST /api/agent-runtime/repository-image-sources/:id/decision': { ...common,
    operationId: 'decideRepositoryImageSource', summary: 'Record or revoke approval of reviewed source bytes only',
    requestBody: { schema: sourceDecisionInput },
    responses: { 200: { description: 'Committed source-only decision.', schema: status },
      400: { description: 'Invalid JSON command.' }, 409: { description: 'Source or generation changed; inspect again.' } },
  },
};
