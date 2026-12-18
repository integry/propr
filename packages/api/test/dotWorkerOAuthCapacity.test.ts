import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import { activeDotOAuthRegistrationIds, closeConnection } from '@propr/core';
import { dotOAuthRegistrationKind, dotWorkerResource, McpStore, type McpConfig } from '@propr/core/mcp';
import { DOT_OAUTH_REGISTRATION_KIND, MAX_DOT_OAUTH_REGISTRATIONS } from '@propr/shared';
import { recordDotWorkerPoll } from '../mcp/dotWorkerPolling.js';
import { observeOAuthSetup, readDotSetupChecklist } from '../services/dotSetupChecklist.js';
import { admin, call, fixture, repo, secondAdmin, tool, toolValue, type Tokens } from './dotWorkerOAuth.fixture.js';

after(closeConnection);

async function seedConnections(f: Awaited<ReturnType<typeof fixture>>, config: McpConfig, {
  count, prefix, markerKind = dotOAuthRegistrationKind(config), liveRefresh = true, ownerId = admin.id,
}: { count: number; prefix: string; markerKind?: string; liveRefresh?: boolean; ownerId?: string }) {
  const expiresAt = Date.now() + 60_000;
  await f.database.transaction(async tx => {
    const store = new McpStore(tx, config.encryptionKey);
    for (let i = 0; i < count; i++) {
      const id = `${prefix}-${i}`;
      const scopes = ['dot-worker'];
      const clientId = f.client.client_id;
      const refreshId = createHash('sha256').update(id).digest('hex');
      await store.put('grant', id, { id, ownerId, clientId, instanceId: config.instanceId,
        resource: dotWorkerResource(config.origin), scopes, expiresAt, revoked: false });
      if (liveRefresh) {
        await store.put('refresh', refreshId, { grantId: id, clientId, scopes, expiresAt, used: false }, { expiresAt });
      }
      await store.put(markerKind, id, { ownerId, refreshId, generation: randomUUID() }, { expiresAt });
    }
  });
}

test('obsolete and stale grants cannot hide readiness, consume capacity, or prevent a current reconnect', async t => {
  const f = await fixture(t);
  const old = { ...f.config, origin: 'https://prior-fixture.invalid', instanceId: 'prior-fixture-instance', encryptionKey: randomBytes(32) };
  await seedConnections(f, old, { count: MAX_DOT_OAUTH_REGISTRATIONS, prefix: '!prior-partition' });
  await seedConnections(f, old, { count: MAX_DOT_OAUTH_REGISTRATIONS, prefix: '!prior-flat', markerKind: DOT_OAUTH_REGISTRATION_KIND });
  assert.deepEqual(await activeDotOAuthRegistrationIds(f.database), []);
  const tokens = await f.connect();
  const id = (await f.workerOAuth.verifyAccessToken(tokens.access_token)).extra.grantId;

  await seedConnections(f, f.config, { count: MAX_DOT_OAUTH_REGISTRATIONS + 2, prefix: '!unusable', liveRefresh: false });
  assert.deepEqual(await activeDotOAuthRegistrationIds(f.database), [id], 'valid rows after a full stale page are still visible');

  await seedConnections(f, f.config, { count: MAX_DOT_OAUTH_REGISTRATIONS - 2, prefix: 'live' });
  const code = async () => f.redirectValue(await f.approve(await f.pending())).searchParams.get('code')!;
  const codes = [await code(), await code()];
  const exchanges = await Promise.all(codes.map(value => f.exchange(value)));
  assert.deepEqual(exchanges.map(response => response.status).sort(), [200, 400], 'concurrent exchange must respect current live capacity');
  assert.equal((await activeDotOAuthRegistrationIds(f.database)).length, MAX_DOT_OAUTH_REGISTRATIONS);
  assert.equal((await f.database('mcp_records').where({ kind: dotOAuthRegistrationKind(f.config) })
    .andWhereRaw('?? GLOB ?', ['id', '!unusable-*']).select('id')).length, 0, 'successful current exchange pruned only unusable witnesses');
  const capacityHeld = await f.refresh(tokens);
  assert.equal(capacityHeld.status, 200, 'existing grant can renew at capacity without a new slot');

  const loser = codes[exchanges.findIndex(response => response.status === 400)];
  await f.workerOAuth.revokeGrant(id);
  assert.equal((await f.exchange(loser)).status, 200, 'an approved code can retry after a slot has genuinely freed');
  assert.equal((await activeDotOAuthRegistrationIds(f.database)).length, MAX_DOT_OAUTH_REGISTRATIONS);
});

test('an actual legacy poll does not verify the OAuth checklist step', async t => {
  const f = await fixture(t);
  const legacy = { id: 'legacy-worker', tokenSha256: 'a'.repeat(64), repositories: [repo] };
  const config = { status: 'verified' as const, endpoint: f.config, config: f.config };
  const registration = async () => ({ status: 'configured' as const, eligible: [{ worker: legacy, repositories: [repo] }] });
  const check = () => readDotSetupChecklist(f.redis as never, { readMcp: async () => config, readRegistration: registration,
    readOAuth: setup => observeOAuthSetup(setup, f.database) });
  await recordDotWorkerPoll(f.redis as never, f.config, legacy, repo);
  const legacyKey = [...f.marked.keys()][0];
  const bearer: Tokens = await f.connect();
  assert.equal((await check()).dotSetupChecks.workerPolling, 'verified', 'legacy/combined field remains compatible');
  assert.equal((await check()).dotWorkerSetup?.oauthPolling, 'not_seen');
  assert.equal((await check()).dotWorkerSetup?.lastOAuthPollAt, null, 'legacy presence never populates the OAuth time');
  await tool(f, bearer.access_token, 'claim_dot_work');
  assert.equal((await check()).dotWorkerSetup?.oauthPolling, 'recent');
  const oauthKey = [...f.marked.keys()].find(key => key !== legacyKey)!;
  f.marked.get(oauthKey)!.expiresAt = Date.now() - 1;
  assert.equal((await check()).dotWorkerSetup?.oauthPolling, 'not_seen', 'an expired OAuth marker is not evidence');
  await tool(f, bearer.access_token, 'claim_dot_work');
  assert.equal((await check()).dotWorkerSetup?.oauthPolling, 'recent');
  await f.workerOAuth.revokeGrant((await f.workerOAuth.verifyAccessToken(bearer.access_token)).extra.grantId);
  assert.equal((await call(f, bearer.access_token, 'tools/list')).status, 401);
  const revoked = await check();
  assert.equal(revoked.dotSetupChecks.workerPolling, 'verified');
  assert.equal(revoked.dotWorkerSetup?.oauthPolling, 'not_seen');
  assert.equal(revoked.dotWorkerSetup?.lastOAuthPollAt, undefined, 'revoked timestamps are hidden');
});

test('a pruned worker cannot resume on repromotion until it reacquires a slot and receives new access', async t => {
  const f = await fixture(t);
  const original = await f.connect();
  const check = () => readDotSetupChecklist(f.redis as never, { readMcp: async () => ({ status: 'verified', endpoint: f.config, config: f.config }),
    readRegistration: async () => ({ status: 'worker_not_configured', eligible: [] }),
    readOAuth: setup => observeOAuthSetup(setup, f.database) });
  const originalId = (await f.workerOAuth.verifyAccessToken(original.access_token)).extra.grantId;
  await seedConnections(f, f.config, { count: MAX_DOT_OAUTH_REGISTRATIONS - 1, prefix: 'next-owner', ownerId: secondAdmin.id });
  await f.queue.enqueue({ id: randomUUID(), repository: repo, kind: 'analyze', model: 'synthetic-model',
    baseSha: 'a'.repeat(40), prompt: 'Read a harmless local synthetic fixture.', expiresAt: Date.now() + 60_000 });
  const { assignment } = toolValue(await tool(f, original.access_token, 'claim_dot_work'));
  const lease = { id: assignment.id, repository: repo, lease: assignment.lease };
  const polledAt = (await check()).dotWorkerSetup?.lastOAuthPollAt;
  assert.ok(polledAt);
  const rotate = await f.refresh(original);
  assert.equal(rotate.status, 200);
  const proactive: Tokens = await rotate.json();
  assert.ok(toolValue(await tool(f, proactive.access_token, 'heartbeat_dot_work', lease)).leaseExpiresAt);
  assert.ok(toolValue(await tool(f, original.access_token, 'heartbeat_dot_work', lease)).leaseExpiresAt,
    'normal rotation keeps the active admission and does not interrupt already-issued access');
  assert.equal((await check()).dotWorkerSetup?.lastOAuthPollAt, polledAt, 'routine refresh and heartbeat preserve last claim evidence');

  const owner = f.database('instance_members').where({ github_user_id: admin.id });
  await owner.update({ role: 'member' });
  assert.equal((await call(f, proactive.access_token, 'tools/list')).status, 401);
  const replacement = await f.connect({ 'X-Fixture-Role': 'second-admin' });
  const replacementId = (await f.workerOAuth.verifyAccessToken(replacement.access_token)).extra.grantId;
  assert.equal((await activeDotOAuthRegistrationIds(f.database)).length, MAX_DOT_OAUTH_REGISTRATIONS);
  assert.equal(await f.database('mcp_records').where({ kind: dotOAuthRegistrationKind(f.config), id: originalId }).first(), undefined);

  await owner.update({ role: 'admin' });
  assert.equal((await call(f, proactive.access_token, 'tools/list')).status, 401);
  assert.equal((await f.refresh(proactive)).status, 400, 'a still-live refresh cannot bypass the full current slot limit');
  assert.equal((await call(f, replacement.access_token, 'tools/list')).status, 200);
  await f.workerOAuth.revokeGrant(replacementId);
  const reacquired = await f.refresh(proactive);
  assert.equal(reacquired.status, 200, await reacquired.clone().text());
  const successor: Tokens = await reacquired.json();
  assert.equal((await f.workerOAuth.verifyAccessToken(successor.access_token)).extra.grantId, originalId);
  assert.equal((await call(f, proactive.access_token, 'tools/list')).status, 401, 'previous admission stays invalid after recovery');
  assert.ok(toolValue(await tool(f, successor.access_token, 'heartbeat_dot_work', lease)).leaseExpiresAt,
    'a legitimate successor for the same grant keeps its still-active lease');
  assert.equal((await check()).dotWorkerSetup?.lastOAuthPollAt, null, 'a reacquired slot cannot inherit the old generation timestamp');
});
