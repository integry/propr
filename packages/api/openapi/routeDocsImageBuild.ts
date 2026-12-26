import { z } from 'zod';
import { component } from './schemas.js';
import type { RouteDoc } from './types.js';
import { controllerInput, buildAdminInput } from '../services/repositoryImageBuildSchemas.js';
import { signedArtifactReceiptSchema, scopeFields } from '../services/repositoryImageArtifactSchemas.js';

const adminInput = component('RepositoryImageBuildRequestInput', buildAdminInput);
const workerInput = component('RepositoryImageControllerInput', controllerInput);
const historicalBuild = z.object({ buildId: z.uuid(), state: z.enum(['queued','claimed','acked','completed','failed','cancelled','expired']),
    createdAtMs: z.number(), deadlineAtMs: z.number(), authorizesBuildOrLaunch: z.literal(false) });
const buildStatus = component('RepositoryImageBuildRequestStatus', z.object({ build: historicalBuild.nullable() }));
const receipt = component('RepositoryImageBuildReceipt', z.object({ receipt: signedArtifactReceiptSchema, authorizesBuildOrLaunch: z.literal(false) }));
const approvedSource = z.object({
  repositoryId: z.string(), repositoryNodeId: z.string(), installationId: z.string(), baseBranch: z.string(),
  monitoredRepositoryId: z.string(), repository: z.string(), path: z.literal('.propr/Dockerfile'),
  commit: z.string(), tree: z.string(), blob: z.string(), sourceDigest: z.string(), sourceKey: z.string(), reviewUrl: z.string(),
});
const controllerResult = component('RepositoryImageControllerOutput', z.union([
  z.object({ build: z.object({ buildId: z.uuid(), leaseId: z.uuid(), ackDeadlineMs: z.number(), recipeBase64: z.string().max(87384),
    binding: z.object({ approved: approvedSource, monitorName: z.string(), configuredBranch: z.string().nullable(),
      sourceGeneration: z.number(), artifactGeneration: z.number(), trust: z.object(scopeFields), fingerprint: z.string() }) }).nullable() }),
  z.object({ buildId: z.uuid(), state: z.literal('acked'), deadlineAtMs: z.number() }),
  historicalBuild,
]));
const common = {
  tags: ['Agents'], pathParams: { id: 'Exact monitored repository ID.' },
  description: 'Durable runtime administrator browser session only. Handoff to a separately trusted controller, never a local build or launch.',
};
export const IMAGE_BUILD_ROUTE_DOCS: Readonly<Record<string, RouteDoc>> = {
  'GET /api/agent-runtime/repository-image-sources/:id/build': { ...common,
    operationId: 'readRepositoryImageBuild', summary: 'Read the latest durable build handoff status',
    responses: { 200: { description: 'Build handoff status, without source bytes or lease identity.', schema: buildStatus } } },
  'POST /api/agent-runtime/repository-image-sources/:id/build': { ...common,
    operationId: 'decideRepositoryImageBuild', summary: 'Queue an exactly source-approved build handoff or cancel it',
    requestBody: { schema: adminInput },
    responses: { 200: { description: 'Queued/cancelled request status.', schema: buildStatus }, 409: { description: 'Stale or changed authorization.' },
      503: { description: 'No usable trusted controller.' } } },
  'GET /api/agent-runtime/repository-image-sources/:id/build/:buildId/receipt': { ...common,
    pathParams: { ...common.pathParams, buildId: 'Completed build ID.' },
    operationId: 'readRepositoryImageBuildReceipt', summary: 'Read a completed, currently valid signed receipt',
    responses: { 200: { description: 'Receipt only; independent output approval remains required.', schema: receipt } } },
  'POST /api/agent-runtime/repository-image-controller': {
    tags: ['Agents'], operationId: 'repositoryImageControllerCommand', summary: 'Apply an authenticated controller command',
    description: 'Requires an Ed25519 signature on the canonical command, including endpoint, method, instance scope, nonce and timestamp. No browser/bearer/MCP credential is accepted instead. Claims return only approved recipe bytes and immutable binding. ACK and completion require the exact unexpired lease. No actual builder is provided.',
    requestBody: { schema: workerInput },
    responses: { 200: { description: 'Claim (or no work), ACK, completion receipt status or terminal failure.', schema: controllerResult },
      403: { description: 'Invalid signature or demo mode.' }, 409: { description: 'Stale, replayed or foreign command.' },
      503: { description: 'Trusted controller unavailable.' } },
  },
};
