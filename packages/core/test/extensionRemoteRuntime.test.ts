import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ExtensionLibraryInput, ExtensionLibraryServer, ExtensionLibraryServerInput, ResolvedExtensionSet } from '@propr/shared';
import { extensionTestResources } from './helpers/extensionTestResources.js';
import { ExtensionLibraryStore } from '../src/extensions/extensionProfileStore.js';
import { executeWithExtensions, currentExtensionLaunch, isExtensionAgentLaunch } from '../src/extensions/extensionLaunch.js';
import { extensionRuntimeFilterForRun } from '../src/extensions/extensionLaunchContext.js';
import { taskRunExtensionRequest } from '../src/extensions/extensionRunResolution.js';
import { applyRuntimeSupport, extensionRuntimeSupport, serverExtensionClass, type ExtensionRuntimeSupport } from '../src/extensions/extensionRuntimeSupport.js';
import type { AgentConfig, AgentExecutionResult, AgentExtensionRequest, AgentTaskOptions } from '../src/agents/types.js';
import { up } from '../src/db/migrations/20261013210000_extension_profiles.js';
import { up as grantMigration } from '../src/db/migrations/20261013220000_extension_grant_network.js';
import { up as libraryMigration } from '../src/db/migrations/20261113000000_extension_library.js';

const server = (extra: Partial<ExtensionLibraryServerInput> = {}): ExtensionLibraryServerInput => ({ kind: 'https', name: 'docs', url: 'https://8.8.8.8/mcp', enabled: true, tools: ['lookup'], capability: 'read', authentication: 'none', repositories: [], agents: [], autoApply: true, ...extra } as ExtensionLibraryServerInput);
const skillFiles = () => [{ path: 'SKILL.md', content: Buffer.from('---\nname: release-notes\ndescription: Writes release notes\n---\nWrite them.').toString('base64') }];
const result = { success: true, executionTimeMs: 0, modifiedFiles: [], commitMessage: null, logs: '', modelUsed: 'synthetic' };
const claude = { type: 'claude', alias: 'claude-main', id: randomUUID(), enabled: true, dockerImage: 'synthetic', configPath: '/unused', supportedModels: ['synthetic'] } as AgentConfig;
const issueTask = (): AgentExtensionRequest => taskRunExtensionRequest({ kind: 'issue', repository: 'team/repo' });
/** A Sprites-like runtime: uploads skills, reaches the gateway at a public URL, installs package servers, has no operator catalog executables. */
const remote = (capabilities: Partial<ExtensionRuntimeSupport['capabilities']> = {}): ExtensionRuntimeSupport => ({
  kind: 'sprites', capabilities: { skills: true, remoteMcp: true, packageMcp: true, catalogMcp: false, ...capabilities }, bindMounts: false, mcpEndpoint: 'https://propr.example/api/mcp',
});

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'extension-remote-'));
  const previous = process.env.PROPR_EGRESS_SOCKET_DIR; process.env.PROPR_EGRESS_SOCKET_DIR = root;
  extensionTestResources(t).defer(async () => { if (previous === undefined) delete process.env.PROPR_EGRESS_SOCKET_DIR; else process.env.PROPR_EGRESS_SOCKET_DIR = previous; await fs.rm(root, { recursive: true, force: true }); });
  extensionTestResources(t).defer(async () => { await (await import('../src/db/connection.js')).closeConnection(); });
  const database = extensionTestResources(t).database();
  await database.schema.createTable('config', c => { c.string('key').primary(); c.text('value'); });
  await database.schema.createTable('instance_members', c => { c.string('github_user_id').primary(); c.string('role'); });
  await database.schema.createTable('agent_definitions', c => { c.string('id').primary(); c.string('name'); });
  await database.schema.createTable('tasks', c => c.string('task_id').primary());
  await database.schema.createTable('task_history', c => { c.increments('history_id'); c.string('task_id'); c.string('state'); c.string('timestamp'); c.text('reason'); c.text('metadata'); });
  await database('instance_members').insert({ github_user_id: '1', role: 'admin' });
  await up(database); await grantMigration(database); await libraryMigration(database);
  const store = new ExtensionLibraryStore(database, { SYSTEM_TASK_SECRET: 'synthetic-remote-custody' });
  const bundle = await store.importSkill('1', skillFiles(), { kind: 'archive', filename: 'skill.tar' });
  const save = async (library: Omit<ExtensionLibraryInput, 'version'>) => store.saveLibrary('1', { version: 1, ...library }, {}, (await store.readLibrary('1')).revision);
  /** Without `runtimeSupport` the run resolves its runtime as the worker does; `fence` is the launch check `runAgent` applies. */
  const run = async (extensions: AgentExtensionRequest, runtimeSupport?: ExtensionRuntimeSupport | ExtensionRuntimeSupport[], fence?: (launch: ReturnType<typeof currentExtensionLaunch>) => void | Promise<void>) => {
    const taskId = randomUUID();
    await database('tasks').insert({ task_id: taskId });
    let launched: { prepared: AgentTaskOptions; launch: ReturnType<typeof currentExtensionLaunch>; filter: ReturnType<typeof extensionRuntimeFilterForRun> } | undefined;
    const options: AgentTaskOptions = { extensions, taskId, issueRef: { repoOwner: 'team', repoName: 'repo', number: 1 }, worktreePath: root, prompt: 'Run', githubToken: '' };
    const returned: AgentExecutionResult = await executeWithExtensions(claude, options, async prepared => {
      const launch = currentExtensionLaunch();
      await fence?.(launch);
      if (launch) await launch.beforeLaunch();
      // The filter placement sees for the agent's own launch, flagged as every agent caller flags it.
      const filter = extensionRuntimeFilterForRun({ taskId: prepared.taskId, extensionAgentLaunch: isExtensionAgentLaunch(prepared) });
      launched = { prepared, launch, filter };
      return result;
    }, store, Array.isArray(runtimeSupport) ? { runtimeSupports: runtimeSupport } : runtimeSupport ? { runtimeSupport } : {});
    const history = await database('task_history').where({ task_id: taskId });
    const entry = history.find(h => JSON.parse(h.metadata).event === 'extensions.resolved');
    return { launched: launched!, returned, event: entry && JSON.parse(entry.metadata), reason: entry?.reason as string | undefined };
  };
  return { save, run, bundle, root };
}

test('a remote runtime receives validated skill files and gateway URL servers instead of Docker mounts', async t => {
  const { save, run, bundle, root } = await fixture(t);
  await save({ servers: [server()], skills: [{ bundleId: bundle.id, enabled: true, repositories: [], agents: [], autoApply: true }] });
  const { launched, returned, event } = await run(issueTask(), remote());
  const launch = launched.launch!;
  assert.deepEqual(launch.mounts, [], 'nothing is bind-mounted into a remote run');
  assert.deepEqual(launch.requires, { skills: ['release-notes'], remoteMcp: ['docs'], packageMcp: [], catalogMcp: [] });
  assert.equal(launch.packageInstall, undefined, 'nothing to install without package servers');
  assert.deepEqual(launch.skillFiles!.map(file => file.path), [`${bundle.id}/SKILL.md`]);
  assert.match(launch.skillFiles![0].content.toString(), /Write them\./);
  assert.equal(launch.gatewayUrl, 'https://propr.example/api/extensions/mcp');
  assert.deepEqual(launched.prepared.toolPolicy!.mcpServers!.map(s => s.url), ['https://propr.example/api/extensions/mcp/docs']);
  assert.match(launched.prepared.prompt, new RegExp(`/opt/propr/extensions/${bundle.id}/SKILL.md`));
  assert.deepEqual(await fs.readdir(root), [], 'no worker staging directory is created for an upload runtime');
  assert.equal(returned.extensionNotice, undefined);
  assert.equal(event.runtimeUnsupported, undefined);
});

test('auto-applied items a remote runtime cannot apply are dropped with a note; the run keeps going', async t => {
  const { save, run, bundle } = await fixture(t);
  await save({ servers: [server()], skills: [{ bundleId: bundle.id, enabled: true, repositories: [], agents: [], autoApply: true }] });
  const { launched, returned, event, reason } = await run(issueTask(), remote({ remoteMcp: false }));
  assert.deepEqual(launched.launch!.requires, { skills: ['release-notes'], remoteMcp: [], packageMcp: [], catalogMcp: [] });
  assert.deepEqual(launched.prepared.toolPolicy!.mcpServers, []);
  assert.deepEqual(event.servers, []);
  assert.deepEqual(event.skipped, [{ kind: 'server', name: 'docs', reason: 'agent_runtime_unsupported', source: 'auto' }]);
  assert.deepEqual(event.runtimeUnsupported.servers, ['docs']);
  assert.match(reason!, /agent runtime "sprites" cannot apply/);
  assert.match(returned.extensionNotice!, /Agent runtime "sprites" cannot run URL MCP servers.*MCP server "docs"/);

  // Nothing left to apply: the run still launches, without extensions, and still carries the note.
  const none = await run(issueTask(), remote({ remoteMcp: false, skills: false }));
  assert.equal(none.launched.launch, undefined);
  assert.equal(none.launched.prepared.extensions, null);
  assert.match(none.returned.extensionNotice!, /skill bundle "release-notes"/);
  // Its items were still filtered for this runner: the agent launch stays bound to it for placement.
  assert.equal(isExtensionAgentLaunch(none.launched.prepared), true);
  assert.equal(none.launched.filter?.runner, 'sprites');
  assert.deepEqual(none.launched.filter?.classes, ['skills', 'remoteMcp']);
});

test('explicitly added items a remote runtime cannot apply refuse the run with the capability error naming them', async t => {
  const { save, run, bundle } = await fixture(t);
  await save({ servers: [server(), server({ name: 'manual', autoApply: false })], skills: [{ bundleId: bundle.id, enabled: true, repositories: [], agents: [], autoApply: false }] });
  await assert.rejects(run({ ...issueTask(), servers: ['manual'] }, remote({ remoteMcp: false })),
    (error: Error & { capability?: string }) => error.name === 'AgentRuntimeCapabilityError' && error.capability === 'remote_mcp' && /"manual"/.test(error.message) && !/"docs"/.test(error.message));
  await assert.rejects(run({ ...issueTask(), skills: [bundle.id] }, remote({ skills: false })),
    (error: Error & { capability?: string }) => error.capability === 'skills' && /"release-notes"/.test(error.message));
});

/** The built-in Docker runner: bind mounts and every class. */
const docker = (runner = 'docker'): ExtensionRuntimeSupport => ({ kind: 'docker', runner, capabilities: { skills: true, remoteMcp: true, packageMcp: true, catalogMcp: true }, bindMounts: true });

test('a runner list skips a runner that cannot apply explicitly added items and prepares them for the next listed runner that can', async t => {
  const { save, run, bundle, root } = await fixture(t);
  await save({ servers: [server({ name: 'manual', autoApply: false })], skills: [{ bundleId: bundle.id, enabled: true, repositories: [], agents: [], autoApply: false }] });
  // Sprites is preferred but cannot reach URL servers; Docker, listed next, can.
  const sprites = { ...remote({ remoteMcp: false }), runner: 'sprites' };
  const { launched, returned, event } = await run({ ...issueTask(), servers: ['manual'] }, [sprites, docker()]);
  assert.equal(launched.filter?.runner, 'docker', 'the items were prepared for the runner that can apply them');
  assert.deepEqual(launched.launch!.requires.remoteMcp, ['manual']);
  assert.deepEqual(launched.prepared.toolPolicy!.mcpServers!.map(s => s.name), ['manual']);
  assert.equal(returned.extensionNotice, undefined);
  assert.equal(event.runtimeUnsupported, undefined);
  assert.deepEqual(await fs.readdir(root), [], 'nothing to stage without skills');

  // Every listed runner refuses: the run fails naming each runner's refusal.
  await assert.rejects(run({ ...issueTask(), servers: ['manual'] }, [sprites, { ...remote({ remoteMcp: false }), runner: 'fly-machines', kind: 'fly-machines' }]),
    (error: Error & { capability?: string }) => error.name === 'AgentRuntimeCapabilityError' && error.capability === 'remote_mcp'
      && /^No listed agent runner can apply/.test(error.message) && /sprites: .*"manual"/.test(error.message) && /fly-machines: .*"manual"/.test(error.message));
  // A lone runner keeps its own refusal, unchanged.
  await assert.rejects(run({ ...issueTask(), servers: ['manual'] }, [sprites]),
    (error: Error) => error.name === 'AgentRuntimeCapabilityError' && !/No listed agent runner/.test(error.message) && /"manual"/.test(error.message));
});

test('a skill-only run listing Docker and Sprites is prepared for both, so placement can spill across them', async t => {
  const { save, run, bundle, root } = await fixture(t);
  await save({ servers: [], skills: [{ bundleId: bundle.id, enabled: true, repositories: [], agents: [], autoApply: true }] });
  const { extensionRuntimeSupportKey } = await import('../src/extensions/extensionRuntimeSupport.js');
  const sprites = { ...remote(), runner: 'sprites' };
  let staged: string[] = [];
  const { launched } = await run(issueTask(), [sprites, docker()], async () => { staged = await fs.readdir(root); });
  const launch = launched.launch!;
  assert.equal(launched.filter?.runner, 'sprites');
  assert.deepEqual(launch.skillFiles!.map(file => file.path), [`${bundle.id}/SKILL.md`], 'uploaded for Sprites');
  assert.ok(launch.mounts.some(arg => arg.includes('target=/opt/propr/extensions')), 'mounted for Docker');
  assert.deepEqual(staged, ['extensions']);
  // Placement compares the same key: Docker applies these items as Sprites does.
  assert.equal(extensionRuntimeSupportKey(docker(), launched.filter!.classes), launched.filter!.key);
  // Package and URL servers still bind the transport they were prepared for.
  assert.notEqual(extensionRuntimeSupportKey(docker(), ['packageMcp']), extensionRuntimeSupportKey(sprites, ['packageMcp']));
  assert.notEqual(extensionRuntimeSupportKey(docker(), ['remoteMcp']), extensionRuntimeSupportKey(sprites, ['remoteMcp']));
});

test('package servers run on a remote runtime that installs them; catalog stdio servers are a separate class it can lack', async () => {
  const pkg = { kind: 'package', name: 'local-files' } as ExtensionLibraryServer;
  const stdio = { kind: 'catalog', name: 'operator-tool', catalogId: 'tool' } as ExtensionLibraryServer;
  const url = { kind: 'https', name: 'docs' } as ExtensionLibraryServer;
  const set: ResolvedExtensionSet = { servers: [pkg, stdio, url], skills: [], skipped: [], omitted: [] };
  const classify = (s: ExtensionLibraryServer) => serverExtensionClass(s, s.name === 'operator-tool' ? 'stdio' : 'https');
  assert.equal(serverExtensionClass({ kind: 'catalog', name: 'internal' } as ExtensionLibraryServer, 'https'), 'remoteMcp');
  assert.equal(serverExtensionClass(pkg), 'packageMcp');
  assert.equal(serverExtensionClass(stdio, 'stdio'), 'catalogMcp');
  const auto = await applyRuntimeSupport(set, issueTask(), remote(), classify);
  assert.deepEqual(auto.set.servers.map(s => s.name), ['local-files', 'docs'], 'package servers are kept: Sprites and Fly install them');
  assert.deepEqual(auto.dropped!.servers, ['operator-tool']);
  assert.match(auto.dropped!.message, /cannot run operator catalog stdio MCP servers/);
  const explicitPackage = await applyRuntimeSupport(set, { ...issueTask(), servers: ['local-files'] }, remote(), classify);
  assert.deepEqual(explicitPackage.set.servers.map(s => s.name), ['local-files', 'docs']);
  await assert.rejects(applyRuntimeSupport(set, { ...issueTask(), servers: ['operator-tool'] }, remote(), classify),
    (error: Error & { capability?: string }) => error.capability === 'catalog_mcp' && /"operator-tool"/.test(error.message));
  // A custom runtime without the capability keeps the interim rule for package servers: dropped when auto-applied, refused when explicit.
  const custom = remote({ packageMcp: false });
  assert.deepEqual((await applyRuntimeSupport(set, issueTask(), custom, classify)).dropped!.servers, ['local-files', 'operator-tool']);
  await assert.rejects(applyRuntimeSupport(set, { ...issueTask(), servers: ['local-files'] }, custom, classify),
    (error: Error & { capability?: string }) => error.capability === 'package_mcp' && /"local-files"/.test(error.message));
  const docker = await applyRuntimeSupport(set, { ...issueTask(), servers: ['local-files'] }, { ...remote({ catalogMcp: true }), bindMounts: true }, classify);
  assert.equal(docker.set, set, 'a runtime that applies every class keeps the set untouched');
});

test('the run\'s runtime decides support: Docker applies all, Sprites and Fly upload skills and reach the gateway at their MCP URL', async () => {
  assert.deepEqual((await extensionRuntimeSupport({}, 'open', {})).capabilities, { skills: true, remoteMcp: true, packageMcp: true, catalogMcp: true });
  const sprites = await extensionRuntimeSupport({ runtime: 'sprites' }, 'open', { PROPR_SPRITES_MCP_URL: 'https://propr.example/api/mcp' });
  assert.deepEqual(sprites, { kind: 'sprites', runner: 'sprites', capabilities: { skills: true, remoteMcp: true, packageMcp: true, catalogMcp: false }, bindMounts: false, mcpEndpoint: 'https://propr.example/api/mcp' });
  assert.equal((await extensionRuntimeSupport({ runtime: 'fly-machines' }, 'open', { API_PUBLIC_URL: 'https://propr.example' })).capabilities.packageMcp, true);
  const fly = await extensionRuntimeSupport({ runtime: 'fly-machines' }, 'open', { API_PUBLIC_URL: 'https://propr.example' });
  assert.equal(fly.mcpEndpoint, 'https://propr.example/api/mcp');
  assert.equal(fly.capabilities.remoteMcp, true);
  // Fly Machines have no reverse forward: without a URL the run can reach, URL servers have no gateway and are unsupported.
  assert.equal((await extensionRuntimeSupport({ runtime: 'fly-machines' }, 'open', {})).capabilities.remoteMcp, false);
  // A runner list: every listed runner's support, in order, for preparation to evaluate before placement.
  const { extensionRuntimeSupports } = await import('../src/extensions/extensionRuntimeSupport.js');
  const listed = await extensionRuntimeSupports({ runtime: ['sprites', 'docker'] }, 'open', { PROPR_SPRITES_MCP_URL: 'https://propr.example/api/mcp' });
  assert.deepEqual(listed.map(support => [support.runner, support.bindMounts]), [['sprites', false], ['docker', true]]);
  assert.deepEqual((await extensionRuntimeSupports({ runtime: 'sprites' }, 'open', {})).map(support => support.runner), ['sprites']);
});

test('Sprites without a public MCP URL reach the gateway through the SSH reverse forward; with the forward off URL servers are dropped', async t => {
  // No public URL: #3817's transport plan picks the per-run forward, in open and restricted runs alike.
  for (const mode of ['open', 'restricted'] as const) {
    const support = await extensionRuntimeSupport({ runtime: 'sprites' }, mode, {});
    assert.equal(support.capabilities.remoteMcp, true, `${mode}: URL servers count as supported without a public URL`);
    assert.equal(support.mcpEndpoint, 'http://127.0.0.1:39080/api/mcp');
  }
  // The forward relays to PROPR_INTERNAL_API_URL, base path included.
  assert.equal((await extensionRuntimeSupport({ runtime: 'sprites' }, 'open', { PROPR_INTERNAL_API_URL: 'http://api:4000/propr' })).mcpEndpoint, 'http://127.0.0.1:39080/propr/api/mcp');
  const off = await extensionRuntimeSupport({ runtime: 'sprites' }, 'open', { PROPR_SPRITES_MCP_FORWARD: '0' });
  assert.equal(off.capabilities.remoteMcp, false);
  assert.equal(off.mcpEndpoint, undefined);

  const { save, run } = await fixture(t);
  await save({ servers: [server()], skills: [] });
  const forwarded = await run(issueTask(), await extensionRuntimeSupport({ runtime: 'sprites' }, 'open', {}));
  assert.equal(forwarded.launched.launch!.gatewayUrl, 'http://127.0.0.1:39080/api/extensions/mcp');
  assert.deepEqual(forwarded.launched.prepared.toolPolicy!.mcpServers!.map(s => s.url), ['http://127.0.0.1:39080/api/extensions/mcp/docs']);
  assert.deepEqual(forwarded.launched.launch!.requires!.remoteMcp, ['docs']);
  assert.equal(forwarded.returned.extensionNotice, undefined);

  const dropped = await run(issueTask(), off);
  assert.equal(dropped.launched.launch, undefined, 'nothing left to apply');
  assert.deepEqual(dropped.event.skipped, [{ kind: 'server', name: 'docs', reason: 'agent_runtime_unsupported', source: 'auto' }]);
  assert.match(dropped.returned.extensionNotice!, /Agent runtime "sprites" cannot run URL MCP servers.*MCP server "docs"/);
});

test('a run with only skills does not need a gateway URL; an MCP URL the gateway cannot be derived from leaves URL servers unsupported', async t => {
  const { save, run, bundle } = await fixture(t);
  await save({ servers: [], skills: [{ bundleId: bundle.id, enabled: true, repositories: [], agents: [], autoApply: true }] });
  // A proxy path not ending in /api/mcp: the gateway URL cannot be derived, but no URL server needs it.
  const proxied = { ...remote(), mcpEndpoint: 'https://proxy.example/propr-mcp' };
  const { launched } = await run(issueTask(), proxied);
  assert.deepEqual(launched.launch!.requires!.skills, ['release-notes']);
  assert.equal(launched.launch!.gatewayUrl, undefined);
  const support = await extensionRuntimeSupport({ runtime: 'sprites' }, 'open', { PROPR_SPRITES_MCP_URL: 'https://proxy.example/propr-mcp' });
  assert.equal(support.capabilities.remoteMcp, false, 'auto-applied URL servers are dropped with the note instead of failing the run');
  assert.equal(support.capabilities.skills, true);
});

test('a catalog server that does not resolve is unavailable, not a URL server the runtime lacks', async () => {
  const stdio = { kind: 'catalog', name: 'gone', catalogId: 'tool' } as ExtensionLibraryServer;
  const set: ResolvedExtensionSet = { servers: [stdio], skills: [], skipped: [], omitted: [] };
  const filtered = await applyRuntimeSupport(set, issueTask(), remote({ remoteMcp: false }), () => 'unavailable');
  assert.equal(filtered.dropped, undefined, 'not dropped as an unsupported class; the launch reports the catalog error as on Docker');
  assert.deepEqual(filtered.set.servers.map(s => s.name), ['gone']);
});

test('a Docker runtime registered with fewer extension classes drops auto-applied items before launch instead of failing at the launch fence', async t => {
  const { registerAgentRuntime, getAgentRuntime } = await import('../src/agents/runtime/registry.js');
  const { DockerRuntime } = await import('../src/agents/runtime/dockerRuntime.js');
  const { extensionLaunchRefusal } = await import('../src/agents/runtime/extensionCapabilities.js');
  t.after(() => registerAgentRuntime('docker', () => new DockerRuntime()));
  registerAgentRuntime('docker', () => {
    const runtime = new DockerRuntime();
    return Object.assign(runtime, { capabilities: { ...runtime.capabilities, extensions: { skills: true, remoteMcp: false, packageMcp: true } } });
  });
  const support = await extensionRuntimeSupport(claude, 'open', {});
  assert.deepEqual(support, { kind: 'docker', runner: 'docker', capabilities: { skills: true, remoteMcp: false, packageMcp: true, catalogMcp: true }, bindMounts: true });

  const { save, run, bundle } = await fixture(t);
  await save({ servers: [server(), server({ name: 'manual', autoApply: false })], skills: [{ bundleId: bundle.id, enabled: true, repositories: [], agents: [], autoApply: true }] });
  // The same check runAgent makes at launch, against the registered runtime's own capabilities.
  const fence = (launch: ReturnType<typeof currentExtensionLaunch>) => {
    const refusal = launch && extensionLaunchRefusal(getAgentRuntime(claude), launch.requires);
    if (refusal) throw refusal;
  };
  const auto = await run(issueTask(), undefined, fence);
  assert.deepEqual(auto.launched.launch!.requires, { skills: ['release-notes'], remoteMcp: [], packageMcp: [], catalogMcp: [] });
  assert.deepEqual(auto.event.skipped, [{ kind: 'server', name: 'docs', reason: 'agent_runtime_unsupported', source: 'auto' }]);
  assert.match(auto.returned.extensionNotice!, /Agent runtime "docker" cannot run URL MCP servers.*MCP server "docs"/);
  // Explicitly added: refused during preparation, naming the item, before anything launches.
  let launched = false;
  await assert.rejects(run({ ...issueTask(), servers: ['manual'] }, undefined, () => { launched = true; }),
    (error: Error & { capability?: string }) => error.name === 'AgentRuntimeCapabilityError' && error.capability === 'remote_mcp' && /"manual"/.test(error.message));
  assert.equal(launched, false);
});

test('every agent caller flags its launch as the extension launch when all items were dropped for the runner', async () => {
  assert.equal(isExtensionAgentLaunch({ extensions: null }), false);
  assert.equal(isExtensionAgentLaunch({ extensions: null, extensionRuntimeFiltered: true }), true);
  for (const agent of ['Claude', 'Codex', 'OpenCode', 'Vibe', 'Antigravity', 'Pi']) {
    const source = await fs.readFile(new URL(`../src/agents/impl/${agent}Agent.ts`, import.meta.url), 'utf8');
    assert.match(source, /extensionAgentLaunch: isExtensionAgentLaunch\(options\)/, agent);
    assert.doesNotMatch(source, /extensionAgentLaunch: !!options\.extensions/, agent);
  }
});
