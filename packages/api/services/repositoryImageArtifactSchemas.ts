import { z } from 'zod';

const sha = z.string().regex(/^[0-9a-f]{64}$/);
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const oid = z.string().regex(/^[0-9a-f]{40}$/);
const id = z.string().regex(/^[1-9][0-9]{0,15}$/);
const generation = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER - 1);
export const scopeFields = {
  // A new random UUID must be provisioned for every installation/controller trust setup.
  instanceScope: z.uuid(),
  runner: z.literal('docker'),
  platform: z.enum(['linux/amd64', 'linux/arm64']),
  // Both the OCI manifest and config (Docker image ID) of the effective base, including runtime packages.
  baseManifestDigest: digest,
  baseImageId: digest,
  builderPolicyDigest: digest,
};
export const trustSchema = z.object({
  ...scopeFields,
  publicKey: z.string().min(1).max(2048),
}).strict();
export type TrustConfig = z.infer<typeof trustSchema>;
export const receiptPayloadSchema = z.object({
  version: z.literal(1),
  ...scopeFields,
  monitoredRepositoryId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  repositoryId: id, repositoryNodeId: z.string().min(1).max(512), installationId: id,
  baseBranch: z.string().min(1).max(255),
  sourceGeneration: generation.min(1),
  artifactGenerationFence: generation,
  sourceKey: sha, sourceDigest: sha,
  approvedCommit: oid, approvedTree: oid, approvedBlob: oid,
  // This version supports ONLY the reviewed Dockerfile bytes, without a checkout,
  // archive, extra build context, or repository scripts. Context digest is SHA256 of those bytes.
  context: z.literal('dockerfile-only'),
  contextDigest: sha,
  artifactManifestDigest: digest, artifactImageId: digest,
}).strict();
export const signedArtifactReceiptSchema = z.object({
  payload: receiptPayloadSchema,
  signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/),
}).strict();
export type SignedArtifactReceipt = z.infer<typeof signedArtifactReceiptSchema>;
export type Payload = SignedArtifactReceipt['payload'];

/** Exact manifest/config bytes are proof inputs only. They are never stored or echoed. */
const base64Proof = z.string().min(1).max(174_764).regex(/^[A-Za-z0-9+/]+={0,2}$/);
export const imageObjectProofSchema = z.object({ manifestBase64: base64Proof, configBase64: base64Proof }).strict();
export const artifactProofSchema = z.object({ base: imageObjectProofSchema, output: imageObjectProofSchema }).strict();
export type ArtifactProof = z.infer<typeof artifactProofSchema>;
