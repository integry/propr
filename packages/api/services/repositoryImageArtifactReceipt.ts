import { createHash, createPublicKey, verify } from 'node:crypto';
import { ImageSourceError, type inspectImageSource } from './repositoryImageSource.js';

import { scopeFields, trustSchema, signedArtifactReceiptSchema, type TrustConfig, type Payload, type SignedArtifactReceipt, type ArtifactProof, artifactProofSchema } from './repositoryImageArtifactSchemas.js';
type Candidate = Awaited<ReturnType<typeof inspectImageSource>>;

export function canonicalControllerKey(pem: string) {
  // A single canonical Ed25519 SPKI PEM, not a permissive OpenSSL PEM search.
  // Never send opaque mixed PEM material to createPublicKey, which also accepts private keys.
  const match = /^-----BEGIN PUBLIC KEY-----\n([A-Za-z0-9+/]{59}=)\n-----END PUBLIC KEY-----\n?$/.exec(pem);
  if (!match || match[0] !== pem) return undefined;
  const bytes = Buffer.from(match[1], 'base64');
  if (bytes.length !== 44 || bytes.toString('base64') !== match[1]) return undefined;
  try {
    const key = createPublicKey({ key: bytes, format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ed25519' || !key.export({ type: 'spki', format: 'der' }).equals(bytes)) return undefined;
    return key;
  } catch { return undefined; }
}

/** No trust is inferred from GitHub tags, labels, user-provided keys or general settings.
 * Environment is controlled by the installation operator, separate from the web API.
 * This is a trust envelope for an out-of-band controller, not an actual builder. */
export function readArtifactTrust(environment: NodeJS.ProcessEnv = process.env): TrustConfig | undefined {
  const raw = environment.PROPR_REPOSITORY_IMAGE_ARTIFACT_TRUST;
  if (!raw || raw.length > 8192) return undefined;
  try {
    const config = trustSchema.parse(JSON.parse(raw));
    if (!canonicalControllerKey(config.publicKey)) return undefined;
    return config;
  } catch { return undefined; }
}
export function canonicalReceipt(payload: Payload): Buffer {
  // Explicit field order and domain prevent object insertion order, protocol and extra-field ambiguity.
  return Buffer.from(JSON.stringify(['propr/repository-image-controller-receipt/v1',
    payload.version, payload.instanceScope, payload.runner, payload.platform, payload.baseManifestDigest, payload.baseImageId,
    payload.builderPolicyDigest, payload.monitoredRepositoryId, payload.repositoryId, payload.repositoryNodeId, payload.installationId,
    payload.baseBranch, payload.sourceGeneration, payload.artifactGenerationFence, payload.sourceKey, payload.sourceDigest,
    payload.approvedCommit, payload.approvedTree, payload.approvedBlob, payload.context, payload.contextDigest,
    payload.artifactManifestDigest, payload.artifactImageId]), 'utf8');
}
export function verifyArtifactReceipt(receipt: SignedArtifactReceipt, trust: TrustConfig | undefined): string {
  if (!trust) throw new ImageSourceError(503, 'No trusted repository image controller configured; artifact approval is unavailable.');
  const p = receipt.payload;
  const parsed = signedArtifactReceiptSchema.safeParse(receipt);
  if (!parsed.success || Object.keys(scopeFields).some(key => p[key as keyof typeof scopeFields] !== trust[key as keyof typeof scopeFields])) {
    throw new ImageSourceError(409, 'Artifact receipt does not match the operator-pinned controller policy.');
  }
  const bytes = Buffer.from(receipt.signature, 'base64');
  const message = canonicalReceipt(p);
  const key = canonicalControllerKey(trust.publicKey);
  if (!key || bytes.length !== 64 || bytes.toString('base64') !== receipt.signature ||
      !verify(null, message, key, bytes)) throw new ImageSourceError(409, 'Artifact receipt signature is not trusted.');
  // Keep the exact key fingerprint and pinned scope alongside the receipt;
  // subsequent consumers MUST verify against the CURRENT trust configuration.
  return createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex');
}
export function assertApprovedArtifactSource(p: Payload, approved: Candidate, current: Candidate, generations: { source: number; artifact: number }) {
  const keys = ['repositoryId','repositoryNodeId','installationId','baseBranch','monitoredRepositoryId','sourceKey','sourceDigest'] as const;
  if (keys.some(key => approved[key] !== p[key] || current[key] !== p[key]) ||
      approved.commit !== p.approvedCommit || approved.tree !== p.approvedTree || approved.blob !== p.approvedBlob ||
      p.contextDigest !== p.sourceDigest || p.sourceGeneration !== generations.source || p.artifactGenerationFence !== generations.artifact) {
    throw new ImageSourceError(409, 'The signed artifact receipt is stale or does not bind the exact approved source generation.');
  }
}

function invalidObjects(): never {
  throw new ImageSourceError(409, 'OCI manifest/config proof does not match the signed immutable image identity and platform.');
}
function verifiedBytes(encoded: string, digest: string): Buffer {
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length > 128 * 1024 || bytes.toString('base64') !== encoded ||
      'sha256:' + createHash('sha256').update(bytes).digest('hex') !== digest) return invalidObjects();
  return bytes;
}
function jsonObject(bytes: Buffer): Record<string, unknown> {
  try {
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch { /* Never disclose artifact bytes or parser details. */ }
  return invalidObjects();
}
function verifyLayerMetadata(manifest: Record<string, unknown>, config: Record<string, unknown>) {
  const digest = /^sha256:[0-9a-f]{64}$/;
  const root = config.rootfs as { type?: unknown; diff_ids?: unknown } | null;
  if (!Array.isArray(manifest.layers) || manifest.layers.length > 512 || root?.type !== 'layers' ||
      !Array.isArray(root.diff_ids) || root.diff_ids.length !== manifest.layers.length ||
      root.diff_ids.some(d => typeof d !== 'string' || !digest.test(d))) return invalidObjects();
  for (const [index, layer] of manifest.layers.entries()) {
    if (!layer || typeof layer !== 'object' || typeof layer.digest !== 'string' || !digest.test(layer.digest) ||
        !Number.isSafeInteger(layer.size) || layer.size <= 0 || layer.urls !== undefined ||
        (layer.mediaType === 'application/vnd.oci.image.layer.v1.tar' && layer.digest !== root.diff_ids[index]) ||
        !['application/vnd.oci.image.layer.v1.tar', 'application/vnd.oci.image.layer.v1.tar+gzip',
          'application/vnd.oci.image.layer.v1.tar+zstd', 'application/vnd.docker.image.rootfs.diff.tar.gzip'].includes(layer.mediaType)) return invalidObjects();
  }
}
function hasMediaType(value: unknown, types: readonly string[]): boolean {
  return typeof value === 'string' && types.includes(value);
}
/** Verifies the exact single-platform manifest digest and its referenced config digest, not a mutable tag.
 * This intentionally neither fetches/verifies layer bytes nor proves presence on a runner. */
function verifyImageObjects(proof: ArtifactProof['base'], manifestDigest: string, imageId: string, platform: Payload['platform']) {
  const manifest = jsonObject(verifiedBytes(proof.manifestBase64, manifestDigest));
  const configBytes = verifiedBytes(proof.configBase64, imageId);
  const config = jsonObject(configBytes);
  const descriptor = manifest.config as { digest?: unknown; size?: unknown; mediaType?: unknown; urls?: unknown } | null;
  if (manifest.schemaVersion !== 2 ||
      !hasMediaType(manifest.mediaType, ['application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json']) ||
      descriptor?.digest !== imageId || descriptor.size !== configBytes.length || descriptor.urls !== undefined ||
      !hasMediaType(descriptor.mediaType, ['application/vnd.oci.image.config.v1+json', 'application/vnd.docker.container.image.v1+json']) ||
      config.os !== 'linux' || typeof config.architecture !== 'string' || platform !== 'linux/' + config.architecture ||
      (config.variant !== undefined && !(platform === 'linux/arm64' && config.variant === 'v8'))) return invalidObjects();
  verifyLayerMetadata(manifest, config);
}
export function verifyArtifactObjectProof(payload: Payload, proof: ArtifactProof): void {
  if (!artifactProofSchema.safeParse(proof).success) return invalidObjects();
  verifyImageObjects(proof.base, payload.baseManifestDigest, payload.baseImageId, payload.platform);
  verifyImageObjects(proof.output, payload.artifactManifestDigest, payload.artifactImageId, payload.platform);
}
