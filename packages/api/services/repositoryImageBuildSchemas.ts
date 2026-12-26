import { z } from 'zod';
import { signedArtifactReceiptSchema, artifactProofSchema } from './repositoryImageArtifactSchemas.js';

const generation = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1);
const sha = z.string().regex(/^[0-9a-f]{64}$/);
export const buildAdminInput = z.discriminatedUnion('action', [
  z.object({ action: z.literal('queue'), sourceGeneration: generation.min(1), sourceKey: sha, artifactGeneration: generation }).strict(),
  z.object({ action: z.literal('cancel'), buildId: z.uuid() }).strict(),
]);
const lease = { buildId: z.uuid(), leaseId: z.uuid() };
export const controllerCommand = z.discriminatedUnion('action', [
  z.object({ action: z.literal('claim') }).strict(),
  z.object({ action: z.literal('ack'), ...lease }).strict(),
  z.object({ action: z.literal('fail'), ...lease }).strict(),
  z.object({ action: z.literal('complete'), ...lease, receipt: signedArtifactReceiptSchema, proof: artifactProofSchema }).strict(),
]);
export const controllerInput = z.object({
  instanceScope: z.uuid(), nonce: z.uuid(), sentAtMs: z.number().int().positive(),
  command: controllerCommand,
  signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
}).strict();
export type ControllerEnvelope = z.infer<typeof controllerInput>;
export type BuildAdminCommand = z.infer<typeof buildAdminInput>;
export const CONTROLLER_PATH = '/api/agent-runtime/repository-image-controller';
