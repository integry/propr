import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Request, Response } from 'express';
import knex from 'knex';
import Redis from 'ioredis-mock';
import { spritePoolKey } from '@propr/shared';
import { SpriteCredentialStore } from '../../core/src/agents/runtime/sprites/spriteCredentials.js';
import { checkRemoteRuntimeReadiness } from '../../core/src/agents/runtime/remoteRuntimeReadiness.js';
import type { AgentConfig } from '../../core/src/agents/types.js';
import { SpritesRuntime } from '../../core/src/agents/runtime/spritesRuntime.js';
import { AgentRunSpecBuilder, agentRunNetwork } from '../../core/src/agents/runtime/agentRunSpec.js';
import { WORKSPACE_TRANSPORT_SCRIPT } from '../../core/src/git/workspaceTransportScript.js';
import { FakeSprites } from '../../../test/helpers/fakeSprites.js';
import { createInstanceSpritesRoutes } from '../routes/instanceSpritesRoutes.js';
import { readTrackedSprites } from '../services/spritePoolStatus.js';

const A = 'synthetic-sprites-secret-a', B = 'synthetic-sprites-secret-b', ENV = 'synthetic-fallback-token';
test('Settings → SQLite → independent API and worker: same-account rotation and recovery use the right credentials', async t => {
  t.after(async () => { const core = await import('@propr/core'); await core.shutdownQueue(); await core.closeConnection(); });
  const dir = mkdtempSync(path.join(tmpdir(), 'sprite-credential-test-'));
  const conf = { client: 'better-sqlite3', connection: { filename: path.join(dir, 'test.sqlite') }, useNullAsDefault: true };
  const writer = knex(conf), reader = knex(conf);
  const env = { PROPR_INSTANCE_ID: 'test-credential', DATA_DIR: dir, PROPR_CREDENTIAL_ENCRYPTION_KEY: 'synthetic-root', SPRITES_TOKEN: ENV };
  const apiStore = new SpriteCredentialStore(writer, env);
  const workerStore = () => Promise.resolve(new SpriteCredentialStore(reader, env));
  t.after(async () => { await Promise.all([writer.destroy(), reader.destroy()]); rmSync(dir, { recursive: true, force: true }); });
  const migration = await import('../../core/src/db/migrations/20261114000000_plugin_installations.js');
  await migration.up(writer);
  await writer.schema.createTable('extension_instance_identity', t => { t.integer('id').primary(); t.string('instance_id'); });
  await writer('extension_instance_identity').insert({ id: 1, instance_id: 'test' });
  await writer.schema.createTable('instance_members', t => { t.string('github_user_id').primary(); t.string('role'); t.string('source').defaultTo('local'); });
  await writer('instance_members').insert({ github_user_id: '1', role: 'admin' });
  const listed: string[] = [], checked: string[] = [];
  const routes = createInstanceSpritesRoutes({ redis: { get: async () => null, set: async () => {} }, env,
    versions: { loadSpriteVersion: async () => 1, saveSpriteVersion: async () => true },
    credentials: async () => apiStore, readBusy: async () => 0, createProvider: token => ({ listAllSprites: async prefix => { listed.push(token); return token === 'too-narrow' ? [] : [{ name: prefix + 'existing' }]; }, deleteSprite: async () => {} }),
    probeToken: async token => { checked.push(token);
      if (token === 'invalid' || token === 'denied') throw Object.assign(new Error('never echo ' + A), { statusCode: token === 'invalid' ? 401 : 403 });
      if (token === 'offline') throw new Error('never echo ' + B);
      if (token === 'demote-while-checking') await writer('instance_members').where({ github_user_id: '1' }).update({ role: 'member' });
      return { organizationName: token === 'other-account' ? 'wrong-account' : 'acme', running: 1, runningLimit: 3 }; },
  });
  const call = async (handler: typeof routes.getSprites, token?: string | null, id = 1) => {
    let code = 200, json: Record<string, unknown> = {};
    const res = { status(value: number) { code = value; return this; }, json(value: Record<string, unknown>) { json = value; } } as unknown as Response;
    await handler({ user: { id: String(id), username: 'operator-' + id }, body: { token } } as Request, res);
    assert.doesNotMatch(JSON.stringify(json), /synthetic-(sprites|fallback)/);
    return { code, json };
  };
  const spec = new AgentRunSpecBuilder({ name: 'rotation', stdin: true, agentType: 'antigravity', image: 'test', network: agentRunNetwork('bridge'), user: '0:0',
    workspace: { hostPath: '/unused', containerPath: '/home/node/workspace', readOnly: false, mode: 'clone',
      clone: { remote: 'unused', baseRef: 'base', baseCommit: 'unused', branch: 'test', resultDir: '/tmp/propr-workspace-result', script: WORKSPACE_TRANSPORT_SCRIPT } },
  }).command('agy', '--version').build();
  assert.equal((await call(routes.getSprites)).json.tokenSource, 'environment');
  assert.equal(listed.at(-1), ENV);
  assert.equal((await call(routes.updateToken, A, 2)).code, 403); assert.deepEqual(checked, []);
  const pre = new FakeSprites(), legacyStarted = Promise.withResolvers<void>();
  pre.setup = sprite => { sprite.hold = true; void sprite.launched.promise.then(legacyStarted.resolve); };
  const lookup = (client: FakeSprites) => Object.assign(client, { getSprite: async (name: string) => {
    const sprite = client.created.find(value => value.name === name);
    if (!sprite) throw Object.assign(new Error('no such Sprite'), { statusCode: 404 }); return sprite as never;
  } });
  const legacySdk = async (token: string) => { assert.equal(token, ENV); return lookup(pre); };
  const originalWorker = new SpritesRuntime(legacySdk, env, undefined, { loadPackages: async () => [], credentials: workerStore });
  let legacyHandle = '';
  const envRun = originalWorker.start(spec, { executionAdmission: { runner: 'sprites', signal: new AbortController().signal,
    attach: async key => { legacyHandle = key; }, confirmHeld: async () => {} } });
  const envWait = envRun.wait();
  await Promise.race([legacyStarted.promise, envWait.then(() => { throw new Error('Legacy run ended before rotation'); })]);
  try {
    const savedAdmins = process.env.PROPR_ADMIN_USERS;
    process.env.PROPR_ADMIN_USERS = 'operator-8';
    try {
      assert.deepEqual((await call(routes.updateToken, A, 8)).json, { source: 'settings', organization: 'acme', free: 2 });
    } finally { if (savedAdmins === undefined) delete process.env.PROPR_ADMIN_USERS; else process.env.PROPR_ADMIN_USERS = savedAdmins; }
    assert.ok(legacyHandle && !legacyHandle.startsWith('pinned/'));
    const rebooted = new SpritesRuntime(legacySdk, env, undefined, { loadPackages: async () => [], credentials: workerStore });
    await rebooted.admission.removeExecution(legacyHandle);
    assert.equal((await envWait).exitCode, 137);
    await rebooted.close();
  } finally { await envRun.stop(); await envRun.release?.(); await originalWorker.close(); }
  const afterSave = await workerStore().then(s => s.current());
  assert.equal(afterSave.token, A);
  for (const [invalid, code] of [['invalid', 400], ['denied', 400], ['offline', 503], ['other-account', 409], ['too-narrow', 409]] as const) {
    assert.equal((await call(routes.updateToken, invalid)).code, code);
    assert.equal((await (await workerStore()).current()).token, A);
  }
  assert.equal((await call(routes.updateToken, 'demote-while-checking')).code, 403);
  assert.equal((await (await workerStore()).current()).token, A);
  await writer('instance_members').where({ github_user_id: '1' }).update({ role: 'admin' });
  assert.equal((await call(routes.getSprites)).json.tokenSource, 'settings');
  assert.equal(listed.at(-1), A);

  const first = new FakeSprites(), second = new FakeSprites();
  const started = Promise.withResolvers<void>();
  first.setup = sprite => { sprite.hold = true; void sprite.launched.promise.then(started.resolve); };
  // No inventory or real Redis/provider. Session recovery resolves names with the original client.
  const sdk = async (token: string) => {
    const client = token === A ? first : token === B ? second : undefined;
    assert.ok(client);
    return lookup(client);
  };
  const workerEnv = { ...env, SPRITES_TOKEN: undefined };
  const withoutEnvToken = async () => new SpriteCredentialStore(reader, workerEnv);
  const runtime = new SpritesRuntime(sdk, workerEnv, undefined, { loadPackages: async () => [], credentials: withoutEnvToken });
  let handle = '';
  const run = runtime.start(spec, { executionAdmission: { runner: 'sprites', signal: new AbortController().signal,
    attach: async key => { handle = key; }, confirmHeld: async () => {} } });
  const waiting = run.wait();
  await Promise.race([started.promise, waiting.then(() => { throw new Error('Run ended before rotation'); })]);
  try {
    assert.match(handle, /^pinned\//); assert.doesNotMatch(handle, /synthetic/);
    const identity = await runtime.admission.identity();
    assert.equal((await call(routes.updateToken, B)).code, 200);
    assert.equal(await runtime.admission.identity(), identity);
    assert.equal((await call(routes.getSprites)).json.tokenSource, 'settings'); assert.equal(listed.at(-1), B);
    const newRun = runtime.start(spec);
    assert.equal((await newRun.wait()).exitCode, 0); await newRun.release?.();
    assert.equal(second.created.length, 1);
    await assert.rejects((await workerStore()).recover(handle, async token => {
      assert.equal(token, A);
      throw new Error('Provider refused synthetic secret ' + A);
    }), error => error instanceof Error && /could not confirm/i.test(error.message) && !error.message.includes(A));
    const used: string[] = [];
    // A replacement worker has no cached clients or run handles.
    const recovery = new SpritesRuntime(async token => { used.push(token); return sdk(token); }, workerEnv, undefined, { loadPackages: async () => [], credentials: withoutEnvToken });
    await recovery.admission.removeExecution(handle);
    await recovery.admission.confirmExecutionGone(handle);
    assert.deepEqual(used, [A]); assert.equal((await waiting).exitCode, 137);
    await run.release?.();
    assert.ok(first.deleted.includes(first.created[0].name), 'superseded pool deletes its own Sprite');
    assert.ok(!first.deleted.includes(second.created[0].name), 'old credential never deletes B’s Sprite');
    const restarted = await workerStore();
    await assert.rejects(restarted.attach('failed-attach', B, new AbortController().signal, async () => { throw new Error('Ledger unavailable'); }), /Ledger unavailable/);
    await restarted.recover('pinned/failed-attach', async () => assert.fail('No workload was launched'));
    await assert.rejects(restarted.attach('cancelled-attach', B, AbortSignal.abort(), async () => assert.fail('A cancelled attach cannot launch')));
    await restarted.recover('pinned/cancelled-attach', async () => assert.fail());
    // Decryption errors cannot downgrade to an environment token.
    const wrongRoot = new SpriteCredentialStore(reader, { ...env, PROPR_CREDENTIAL_ENCRYPTION_KEY: 'unrelated-synthetic-key' });
    await assert.rejects(wrongRoot.current(), /unavailable/);
    await assert.rejects(restarted.recover('pinned/nonexistent', async () => assert.fail()), /unavailable/);
    await recovery.close();
    assert.equal((await call(routes.updateToken, null)).json.source, 'environment');
    assert.equal((await restarted.current()).token, ENV);
    const rows = await writer('plugin_secrets').select('*'), audit = await writer('plugin_audit').select('*');
    assert.doesNotMatch(JSON.stringify([...rows, ...audit]), /synthetic-(sprites|fallback)/);
    assert.deepEqual(audit.map(r => r.action), ['set_token', 'set_token', 'clear_token']);
  } finally { await run.stop(); await run.release?.(); await runtime.close(); }
});


test('Settings repairs a refused token or changed fallback without trusting a different org, pool or legacy credential', async t => {
  const sqlite = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => sqlite.destroy());
  const migration = await import('../../core/src/db/migrations/20261114000000_plugin_installations.js');
  await migration.up(sqlite);
  await sqlite.schema.createTable('extension_instance_identity', table => { table.integer('id').primary(); table.string('instance_id'); });
  await sqlite('extension_instance_identity').insert({ id: 1, instance_id: 'test-recovery' });
  await sqlite.schema.createTable('instance_members', table => { table.string('github_user_id').primary(); table.string('role'); table.string('source').defaultTo('local'); });
  await sqlite('instance_members').insert({ github_user_id: '1', role: 'admin' });
  const dir = mkdtempSync(path.join(tmpdir(), 'sprite-recovery-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const F = 'synthetic-fallback-new', WRONG = 'synthetic-fallback-wrong';
  const env = { PROPR_INSTANCE_ID: 'test-recovery', DATA_DIR: dir, PROPR_CREDENTIAL_ENCRYPTION_KEY: 'synthetic-root', SPRITES_TOKEN: ENV as string | undefined };
  const writer = new SpriteCredentialStore(sqlite, env);
  const workerEnv = { ...env };
  const worker = new SpriteCredentialStore(sqlite, workerEnv);
  const refused = new Set([ENV]);
  let outage: string | undefined, hidden: string | undefined, tracked: string[] = [], redisUnavailable = false;
  const checks: string[] = [], lists: string[] = [];
  const key = spritePoolKey(env.PROPR_INSTANCE_ID);
  const marker = createHash('sha256').update(key).digest('hex').slice(0, 16);
  const prefix = 'propr-' + marker + '-';
  const redis = new Redis({ port: 9155 });
  t.after(() => redis.disconnect());
  await redis.set(key + ':deployment', marker);
  const accountFor = async (names: string[]) => {
    tracked = names;
    await redis.del(key + ':runners');
    await redis.hset(key, 'generation', 'synthetic-current', 'size', names.length);
    for (const name of names) await redis.hset(key + ':runners', name, 'inUse');
  };
  await accountFor([]);
  const evalRedis = { eval: (script: string, opts: { keys: string[]; arguments: string[] }) =>
    redis.eval(script, opts.keys.length, ...opts.keys, ...opts.arguments) };
  const unavailable = (token: string) => {
    if (outage === token) throw new Error('upstream untrusted body with ' + token);
    if (refused.has(token)) throw new Error('Failed to list sprites (status 403): untrusted body with ' + token);
  };
  const routes = createInstanceSpritesRoutes({
    env, credentials: async () => writer, redis,
    versions: { loadSpriteVersion: async () => 1, saveSpriteVersion: async () => true }, readBusy: async () => 0,
    readTrackedSprites: async (actualKey, actualPrefix) => {
      assert.equal(actualKey, key);
      assert.equal(actualPrefix, prefix);
      if (redisUnavailable) throw new Error('untrusted inventory error with ' + A);
      return readTrackedSprites(evalRedis, actualKey, actualPrefix);
    },
    probeToken: async token => { checks.push(token); unavailable(token); return { organizationName: token === WRONG ? 'other-org' : 'right-org' }; },
    createProvider: token => ({ listAllSprites: async actualPrefix => {
      lists.push(token);
      assert.equal(actualPrefix, prefix);
      unavailable(token);
      return token === hidden ? [] : tracked.map(name => ({ name }));
    }, deleteSprite: async () => assert.fail('Credential recovery must not delete Sprites') }),
  });
  const call = async (handler: typeof routes.getSprites, token?: string | null, id = 1) => {
    let code = 200, json: Record<string, unknown> = {};
    const res = { status(value: number) { code = value; return this; }, json(value: Record<string, unknown>) { json = value; } } as unknown as Response;
    await handler({ user: { id: String(id), username: 'operator-' + id }, body: { token } } as Request, res);
    assert.doesNotMatch(JSON.stringify(json), /synthetic-(sprites|fallback)/);
    return { code, json };
  };
  const update = (token: string | null, id?: number) => call(routes.updateToken, token, id);
  const setEnv = (token: string | undefined) => { env.SPRITES_TOKEN = token; workerEnv.SPRITES_TOKEN = token; };
  const currentToken = async () => (await worker.current()).token;

  // A new token alone cannot establish the unknown previous environment account.
  const unknown = await update(A);
  assert.equal(unknown.code, 409);
  assert.match(String(unknown.json.error), /previous environment token and its organization is unknown/);
  refused.delete(ENV);
  assert.equal((await update(A)).code, 200);
  const identity = (await worker.current()).identity;
  await worker.attach('test-run-a', A, new AbortController().signal, async handle => { assert.equal(handle, 'pinned/test-run-a'); });

  refused.add(A);
  await accountFor([prefix + 'held']);
  assert.equal((await update(WRONG)).code, 409);
  assert.equal((await update(A)).code, 400);
  outage = B;
  assert.equal((await update(B)).code, 503);
  outage = A; // an outage (not explicit refusal) must not enable recovery mode
  assert.equal((await update(B)).code, 503);
  outage = undefined;
  hidden = B;
  assert.equal((await update(B)).code, 409);
  hidden = undefined;
  redisUnavailable = true;
  assert.equal((await update(B)).code, 503);
  redisUnavailable = false;
  await redis.del(key + ':runners');
  assert.equal((await update(B)).code, 503, 'lost inventory is not an empty pool');
  await redis.del(key, key + ':deployment');
  assert.equal((await update(B)).code, 503, 'a completely missing pool cannot be assumed empty with a dead token');
  await redis.set(key + ':deployment', marker);
  await accountFor(tracked);
  await redis.hset(key, 'recoverAfter', 0);
  assert.equal((await update(B)).code, 503, 'readiness must wait for inventory recovery, even past the recovery deadline');
  await redis.hdel(key, 'recoverAfter');
  await redis.hset(key, 'create:' + prefix + 'pending', 9999999999);
  assert.equal((await update(B)).code, 409, 'an outstanding create name must be visible too');
  await redis.hdel(key, 'create:' + prefix + 'pending');
  assert.equal(await currentToken(), A);
  assert.equal((await update(B)).code, 200);
  assert.equal(await redis.hget(key + ':runners', tracked[0]), 'inUse');
  assert.equal(await currentToken(), B);
  assert.equal((await worker.current()).identity, identity);
  await assert.rejects(worker.recover('pinned/test-run-a', async (token, raw) => {
    assert.equal(token, A);
    assert.equal(raw, 'test-run-a');
    unavailable(token);
  }), /original Sprite credential/);
  let retried = false;
  await assert.rejects(worker.recover('pinned/test-run-a', async token => { retried = true; unavailable(token); }), /original Sprite credential/);
  assert.equal(retried, true, 'refusal must not produce a successful cleanup tombstone');

  // Refused saved token can clear to a verified same-org fallback, not to
  // an unverified empty pool or a provider/account mismatch.
  refused.add(B);
  setEnv(undefined);
  assert.equal((await update(null)).code, 409);
  setEnv(WRONG);
  assert.equal((await update(null)).code, 409);
  setEnv(ENV);
  assert.equal((await update(null)).json.source, 'environment');
  assert.equal(await currentToken(), ENV);

  setEnv(undefined);
  assert.equal((await call(routes.getSprites)).json.fallbackChanged, 'removed');
  hidden = B;
  refused.delete(B);
  assert.equal((await update(B)).code, 409, 'removing the env does not bypass tracked inventory checks');
  assert.equal((await update(null)).code, 409);
  hidden = undefined;
  assert.equal(await currentToken(), undefined);

  // The old environment is no longer available. Reject before using the new
  // env for either launches or legacy cleanup, even after repairing Settings.
  setEnv(F);
  assert.equal(await currentToken(), undefined);
  const listBefore = lists.length;
  assert.equal((await call(routes.getSprites)).json.fallbackChanged, 'changed');
  assert.equal(lists.length, listBefore);
  await assert.rejects(worker.recover('unprefixed-run', async () => assert.fail('Wrong environment credential')), /Original environment credential unavailable/);
  const beforeUnauthorized = checks.length;
  assert.equal((await update(null, 2)).code, 403);
  assert.equal(checks.length, beforeUnauthorized);
  assert.equal((await update(null)).json.source, 'environment');
  assert.equal(await currentToken(), F);
  assert.equal((await new SpriteCredentialStore(sqlite, workerEnv).current()).token, F);
  await assert.rejects(worker.recover('unprefixed-run', async () => assert.fail('Wrong environment credential')), /Original environment credential unavailable/);

  // Clear a healthy, drained settings-only pool, then add a first env token.
  assert.equal((await update('synthetic-sprites-secret-c')).code, 200);
  await accountFor([]);
  await redis.del(key, key + ':deployment');
  setEnv(undefined);
  assert.equal((await update(null)).json.source, 'none', 'successful old-token listing proves empty before the first pool starts');
  setEnv(WRONG);
  assert.equal((await update(null)).code, 409);
  assert.equal(await currentToken(), undefined);
  setEnv(F);
  assert.equal((await call(routes.getSprites)).json.fallbackChanged, 'changed');
  assert.equal((await update(null)).json.source, 'environment');
  assert.equal(await currentToken(), F);
  assert.equal((await worker.current()).identity, identity);
  assert.doesNotMatch(JSON.stringify(await sqlite('plugin_audit')), /synthetic-(sprites|fallback)/);
});

test('Sprites readiness never relays opaque tokens echoed in an SDK error', async () => {
  for (const status of [401, 403, 502]) {
    const probe = await checkRemoteRuntimeReadiness({ type: 'pi' } as AgentConfig, 'sprites', { SPRITES_TOKEN: A }, {
      listSprites: async token => { throw new Error(`Failed to list sprites (status ${status}): ${token}`); },
    });
    assert.equal(probe?.ready, false);
    assert.doesNotMatch(probe?.error ?? '', /synthetic-sprites-secret/);
    assert.match(probe?.error ?? '', status === 502 ? /retry/i : /refused the configured token/i);
  }
});
