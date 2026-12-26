import { z } from 'zod';
import { component } from './schemas.js';
import type { RouteDoc } from './types.js';
import { signedArtifactReceiptSchema, artifactProofSchema } from '../services/repositoryImageArtifactSchemas.js';

const manifest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
export const artifactDecisionInput = component('RepositoryImageArtifactDecisionInput', z.discriminatedUnion('action', [
  z.object({ action: z.literal('accept'), expectedGeneration: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1),
    outputManifestDigest: manifest, outputImageId: manifest, buildId: z.uuid().optional().describe('Required for a monitored entry with any controller handoff history.'), receipt: signedArtifactReceiptSchema, proof: artifactProofSchema }).strict(),
  z.object({ action: z.literal('revoke'), expectedGeneration: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER - 1) }).strict(),
]));
const state = component('RepositoryImageArtifactDecision', z.object({
  generation: z.number().int().nonnegative(), lastDecision: z.enum(['accept', 'revoke']).nullable(),
  actorId: z.string().nullable(), decidedAt: z.string().nullable(), authorizesBuildOrLaunch: z.literal(false),
  sourceGeneration: z.number().int().positive().nullable(),
}));
const common = {
  tags: ['Agents'], pathParams: { id: 'Exact monitored repository entry ID.' },
  description: 'Requires a durable instance administrator browser session. Accepts only independently signed controller receipts under the operator-pinned trust policy; does not establish image availability or enable an image to run. Once a monitored entry has queued controller work, only its exact completed current build receipt is admissible; no pre-prepared fallback.',
};
export const IMAGE_ARTIFACT_ROUTE_DOCS: Readonly<Record<string, RouteDoc>> = {
  'GET /api/agent-runtime/repository-image-sources/:id/artifact-decision': { ...common,
    operationId: 'readRepositoryImageArtifactDecision', summary: 'Read the historical artifact decision generation',
    responses: { 200: { description: 'Last historical artifact decision; no assertion of readiness or source validity.', schema: state } },
  },
  'POST /api/agent-runtime/repository-image-sources/:id/artifact-decision': { ...common,
    operationId: 'decideRepositoryImageArtifact', summary: 'Accept or revoke a separately attested immutable artifact',
    requestBody: { schema: artifactDecisionInput },
    responses: { 200: { description: 'Committed output trust decision; not build or launch authority.', schema: state },
      400: { description: 'Malformed receipt or mismatched explicitly selected output.' },
      409: { description: 'Untrusted, stale, revoked, or changed receipt, source or generation.' },
      503: { description: 'No usable trusted controller config or verification unavailable.' } },
  },
};
