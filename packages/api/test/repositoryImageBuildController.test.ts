import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import knex from 'knex';
import { closeConnection } from '@propr/core';
import { up as upArtifact } from '../../core/src/db/migrations/20261225010000_repository_image_artifact_decisions.js';
import { up, down } from '../../core/src/db/migrations/20261225020000_repository_image_build_requests.js';
import { CONTROLLER_PATH } from '../services/repositoryImageBuildSchemas.js';
import { approvedSource, controller, setup, monitor, imageObjects } from './repositoryImageSourceFixtures.js';

after(closeConnection);
async function queue(h: Awaited<ReturnType<typeof setup>>, source: Awaited<ReturnType<typeof approvedSource>>) {
  return h.req('/build', { action: 'queue', sourceGeneration: 1, sourceKey: source.sourceKey, artifactGeneration: 0 });
}
const claim = { action: 'claim' } as const;

test('only source-authorized runtime admins enqueue; signed controller handoff is deduplicated and separate from output trust', async () => {
  const h = await setup(); const c = controller();
  try {
    const source = await approvedSource(h);
    assert.equal((await queue(h, source)).status, 503);
    h.trust(c.trust);
    assert.equal((await h.req('/build', { action: 'queue', sourceGeneration: 1, sourceKey: source.sourceKey, artifactGeneration: 0 }, { who: '19' })).status, 403);
    const queued = await Promise.all([queue(h, source), queue(h, source)]);
    assert.equal(queued[0].status, 200); assert.equal(queued[1].status, 200);
    assert.equal(queued[0].data.build.buildId, queued[1].data.build.buildId);
    assert.equal((await h.database('repository_image_build_requests')).length, 1);
    const signed = c.envelope(claim, h.clock());
    const responses = await Promise.all([h.sendController(signed), h.sendController(signed)]);
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
    const work = responses.find(r => r.status === 200)!.data.build!;
    const bytes = Buffer.from(work.recipeBase64, 'base64');
    assert.equal(bytes.toString(), '# fixture only\n');
    assert.equal(createHash('sha256').update(bytes).digest('hex'), source.sourceDigest);
    assert.equal(work.buildId, queued[0].data.build.buildId);
    assert.equal(await h.database('repository_image_artifact_decisions').count().first().then(r => Number(Object.values(r!)[0])), 0);
    const { buildId, leaseId } = work;
    const attested = c.command(source);
    const complete = { action: 'complete' as const, buildId, leaseId, receipt: attested.receipt, proof: attested.proof };
    const earlyComplete = c.envelope(complete, h.clock());
    assert.equal((await h.sendController(earlyComplete)).status, 409); // ACK mandatory
    assert.ok(await h.database('repository_image_controller_nonces').where({ nonce: earlyComplete.nonce }).first());
    assert.equal((await h.sendController(c.envelope({ action: 'ack', buildId, leaseId: randomUUID() }, h.clock()))).status, 409);
    assert.equal((await h.sendController(c.envelope({ action: 'ack', buildId, leaseId }, h.clock()))).status, 200);
    assert.equal((await h.database('repository_image_build_requests').first()).recipe_base64, null);
    assert.equal((await h.sendController(earlyComplete)).status, 409); // Rejected signature cannot become valid after ACK.
    assert.equal((await h.database('repository_image_build_requests').first()).state, 'acked');
    assert.equal((await h.sendController(c.envelope({ ...complete, receipt: c.command(source, { artifactGenerationFence: 2 }).receipt }, h.clock()))).status, 409);
    assert.equal((await h.sendController(c.envelope(complete, h.clock()))).status, 200);
    assert.equal((await h.sendController(c.envelope(complete, h.clock()))).status, 409);
    assert.equal((await h.req('/build')).data.build.state, 'completed');
    assert.deepEqual((await h.req('/build/' + buildId + '/receipt')).data.receipt, attested.receipt);
    assert.deepEqual(await h.database('repository_image_artifact_decisions'), []);
    assert.equal((await h.req('/artifact-decision', attested)).status, 409);
    assert.equal((await h.req('/artifact-decision', { ...attested, buildId: randomUUID() })).status, 409);
    const alternate = imageObjects('alternate-output');
    const foreign = c.command(source, { artifactManifestDigest: alternate.manifestDigest, artifactImageId: alternate.imageId });
    assert.equal((await h.req('/artifact-decision', { ...foreign, buildId, proof: { ...foreign.proof, output: alternate.proof } })).status, 409);
    assert.equal((await h.req('/artifact-decision', { ...attested, buildId })).status, 200);
    assert.equal((await h.database('repository_image_artifact_decisions').first()).controller_build_id, buildId);
    assert.equal((await h.req('/artifact-decision', { ...attested, buildId, expectedGeneration: 1 })).status, 409);
  } finally { await h.close(); }
});

test('controller authentication fails closed for missing trust, wrong instance/path, body tamper, stale nonce, demo, and oversize', async () => {
  const h = await setup(); const c = controller();
  try {
    const envelope = c.envelope(claim, h.clock());
    assert.equal((await h.sendController(envelope)).status, 503);
    h.trust(c.trust);
    assert.equal((await h.sendController({ ...envelope, nonce: randomUUID() })).status, 403);
    assert.equal((await h.sendController({ ...envelope, command: { action: 'fail', buildId: randomUUID(), leaseId: randomUUID() } })).status, 403);
    assert.equal((await h.sendController(c.envelope(claim, h.clock(), { instanceScope: randomUUID() }))).status, 403);
    assert.equal((await h.sendController(c.envelope(claim, h.clock() - 120_001))).status, 403);
    assert.equal((await h.sendController(c.envelope({ action: 'fail', buildId: randomUUID(), leaseId: randomUUID() }, h.clock()))).status, 409);
    assert.equal((await h.sendController(envelope, CONTROLLER_PATH + '/')).status, 403);
    assert.equal((await h.sendController(envelope, CONTROLLER_PATH + '?other=yes')).status, 403);
    assert.equal((await h.sendController({ ...envelope, command: { action: 'claim', extra: 'x'.repeat(1_100_000) } })).status, 413);
    assert.equal((await h.sendController({ ...envelope, command: { action: 'claim', extra: 'unexpected' } })).status, 400);
    h.demo(true); assert.equal((await h.sendController(envelope)).status, 403); h.demo(false);
    assert.equal((await h.sendController(envelope)).status, 200);
    assert.equal((await h.sendController(envelope)).status, 409);
  } finally { await h.close(); }
  const limited = await setup(1);
  try {
    limited.trust(c.trust);
    assert.equal((await limited.sendController(c.envelope(claim, limited.clock()))).status, 200);
    assert.equal((await limited.sendController(c.envelope(claim, limited.clock()))).status, 429);
  } finally { await limited.close(); }
});

test('cancelled and timed-out work refuses late ACK and completion; operator retry uses a fresh lease', async () => {
  const h = await setup(); const c = controller();
  try {
    const source = await approvedSource(h); h.trust(c.trust);
    assert.equal((await queue(h, source)).status, 200);
    const work = (await h.sendController(c.envelope(claim, h.clock()))).data.build!;
    const { buildId, leaseId } = work;
    assert.equal((await h.req('/build', { action: 'cancel', buildId })).status, 200);
    assert.equal((await h.sendController(c.envelope({ action: 'ack', buildId, leaseId }, h.clock()))).status, 409);
    assert.equal((await queue(h, source)).status, 200);
    const next = (await h.sendController(c.envelope(claim, h.clock()))).data.build!;
    assert.notEqual(next.buildId, buildId); assert.notEqual(next.leaseId, leaseId);
    h.advance(120_001);
    assert.equal((await h.sendController(c.envelope({ action: 'ack', buildId: next.buildId, leaseId: next.leaseId }, h.clock()))).status, 409);
    assert.equal((await h.req('/build')).data.build.state, 'expired');
    assert.equal((await queue(h, source)).status, 200);
    const running = (await h.sendController(c.envelope(claim, h.clock()))).data.build!;
    const ack = { action: 'ack' as const, buildId: running.buildId, leaseId: running.leaseId };
    assert.equal((await h.sendController(c.envelope(ack, h.clock()))).status, 200);
    h.advance(30 * 60_000 + 1);
    const receipt = c.command(source);
    assert.equal((await h.sendController(c.envelope({ action: 'complete', buildId: running.buildId, leaseId: running.leaseId, receipt: receipt.receipt, proof: receipt.proof }, h.clock()))).status, 409);
    assert.equal((await h.req('/build')).data.build.state, 'expired');
    assert.ok((await h.database('repository_image_build_requests')).every(row => row.recipe_base64 === null && row.active_monitor === null));
  } finally { await h.close(); }
});

test('source revocation and durable admin demotion or repo disablement fence claims and output', async () => {
  for (const change of ['revoke', 'demote', 'disable', 'rotate'] as const) {
    const h = await setup(); const c = controller();
    try {
      const source = await approvedSource(h); h.trust(c.trust); assert.equal((await queue(h, source)).status, 200);
      if (change === 'revoke') assert.equal((await h.req('/decision', { action: 'revoke', expectedGeneration: 1 })).status, 200);
      if (change === 'demote') await h.database('instance_members').update({ role: 'member' });
      if (change === 'disable') await h.setMonitors([{ ...monitor, enabled: false }]);
      let signer = c;
      if (change === 'rotate') { signer = controller(); h.trust(signer.trust); }
      const result = await h.sendController(signer.envelope(claim, h.clock()));
      assert.equal(result.status, 200);
      assert.equal(result.data.build, null);
      const row = await h.database('repository_image_build_requests').first();
      assert.equal(row.state, 'cancelled'); assert.equal(row.recipe_base64, null);
    } finally { await h.close(); }
  }
  const h = await setup(); const c = controller();
  try {
    const source = await approvedSource(h); h.trust(c.trust); await queue(h, source);
    const { buildId, leaseId } = (await h.sendController(c.envelope(claim, h.clock()))).data.build!;
    assert.equal((await h.sendController(c.envelope({ action: 'ack', buildId, leaseId }, h.clock()))).status, 200);
    assert.equal((await h.req('/decision', { action: 'revoke', expectedGeneration: 1 })).status, 200);
    const attested = c.command(source);
    assert.equal((await h.sendController(c.envelope({ action: 'complete', buildId, leaseId, receipt: attested.receipt, proof: attested.proof }, h.clock()))).status, 409);
    assert.equal((await h.database('repository_image_build_requests').first()).receipt, null);
  } finally { await h.close(); }
});

test('rollback preserves controller replay protection and handoff history', async () => {
  const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  try {
    await upArtifact(database); await up(database); await down(database); await up(database);
    await database('repository_image_controller_nonces').insert({ instance_scope: randomUUID(), nonce: randomUUID(), expires_ms: 123 });
    await assert.rejects(down(database), /Cannot roll back/);
    assert.ok(await database('repository_image_controller_nonces').first());
  } finally { await database.destroy(); }
});

test('fresh claim proof denies revoked user access and branch drift; CAS denies changes during proof without disclosing bytes', async () => {
  for (const mode of ['revoked','source-drift','source-revoke-race','trust-race','cancel-race'] as const) {
    const h = await setup(); const c = controller();
    try {
      const source = await approvedSource(h); h.trust(c.trust);
      const queued = await queue(h, source); assert.equal(queued.status, 200);
      if (mode === 'revoked') h.repoAccess(false);
      if (mode === 'source-drift') h.fixture({ content: Buffer.from('new recipe') });
      if (mode === 'source-revoke-race') h.controllerProof(async () => { await h.req('/decision', { action: 'revoke', expectedGeneration: 1 }); });
      if (mode === 'trust-race') h.controllerProof(async () => { h.trust(controller().trust); });
      if (mode === 'cancel-race') h.controllerProof(async () => { await h.req('/build', { action: 'cancel', buildId: queued.data.build.buildId }); });
      const result = await h.sendController(c.envelope(claim, h.clock()));
      assert.ok([403,409].includes(result.status));
      assert.equal(result.data.build, undefined);
      assert.equal((await h.database('repository_image_build_requests').first()).lease_id, null);
    } finally { await h.close(); }
  }
});

test('two independently signed concurrent claims cannot receive the same recipe or distinct leases', async () => {
  const h = await setup(); const c = controller();
  try {
    const source = await approvedSource(h); h.trust(c.trust); assert.equal((await queue(h, source)).status, 200);
    const claims = await Promise.all([h.sendController(c.envelope(claim, h.clock())), h.sendController(c.envelope(claim, h.clock()))]);
    assert.equal(claims.filter(r => r.status === 200 && r.data.build).length, 1);
    assert.equal((await h.database('repository_image_build_requests').first()).state, 'claimed');
  } finally { await h.close(); }
});

test('cancelled or expired handoff tombstones prohibit direct pre-prepared fallback and stale generation receipts', async () => {
  const h = await setup(); const c = controller();
  try {
    const source = await approvedSource(h); h.trust(c.trust);
    const attested = c.command(source);
    const queued = await queue(h, source); const id = queued.data.build.buildId;
    assert.equal((await h.req('/artifact-decision', attested)).status, 409);
    assert.equal((await h.req('/artifact-decision', { ...attested, buildId: id })).status, 409);
    assert.equal((await h.req('/build', { action: 'cancel', buildId: id })).status, 200);
    assert.equal((await h.req('/artifact-decision', { ...attested, buildId: id })).status, 409);
    const retry = await queue(h, source); h.advance(60 * 60_000 + 1);
    assert.equal((await h.req('/build')).data.build.state, 'expired');
    assert.equal((await h.req('/artifact-decision', { ...attested, buildId: retry.data.build.buildId })).status, 409);
    assert.equal((await h.req('/decision', { action: 'approve', expectedGeneration: 1, sourceKey: source.sourceKey })).status, 200);
    const newGeneration = c.command(source, { sourceGeneration: 2 });
    assert.equal((await h.req('/artifact-decision', newGeneration)).status, 409);
    assert.deepEqual(await h.database('repository_image_artifact_decisions'), []);
  } finally { await h.close(); }
});

test('cancel wins a completion-proof race and completed results cannot cross source generations', async () => {
  for (const mode of ['cancel-race','generation-change'] as const) {
    const h = await setup(); const c = controller();
    try {
      const source = await approvedSource(h); h.trust(c.trust); assert.equal((await queue(h, source)).status, 200);
      const { buildId, leaseId } = (await h.sendController(c.envelope(claim, h.clock()))).data.build!;
      assert.equal((await h.sendController(c.envelope({ action: 'ack', buildId, leaseId }, h.clock()))).status, 200);
      const attested = c.command(source);
      if (mode === 'cancel-race') h.controllerProof(async () => {
        assert.equal((await h.req('/build', { action: 'cancel', buildId })).status, 200);
      });
      const result = await h.sendController(c.envelope({ action: 'complete', buildId, leaseId, receipt: attested.receipt, proof: attested.proof }, h.clock()));
      assert.equal(result.status, mode === 'cancel-race' ? 409 : 200);
      if (mode === 'generation-change') {
        assert.equal((await h.req('/decision', { action: 'approve', expectedGeneration: 1, sourceKey: source.sourceKey })).status, 200);
        assert.equal((await h.req('/artifact-decision', { ...c.command(source, { sourceGeneration: 2 }), buildId })).status, 409);
      }
      assert.equal((await h.req('/artifact-decision', { ...attested, buildId })).status, 409);
      assert.deepEqual(await h.database('repository_image_artifact_decisions'), []);
    } finally { await h.close(); }
  }
});

test('every newer request supersedes older completed receipts, including all active and terminal outcomes', async () => {
  for (const outcome of ['queued','claimed','acked','failed','cancelled','expired','completed'] as const) {
    const h = await setup(); const c = controller();
    try {
      const source = await approvedSource(h); h.trust(c.trust); assert.equal((await queue(h, source)).status, 200);
      const old = (await h.sendController(c.envelope(claim, h.clock()))).data.build!;
      assert.equal((await h.sendController(c.envelope({ action: 'ack', buildId: old.buildId, leaseId: old.leaseId }, h.clock()))).status, 200);
      const oldOutput = c.command(source);
      assert.equal((await h.sendController(c.envelope({ action: 'complete', buildId: old.buildId, leaseId: old.leaseId,
        receipt: oldOutput.receipt, proof: oldOutput.proof }, h.clock()))).status, 200);
      assert.equal((await h.req('/build/' + old.buildId + '/receipt')).status, 200);
      const queued = await queue(h, source); assert.equal(queued.status, 200); assert.notEqual(queued.data.build.buildId, old.buildId);
      const newerId = queued.data.build.buildId;
      async function refuseOld() {
        assert.equal((await h.req('/build/' + old.buildId + '/receipt')).status, 409);
        assert.equal((await h.req('/artifact-decision', { ...oldOutput, buildId: old.buildId })).status, 409);
        assert.equal((await h.req('/artifact-decision', oldOutput)).status, 409);
      }
      await refuseOld(); // supersession occurs when the next request is queued.
      if (outcome === 'cancelled') {
        assert.equal((await h.req('/build', { action: 'cancel', buildId: newerId })).status, 200);
      } else if (outcome === 'expired') {
        h.advance(60 * 60_000 + 1);
      } else if (outcome !== 'queued') {
        const newer = (await h.sendController(c.envelope(claim, h.clock()))).data.build!;
        if (outcome !== 'claimed') {
          assert.equal((await h.sendController(c.envelope({ action: 'ack', buildId: newer.buildId, leaseId: newer.leaseId }, h.clock()))).status, 200);
        }
        if (outcome === 'failed') {
          assert.equal((await h.sendController(c.envelope({ action: 'fail', buildId: newer.buildId, leaseId: newer.leaseId }, h.clock()))).status, 200);
        } else if (outcome === 'completed') {
          const alt = imageObjects('newest-output');
          const output = c.command(source, { artifactManifestDigest: alt.manifestDigest, artifactImageId: alt.imageId });
          const proof = { ...output.proof, output: alt.proof };
          assert.equal((await h.sendController(c.envelope({ action: 'complete', buildId: newer.buildId, leaseId: newer.leaseId,
            receipt: output.receipt, proof }, h.clock()))).status, 200);
          await refuseOld();
          assert.deepEqual((await h.req('/build/' + newerId + '/receipt')).data.receipt, output.receipt);
          assert.equal((await h.req('/artifact-decision', { ...oldOutput, buildId: newerId })).status, 409);
          assert.equal((await h.req('/artifact-decision', { ...output, proof, buildId: newerId })).status, 200);
          continue;
        }
      }
      assert.equal((await h.req('/build')).data.build.state, outcome);
      await refuseOld();
      assert.deepEqual(await h.database('repository_image_artifact_decisions'), []);
    } finally { await h.close(); }
  }
});
