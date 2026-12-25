import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, test } from 'node:test';
import { closeConnection } from '@propr/core';
import { verifyArtifactObjectProof } from '../services/repositoryImageArtifactReceipt.js';
import type { ArtifactProof, Payload } from '../services/repositoryImageArtifactSchemas.js';

after(closeConnection);
const digest = (bytes: Buffer) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');
const layer = { digest: 'sha256:' + 'a'.repeat(64), size: 12, mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip' };
function objects(configOverrides: Record<string, unknown> = {}, manifestOverrides: Record<string, unknown> = {}, descriptorOverrides: Record<string, unknown> = {}) {
  const config = Buffer.from(JSON.stringify({ architecture: 'amd64', os: 'linux',
    rootfs: { type: 'layers', diff_ids: [layer.digest] }, ...configOverrides }));
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config: { digest: digest(config), size: config.length, mediaType: 'application/vnd.oci.image.config.v1+json', ...descriptorOverrides },
    layers: [layer], ...manifestOverrides }));
  return { manifestDigest: digest(manifest), imageId: digest(config), proof: { manifestBase64: manifest.toString('base64'), configBase64: config.toString('base64') } };
}

test('even correctly hashed and independently signed identities require valid manifest/config linkage and intended platform', () => {
  const base = objects();
  function verify(output: ReturnType<typeof objects>) {
    const payload = {
      platform: 'linux/amd64', baseManifestDigest: base.manifestDigest, baseImageId: base.imageId,
      artifactManifestDigest: output.manifestDigest, artifactImageId: output.imageId,
    } as Payload;
    const proof: ArtifactProof = { base: base.proof, output: output.proof };
    verifyArtifactObjectProof(payload, proof);
  }
  assert.doesNotThrow(() => verify(base));
  const tar = { ...layer, mediaType: 'application/vnd.oci.image.layer.v1.tar' };
  assert.doesNotThrow(() => verify(objects({}, { layers: [tar] })));
  assert.doesNotThrow(() => verify(objects({ rootfs: { type: 'layers', diff_ids: ['sha256:' + 'b'.repeat(64)] } })));
  for (const invalid of [
    objects({ architecture: ['amd64'] }), objects({ os: ['linux'] }),
    objects({}, { mediaType: ['application/vnd.oci.image.manifest.v1+json'] }),
    objects({}, {}, { mediaType: ['application/vnd.oci.image.config.v1+json'] }),
    objects({}, {}, { urls: ['https://fixture.invalid/config'] }),
    objects({}, { layers: [{ ...layer, mediaType: ['application/vnd.oci.image.layer.v1.tar+gzip'] }] }),
    objects({ rootfs: { type: 'layers', diff_ids: ['sha256:' + 'b'.repeat(64)] } }, { layers: [tar] }),
    objects({ architecture: 'arm64' }), objects({ os: 'windows' }),
    objects({}, { mediaType: 'application/vnd.oci.image.index.v1+json' }),
    objects({}, { config: { digest: 'sha256:' + 'a'.repeat(64), size: 1, mediaType: 'application/vnd.oci.image.config.v1+json' } }),
    objects({ rootfs: { type: 'layers', diff_ids: [] } }),
    objects({}, { layers: [null] }),
    objects({}, { layers: [{ ...layer, urls: ['https://fixture.invalid/layer'] }] }),
    objects({}, { layers: [{ ...layer, digest: 'tag:latest' }] }),
  ]) assert.throws(() => verify(invalid), { status: 409 });
});
