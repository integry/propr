import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, test } from 'node:test';
import { closeConnection, CredentialBroker, shutdownQueue, writeCredentialStoreFiles, type AgentConfig } from '@propr/core';
import { getManagedAgentConfigPath } from '@propr/shared';
import { clearFixtureLoginRows, loginDatabase, readLoginDatabase } from '../../../test/fixtures/openCodeLogin.js';
import { remoteCredentialProblem, resolveAgentCredentialStores, setAgentPastedCredential, storeReturnedLoginFiles } from '../services/agentCredentialStore.js';
import { openCodeLoginWrites } from '../services/agentOpenCodeLoginStore.js';

const env = ['PROPR_MANAGED_CREDENTIALS_DIR', 'PROPR_AGENT_CREDENTIAL_RUN_DIR', 'HOST_OPENCODE_DATA_DIR'] as const;
const previous = env.map(key => process.env[key]);
let scratch: string;

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-opencode-relogin-'));
  process.env.PROPR_MANAGED_CREDENTIALS_DIR = scratch;
  process.env.PROPR_AGENT_CREDENTIAL_RUN_DIR = path.join(scratch, '.propr-runs');
  delete process.env.HOST_OPENCODE_DATA_DIR;
});
afterEach(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
  for (const [index, key] of env.entries()) {
    if (previous[index] === undefined) delete process.env[key];
    else process.env[key] = previous[index];
  }
});
after(async () => { await shutdownQueue(); await closeConnection(); });

function agent(managed = true, id = 'mock-opencode'): AgentConfig {
  return {
    id, type: 'opencode', alias: 'opencode', enabled: true, supportedModels: ['model'],
    configPath: managed ? getManagedAgentConfigPath(id, 'opencode') : path.join(scratch, 'owned-by-user', '.config', 'opencode'),
  };
}

const legacy = { store: 'data' as const, path: 'auth.json', content: Buffer.from('{"example":{"type":"api","key":"fixture-legacy"}}') };
const modern = () => ({ store: 'data' as const, path: 'opencode.db', content: loginDatabase('example') });
const databasePath = (root: string) => path.join(root, 'opencode.db');

function brokerOutputs(root: string) {
  const broker = new CredentialBroker({ lock: { lockRoot: path.join(scratch, 'test-locks') } });
  return broker.materialize([{ id: 'opencode-data', provider: 'opencode', store: 'data', canonicalRoot: root }]).stores[0];
}

test('managed pasted credentials give way to a fresh remote 2.x login without deleting legacy files', async () => {
  const instance = agent();
  const root = resolveAgentCredentialStores(instance).data!;
  await setAgentPastedCredential(instance, 'opencode-auth-json', legacy.content.toString('utf8'));
  const json = fs.readFileSync(path.join(root, 'auth.json'));
  fs.writeFileSync(path.join(root, 'account.json'), '{"fixture":1}');
  const broker = new CredentialBroker({ lock: { lockRoot: path.join(scratch, '.propr-runs', '.locks') } });
  const olderRun = broker.materialize([{ id: 'old', provider: 'opencode', store: 'data', canonicalRoot: root }]);
  assert.equal(await storeReturnedLoginFiles(instance, [modern()]), 1);
  const oldRefresh = await broker.commit(olderRun, [
    { storeId: 'old', path: 'auth.json', content: Buffer.from('{"example":{"type":"api","key":"fixture-old-refresh"}}'), mtimeMs: Date.now() },
    { storeId: 'old', path: 'account.json', content: Buffer.from('{"fixture":2}'), mtimeMs: Date.now() },
  ]);
  assert.deepEqual(oldRefresh.map(entry => entry.outcome), ['kept-canonical', 'kept-canonical']);
  assert.deepEqual(readLoginDatabase(fs.readFileSync(databasePath(root)), 'SELECT integration_id FROM credential'), [{ integration_id: 'example' }]);
  assert.deepEqual(fs.readFileSync(path.join(root, 'auth.json')), json);
  assert.equal(fs.readFileSync(path.join(root, 'account.json'), 'utf8'), '{"fixture":1}');
  assert.equal(await remoteCredentialProblem(instance), undefined);
  const staged = brokerOutputs(root);
  assert.deepEqual(staged.files.map(file => file.path), ['opencode.db']);
  assert.deepEqual(staged.outputs, ['opencode.db']);

  clearFixtureLoginRows(databasePath(root));
  assert.deepEqual(brokerOutputs(root).files, []);
  assert.match((await remoteCredentialProblem(instance)) ?? '', /No credentials/);
  assert.deepEqual(fs.readFileSync(path.join(root, 'auth.json')), json);
});

test('a managed 1.x login and its empty logout state can both be signed in on 2.x', async () => {
  for (const loggedOut of [false, true]) {
    const instance = agent(true, loggedOut ? 'legacy-logged-out' : 'legacy-logged-in');
    const root = resolveAgentCredentialStores(instance).data!;
    assert.equal(await storeReturnedLoginFiles(instance, [legacy]), 1);
    if (loggedOut) fs.writeFileSync(path.join(root, 'auth.json'), '{}');
    const before = fs.readFileSync(path.join(root, 'auth.json'));
    assert.equal(await storeReturnedLoginFiles(instance, [modern()]), 1);
    assert.deepEqual(fs.readFileSync(path.join(root, 'auth.json')), before);
    assert.deepEqual(brokerOutputs(root).files.map(file => file.path), ['opencode.db']);
  }
});

test('the 2.x re-login leaves an unmanaged legacy store untouched', async () => {
  const instance = agent(false);
  const root = resolveAgentCredentialStores(instance).data!;
  const auth = path.join(root, 'auth.json');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(auth, legacy.content);
  await assert.rejects(storeReturnedLoginFiles(instance, [modern()]), /Existing OpenCode store left unchanged/);
  assert.deepEqual(fs.readFileSync(auth), legacy.content);
  assert.equal(fs.existsSync(databasePath(root)), false);
  assert.equal(await remoteCredentialProblem(instance), undefined, 'the legacy login is still available');
});

test('unknown legacy contents are not superseded and an incomplete modern login saves nothing', async () => {
  const instance = agent();
  const root = resolveAgentCredentialStores(instance).data!;
  await storeReturnedLoginFiles(instance, [legacy]);
  const auth = path.join(root, 'auth.json');
  await assert.rejects(
    storeReturnedLoginFiles(instance, [{ ...modern(), content: loginDatabase('example', { empty: true }) }]), /no usable login/,
  );
  for (const bad of [Buffer.alloc(0), Buffer.from('{'), Buffer.from('{"fixture":{"unexpected":true}}')]) {
    fs.writeFileSync(auth, bad);
    await assert.rejects(storeReturnedLoginFiles(instance, [modern()]), /Existing OpenCode store left unchanged/);
    assert.deepEqual(fs.readFileSync(auth), bad);
    assert.equal(fs.existsSync(databasePath(root)), false);
  }
});

test('an independently changed legacy login or newly written DB wins before managed re-login publication', async () => {
  const instance = agent();
  const root = resolveAgentCredentialStores(instance).data!;
  await storeReturnedLoginFiles(instance, [legacy]);
  const auth = path.join(root, 'auth.json'), db = databasePath(root);
  const replacement = Buffer.from('{"example":{"type":"api","key":"fixture-updated"}}');
  const lock = { lockRoot: path.join(scratch, 'test-locks') };
  const writes = () => openCodeLoginWrites(root, [modern()], { managed: true });
  await assert.rejects(writeCredentialStoreFiles(root, writes, {
    lock, onBeforePublish: () => { fs.writeFileSync(auth, replacement); },
  }), /legacy login changed before saving/);
  assert.deepEqual(fs.readFileSync(auth), replacement);
  assert.equal(fs.existsSync(db), false);
  const newDatabase = loginDatabase('another-fixture');
  await assert.rejects(writeCredentialStoreFiles(root, writes, {
    lock, onBeforePublish: () => { fs.writeFileSync(db, newDatabase); },
  }), /database changed or is in use/);
  assert.deepEqual(fs.readFileSync(db), newDatabase);
  assert.deepEqual(fs.readFileSync(auth), replacement);
});
