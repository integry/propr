import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { after, test } from 'node:test';
import { activeDotOAuthRegistrationIds, closeConnection } from '@propr/core';
import { dotOAuthRegistrationKind, dotWorkerResource, McpStore, type McpConfig } from '@propr/core/mcp';
import { DOT_OAUTH_REGISTRATION_KIND, MAX_DOT_OAUTH_REGISTRATIONS } from '@propr/shared';
import { recordDotWorkerPoll } from '../mcp/dotWorkerPolling.js';
import { observeOAuthSetup, readDotSetupChecklist } from '../services/dotSetupChecklist.js';
import { admin, call, fixture, repo, tool, type Tokens } from './dotWorkerOAuth.fixture.js';

after(closeConnection);

async function seedConnections(f: Awaited<ReturnType<typeof fixture>>, config: McpConfig, {
  count, prefix, markerKind = dotOAuthRegistrationKind(config), liveRefresh = true,
}: { count: number; prefix: string; markerKind?: string; liveRefresh?: boolean }) {
  const expiresAt = Date.now() + 60_000;
  await f.database.transaction(async tx => {
    const store = new McpStore(tx, config.encryptionKey);
    for (let i = 0; i < count; i++) {
      const id = `${prefix}-${i}`;
      const scopes = ['dot-worker'];
      const ownerId = admin.id;
      const clientId = f.client.client_id;
      const refreshId = createHash('sha256').update(id).digest('hex');
      await store.put('grant', id, { id, ownerId, clientId, instanceId: config.instanceId,
        resource: dotWorkerResource(config.origin), scopes, expiresAt, revoked: false });
      if (liveRefresh) {
        await store.put('refresh', refreshId, { grantId: id, clientId, scopes, expiresAt, used: false }, { expiresAt });
      }
      await store.put(markerKind, id, { ownerId, refreshId }, { expiresAt });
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
  const check = () => readDotSetupChecklist(f.redis as never, async () => config, registration,
    setup => observeOAuthSetup(setup, f.database));
  await recordDotWorkerPoll(f.redis as never, f.config, legacy, repo);
  const legacyKey = [...f.marked.keys()][0];
  const bearer: Tokens = await f.connect();
  assert.equal((await check()).dotSetupChecks.workerPolling, 'verified', 'legacy/combined field remains compatible');
  assert.equal((await check()).dotWorkerSetup?.oauthPolling, 'not_seen');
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
});
