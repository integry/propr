import assert from 'node:assert/strict';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, afterEach, beforeEach, describe, test } from 'node:test';
import {
  closeConnection, CredentialBroker, credentialRunRoot, FlyMachinesRuntime, shutdownQueue, withCredentialStoreLock, type AgentConfig,
} from '@propr/core';
import { largeLegacyLoginDatabase, loginDatabase, openHistoryInWal, readLoginDatabase } from '../../../test/fixtures/openCodeLogin.js';
import { getManagedAgentConfigPath } from '@propr/shared';
import {
  clearAgentPastedCredential, readAgentCredentialStatus, remoteCredentialProblem, resolveAgentCredentialStores, setAgentPastedCredential, storeReturnedLoginFiles,
} from '../services/agentCredentialStore.js';
import { AgentLoginSessionManager, type AgentLoginSessionSnapshot } from '../services/agentLoginSessionManager.js';

after(async () => { await shutdownQueue(); await closeConnection(); });

let root: string;
const previous = { managed: process.env.PROPR_MANAGED_CREDENTIALS_DIR, runs: process.env.PROPR_AGENT_CREDENTIAL_RUN_DIR };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-operator-mutations-'));
  process.env.PROPR_MANAGED_CREDENTIALS_DIR = root;
  process.env.PROPR_AGENT_CREDENTIAL_RUN_DIR = path.join(root, '.propr-runs');
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  for (const [name, value] of [['PROPR_MANAGED_CREDENTIALS_DIR', previous.managed], ['PROPR_AGENT_CREDENTIAL_RUN_DIR', previous.runs]] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function agent(type: 'claude' | 'codex' | 'opencode' | 'pi', id = `${type}-1`): AgentConfig {
  return { id, type, alias: type, enabled: true, dockerImage: 'propr/agent:test', configPath: getManagedAgentConfigPath(id, type), supportedModels: ['model'] };
}

test('Pi credential status names logged-in providers before models are configured', () => {
  const pi = { ...agent('pi'), supportedModels: [], envVars: { GEMINI_API_KEY: 'test-key', FIREWORKS_API_KEY: 'test-fireworks' } };
  const { config } = resolveAgentCredentialStores(pi);
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'auth.json'), JSON.stringify({
    'openai-codex': { type: 'oauth', access: 'test-access-token' },
    anthropic: { type: 'api_key', key: '' },
  }), { mode: 0o600 });

  const status = readAgentCredentialStatus(pi);
  assert.deepEqual({ ...status, piProviders: status.piProviders?.sort() }, {
    agentId: pi.id, credentials: [], loginPresent: true, piProviders: ['fireworks', 'google', 'openai-codex'],
  });
});

test('Pi credential status reports all configured key providers even when auth.json is damaged', () => {
  const pi = { ...agent('pi'), supportedModels: [], envVars: { GEMINI_API_KEY: 'test-gemini', MISTRAL_API_KEY: 'test-mistral' } };
  const { config } = resolveAgentCredentialStores(pi);
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'auth.json'), '{', { mode: 0o600 });

  const status = readAgentCredentialStatus(pi);
  assert.deepEqual(status, { agentId: pi.id, credentials: [], loginPresent: true, piProviders: ['google', 'mistral'] });
});

/** A run of the agent staged now, as the Docker, Sprites and Fly runtimes stage it, and its later write-back. */
function stageRun(config: AgentConfig, store: 'config' | 'data' = 'config') {
  const canonicalRoot = resolveAgentCredentialStores(config)[store]!;
  const broker = new CredentialBroker({ lock: { lockRoot: path.join(credentialRunRoot(), '.locks') } });
  const bundle = broker.materialize([{ id: 'run-store', provider: config.type, store, canonicalRoot }]);
  return {
    canonicalRoot,
    /** The run returns `content` for `relative`, refreshed later than any file in the store. */
    async commit(relative: string, content: string) {
      const results = await broker.commit(bundle, [{ storeId: 'run-store', path: relative, content: Buffer.from(content), mtimeMs: Date.now() + 60_000 }]);
      return results.map(result => result.outcome);
    },
  };
}

describe('operator credential changes while a run is active', () => {
  test('Remove stays effective when a Codex run staged before it returns a refreshed key', async () => {
    const codex = agent('codex');
    await setAgentPastedCredential(codex, 'openai-api-key', 'sk-proj-removedkeyvalue000AAAA');
    const run = stageRun(codex);
    const status = await clearAgentPastedCredential(codex, 'openai-api-key');
    assert.equal(status.credentials.some(item => item.set), false);
    assert.deepEqual(await run.commit('auth.json', '{"OPENAI_API_KEY":"sk-proj-removedkeyvalue000AAAA","tokens":null,"last_refresh":"now"}'),
      ['kept-operator-change']);
    assert.equal(fs.existsSync(path.join(run.canonicalRoot, 'auth.json')), false);
    assert.equal(readAgentCredentialStatus(codex).credentials.some(item => item.set), false);
  });

  test('a replacement pasted account is kept over the old account\'s later refresh', async () => {
    const codex = agent('codex');
    await setAgentPastedCredential(codex, 'codex-auth-json', '{"tokens":{"refresh_token":"old-account-token"}}');
    const run = stageRun(codex);
    await setAgentPastedCredential(codex, 'openai-api-key', 'sk-proj-replacementkey00000WXYZ');
    assert.deepEqual(await run.commit('auth.json', '{"tokens":{"refresh_token":"old-account-rotated"}}'), ['kept-operator-change']);
    const status = readAgentCredentialStatus(codex);
    assert.deepEqual(status.credentials.find(item => item.kind === 'openai-api-key'), { kind: 'openai-api-key', set: true, last4: 'WXYZ' });
    assert.equal(status.credentials.find(item => item.kind === 'codex-auth-json')?.set, false);
  });

  test('a removed OpenCode auth.json is not recreated by a run staged before the removal', async () => {
    const opencode = agent('opencode');
    await setAgentPastedCredential(opencode, 'opencode-auth-json', '{"anthropic":{"type":"oauth","refresh":"r-old"}}');
    const run = stageRun(opencode, 'data');
    await clearAgentPastedCredential(opencode, 'opencode-auth-json');
    assert.deepEqual(await run.commit('auth.json', '{"anthropic":{"type":"oauth","refresh":"r-new"}}'), ['kept-operator-change']);
    assert.equal(fs.existsSync(path.join(run.canonicalRoot, 'auth.json')), false);
  });

  test('a run staged after the change still writes its refresh back', async () => {
    const codex = agent('codex');
    await setAgentPastedCredential(codex, 'codex-auth-json', '{"tokens":{"refresh_token":"t1"}}');
    const run = stageRun(codex);
    assert.deepEqual(await run.commit('auth.json', '{"tokens":{"refresh_token":"t2"}}\n'), ['written']);
    assert.equal(JSON.parse(fs.readFileSync(path.join(run.canonicalRoot, 'auth.json'), 'utf8')).tokens.refresh_token, 't2');
  });
});

type MachinesApi = NonNullable<ConstructorParameters<typeof FlyMachinesRuntime>[0]>;

const b64 = (value: string | Buffer) => Buffer.from(value).toString('base64');

/** A Machines API whose login Machine prompts, takes one input, exits 0 and serves `files`. */
function fakeMachines(files: Record<string, string | Buffer>) {
  const calls = { created: [] as string[], destroyed: [] as string[] };
  let exited = false;
  let prompted = false;
  const api: MachinesApi = {
    async create(launch) { calls.created.push(launch.config.processes[0].cmd![0]); return 'm-login'; },
    async exec(_id, args) {
      const script = args.includes('-c') ? args[args.indexOf('-c') + 1] : '';
      if (script.includes('tail -c')) {
        const chunk = prompted ? '' : 'Select provider: ';
        prompted = true;
        return { stdout: `${exited && !chunk ? '0' : '-'}\n${b64(chunk)}`, exit_code: 0 };
      }
      if (script.includes('/in"')) { exited = true; return { stdout: '', exit_code: 0 }; }
      if (script.includes('base64 -w0 "$1"')) {
        const file = args[args.length - 1];
        return { stdout: file in files ? `F:${b64(files[file])}` : 'M', exit_code: 0 };
      }
      return { stdout: '', exit_code: 0 };
    },
    async signal() {},
    async destroy(id) { calls.destroyed.push(id); },
    async gone() { return true; },
    async find() { return undefined; },
    async list() { return []; },
    async logs() {},
  };
  return { api, calls };
}

async function until(manager: AgentLoginSessionManager, id: string, predicate: (session: AgentLoginSessionSnapshot) => boolean) {
  for (let attempt = 0; attempt < 1_000; attempt++) {
    const session = manager.get(id, 'alice');
    if (predicate(session)) return session;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('session did not reach the expected state');
}

describe('OpenCode interactive login on Fly Machines', () => {
  test('runs its login descriptor on a Machine and stores the data-store credentials', async () => {
    const opencode = agent('opencode');
    const { api, calls } = fakeMachines({ '/home/node/.local/share/opencode/auth.json': '{"anthropic":{"type":"oauth","refresh":"r"}}' });
    const runtime = new FlyMachinesRuntime(api, {
      PROPR_FLY_API_TOKEN: 'fly-token-value', PROPR_FLY_APP: `opencode-login-${Date.now()}`, PROPR_FLY_IMAGE: 'registry.fly.io/agents:bundle',
    });
    const manager = new AgentLoginSessionManager({
      resolveRemoteLogin: async () => ({ runtime: 'fly-machines', start: request => runtime.startLogin(request) }),
      runDocker: async () => { throw new Error('Docker must not be used for a remote login'); },
      id: () => 'fly-opencode',
    });
    try {
      await manager.start(opencode, 'alice');
      const running = await until(manager, 'fly-opencode', session => session.status !== 'starting' && session.output.includes('Select provider'));
      assert.equal(running.status, 'running', running.error);
      assert.match(calls.created[0], /opencode\W+auth\W+login/);
      assert.match(calls.created[0], /mkdir -p -m 700 '\/home\/node\/.config\/opencode' '\/home\/node\/.local\/share\/opencode'/);
      manager.write('fly-opencode', 'alice', '\r');
      const done = await until(manager, 'fly-opencode', session => session.status !== 'running');
      assert.equal(done.status, 'succeeded', done.error);
      assert.deepEqual(calls.destroyed, ['m-login']);
      const stored = path.join(resolveAgentCredentialStores(opencode).data!, 'auth.json');
      assert.equal(JSON.parse(fs.readFileSync(stored, 'utf8')).anthropic.refresh, 'r');
      assert.equal(readAgentCredentialStatus(opencode).credentials.find(item => item.kind === 'opencode-auth-json')?.set, true);
    } finally {
      await manager.close();
    }
  });
});

describe('OpenCode 2 interactive login on Fly Machines', () => {
  test('compacts the login database on the Machine and stores it as the data-store login', async () => {
    const opencode = agent('opencode');
    // OpenCode 2 writes no auth.json: the login is a row of opencode.db (compacted by the login command).
    const database = loginDatabase('example', { extraSql: 'CREATE TABLE local_only (id TEXT)' });
    const { api, calls } = fakeMachines({ '/home/node/.local/share/opencode/opencode.db': database });
    const runtime = new FlyMachinesRuntime(api, {
      PROPR_FLY_API_TOKEN: 'fly-token-value', PROPR_FLY_APP: `opencode2-login-${Date.now()}`, PROPR_FLY_IMAGE: 'registry.fly.io/agents:bundle',
    });
    const manager = new AgentLoginSessionManager({
      resolveRemoteLogin: async () => ({ runtime: 'fly-machines', start: request => runtime.startLogin(request) }),
      runDocker: async () => { throw new Error('Docker must not be used for a remote login'); },
      id: () => 'fly-opencode2',
    });
    try {
      await manager.start(opencode, 'alice');
      await until(manager, 'fly-opencode2', session => session.status !== 'starting' && session.output.includes('Select provider'));
      // Only a remote login (a disposable home) asks the login command to compact the database.
      assert.match(calls.created[0], /PROPR_OPENCODE_LOGIN_COMPACT=1/);
      manager.write('fly-opencode2', 'alice', '\r');
      const done = await until(manager, 'fly-opencode2', session => session.status !== 'running');
      assert.equal(done.status, 'succeeded', done.error);
      const saved = fs.readFileSync(path.join(resolveAgentCredentialStores(opencode).data!, 'opencode.db'));
      assert.deepEqual(readLoginDatabase(saved, 'SELECT integration_id FROM credential'), [{ integration_id: 'example' }]);
      assert.deepEqual(readLoginDatabase(saved, "SELECT name FROM sqlite_master WHERE name='local_only'"), []);
      assert.equal(readAgentCredentialStatus(opencode).loginPresent, true);
    } finally {
      await manager.close();
    }
  });
});

describe('OpenCode 2 login storage', () => {
  const agentDb = (content: Buffer) => ({ store: 'data' as const, path: 'opencode.db', content });

  test('later provider logins preserve all unrelated providers in the managed snapshot', async () => {
    const opencode = agent('opencode');
    for (const provider of ['first', 'second', 'first']) {
      assert.equal(await storeReturnedLoginFiles(opencode, [agentDb(loginDatabase(provider))]), 1);
    }
    const saved = fs.readFileSync(path.join(resolveAgentCredentialStores(opencode).data!, 'opencode.db'));
    assert.deepEqual(readLoginDatabase(saved, 'SELECT integration_id FROM credential ORDER BY integration_id'),
      [{ integration_id: 'first' }, { integration_id: 'second' }]);
  });

  test('inactive entries in a new login do not replace another active provider', async () => {
    const opencode = agent('opencode');
    await storeReturnedLoginFiles(opencode, [agentDb(loginDatabase('first'))]);
    const incoming = loginDatabase('second', {
      extraSql: "INSERT INTO credential SELECT 'inactive', 'first', label, value, NULL, NULL, 0, 1000, 1000 FROM credential",
    });
    await storeReturnedLoginFiles(opencode, [agentDb(incoming)]);
    const saved = fs.readFileSync(path.join(resolveAgentCredentialStores(opencode).data!, 'opencode.db'));
    assert.deepEqual(readLoginDatabase(saved, 'SELECT id FROM credential ORDER BY id'), [{ id: 'row-first' }, { id: 'row-second' }]);
  });

  test('paid remote health requires the same credential snapshot that the broker can stage', async () => {
    const opencode = agent('opencode');
    const root = resolveAgentCredentialStores(opencode).data!;
    const target = path.join(root, 'opencode.db');
    await storeReturnedLoginFiles(opencode, [agentDb(loginDatabase())]);
    assert.equal(await remoteCredentialProblem(opencode), undefined);
    fs.writeFileSync(target + '-journal', 'synthetic');
    assert.match((await remoteCredentialProblem(opencode)) ?? '', /No credentials/);
    fs.unlinkSync(target + '-journal');
    fs.writeFileSync(target, loginDatabase());
    assert.equal(readAgentCredentialStatus(opencode).loginPresent, true, 'local OpenCode can use an ordinary database');
    assert.match((await remoteCredentialProblem(opencode)) ?? '', /No credentials/);
  });

  const legacyAuth = { store: 'data' as const, path: 'auth.json', content: Buffer.from('{"new":{"type":"api","key":"fixture"}}') };
  test('a 2.x logout never reactivates leftover 1.x credentials in remote health', async () => {
    const opencode = agent('opencode');
    const { config, data } = resolveAgentCredentialStores(opencode);
    const target = path.join(data!, 'opencode.db');
    await storeReturnedLoginFiles(opencode, [agentDb(loginDatabase())]);
    const fallback = path.join(config, 'xdg-data/opencode');
    fs.mkdirSync(fallback, { recursive: true });
    for (const root of [fallback, data!]) {
      fs.writeFileSync(path.join(root, 'auth.json'), legacyAuth.content);
      fs.writeFileSync(path.join(root, 'account.json'), '{}');
    }
    assert.equal(await remoteCredentialProblem(opencode), undefined);
    fs.writeFileSync(target + '-wal', 'synthetic');
    assert.match((await remoteCredentialProblem(opencode)) ?? '', /No credentials/);
    fs.unlinkSync(target + '-wal');
    for (const db of [loginDatabase('old', { empty: true }), loginDatabase('external'), Buffer.from('not a database')]) {
      fs.writeFileSync(target, db);
      assert.match((await remoteCredentialProblem(opencode)) ?? '', /No credentials/);
    }
    fs.writeFileSync(target, loginDatabase('legacy', { legacy: true, empty: true }));
    assert.equal(await remoteCredentialProblem(opencode), undefined);
  });

  test('remote 1.x health is ready with large or open OpenCode session history', async () => {
    const opencode = agent('opencode');
    assert.equal(await storeReturnedLoginFiles(opencode, [legacyAuth]), 1);
    const target = path.join(resolveAgentCredentialStores(opencode).data!, 'opencode.db');
    fs.writeFileSync(target, largeLegacyLoginDatabase());
    assert.equal(await remoteCredentialProblem(opencode), undefined);
    const close = openHistoryInWal(target);
    try { assert.equal(await remoteCredentialProblem(opencode), undefined); } finally { close(); }
  });

  test('1.x returns its auth.json alongside an unrelated SQLite database and preserves existing providers', async () => {
    const opencode = agent('opencode');
    const root = resolveAgentCredentialStores(opencode).data!;
    const legacy = agentDb(loginDatabase('old', { legacy: true, empty: true }));
    await setAgentPastedCredential(opencode, 'opencode-auth-json', '{"existing":{"type":"api","key":"example"}}');
    assert.equal(await storeReturnedLoginFiles(opencode, [legacy, legacyAuth]), 1);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'auth.json'), 'utf8')), {
      existing: { type: 'api', key: 'example' }, new: { type: 'api', key: 'fixture' },
    });
    assert.equal(fs.existsSync(path.join(root, 'opencode.db')), false);
    assert.equal(await remoteCredentialProblem(opencode), undefined);
  });

  test('no fallback to stale auth.json for a damaged or logged-out 2.x result', async () => {
    const opencode = agent('opencode');
    const root = resolveAgentCredentialStores(opencode).data!;
    for (const invalid of [Buffer.alloc(0), Buffer.from('invalid'), loginDatabase('a', { empty: true })]) {
      await assert.rejects(storeReturnedLoginFiles(opencode, [agentDb(invalid), legacyAuth]), /no usable login/);
    }
    await assert.rejects(storeReturnedLoginFiles(opencode, [{ ...legacyAuth, content: Buffer.from('{}') }]), /no usable login/);
    assert.equal(fs.existsSync(path.join(root, 'auth.json')), false);
    assert.equal(fs.existsSync(path.join(root, 'opencode.db')), false);
  });

  test('an existing user database is left byte-for-byte unchanged, including auxiliary files', async () => {
    const opencode = agent('opencode');
    const root = resolveAgentCredentialStores(opencode).data!;
    fs.mkdirSync(root, { recursive: true });
    const target = path.join(root, 'opencode.db');
    const original = loginDatabase('other', { extraSql: "INSERT INTO session_v2 VALUES ('history')" });
    fs.writeFileSync(target, original);
    await assert.rejects(storeReturnedLoginFiles(opencode, [
      { store: 'data', path: 'account.json', content: Buffer.from('{}') },
      agentDb(loginDatabase()),
    ]), /left unchanged.*opencode auth login/);
    assert.deepEqual(fs.readFileSync(target), original);
    assert.equal(fs.existsSync(path.join(root, 'account.json')), false);
  });

  test('an active SQLite journal blocks replacement of a managed snapshot', async () => {
    const opencode = agent('opencode');
    const target = path.join(resolveAgentCredentialStores(opencode).data!, 'opencode.db');
    await storeReturnedLoginFiles(opencode, [agentDb(loginDatabase('first'))]);
    const original = fs.readFileSync(target);
    fs.writeFileSync(target + '-wal', 'synthetic journal');
    await assert.rejects(storeReturnedLoginFiles(opencode, [agentDb(loginDatabase('second'))]), /left unchanged/);
    assert.deepEqual(fs.readFileSync(target), original);
  });

  test('empty, invalid, and credential-free databases neither persist nor count as a login', async () => {
    const opencode = agent('opencode');
    const target = path.join(resolveAgentCredentialStores(opencode).data!, 'opencode.db');
    for (const content of [Buffer.from('not a database'), loginDatabase('example', { empty: true }), loginDatabase('example', { value: '{}' })]) {
      await assert.rejects(storeReturnedLoginFiles(opencode, [agentDb(content)]), /no usable login/);
      assert.equal(fs.existsSync(target), false);
      fs.writeFileSync(target, content);
      assert.equal(readAgentCredentialStatus(opencode).loginPresent, false);
      fs.unlinkSync(target);
    }
  });
});

function fakeLoginContainer(): ChildProcessWithoutNullStreams {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true,
  }) as unknown as ChildProcessWithoutNullStreams;
}

describe('Claude interactive login in a local Docker container after a pasted credential', () => {
  const pastedKey = 'sk-ant-api03-pastedkeyvalue00001';

  /** A Claude agent with a pasted API key beside unrelated settings, and a Docker-backed login manager. */
  async function setup(id: string) {
    const claude = agent('claude');
    await setAgentPastedCredential(claude, 'anthropic-api-key', pastedKey);
    const store = resolveAgentCredentialStores(claude).config;
    const settingsPath = path.join(store, 'settings.json');
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    fs.writeFileSync(settingsPath, JSON.stringify({ ...settings, model: 'opus', env: { ...settings.env, DISABLE_TELEMETRY: '1' } }));
    const container = fakeLoginContainer();
    const manager = new AgentLoginSessionManager({ id: () => id, runDocker: async () => ({ stdout: '', stderr: '' }), spawnDocker: () => container });
    const started = await manager.start(claude, 'alice');
    assert.equal(started.status, 'running', started.error);
    // The login CLI writes its credentials into the bind-mounted store, then the container exits.
    const loginWritten = () => fs.writeFileSync(path.join(store, '.credentials.json'), '{"claudeAiOauth":{"refreshToken":"r-new-account"}}');
    return { claude, store, settingsPath, container, manager, loginWritten };
  }

  test('a successful login drops the pasted key and keeps other settings, so runs use the new login', async () => {
    const { claude, settingsPath, container, manager, loginWritten } = await setup('docker-ok');
    try {
      loginWritten();
      container.emit('close', 0);
      const done = await until(manager, 'docker-ok', session => session.status !== 'running');
      assert.equal(done.status, 'succeeded', done.error);
      assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, 'utf8')), { model: 'opus', env: { DISABLE_TELEMETRY: '1' } });
      const status = readAgentCredentialStatus(claude);
      assert.equal(status.credentials.some(item => item.set), false);
      assert.equal(status.loginPresent, true);
    } finally {
      await manager.close();
    }
  });

  test('a failed login leaves the pasted key in place', async () => {
    const { settingsPath, container, manager } = await setup('docker-failed');
    try {
      container.emit('close', 1);
      assert.equal(manager.get('docker-failed', 'alice').status, 'failed');
      assert.equal(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).env.ANTHROPIC_API_KEY, pastedKey);
    } finally {
      await manager.close();
    }
  });

  test('a login cancelled while its cleanup waits for the store lock leaves the pasted key in place', async () => {
    const { store, settingsPath, container, manager, loginWritten } = await setup('docker-cancel');
    const lock = { lockRoot: path.join(credentialRunRoot(), '.locks') };
    let release!: () => void;
    let entered!: () => void;
    const inside = new Promise<void>(resolve => { entered = resolve; });
    const held = withCredentialStoreLock(store, lock, () => {
      entered();
      return new Promise<void>(resolve => { release = resolve; });
    });
    try {
      await inside;
      loginWritten();
      container.emit('close', 0);
      assert.equal(manager.get('docker-cancel', 'alice').status, 'running', 'success waits for the cleanup');
      assert.equal((await manager.cancel('docker-cancel', 'alice')).status, 'cancelled');
      release();
      await held;
      // Queued behind the cleanup's attempt, so this returns once that attempt has released the lock.
      await withCredentialStoreLock(store, lock, () => {});
      assert.equal(manager.get('docker-cancel', 'alice').status, 'cancelled');
      assert.equal(JSON.parse(fs.readFileSync(settingsPath, 'utf8')).env.ANTHROPIC_API_KEY, pastedKey);
    } finally {
      release?.();
      await manager.close();
    }
  });
});
