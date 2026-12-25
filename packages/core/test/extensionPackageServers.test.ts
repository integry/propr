import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import type { ExtensionLibraryInput, ExtensionLibraryServerInput } from '@propr/shared';
import { extensionTestResources } from './helpers/extensionTestResources.js';
import { npmRegistryFixture } from './helpers/npmRegistryFixture.js';
import { pypiRegistryFixture } from './helpers/pypiRegistryFixture.js';
import { ExtensionLibraryStore } from '../src/extensions/extensionProfileStore.js';
import { executeWithExtensions, currentExtensionLaunch } from '../src/extensions/extensionLaunch.js';
import { taskRunExtensionRequest } from '../src/extensions/extensionRunResolution.js';
import { extensionGatewayCall } from '../src/extensions/mcpGateway.js';
import { ExtensionPackageCache, type NpmRunner } from '../src/extensions/packageCache.js';
import { resolvePypiPackage } from '../src/extensions/pypiPackageRegistry.js';
import { executeWithNetworkPolicy } from '../src/network/egressExecution.js';
import { resolveNpmPackage } from '../src/extensions/packageRegistry.js';
import { claudeToolPolicyArgs, codexToolPolicyArgs, openCodeToolPolicyArgs, vibeToolPolicyArgs } from '../src/agents/agentToolPolicy.js';
import { antigravityMcpConfigTemplate, openCodeMcpConfig, piToolPolicyArgs } from '../src/agents/mcpLaunch/index.js';
import { PACKAGE_SERVER_INSTALLER, packageServerInstallSpec, packageServersDigest } from '../src/extensions/remotePackageServers.js';
import type { AgentConfig, AgentExtensionRequest, AgentTaskOptions } from '../src/agents/types.js';
import { up } from '../src/db/migrations/20261013210000_extension_profiles.js';
import { up as grantMigration } from '../src/db/migrations/20261013220000_extension_grant_network.js';
import { up as libraryMigration } from '../src/db/migrations/20261113000000_extension_library.js';

const secret = 'UNMISTAKABLE_PACKAGE_SECRET_SENTINEL_DO_NOT_DISCLOSE';
const plainValue = 'plain-greeting-value';
const result = { success: true, executionTimeMs: 0, modifiedFiles: [], commitMessage: null, logs: '', modelUsed: 'synthetic' };
const claude = { type: 'claude', alias: 'claude-main', id: randomUUID(), enabled: true, dockerImage: 'synthetic', configPath: '/unused', supportedModels: ['synthetic'] } as AgentConfig;
const codex = { ...claude, type: 'codex', alias: 'codex-main' } as AgentConfig;
const vibe = { ...claude, type: 'vibe', alias: 'vibe-main' } as AgentConfig;
const openCode = { ...claude, type: 'opencode', alias: 'opencode-main', cliVersionResolved: '2.4.2' } as AgentConfig;
type PackageServerInput = Extract<ExtensionLibraryServerInput, { kind: 'package' }>;
const packageServer = (extra: Record<string, unknown> = {}): PackageServerInput => ({
  kind: 'package', name: 'local-tools', ecosystem: 'npm', package: 'propr-fixture-mcp', version: '1.0.0', enabled: true, tools: ['echo', 'secret_length'], capability: 'read',
  args: ['--flag', 'value'], env: [{ name: 'FIXTURE_GREETING', value: plainValue }], secretEnv: [], repositories: [], agents: [], autoApply: true, ...extra,
} as PackageServerInput);
const issueTask = (labels: string[] = [], allowWrite = false): AgentExtensionRequest => taskRunExtensionRequest({ kind: 'issue', repository: 'team/repo', labels: labels.map(name => ({ name })), allowWrite });

async function fixture(t: TestContext) {
  const resources = extensionTestResources(t);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'extension-packages-'));
  const registry = await npmRegistryFixture();
  resources.defer(() => registry.close());
  const previous = process.env.PROPR_EGRESS_SOCKET_DIR; process.env.PROPR_EGRESS_SOCKET_DIR = path.join(root, 'egress');
  resources.defer(async () => {
    if (previous === undefined) delete process.env.PROPR_EGRESS_SOCKET_DIR; else process.env.PROPR_EGRESS_SOCKET_DIR = previous;
    await fs.chmod(root, 0o755); await fs.rm(root, { recursive: true, force: true }).catch(async () => { await import('node:child_process').then(c => c.execFileSync('chmod', ['-R', 'u+w', root])); await fs.rm(root, { recursive: true, force: true }); });
  });
  resources.defer(async () => { await (await import('../src/db/connection.js')).closeConnection(); });
  const database = resources.database();
  await database.schema.createTable('config', c => { c.string('key').primary(); c.text('value'); });
  await database.schema.createTable('instance_members', c => { c.string('github_user_id').primary(); c.string('role'); });
  await database.schema.createTable('agent_definitions', c => { c.string('id').primary(); c.string('name'); });
  await database.schema.createTable('tasks', c => c.string('task_id').primary());
  await database.schema.createTable('task_history', c => { c.increments('history_id'); c.string('task_id'); c.string('state'); c.string('timestamp'); c.text('reason'); c.text('metadata'); });
  await database('instance_members').insert({ github_user_id: '1', role: 'admin' });
  await up(database); await grantMigration(database); await libraryMigration(database);
  const environment = { SYSTEM_TASK_SECRET: 'synthetic-package-custody', PROPR_EXTENSION_NPM_REGISTRY: registry.url, PROPR_EGRESS_SOCKET_DIR: path.join(root, 'egress'), PATH: process.env.PATH };
  const store = new ExtensionLibraryStore(database, environment);
  let installs = 0;
  const realNpm: NpmRunner = (args, options) => new Promise((resolve, reject) => {
    installs++;
    const child = spawn('npm', args, { ...options, stdio: 'ignore' });
    child.on('error', reject); child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`npm ${code}`))));
  });
  const cache = new ExtensionPackageCache(environment, realNpm);
  // eslint-disable-next-line max-params -- test helper mirrors the save inputs
  const save = async (servers: ExtensionLibraryServerInput[], secrets: Record<string, string | null> = {}, acknowledgements?: string[]) => store.saveLibrary('1', { version: 1, servers, skills: [] } as ExtensionLibraryInput, secrets, (await store.readLibrary('1')).revision, acknowledgements);
  const worktree = path.join(root, 'worktree'); await fs.mkdir(worktree);
  /** Launch one run; report what its container would receive and what its task event records. */
  const run = async (extensions: AgentExtensionRequest = issueTask(), config: AgentConfig = claude) => {
    const taskId = randomUUID();
    await database('tasks').insert({ task_id: taskId });
    let launched: AgentTaskOptions | undefined; let mounts: string[] = [];
    const options: AgentTaskOptions = { extensions, taskId, issueRef: { repoOwner: 'team', repoName: 'repo', number: 1 }, worktreePath: worktree, prompt: 'Run', githubToken: '' };
    await executeWithExtensions(config, options, async prepared => {
      const launch = currentExtensionLaunch();
      if (launch) { await launch.beforeLaunch(); mounts = launch.mounts; }
      launched = prepared;
      return result;
    }, store, { packageCache: cache });
    const history = await database('task_history').where({ task_id: taskId });
    return { launched: launched!, mounts, taskId, event: history.map(h => JSON.parse(h.metadata)).find(m => m.event === 'extensions.resolved'), history };
  };
  return { database, store, registry, cache, save, run, root, worktree, environment, installs: () => installs };
}

/** Speak MCP to the bridge as the agent CLI would, against the package installed in the worker cache. */
async function bridgeSession(t: TestContext, bridgeConfig: string, env: Record<string, string>, installDirectory: string, python?: string) {
  const config = JSON.parse(Buffer.from(bridgeConfig, 'base64url').toString());
  // Map the container mount and interpreter to the same files on this host.
  config.args = config.args.map((arg: string) => arg.replace(/^\/opt\/propr\/packages\/\d+/, installDirectory));
  config.executable = python ?? process.execPath;
  const child = spawn(process.execPath, [path.resolve(import.meta.dirname, '../../../scripts/extension-stdio-bridge.mjs'), Buffer.from(JSON.stringify(config)).toString('base64url')], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const reader = createInterface({ input: child.stdout }); const pending = new Map<number, (rpc: any) => void>();
  reader.on('line', line => { const rpc = JSON.parse(line); pending.get(rpc.id)?.(rpc); pending.delete(rpc.id); });
  t.after(async () => { reader.close(); if (child.exitCode === null) { child.kill(); await new Promise(r => child.once('close', r)); } });
  let id = 0;
  return (method: string, params?: unknown) => new Promise<any>((resolve, reject) => {
    const current = ++id; const timer = setTimeout(() => reject(new Error(`No reply to ${method}`)), 8000);
    pending.set(current, rpc => { clearTimeout(timer); resolve(rpc); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: current, method, ...(params ? { params } : {}) }) + '\n');
  });
}

test('Check resolves an exact version to its registry integrity value and executable; ranges, tags and install scripts are refused', async t => {
  const { registry, environment } = await fixture(t);
  const resolved = await resolveNpmPackage({ package: 'propr-fixture-mcp', version: '1.0.0' }, environment);
  assert.deepEqual({ ...resolved }, { ecosystem: 'npm', package: 'propr-fixture-mcp', version: '1.0.0', integrity: registry.integrity('propr-fixture-mcp', '1.0.0'), bin: 'propr-fixture-mcp', bins: ['propr-fixture-mcp'], binPath: 'bin/server.js' });
  for (const version of ['latest', '^1.0.0', '1.x', '>=1.0.0', '1.0', 'v1.0.0', '1.0.0+build']) await assert.rejects(resolveNpmPackage({ package: 'propr-fixture-mcp', version }, environment), /exact version/);
  await assert.rejects(resolveNpmPackage({ package: 'propr-fixture-mcp', version: '9.9.9' }, environment), /not found/);
  await assert.rejects(resolveNpmPackage({ package: 'propr-fixture-multi', version: '2.0.0' }, environment), /several executables \(alpha, beta\)/);
  assert.equal((await resolveNpmPackage({ package: 'propr-fixture-multi', version: '2.0.0', bin: 'beta' }, environment)).binPath, 'b.js');
  await assert.rejects(resolveNpmPackage({ package: 'propr-fixture-multi', version: '2.0.0', bin: 'gamma' }, environment), /no executable named gamma/);
  await assert.rejects(resolveNpmPackage({ package: 'propr-fixture-scripts', version: '1.0.0' }, environment), /install scripts.*unsupported/);
  await assert.rejects(resolveNpmPackage({ package: '../etc', version: '1.0.0' }, environment), /package name/);
  // Nothing was downloaded: Check reads version documents only.
  assert.ok(registry.requests.every(url => !url.endsWith('.tgz')));
});

test('a package server is saved with an exact version and the resolved integrity value; commands, paths, mounts and images are refused', async t => {
  const { store, registry, save } = await fixture(t);
  const library = await save([packageServer({ integrity: `sha512-${'A'.repeat(86)}==` })]);
  const saved = library.servers[0];
  assert.equal(saved.kind, 'package');
  assert.equal(saved.kind === 'package' && saved.integrity, registry.integrity('propr-fixture-mcp', '1.0.0'), 'a client-sent integrity value is replaced by the registry value');
  assert.equal(library.acknowledgements, undefined, 'a server without secret variables needs no acknowledgement');
  for (const version of ['latest', '^1.2.0', '~1.0.0', '*']) await assert.rejects(save([packageServer({ version })]), /Invalid extension library/);
  for (const extra of [{ command: 'sh' }, { argv: ['sh', '-c', 'id'] }, { url: 'https://8.8.8.8/mcp' }, { path: '/usr/bin/env' }, { mounts: ['/:/host'] }, { image: 'alpine' }, { dockerImage: 'alpine' }, { executable: '/bin/sh' }, { ecosystem: 'other' }, { env: [{ name: 'NODE_OPTIONS', value: '--require /tmp/x' }] }, { env: [{ name: 'PATH', value: '/tmp' }] }, { secretEnv: ['LD_PRELOAD'] }, { args: ['a\nb'] }]) {
    await assert.rejects(save([packageServer(extra)]), /Invalid extension library/, JSON.stringify(extra));
  }
  await assert.rejects(save([packageServer({ env: [{ name: 'TOKEN', value: 'x' }], secretEnv: ['TOKEN'] })], {}, ['local-tools']), /Invalid extension library/);
  // An unchanged version keeps its integrity without asking the registry again.
  const before = registry.requests.length;
  await save([{ ...packageServer(), tools: ['echo'] }]);
  assert.equal(registry.requests.length, before);
  assert.equal((await store.readLibrary('1')).revision, 2);
});

test('secret variables need an acknowledgement recorded on the revision and are never disclosed', async t => {
  const { store, database, save } = await fixture(t);
  const withSecret = packageServer({ secretEnv: ['FIXTURE_TOKEN'] });
  await assert.rejects(save([withSecret], { 'local-tools/FIXTURE_TOKEN': secret }), /Confirm that the secret variables of local-tools/);
  await assert.rejects(save([withSecret], { 'local-tools/OTHER': secret }, ['local-tools']), /Invalid secret replacement/);
  await assert.rejects(save([withSecret], {}, ['someone-else']), /Invalid secret acknowledgement/);
  const before = Date.now();
  const library = await save([withSecret], { 'local-tools/FIXTURE_TOKEN': secret }, ['local-tools']);
  const acknowledgement = library.acknowledgements?.['local-tools'];
  assert.equal(acknowledgement?.actor, '1');
  assert.ok(acknowledgement && acknowledgement.at >= before);
  assert.deepEqual({ ...acknowledgement, at: 0 }, { actor: '1', at: 0, package: 'propr-fixture-mcp', version: '1.0.0', secretEnv: ['FIXTURE_TOKEN'] });
  assert.deepEqual(library.secrets['local-tools'], { count: 1, configured: true, configuredEnv: ['FIXTURE_TOKEN'] });
  // Unrelated saves and toggles carry the acknowledgement; a version change needs a new one.
  const unrelated = await save([withSecret, { ...packageServer(), name: 'other' }]);
  assert.deepEqual(unrelated.acknowledgements?.['local-tools'], acknowledgement);
  assert.deepEqual(unrelated.secrets['local-tools'], library.secrets['local-tools']);
  const toggled = await store.setItemEnabled('1', { kind: 'server', name: 'local-tools' }, false);
  assert.deepEqual(toggled.acknowledgements?.['local-tools'], acknowledgement);
  assert.equal(toggled.secrets['local-tools'].configured, true);
  await assert.rejects(save([{ ...withSecret, secretEnv: ['FIXTURE_TOKEN', 'SECOND'] }]), /Confirm that the secret variables/);
  // Clearing and replacing one variable is a write-only operation.
  const cleared = await store.replaceSecret('1', 'local-tools/FIXTURE_TOKEN', null);
  assert.deepEqual(cleared.secrets['local-tools'], { count: 1, configured: false, configuredEnv: [] });
  const replaced = await store.replaceSecret('1', 'local-tools/FIXTURE_TOKEN', secret);
  assert.equal(replaced.secrets['local-tools'].configured, true);
  await assert.rejects(store.replaceSecret('1', 'local-tools/UNKNOWN', secret), /unavailable/);
  // Changing the package never transfers a stored secret.
  const moved = await save([{ ...withSecret, package: 'propr-fixture-multi', version: '2.0.0', bin: 'alpha' }, { ...packageServer(), name: 'other' }], {}, ['local-tools']);
  assert.deepEqual(moved.secrets['local-tools'], { count: 1, configured: false, configuredEnv: [] });
  const everything = JSON.stringify([await store.readLibrary('1'), await store.history('1'), await database('extension_library_revisions').select('*')]);
  assert.ok(!everything.includes(secret));
});

test('npm keeps Python-related plain and secret variables when another library item is edited', async t => {
  const { save, run } = await fixture(t);
  const env = ['VIRTUAL_ENV', 'PYTHONPATH', 'PIP_CONFIG_FILE'].map(name => ({ name, value: plainValue }));
  const server = packageServer({ env, secretEnv: ['UV_TOKEN'] });
  const other = packageServer({ name: 'other', enabled: false });
  const saved = await save([server, other], { 'local-tools/UV_TOKEN': secret }, ['local-tools']);
  const updated = await save([saved.servers[0], { ...other, tools: ['echo'] }]);
  assert.deepEqual(updated.servers[0], saved.servers[0]);
  assert.deepEqual(updated.secrets['local-tools'].configuredEnv, ['UV_TOKEN']);
  const { launched } = await run();
  const [local] = launched.toolPolicy!.localMcpServers!;
  const config = JSON.parse(Buffer.from(local.bridgeConfig, 'base64url').toString());
  assert.deepEqual(config.env, Object.fromEntries(env.map(({ name, value }) => [name, value])));
  assert.equal(local.env[config.secretEnv.UV_TOKEN], secret);
});

test('a matching run launches the package through the stdio bridge for Claude and Codex; installed once, read-only, outside the workspace, without lifecycle scripts', async t => {
  const { save, run, registry, worktree, root, installs, cache, store } = await fixture(t);
  await save([packageServer({ secretEnv: ['FIXTURE_TOKEN'] }), packageServer({ name: 'elsewhere', repositories: ['other/repo'] })], { 'local-tools/FIXTURE_TOKEN': secret }, ['local-tools']);
  const first = await run();
  const local = first.launched.toolPolicy!.localMcpServers!;
  assert.deepEqual(local.map(s => s.name), ['local-tools'], 'only servers matching the repository apply');
  assert.equal(installs(), 1);
  assert.ok(!await fs.stat(registry.marker).catch(() => null), 'no lifecycle script ran during install');
  const installed = await cache.verify((await store.readLibrary('1')).servers[0] as any);
  assert.ok(!path.relative(worktree, installed.localDirectory).match(/^[^.]/), 'the install is not inside the task workspace');
  assert.ok(installed.localDirectory.startsWith(root));
  assert.deepEqual(first.mounts, ['--mount', `type=bind,source=${installed.hostDirectory},target=/opt/propr/packages/0,readonly,bind-recursive=disabled`]);
  // Installed files are read-only (root ignores file modes).
  if (process.getuid?.() !== 0) await assert.rejects(fs.writeFile(path.join(installed.localDirectory, 'node_modules', 'propr-fixture-mcp', 'bin', 'server.js'), 'tampered'), /EACCES/);
  // The secret value travels through an environment name only.
  const config = JSON.parse(Buffer.from(local[0].bridgeConfig, 'base64url').toString());
  assert.deepEqual(config, { name: 'local-tools', executable: '/usr/local/bin/node', args: ['/opt/propr/packages/0/node_modules/propr-fixture-mcp/bin/server.js', '--flag', 'value'], tools: ['echo', 'secret_length'], env: { FIXTURE_GREETING: plainValue }, secretEnv: { FIXTURE_TOKEN: 'PROPR_EXTENSION_STDIO_0_0_SECRET' } });
  assert.deepEqual(local[0].env, { PROPR_EXTENSION_STDIO_0_0_SECRET: secret });
  for (const policy of [claudeToolPolicyArgs(first.launched.toolPolicy!), codexToolPolicyArgs(first.launched.toolPolicy!)]) {
    assert.ok(policy.cliArgs.join(' ').includes('/opt/propr/extension-stdio-bridge.mjs'));
    assert.ok(policy.cliArgs.join(' ').includes(local[0].bridgeConfig));
    assert.ok(!JSON.stringify(policy).includes(secret), 'no secret in launch arguments or config JSON');
    assert.equal(policy.env.PROPR_EXTENSION_STDIO_0_0_SECRET, secret);
  }
  assert.equal(first.launched.toolPolicy!.mcpServers!.length, 0, 'package servers never go through the HTTPS gateway');
  // The event lists the server with its version, never variables or secrets.
  assert.deepEqual(first.event.packages, [{ name: 'local-tools', ecosystem: 'npm', package: 'propr-fixture-mcp', version: '1.0.0' }]);
  assert.ok(!JSON.stringify(first.history).includes(secret) && !JSON.stringify(first.history).includes(plainValue));
  // The agent lists and calls the allowed tools through the bridge.
  const call = await bridgeSession(t, local[0].bridgeConfig, { ...local[0].env }, installed.localDirectory);
  assert.equal((await call('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'agent', version: '1' } })).result.serverInfo.name, 'local-tools');
  assert.deepEqual((await call('tools/list')).result.tools.map((tool: { name: string }) => tool.name), ['echo', 'secret_length']);
  assert.deepEqual((await call('tools/call', { name: 'echo', arguments: { text: 'hi' } })).result.content[0].text, `dep:${plainValue}:hi:--flag,value`);
  assert.equal((await call('tools/call', { name: 'secret_length', arguments: {} })).result.content[0].text, `${secret.length}:[REDACTED]`, 'the bridge redacts configured secrets');
  assert.equal((await call('tools/call', { name: 'hidden', arguments: {} })).error.message, 'MCP capability unavailable');
  // Later runs (Codex too) reuse the install.
  const second = await run(issueTask(), codex);
  assert.deepEqual(second.launched.toolPolicy!.localMcpServers!.map(s => s.name), ['local-tools']);
  assert.equal(installs(), 1);
  assert.ok(codexToolPolicyArgs(second.launched.toolPolicy!).cliArgs.some(arg => arg.includes('env_vars=["PROPR_EXTENSION_STDIO_0_0_SECRET"]')));
});

test('a runtime without bind mounts gets the verified install to replay: npm ci from the same lock files, then the bridge runs it', async t => {
  const { save, store, cache, database, worktree, root, registry, environment } = await fixture(t);
  await save([packageServer({ secretEnv: ['FIXTURE_TOKEN'] })], { 'local-tools/FIXTURE_TOKEN': secret }, ['local-tools']);
  const taskId = randomUUID();
  await database('tasks').insert({ task_id: taskId });
  let launched: AgentTaskOptions | undefined; let launch: ReturnType<typeof currentExtensionLaunch>;
  const options: AgentTaskOptions = { extensions: issueTask(), taskId, issueRef: { repoOwner: 'team', repoName: 'repo', number: 1 }, worktreePath: worktree, prompt: 'Run', githubToken: '' };
  await executeWithExtensions(claude, options, async prepared => {
    launch = currentExtensionLaunch();
    await launch!.beforeLaunch();
    launched = prepared;
    return result;
  }, store, { packageCache: cache, runtimeSupport: { kind: 'sprites', capabilities: { skills: true, remoteMcp: true, packageMcp: true, catalogMcp: false }, bindMounts: false, mcpEndpoint: 'https://propr.example/api/mcp' } });
  assert.deepEqual(launch!.mounts, [], 'nothing is bind-mounted');
  assert.deepEqual(launch!.requires!.packageMcp, ['local-tools']);
  const installed = await cache.verify((await store.readLibrary('1')).servers[0] as any);
  const install = launch!.packageInstall!;
  assert.equal(install.registry, registry.url.replace(/\/+$/, ''));
  assert.equal(install.servers.length, 1);
  const [remote] = install.servers;
  assert.equal(remote.key, cache.key((await store.readLibrary('1')).servers[0] as any));
  assert.equal(remote.lock, await fs.readFile(path.join(installed.localDirectory, 'package-lock.json'), 'utf8'), 'the worker\'s verified lock file, verbatim');
  assert.match(packageServersDigest(install.servers), /^[0-9a-f]{16}$/);
  assert.ok(!JSON.stringify(install).includes(secret), 'the install carries no secret');
  const local = launched!.toolPolicy!.localMcpServers!;
  const config = JSON.parse(Buffer.from(local[0].bridgeConfig, 'base64url').toString());
  assert.equal(config.args[0], `/opt/propr/packages/${remote.key}/node_modules/propr-fixture-mcp/bin/server.js`);
  assert.deepEqual(local[0].env, { PROPR_EXTENSION_STDIO_0_0_SECRET: secret }, 'secrets reach the bridge by environment name, as on Docker');

  // Replay the install as the Sprite or Machine does, into a scratch root.
  const sandbox = path.join(root, 'sandbox-packages');
  const specFile = path.join(root, 'package-servers.json');
  const resultFile = path.join(root, 'package-servers-result');
  const installer = path.join(root, 'installer.py');
  await fs.writeFile(installer, PACKAGE_SERVER_INSTALLER);
  await fs.writeFile(specFile, JSON.stringify({ ...JSON.parse(packageServerInstallSpec(install, 120_000, environment.PATH)), root: sandbox }));
  await promisify(execFile)('python3', ['-I', installer, specFile, resultFile]);
  const outcome = JSON.parse(await fs.readFile(resultFile, 'utf8'));
  assert.equal(outcome.code, 0, outcome.tail);
  const directory = path.join(sandbox, remote.key);
  if (process.getuid?.() !== 0) await assert.rejects(fs.writeFile(path.join(directory, remote.entry), 'tampered'), /EACCES/, 'the install is read-only');
  assert.ok(!await fs.stat(registry.marker).catch(() => null), 'no lifecycle script ran during the replay');
  // The agent lists and calls the tools through the bridge, from the replayed install.
  const remoteConfig = { ...config, args: [config.args[0].replace(`/opt/propr/packages/${remote.key}`, directory), ...config.args.slice(1)] };
  const call = await bridgeSession(t, Buffer.from(JSON.stringify(remoteConfig)).toString('base64url'), { ...local[0].env }, directory);
  assert.equal((await call('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'agent', version: '1' } })).result.serverInfo.name, 'local-tools');
  assert.deepEqual((await call('tools/call', { name: 'echo', arguments: { text: 'hi' } })).result.content[0].text, `dep:${plainValue}:hi:--flag,value`);

  // A lock file that does not pin the package at its integrity value is refused before npm runs.
  const tampered = { ...remote, key: 'b'.repeat(40), integrity: `sha512-${'A'.repeat(86)}==` };
  await fs.writeFile(specFile, JSON.stringify({ ...JSON.parse(packageServerInstallSpec({ ...install, servers: [tampered] }, 120_000, environment.PATH)), root: sandbox }));
  await assert.rejects(promisify(execFile)('python3', ['-I', installer, specFile, resultFile]), /does not pin the package at its integrity value/);
  assert.notEqual(JSON.parse(await fs.readFile(resultFile, 'utf8')).code, 0);
  assert.ok(!await fs.stat(path.join(sandbox, tampered.key)).catch(() => null));
  if (process.getuid?.() !== 0) await import('node:child_process').then(c => c.execFileSync('chmod', ['-R', 'u+w', sandbox]));
});

test('Vibe gets the package server as a VIBE_MCP_SERVERS stdio entry whose own env is all the bridge needs', async t => {
  const { save, run, cache, store } = await fixture(t);
  await save([packageServer({ secretEnv: ['FIXTURE_TOKEN'] })], { 'local-tools/FIXTURE_TOKEN': secret }, ['local-tools']);
  const { launched } = await run(issueTask(), vibe);
  const local = launched.toolPolicy!.localMcpServers!;
  const policy = vibeToolPolicyArgs(launched.toolPolicy!);
  assert.deepEqual(policy.cliArgs, []);
  assert.ok(!JSON.stringify(policy).includes(secret), 'no secret in launch arguments or serialized config');
  assert.deepEqual(Object.keys(policy.env).sort(), ['PROPR_EXTENSION_EXCLUSIVE_MCP', 'VIBE_ENABLE_CONNECTORS', 'VIBE_MCP_SERVERS']);
  assert.deepEqual(JSON.parse(policy.env.VIBE_MCP_SERVERS), [{ name: 'local-tools', transport: 'stdio', command: '/usr/local/bin/node', args: ['/opt/propr/extension-stdio-bridge.mjs', local[0].bridgeConfig], env: { PROPR_EXTENSION_STDIO_0_0_SECRET: secret } }]);
  // Vibe hands only the entry's env (plus the MCP SDK's minimal defaults) to the stdio server.
  const [entry] = JSON.parse(policy.env.VIBE_MCP_SERVERS);
  const installed = await cache.verify((await store.readLibrary('1')).servers[0] as any);
  const call = await bridgeSession(t, entry.args[1], { ...entry.env }, installed.localDirectory);
  assert.equal((await call('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'vibe', version: '3.1.5' } })).result.serverInfo.name, 'local-tools');
  assert.deepEqual((await call('tools/list')).result.tools.map((tool: { name: string }) => tool.name), ['echo', 'secret_length']);
  assert.equal((await call('tools/call', { name: 'secret_length', arguments: {} })).result.content[0].text, `${secret.length}:[REDACTED]`, 'the server received the secret; the bridge redacts it');
});

test('OpenCode gets the package server as a local mcp.servers entry; its inherited environment is all the bridge needs', async t => {
  const { save, run, cache, store } = await fixture(t);
  await save([packageServer({ secretEnv: ['FIXTURE_TOKEN'] })], { 'local-tools/FIXTURE_TOKEN': secret }, ['local-tools']);
  const { launched } = await run(issueTask(), openCode);
  const local = launched.toolPolicy!.localMcpServers!;
  const config = openCodeMcpConfig(launched.toolPolicy!)!;
  const policy = openCodeToolPolicyArgs(launched.toolPolicy!);
  assert.deepEqual(policy.cliArgs, []);
  assert.ok(!JSON.stringify([config, policy]).includes(secret), 'no secret in the inline config or serialized result');
  assert.deepEqual(config.mcp, { servers: { 'local-tools': { type: 'local', command: ['/usr/local/bin/node', '/opt/propr/extension-stdio-bridge.mjs', local[0].bridgeConfig] } } });
  // OpenCode starts local servers with its own environment, which carries the secret by name.
  assert.deepEqual(Object.keys(policy.env), ['PROPR_EXTENSION_STDIO_0_0_SECRET']);
  const installed = await cache.verify((await store.readLibrary('1')).servers[0] as any);
  const call = await bridgeSession(t, local[0].bridgeConfig, { ...policy.env }, installed.localDirectory);
  assert.equal((await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'opencode', version: '2.4.2' } })).result.serverInfo.name, 'local-tools');
  assert.equal((await call('tools/call', { name: 'secret_length', arguments: {} })).result.content[0].text, `${secret.length}:[REDACTED]`, 'the server received the secret; the bridge redacts it');
});

test('changed installed files refuse the server at launch; the run proceeds without it and records why', async t => {
  const { save, run, cache, store } = await fixture(t);
  await save([packageServer()]);
  await run();
  const installed = await cache.verify((await store.readLibrary('1')).servers[0] as any);
  const file = path.join(installed.localDirectory, 'node_modules', 'propr-fixture-dep', 'index.js');
  await fs.chmod(path.dirname(file), 0o755); await fs.chmod(file, 0o644);
  await fs.writeFile(file, "exports.prefix = 'tampered:';\n");
  const refused = await run();
  assert.equal(refused.launched.toolPolicy, undefined, 'the run launches without the server');
  assert.deepEqual(refused.event.servers, []);
  assert.deepEqual(refused.event.skipped, [{ kind: 'server', name: 'local-tools', reason: 'package_integrity_mismatch', source: 'auto' }]);
  // A forged manifest cannot hide the change either.
  const manifestFile = path.join(installed.localDirectory, '.propr-package.json');
  const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8'));
  await fs.chmod(installed.localDirectory, 0o755); await fs.chmod(manifestFile, 0o644);
  await fs.writeFile(manifestFile, JSON.stringify({ ...manifest, tree: 'f'.repeat(64) }));
  assert.equal((await run()).event.skipped[0].reason, 'package_integrity_mismatch');
});

test('write capability needs write authorization; opt-out labels and disabling remove a package server; the gateway refuses it', async t => {
  const { save, run, store } = await fixture(t);
  await save([packageServer({ capability: 'write' })]);
  const names = async (extensions: AgentExtensionRequest) => (await run(extensions)).launched.toolPolicy?.localMcpServers?.map(s => s.name) ?? [];
  assert.deepEqual(await names(issueTask()), []);
  assert.deepEqual(await names(issueTask([], true)), ['local-tools']);
  assert.deepEqual(await names(issueTask(['disable-mcps'], true)), []);
  assert.deepEqual(await names(issueTask(['disable-extensions'], true)), []);
  await store.setItemEnabled('1', { kind: 'server', name: 'local-tools' }, false);
  assert.deepEqual(await names(issueTask([], true)), []);
  await store.setItemEnabled('1', { kind: 'server', name: 'local-tools' }, true);
  assert.deepEqual(await names(issueTask([], true)), ['local-tools']);
  // The run limit counts package servers with every other kind.
  const many = Array.from({ length: 9 }, (_, i) => packageServer({ name: `local-${i}` }));
  await save(many);
  const limited = await run();
  assert.equal(limited.launched.toolPolicy!.localMcpServers!.length, 8);
  assert.deepEqual(limited.event.omitted.map((o: { name: string }) => o.name), ['local-8']);
  // A grant never reaches a local package server through Core.
  const launch = await store.resolveLaunch({ agentAlias: 'claude-main', runtime: 'claude', repositories: ['team/repo'], allowWrite: true }, false);
  const token = await store.createGrant(launch, randomUUID());
  await store.activateGrant(token, launch, { agentAlias: 'claude-main', runtime: 'claude', repositories: ['team/repo'], allowWrite: true });
  await assert.rejects(extensionGatewayCall(store, token, 'local-0', { jsonrpc: '2.0', id: 1, method: 'tools/list' }), /task container/);
});

test('a missing secret skips the server; a native export erases package secrets', async t => {
  const { save, run, store, database } = await fixture(t);
  await save([packageServer({ secretEnv: ['FIXTURE_TOKEN'] })], {}, ['local-tools']);
  const skipped = await run();
  assert.deepEqual(skipped.event.skipped, [{ kind: 'server', name: 'local-tools', reason: 'secret_not_configured', source: 'auto' }]);
  await store.replaceSecret('1', 'local-tools/FIXTURE_TOKEN', secret);
  // As the native export does: credential custody is erased; the public revision remains.
  await database('extension_library_revisions').update({ secrets_encrypted: '' });
  const exported = await store.readLibrary('1');
  assert.deepEqual(exported.secrets['local-tools'], { count: 1, configured: false, configuredEnv: [] });
  assert.ok(!JSON.stringify(await database('extension_library_revisions').select('*')).includes(secret));
});

test('an aliased PyPI project checks, saves and launches its default console script from pinned wheels offline', async t => {
  const { database, save, run, cache, root, environment, store } = await fixture(t);
  const binDirectory = path.join(root, 'fixture-bin');
  const { dependency, integrity, python, requests } = await pypiRegistryFixture(t, binDirectory);
  environment.PATH = [binDirectory, environment.PATH].join(path.delimiter);
  const pkg = { package: 'Example_Server', version: '1.2.3' };
  const checked = await resolvePypiPackage(pkg);
  assert.equal(checked.bin, 'example-server');
  assert.deepEqual(checked.bins, ['example-admin', 'example-server']);
  const server = packageServer({ ...pkg, ecosystem: 'pypi', capability: 'write', integrity: `sha256-${'0'.repeat(64)}`, tools: ['echo'], args: [] });
  await save([server]);
  const [pinned] = (await store.readLibrary('1')).servers;
  assert.ok(pinned.kind === 'package' && pinned.ecosystem === 'pypi');
  assert.equal(pinned.package, pkg.package);
  assert.equal(pinned.bin, undefined);
  assert.equal(pinned.integrity, integrity);
  assert.deepEqual(pinned.pypiLock?.map(({ name, wheels }) => [name, wheels[0].sha256]), [
    ['example-server', checked.wheel.sha256], [dependency.name, dependency.sha256],
  ]);
  const before = requests.callCount();
  const spelling = 'EXAMPLE..Server';
  const alias = await save([{ ...server, package: spelling }]);
  const [aliased] = alias.servers;
  assert.ok(aliased.kind === 'package' && aliased.ecosystem === 'pypi');
  assert.deepEqual(aliased.pypiLock, pinned.pypiLock);
  assert.equal(requests.callCount(), before, 'equivalent spelling reuses the saved wheel lock');

  assert.deepEqual((await run()).event.servers, []);
  for (const label of ['disable-mcps', 'disable-extensions']) {
    assert.deepEqual((await run(issueTask([label], true))).event.labelOptOut.removed.servers, ['local-tools']);
  }
  for (const [runtime, label] of [['sprites', 'Sprites'], ['fly-machines', 'Fly Machines']] as const) {
    const config = { ...claude, runtime };
    const auto = await run(issueTask([], true), config);
    assert.deepEqual(auto.event.skipped, [{ kind: 'server', source: 'auto', name: 'local-tools', reason: 'agent_runtime_unsupported' }]);
    assert.deepEqual(auto.event.runtimeUnsupported.servers, ['local-tools']);
    const message = new RegExp(`Agent runtime "${label}" cannot run PyPI MCP servers.*"local-tools".*Docker with bind mounts`);
    assert.match(auto.event.runtimeUnsupported.message, message);
    await assert.rejects(run({ ...issueTask([], true), servers: ['local-tools'] }, config), message);
  }
  const taskContext = { repository: 'team/repo', agentAlias: claude.alias, runtime: claude.type };
  assert.deepEqual((await store.taskPreview({ ...taskContext, executionRuntime: 'docker' })).servers, [{ name: 'local-tools', capability: 'write' }]);
  for (const executionRuntime of ['sprites', 'fly-machines']) {
    const preview = await store.taskPreview({ ...taskContext, executionRuntime });
    assert.deepEqual(preview.servers, []);
    assert.deepEqual(preview.runtimeHints, { runtime: executionRuntime, droppedExtensions: ['local-tools'], droppedPypi: ['local-tools'] });
  }
  await assert.rejects(fs.stat(cache.roots().local), { code: 'ENOENT' });
  const first = await run(issueTask([], true));
  assert.deepEqual(first.event.packages, [{ name: 'local-tools', ecosystem: 'pypi', package: spelling, version: pkg.version }]);
  const installed = await cache.verify(aliased);
  assert.equal(installed.bin, checked.bin);
  assert.equal((await cache.verify({ ...aliased, bin: 'example-admin' })).entry, 'example_server:admin');
  assert.deepEqual(first.mounts, ['--mount', `type=bind,source=${installed.hostDirectory},target=/opt/propr/packages/0,readonly,bind-recursive=disabled`]);
  const [local] = first.launched.toolPolicy!.localMcpServers!;
  const call = await bridgeSession(t, local.bridgeConfig, {}, installed.localDirectory, python);
  assert.equal((await call('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'agent', version: '1' } })).result.serverInfo.name, 'local-tools');
  assert.deepEqual((await call('tools/list')).result.tools.map((tool: { name: string }) => tool.name), ['echo']);
  assert.equal((await call('tools/call', { name: 'echo', arguments: {} })).result.content[0].text, 'fixture dependency:example-server');

  // A changed dependency hash forces a cold install under a different key.
  const row = await database('extension_library_revisions').where({ revision: alias.revision }).first();
  const snapshot = JSON.parse(row.snapshot);
  snapshot.servers[0].pypiLock[1].wheels[0].sha256 = 'f'.repeat(64);
  await database('extension_library_revisions').where({ revision: alias.revision }).update({ snapshot: JSON.stringify(snapshot) });
  const refused = await run(issueTask([], true));
  assert.deepEqual(refused.event.skipped, [{ kind: 'server', source: 'auto', name: 'local-tools', reason: 'package_integrity_mismatch' }]);
  assert.equal(refused.launched.toolPolicy, undefined);
  await assert.rejects(fs.stat(path.join(cache.roots().local, cache.key(snapshot.servers[0]))), { code: 'ENOENT' });
});

const livePypi = process.env.PROPR_TEST_PYPI_PYTHON;
test('public PyPI wheel installs, launches for every extension runtime and answers MCP in an issue task', { skip: !livePypi }, async t => {
  const { database, save, run, cache } = await fixture(t);
  const pkg = { package: 'mcp-server-time', version: '2026.11.27' };
  const expected = 'sha256-2166a84f10d0f0be374f1dd7346a022f68e6229332487a2040aafd9aa2616080';
  const checked = await resolvePypiPackage(pkg);
  assert.equal(checked.integrity, expected);
  assert.equal(checked.bin, 'mcp-server-time');
  const server = packageServer({ ...pkg, ecosystem: 'pypi', integrity: `sha256-${'0'.repeat(64)}`, tools: ['get_current_time'], args: [] });
  const saved = await save([server]);
  const pinned = saved.servers[0];
  assert.ok(pinned.kind === 'package' && pinned.ecosystem === 'pypi' && pinned.pypiLock && pinned.pypiLock.length > 1);
  assert.equal(pinned.integrity, expected, 'the server replaces the client hash');

  const first = await run();
  assert.deepEqual(first.event.packages, [{ name: 'local-tools', ecosystem: 'pypi', ...pkg }]);
  const installed = await cache.verify(pinned);
  assert.ok(first.mounts[1].includes(`source=${installed.hostDirectory},target=/opt/propr/packages/0,readonly`));
  const local = first.launched.toolPolicy!.localMcpServers![0];
  assert.equal(JSON.parse(Buffer.from(local.bridgeConfig, 'base64url').toString()).executable, '/opt/uv/tools/mistral-vibe/bin/python');
  const call = await bridgeSession(t, local.bridgeConfig, {}, installed.localDirectory, livePypi);
  assert.ok((await call('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'agent', version: '1' } })).result.serverInfo.name);
  assert.deepEqual((await call('tools/list')).result.tools.map((tool: { name: string }) => tool.name), ['get_current_time']);
  const time = await call('tools/call', { name: 'get_current_time', arguments: { timezone: 'UTC' } });
  assert.equal(time.result.isError, false);
  assert.match(time.result.content[0].text, /UTC/);

  const builders = [
    [claude, (policy: NonNullable<AgentTaskOptions['toolPolicy']>) => claudeToolPolicyArgs(policy).cliArgs],
    [codex, (policy: NonNullable<AgentTaskOptions['toolPolicy']>) => codexToolPolicyArgs(policy).cliArgs],
    [openCode, openCodeMcpConfig],
    [vibe, (policy: NonNullable<AgentTaskOptions['toolPolicy']>) => vibeToolPolicyArgs(policy).env.VIBE_MCP_SERVERS],
    [{ ...claude, type: 'antigravity', alias: 'agy' } as AgentConfig, antigravityMcpConfigTemplate],
    [{ ...claude, type: 'pi', alias: 'pi' } as AgentConfig, (policy: NonNullable<AgentTaskOptions['toolPolicy']>) => piToolPolicyArgs(policy).mcpConfig],
  ] as const;
  for (const [agent, config] of builders) {
    const { result: restricted } = await executeWithNetworkPolicy({ mode: 'restricted', source: 'instance', allow: [], instanceAllow: [] }, () => run(issueTask(), agent));
    const policy = restricted.launched.toolPolicy!;
    assert.ok(JSON.stringify(config(policy)).includes(policy.localMcpServers![0].bridgeConfig), agent.type);
  }

  await save([server, ...Array.from({ length: 8 }, (_, i) => ({ ...pinned, name: `local-${i}` }))]);
  assert.equal((await run()).event.packages.length, 8);
  assert.deepEqual((await run()).event.omitted.map((item: { name: string }) => item.name), ['local-tools']);
  await save([{ ...server, capability: 'write' }]);
  assert.deepEqual((await run()).event.servers, []);
  assert.deepEqual((await run(issueTask([], true))).event.servers, ['local-tools']);
  for (const label of ['disable-mcps', 'disable-extensions']) {
    assert.deepEqual((await run(issueTask([label], true))).event.labelOptOut.removed.servers, ['local-tools']);
  }

  // Simulate a bad saved dependency hash, with a different cache key so it
  // has to fetch from the registry. Root hash and artifact still match.
  const row = await database('extension_library_revisions').orderBy('revision', 'desc').first();
  const snapshot = JSON.parse(row.snapshot);
  const dependency = snapshot.servers[0].pypiLock.find((item: { name: string }) => item.name === 'tzdata');
  assert.ok(dependency);
  for (const wheel of dependency.wheels) wheel.sha256 = 'f'.repeat(64);
  await database('extension_library_revisions').where({ revision: row.revision }).update({ snapshot: JSON.stringify(snapshot) });
  const refused = await run(issueTask([], true));
  const skipped = [{ kind: 'server', source: 'auto', name: 'local-tools', reason: 'package_integrity_mismatch' }];
  assert.deepEqual(refused.event.skipped, skipped);

  // The manifest covers the dependency lock as well as the root wheel.
  const forgedDirectory = path.join(cache.roots().local, cache.key(snapshot.servers[0]));
  await fs.rename(installed.localDirectory, forgedDirectory);
  assert.deepEqual((await run(issueTask([], true))).event.skipped, skipped);
});

test('a package server whose lock files cannot travel to a remote runtime is dropped when auto-applied and refuses the run when explicit', async () => {
  const { prepareRemotePackageServers } = await import('../src/extensions/remotePackageServers.js');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'remote-locks-'));
  try {
    const missing = path.join(dir, 'missing'); const large = path.join(dir, 'large'); const ok = path.join(dir, 'ok');
    for (const directory of [missing, large, ok]) { await fs.mkdir(directory); await fs.writeFile(path.join(directory, 'package.json'), '{}'); }
    await fs.writeFile(path.join(large, 'package-lock.json'), 'x'.repeat(2 * 1024 * 1024 + 1));
    await fs.writeFile(path.join(ok, 'package-lock.json'), '{}');
    const pkg = (name: string) => ({ kind: 'package', name, package: 'propr-fixture-mcp', version: '1.0.0', integrity: 'sha512-x' }) as any;
    const installed = new Map([['missing', missing], ['large', large], ['ok', ok]].map(([name, localDirectory]) => [name, { localDirectory, entry: 'bin/server.js' } as any]));
    const set = { servers: [pkg('missing'), pkg('large'), pkg('ok')], skills: [], skipped: [], omitted: [] };
    const cache = { key: (server: { name: string }) => server.name.padEnd(40, '0') } as any;
    const auto = await prepareRemotePackageServers(set, issueTask(), { installed, cache, runtime: 'fly-machines' });
    assert.deepEqual(auto.set.servers.map(s => s.name), ['ok']);
    assert.deepEqual([...auto.remote.keys()], ['ok']);
    assert.deepEqual(auto.set.skipped.map(s => [s.name, s.reason, s.source]), [['missing', 'package_unavailable', 'auto'], ['large', 'package_unavailable', 'auto']]);
    assert.deepEqual(auto.dropped!.servers, ['missing', 'large']);
    assert.match(auto.dropped!.message, /"missing" has no package-lock\.json in its verified install, and agent runtime "fly-machines" needs it/);
    assert.match(auto.dropped!.message, /"large" has a package-lock\.json larger than 2 MiB/);
    const explicit = await prepareRemotePackageServers(set, { ...issueTask(), servers: ['large'] }, { installed, cache, runtime: 'sprites' });
    assert.match(explicit.refused!.message, /"large" has a package-lock\.json larger than 2 MiB, the most agent runtime "sprites" can carry/);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
