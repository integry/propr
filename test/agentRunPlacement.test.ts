import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { after, before, mock, test } from 'node:test';
import { Redis } from 'ioredis';

const calls: Array<{ args: string[]; options: Record<string, any> }> = [];
await mock.module('../packages/core/src/claude/docker/dockerExecutor.js', {
    namedExports: {
        executeDockerCommand: async (_command: string, args: string[], options: Record<string, any> = {}) => {
            calls.push({ args, options });
            return { stdout: '', stderr: '', exitCode: 0, messageTimestamps: new Map() };
        },
    },
});

const { closeConnection } = await import('../packages/core/src/db/connection.ts');
const {
    AGENT_RUNTIME_ENV, assertAgentRuntimeSupports, assertNativeGoalRuntime, assertRuntimePackagesSupported, registerAgentRuntime, resolveAgentRunner,
    resolveAgentRunnerList, resolveNativeGoalLaunch, runAgent,
} = await import('../packages/core/src/agents/runtime/registry.ts');
const { DockerRuntime, DOCKER_RUNTIME_CAPABILITIES } = await import('../packages/core/src/agents/runtime/dockerRuntime.ts');
const { AgentRunPlacementError, planAgentRunPlacement } = await import('../packages/core/src/agents/runtime/agentRunPlacement.ts');
const { AgentRunSpecBuilder, agentRunNetwork } = await import('../packages/core/src/agents/runtime/agentRunSpec.ts');
const { agentRunnerSpillAfterMs, parseAgentRunnerList, selectedAgentRuntimeName, selectedAgentRuntimeNames, setAgentRunnerDefinitions } = await import('../packages/core/src/agents/runtime/runtimeSelection.ts');
const { launchContext, extensionRuntimeFilterContext } = await import('../packages/core/src/extensions/extensionLaunchContext.ts');
const { admitAgentExecution, agentAdmissionKeys, eligibleAdmissionCandidates } = await import('../packages/core/src/agents/agentRunAdmission.ts');
const { normalizeComputeUsage, formatComputeUsage } = await import('../packages/core/src/agents/runtime/computeUsage.ts');

type Runtime = import('../packages/core/src/agents/runtime/registry.ts').ProviderAgentRuntime;
type Spec = import('../packages/core/src/agents/runtime/types.ts').AgentRunSpec;

function spec(): Spec {
    return new AgentRunSpecBuilder({
        agentType: 'claude', image: 'propr/agent:test', name: 'claude-issue-1-abc', stdin: true, user: '0:0',
        network: agentRunNetwork('bridge'), security: { capAdd: ['CHOWN'] },
        workspace: { hostPath: '/tmp/w', containerPath: '/home/node/workspace', readOnly: false },
    }).workspaceMount().command('claude', '-p', '-').build();
}

/** A runtime that can do everything Docker can, except what `overrides` take away. */
function fake(kind: string, overrides: Partial<Runtime['capabilities']> = {}, extra: Partial<Runtime> = {}): Runtime {
    return {
        kind, capabilities: { ...DOCKER_RUNTIME_CAPABILITIES, ...overrides },
        start: () => { throw new Error('not launched in placement tests'); },
        ...extra,
    } as Runtime;
}

const runner = (id: string, enabled = true) => ({ runner: { id, kind: id, settings: {}, enabled }, ...(!enabled && { refusal: `Agent runner "${id}" (set by agent configuration) is disabled` }) });

function deps(runtimes: Record<string, Runtime>, packages: readonly string[] = []) {
    return {
        runtimeFor: (definition: { id: string }) => runtimes[definition.id],
        assertSupports: assertAgentRuntimeSupports,
        assertRuntimePackages: (runtime: Runtime, prepared: Spec) => assertRuntimePackagesSupported(runtime, prepared, async () => packages),
    };
}

after(async () => {
    await closeConnection();
    setAgentRunnerDefinitions([]);
});

test('an agent runtime is one runner id or an ordered list; PROPR_AGENT_RUNTIME takes a comma-separated list', () => {
    assert.deepEqual(parseAgentRunnerList(' Docker , sprites,docker,, '), ['docker', 'sprites']);
    assert.deepEqual(parseAgentRunnerList(['fly-machines', 'Docker']), ['fly-machines', 'docker']);
    assert.deepEqual(selectedAgentRuntimeNames({ runtime: ['sprites', 'docker'] }, {}), ['sprites', 'docker']);
    assert.deepEqual(selectedAgentRuntimeNames(null, { [AGENT_RUNTIME_ENV]: 'sprites,docker' }), ['sprites', 'docker']);
    assert.deepEqual(selectedAgentRuntimeNames({ runtime: [] }, { [AGENT_RUNTIME_ENV]: 'sprites' }), ['sprites']);
    assert.equal(selectedAgentRuntimeName({ runtime: 'fly-machines,docker' }, {}), 'fly-machines');
    assert.deepEqual(resolveAgentRunnerList({ runtime: ['sprites', 'docker'] }, {}).map(entry => entry.runner.id), ['sprites', 'docker']);
    assert.throws(() => resolveAgentRunnerList({ runtime: ['docker', 'nope'] }, {}), /Unknown agent runtime "nope" \(set by agent configuration\)/);
    // The preferred runner is the first enabled one.
    setAgentRunnerDefinitions([{ id: 'docker-off', kind: 'docker', settings: {}, enabled: false }]);
    assert.equal(resolveAgentRunner({ runtime: ['docker-off', 'sprites'] }, {}).id, 'sprites');
    assert.throws(() => resolveAgentRunner({ runtime: ['docker-off'] }, {}), /is disabled/);
    setAgentRunnerDefinitions([]);
});

test('the spill threshold defaults to 60 seconds, is configurable, and 0 spills at once', () => {
    assert.equal(agentRunnerSpillAfterMs({}), 60_000);
    assert.equal(agentRunnerSpillAfterMs({ PROPR_AGENT_RUNNER_SPILL_SECONDS: '5' }), 5_000);
    assert.equal(agentRunnerSpillAfterMs({ PROPR_AGENT_RUNNER_SPILL_SECONDS: '0' }), 0);
    assert.equal(agentRunnerSpillAfterMs({ PROPR_AGENT_RUNNER_SPILL_SECONDS: 'soon' }), 60_000);
    // The first attempt tries every runner; then only the preferred one, one more per threshold waited.
    assert.equal(eligibleAdmissionCandidates(3, undefined, 60_000, 0), 3);
    assert.equal(eligibleAdmissionCandidates(3, 1_000, 60_000, 1_000), 1);
    assert.equal(eligibleAdmissionCandidates(3, 1_000, 60_000, 60_999), 1);
    assert.equal(eligibleAdmissionCandidates(3, 1_000, 60_000, 61_000), 2);
    assert.equal(eligibleAdmissionCandidates(3, 1_000, 60_000, 500_000), 3);
    assert.equal(eligibleAdmissionCandidates(3, 1_000, 0, 1_000), 3);
});

test('placement skips runners that cannot run the run and keeps the order of the rest', async () => {
    const restricted = { ...spec(), network: { ...spec().network, restriction: { source: 'instance policy', allow: [] } } } as unknown as Spec;
    const readOnly = { ...spec(), workspace: { ...spec().workspace, readOnly: true } };
    const credential = { ...spec(), mounts: [...spec().mounts, { type: 'bind' as const, source: '/home/u/.claude', target: '/home/node/.claude', readOnly: true, purpose: 'credential' as const, order: 99 }] };
    const cases: Array<{ name: string; spec: Spec; skipped: Runtime; reason: RegExp; packages?: string[]; options?: Record<string, unknown>; extensions?: boolean }> = [
        { name: 'restricted network', spec: restricted, skipped: fake('open-only', { supportsRestrictedNetwork: false }), reason: /cannot enforce the restricted network policy/ },
        { name: 'CLI version', spec: spec(), skipped: fake('pinned', {}, { unsupportedAgentConfig: () => 'CLI 1.0 is not provided' }), reason: /CLI 1\.0 is not provided/ },
        { name: 'runtime packages', spec: spec(), skipped: fake('no-packages', { supportsRuntimePackages: false }), reason: /cannot install the configured runtime packages \(ripgrep\)/, packages: ['ripgrep'] },
        { name: 'bind mounts', spec: credential, skipped: fake('no-binds', { supportsBindMounts: false, workspaceTransports: ['clone'] }), reason: /cannot bind-mount the workspace or credentials/ },
        { name: 'read-only workspace', spec: readOnly, skipped: fake('clone-only', { supportsBindMounts: false, workspaceTransports: ['clone'] }), reason: /needs a read-only workspace, which only a runner that bind-mounts the workspace/ },
        { name: 'extension classes', spec: spec(), skipped: fake('no-packages-mcp', { extensions: { skills: true, remoteMcp: true, packageMcp: false } }), reason: /package \(stdio\) MCP servers \("local-files"\)/, extensions: true },
    ];
    for (const item of cases) {
        const runtimes = { first: item.skipped, second: fake('docker'), third: fake('docker') };
        const options = { taskId: 'task-1', extensionAgentLaunch: true };
        const plan = () => planAgentRunPlacement({ listed: [runner('first'), runner('second'), runner('third')], config: null, spec: item.spec, options }, deps(runtimes, item.packages));
        const placement = item.extensions
            ? await launchContext.run({ taskId: 'task-1', secrets: [], mounts: [], requires: { packageMcp: ['local-files'] }, beforeLaunch: async () => {} }, plan)
            : await plan();
        assert.deepEqual(placement.candidates.map(candidate => candidate.runner.id), ['second', 'third'], item.name);
        assert.equal(placement.refusals.length, 1, item.name);
        assert.equal(placement.refusals[0].runner, 'first');
        assert.match(placement.refusals[0].reason, item.reason, item.name);
    }
});

test('an unreachable runner is passed over while another listed runner can be reached', async () => {
    const runtimes = { laptop: fake('remote'), server: fake('remote'), docker: fake('docker') };
    const plan = (listed: string[], up: string[]) => planAgentRunPlacement({ listed: listed.map(id => runner(id)), config: null, spec: spec(), options: {} },
        { ...deps(runtimes), connected: async (definition: { id: string }) => up.includes(definition.id) });

    // The first runner is asleep: the run is placed on the next one instead of failing there.
    let placement = await plan(['laptop', 'server'], ['server']);
    assert.deepEqual(placement.candidates.map(candidate => candidate.runner.id), ['server']);
    assert.deepEqual(placement.refusals.map(refusal => [refusal.runner, refusal.reason]), [['laptop', 'is not connected']]);

    // All reachable, or none: the candidates stay in order and the launch reports the runner's own state.
    placement = await plan(['laptop', 'server', 'docker'], ['laptop', 'server', 'docker']);
    assert.deepEqual(placement.candidates.map(candidate => candidate.runner.id), ['laptop', 'server', 'docker']);
    placement = await plan(['laptop', 'server'], []);
    assert.deepEqual(placement.candidates.map(candidate => candidate.runner.id), ['laptop', 'server']);
    assert.deepEqual(placement.refusals, []);

    // A single candidate is never second-guessed, and a failing check counts as reachable.
    placement = await plan(['laptop'], []);
    assert.deepEqual(placement.candidates.map(candidate => candidate.runner.id), ['laptop']);
    placement = await planAgentRunPlacement({ listed: [runner('laptop'), runner('server')], config: null, spec: spec(), options: {} },
        { ...deps(runtimes), connected: async (definition: { id: string }) => { if (definition.id === 'laptop') throw new Error('Redis down'); return false; } });
    assert.deepEqual(placement.candidates.map(candidate => candidate.runner.id), ['laptop']);
});

test('a read-only run (a review or plan analysis) is never placed on a clone-only runner; alone it is refused before a machine is asked for', async () => {
    const readOnly = { ...spec(), workspace: { ...spec().workspace, readOnly: true } };
    const runtimes = { remote: fake('remote', { supportsBindMounts: false, workspaceTransports: ['clone'] }), docker: fake('docker') };
    const placement = await planAgentRunPlacement({ listed: [runner('remote'), runner('docker')], config: null, spec: readOnly, options: {} }, deps(runtimes));
    assert.deepEqual(placement.candidates.map(candidate => candidate.runner.id), ['docker']);
    await assert.rejects(planAgentRunPlacement({ listed: [runner('remote')], config: null, spec: readOnly, options: {} }, deps(runtimes)),
        (error: Error & { capability?: string }) => error.name === 'AgentRuntimeCapabilityError' && error.capability === 'read_only_workspace'
            && /Agent runner "remote" cannot run claude-issue-1-abc: it needs a read-only workspace/.test(error.message));
    // A writable run still goes to the remote runner first.
    const writable = await planAgentRunPlacement({ listed: [runner('remote'), runner('docker')], config: null, spec: spec(), options: {} }, deps(runtimes));
    assert.deepEqual(writable.candidates.map(candidate => candidate.runner.id), ['remote', 'docker']);
});

test('a scratch analysis run (a Codex review) is refused on a provider or enrolled runner before a machine is started', async () => {
    // Live on #4098: `/review` by Codex on a Fly Machines runner started a Machine, then failed at launch
    // ("Remote runner runs use the writable clone workspace transport"): its scratch workspace resolves to
    // no transport on a runner without bind mounts, which placement let through.
    const scratch = { ...spec(), workspace: { ...spec().workspace, kind: 'scratch' as const } } as Spec;
    const cloneOnly = { supportsBindMounts: false, workspaceTransports: ['clone'] as const };
    const runtimes = { flym3: fake('plugin', cloneOnly), box: fake('remote', cloneOnly), docker: fake('docker') };
    const listed = (id: string, kind: string) => ({ runner: { id, kind, settings: {}, enabled: true } });
    await assert.rejects(planAgentRunPlacement({ listed: [listed('flym3', 'plugin')], config: null, spec: scratch, options: {} }, deps(runtimes)),
        (error: Error & { capability?: string }) => error.name === 'AgentRuntimeCapabilityError' && error.capability === 'read_only_workspace'
            && /Agent runner "flym3" cannot run claude-issue-1-abc: it needs an analysis workspace without a repository clone/.test(error.message));
    const placement = await planAgentRunPlacement({ listed: [listed('flym3', 'plugin'), listed('box', 'remote'), listed('docker', 'docker')], config: null, spec: scratch, options: {} }, deps(runtimes));
    assert.deepEqual(placement.candidates.map(candidate => candidate.runner.id), ['docker']);
    assert.deepEqual(placement.refusals.map(refusal => refusal.runner), ['flym3', 'box']);
    // A writable repository run still goes to the provider runner.
    const writable = await planAgentRunPlacement({ listed: [listed('flym3', 'plugin')], config: null, spec: spec(), options: {} }, deps(runtimes));
    assert.deepEqual(writable.candidates.map(candidate => [candidate.runner.id, candidate.mode]), [['flym3', 'clone']]);
});

test('a run that needs its workspace bind-mounted on the instance (plan generation) is refused on clone-only runners and spills to Docker', async () => {
    const hostSpec = { ...spec(), workspace: { ...spec().workspace, mode: 'bind' as const, hostWorkspaceFor: 'plan generation' } } as Spec;
    const cloneOnly = { supportsBindMounts: false, workspaceTransports: ['clone'] as const };
    const runtimes = { flym4: fake('plugin', cloneOnly), docker: fake('docker') };
    const listed = (id: string, kind: string) => ({ runner: { id, kind, settings: {}, enabled: true } });
    await assert.rejects(planAgentRunPlacement({ listed: [listed('flym4', 'plugin')], config: null, spec: hostSpec, options: {} }, deps(runtimes)),
        (error: Error & { capability?: string; code?: string }) => error.name === 'AgentRuntimeCapabilityError' && error.code === 'AGENT_RUNTIME_CAPABILITY_UNSUPPORTED'
            && error.message === `Agent runner "flym4" cannot run claude-issue-1-abc: it needs a workspace bind-mounted on the instance (plan generation), which only the instance's Docker runner provides`);
    const placement = await planAgentRunPlacement({ listed: [listed('flym4', 'plugin'), listed('docker', 'docker')], config: null, spec: hostSpec, options: {} }, deps(runtimes));
    assert.deepEqual(placement.candidates.map(candidate => [candidate.runner.id, candidate.mode]), [['docker', 'bind']]);
});

test('a run every listed runner refuses fails with the reason of each runner; a lone runner keeps its own refusal', async () => {
    const runtimes = {
        sprites: fake('sprites', { supportsRuntimePackages: false }),
        'fly-machines': fake('fly-machines', {}, { unsupportedAgentConfig: () => 'CLI 9.9 is not in the image' }),
        'docker-off': fake('docker'),
    };
    const listed = [runner('sprites'), runner('fly-machines'), runner('docker-off', false)];
    await assert.rejects(planAgentRunPlacement({ listed, config: null, spec: spec(), options: {} }, deps(runtimes, ['jq'])), (error: Error & { refusals?: unknown[] }) => {
        assert.ok(error instanceof AgentRunPlacementError);
        assert.equal(error.name, 'AgentRunPlacementError');
        assert.match(error.message, /^No listed agent runner can run claude-issue-1-abc: /);
        assert.match(error.message, /sprites: Agent runtime "sprites" cannot install the configured runtime packages \(jq\)/);
        assert.match(error.message, /fly-machines: Agent runtime "fly-machines" cannot run claude-issue-1-abc: CLI 9\.9 is not in the image/);
        assert.match(error.message, /docker-off: Agent runner "docker-off" \(set by agent configuration\) is disabled/);
        assert.equal(error.refusals?.length, 3);
        return true;
    });
    // One listed runner: the refusal a launch on it always threw.
    await assert.rejects(planAgentRunPlacement({ listed: [runner('sprites')], config: null, spec: spec(), options: {} }, deps(runtimes, ['jq'])),
        (error: Error & { capability?: string }) => error.name === 'AgentRuntimeCapabilityError' && error.capability === 'runtime_packages');
});

test('a run whose library items were prepared for one runner is placed only on runners that apply them the same way', async () => {
    const runtimes = { docker: fake('docker'), 'docker-2': fake('docker'), sprites: fake('sprites') };
    const keys: Record<string, string> = { docker: 'bind', 'docker-2': 'bind', sprites: 'remote' };
    const filter = { taskId: 'task-2', runner: 'docker', key: 'bind' };
    const placement = await extensionRuntimeFilterContext.run(filter, () => planAgentRunPlacement(
        { listed: [runner('sprites'), runner('docker'), runner('docker-2')], config: null, spec: spec(), options: { taskId: 'task-2', extensionAgentLaunch: true } },
        { ...deps(runtimes), extensionSupportKey: async definition => keys[definition.id] },
    ));
    assert.deepEqual(placement.candidates.map(candidate => candidate.runner.id), ['docker', 'docker-2']);
    assert.match(placement.refusals[0].reason, /runner "sprites" applies Extension Library items differently from runner "docker"/);
    // Another task's filter does not bind this run.
    const unbound = await extensionRuntimeFilterContext.run({ ...filter, taskId: 'other' }, () => planAgentRunPlacement(
        { listed: [runner('sprites'), runner('docker')], config: null, spec: spec(), options: { taskId: 'task-2', extensionAgentLaunch: true } },
        { ...deps(runtimes), extensionSupportKey: async definition => keys[definition.id] },
    ));
    assert.deepEqual(unbound.candidates.map(candidate => candidate.runner.id), ['sprites', 'docker']);
});

test('classes a run carries no item of do not keep it off a runner that applies its items the same way', async () => {
    const { extensionClassesOf, extensionRuntimeSupportKey } = await import('../packages/core/src/extensions/extensionRuntimeSupport.ts');
    // Both bind mounts and skills; only the second applies remote MCP servers.
    const supports: Record<string, any> = {
        docker: { kind: 'docker', runner: 'docker', bindMounts: true, capabilities: { skills: true, remoteMcp: false, packageMcp: true, catalogMcp: true } },
        'docker-2': { kind: 'docker', runner: 'docker-2', bindMounts: true, capabilities: { skills: true, remoteMcp: true, packageMcp: true, catalogMcp: true } },
        sprites: { kind: 'sprites', runner: 'sprites', bindMounts: false, capabilities: { skills: true, remoteMcp: true, packageMcp: true, catalogMcp: true } },
    };
    const skillOnly = await extensionClassesOf({ skills: [{ bundleId: 'b' }] as any, servers: [] }, () => 'remoteMcp');
    assert.deepEqual(skillOnly, ['skills']);
    assert.deepEqual(await extensionClassesOf({ skills: [], servers: [{ name: 'u', kind: 'https' }, { name: 'c', kind: 'catalog' }] as any },
        server => server.name === 'u' ? 'remoteMcp' : 'unavailable'), ['remoteMcp']);
    assert.equal(extensionRuntimeSupportKey(supports.docker, skillOnly), extensionRuntimeSupportKey(supports['docker-2'], skillOnly));
    assert.notEqual(extensionRuntimeSupportKey(supports.docker), extensionRuntimeSupportKey(supports['docker-2']), 'over every class the keys differ');
    const plan = (classes: readonly string[]) => {
        const filter = { taskId: 'task-3', runner: 'docker', classes: classes as any, key: extensionRuntimeSupportKey(supports.docker, classes as any) };
        return extensionRuntimeFilterContext.run(filter, () => planAgentRunPlacement(
            { listed: [runner('docker'), runner('docker-2'), runner('sprites')], config: null, spec: spec(), options: { taskId: 'task-3', extensionAgentLaunch: true } },
            { ...deps({ docker: fake('docker'), 'docker-2': fake('docker'), sprites: fake('sprites') }),
                extensionSupportKey: async (definition, given) => extensionRuntimeSupportKey(supports[definition.id], given.classes) },
        ));
    };
    // A skill-only run can spill to docker-2 and to sprites: its skills are prepared both staged and uploaded.
    const skills = await plan(['skills']);
    assert.deepEqual(skills.candidates.map(candidate => candidate.runner.id), ['docker', 'docker-2', 'sprites']);
    assert.deepEqual(skills.refusals, []);
    // Package servers are mounted on Docker but replayed in the Sprites sandbox: those keep the run off sprites.
    const packages = await plan(['skills', 'packageMcp']);
    assert.deepEqual(packages.candidates.map(candidate => candidate.runner.id), ['docker', 'docker-2']);
    assert.deepEqual(packages.refusals.map(refusal => refusal.runner), ['sprites']);
    // A run that carried (and dropped) a remote MCP server is filtered differently on docker-2.
    const remote = await plan(['skills', 'remoteMcp']);
    assert.deepEqual(remote.candidates.map(candidate => candidate.runner.id), ['docker']);
});

test('library items are prepared for the first listed runner that can run the agent, not one placement refuses for its CLI version', async () => {
    const { extensionRuntimeSupports, extensionRuntimeSupportKey } = await import('../packages/core/src/extensions/extensionRuntimeSupport.ts');
    // A sandbox runner (packages replayed inside it, not mounted) that does not provide CLI 2.0, listed before Docker.
    const sandbox = () => Object.assign(new DockerRuntime(), {
        kind: 'old-sandbox', capabilities: { ...DOCKER_RUNTIME_CAPABILITIES, supportsBindMounts: false, supportsRestrictedNetwork: false },
        unsupportedAgentConfig: (config: { cliVersion?: string } | null) => config?.cliVersion === '2.0' ? 'CLI 2.0 is not provided' : undefined,
    });
    registerAgentRuntime('old-sandbox', sandbox);
    const listed = ['old-sandbox', 'docker'];
    const pinned = { type: 'claude' as const, runtime: listed, cliVersionType: 'specific' as const, cliVersion: '2.0' };
    // Without the pin the sandbox is preferred and its support comes first, as before.
    assert.deepEqual((await extensionRuntimeSupports({ ...pinned, cliVersionType: 'default', cliVersion: undefined }, 'open', {})).map(support => support.runner), listed);
    // With it, the sandbox cannot run the agent: the items are prepared for Docker only.
    const supports = await extensionRuntimeSupports(pinned, 'open', {});
    assert.deepEqual(supports.map(support => support.runner), ['docker']);
    // A restricted run skips a runner that cannot enforce restricted networking the same way.
    assert.deepEqual((await extensionRuntimeSupports({ ...pinned, cliVersion: '1.0' }, 'restricted', {})).map(support => support.runner), ['docker']);
    assert.deepEqual((await extensionRuntimeSupports({ ...pinned, cliVersion: '1.0' }, 'open', {})).map(support => support.runner), listed);

    // A package server prepared for that runner keeps the run placeable: Docker, with the same key, takes it.
    const classes = ['packageMcp'] as const;
    const filter = { taskId: 'task-cli', runner: supports[0].runner!, key: extensionRuntimeSupportKey(supports[0], classes), classes: [...classes] };
    const placement = await extensionRuntimeFilterContext.run(filter, () => planAgentRunPlacement(
        { listed: listed.map(id => runner(id)), config: pinned, spec: spec(), options: { taskId: 'task-cli', extensionAgentLaunch: true } },
        { ...deps({ 'old-sandbox': sandbox(), docker: new DockerRuntime() }),
            extensionSupportKey: async (definition, given) => extensionRuntimeSupportKey((await extensionRuntimeSupports({ runtime: definition.id }, 'open', {}))[0], given.classes) },
    ));
    assert.deepEqual(placement.candidates.map(candidate => candidate.runner.id), ['docker']);
    assert.match(placement.refusals[0].reason, /old-sandbox.*CLI 2\.0 is not provided/);
});

test('a grant-bearing run prepares its package server for the listed runner that can carry its MCP grant, not a preferred runner placement refuses for it', async () => {
    const { extensionRuntimeSupports, extensionRuntimeSupportKey } = await import('../packages/core/src/extensions/extensionRuntimeSupport.ts');
    const { getAgentRuntime } = await import('../packages/core/src/agents/runtime/registry.ts');
    const { agentRunMcpGrant } = await import('../packages/core/src/agents/runtime/agentRunSpec.ts');
    // Fly is preferred and replays package servers, but has no reachable MCP URL; the grant was planned for Docker's private network.
    const listed = ['fly-machines', 'docker'];
    const config = { type: 'claude' as const, runtime: listed };
    const mcpGrant = agentRunMcpGrant({ mcpServers: [{ name: 'propr', url: 'http://api:4000/api/mcp' }], dockerNetwork: 'propr_propr-agent-mcp' } as any)!;
    const classes = ['packageMcp'] as const;
    const keyOf = (support: Parameters<typeof extensionRuntimeSupportKey>[0]) => extensionRuntimeSupportKey(support, classes);
    // Without a grant Fly comes first, and its replayed packages do not match Docker's mounted ones.
    const ungranted = await extensionRuntimeSupports(config, 'open', {});
    assert.deepEqual(ungranted.map(support => support.runner), listed);
    assert.notEqual(keyOf(ungranted[0]), keyOf(ungranted[1]));
    // With the private-network grant Fly is skipped before anything is prepared: the items are prepared for Docker.
    const supports = await extensionRuntimeSupports(config, 'open', {}, mcpGrant);
    assert.deepEqual(supports.map(support => support.runner), ['docker']);
    assert.match(keyOf(supports[0]), /packages=bind/);
    // A reachable-URL grant both runners can carry keeps Fly preferred.
    const urlGrant = agentRunMcpGrant({ mcpServers: [{ name: 'propr', url: 'https://propr.example/api/mcp' }] } as any)!;
    assert.deepEqual((await extensionRuntimeSupports(config, 'open', {}, urlGrant)).map(support => support.runner), listed);

    // Placement of the grant-bearing spec with those items keeps the run on Docker instead of refusing both runners.
    const filter = { taskId: 'task-grant', runner: supports[0].runner!, key: keyOf(supports[0]), classes: [...classes] };
    const runtimes = { 'fly-machines': getAgentRuntime({ runtime: 'fly-machines' }, {}), docker: getAgentRuntime({ runtime: 'docker' }, {}) };
    const placement = await extensionRuntimeFilterContext.run(filter, () => planAgentRunPlacement(
        { listed: listed.map(id => runner(id)), config, spec: { ...spec(), mcpGrant }, options: { taskId: 'task-grant', extensionAgentLaunch: true } },
        { ...deps(runtimes), extensionSupportKey: async (definition, given) => extensionRuntimeSupportKey((await extensionRuntimeSupports({ runtime: definition.id }, 'open', {}))[0], given.classes) },
    ));
    assert.deepEqual(placement.candidates.map(candidate => candidate.runner.id), ['docker']);
    assert.deepEqual(placement.refusals.map(refusal => refusal.runner), ['fly-machines']);
});

test('a configured workspace transport the preferred runner cannot run leaves its package server prepared for the listed runner that can', async () => {
    const { extensionRuntimeSupports, extensionRuntimeSupportKey } = await import('../packages/core/src/extensions/extensionRuntimeSupport.ts');
    const { getAgentRuntime } = await import('../packages/core/src/agents/runtime/registry.ts');
    const { agentRunMcpGrant } = await import('../packages/core/src/agents/runtime/agentRunSpec.ts');
    // Fly is preferred and replays package servers, but cannot run the bind transport the instance sets; Docker can.
    const listed = ['fly-machines', 'docker'];
    const config = { type: 'claude' as const, runtime: listed };
    const environment = { PROPR_WORKSPACE_TRANSPORT: 'bind' };
    const classes = ['packageMcp'] as const;
    const keyOf = (support: Parameters<typeof extensionRuntimeSupportKey>[0]) => extensionRuntimeSupportKey(support, classes);
    // Without the setting Fly comes first (clone is its default transport).
    assert.deepEqual((await extensionRuntimeSupports(config, 'open', {})).map(support => support.runner), listed);
    // With it, and no grant or a reachable-URL grant both runners carry, Fly is skipped before anything is prepared.
    const urlGrant = agentRunMcpGrant({ mcpServers: [{ name: 'propr', url: 'https://propr.example/api/mcp' }] } as any)!;
    for (const mcpGrant of [undefined, urlGrant]) {
        const supports = await extensionRuntimeSupports(config, 'open', environment, mcpGrant);
        assert.deepEqual(supports.map(support => support.runner), ['docker']);
        assert.match(keyOf(supports[0]), /packages=bind/);

        // Placement with the bind transport refuses Fly and keeps the run on Docker, whose key matches the prepared items.
        const filter = { taskId: 'task-bind', runner: supports[0].runner!, key: keyOf(supports[0]), classes: [...classes] };
        const runtimes = { 'fly-machines': getAgentRuntime({ runtime: 'fly-machines' }, environment), docker: getAgentRuntime({ runtime: 'docker' }, environment) };
        const placement = await extensionRuntimeFilterContext.run(filter, () => planAgentRunPlacement(
            { listed: listed.map(id => runner(id)), config, spec: { ...spec(), ...(mcpGrant ? { mcpGrant } : {}) }, options: { taskId: 'task-bind', extensionAgentLaunch: true } },
            { ...deps(runtimes), environment,
                extensionSupportKey: async (definition, given) => extensionRuntimeSupportKey((await extensionRuntimeSupports({ runtime: definition.id }, 'open', environment))[0], given.classes) },
        ));
        assert.deepEqual(placement.candidates.map(candidate => candidate.runner.id), ['docker']);
        assert.deepEqual(placement.refusals.map(refusal => refusal.runner), ['fly-machines']);
    }
    // A transport every listed runner can run keeps Fly preferred; an unknown name is left to placement.
    assert.deepEqual((await extensionRuntimeSupports(config, 'open', { PROPR_WORKSPACE_TRANSPORT: 'clone' })).map(support => support.runner), listed);
    assert.deepEqual((await extensionRuntimeSupports(config, 'open', { PROPR_WORKSPACE_TRANSPORT: 'rsync' })).map(support => support.runner), listed);
});

test('a runner list without agent-run admission is refused instead of pinned to its first runner', async t => {
    const saved = { limit: process.env.PROPR_AGENT_RUN_LIMIT, fleet: process.env.PROPR_FLEET_CONTROL_SECRET };
    delete process.env.PROPR_AGENT_RUN_LIMIT;
    delete process.env.PROPR_FLEET_CONTROL_SECRET;
    t.after(() => {
        setAgentRunnerDefinitions([]);
        if (saved.limit !== undefined) process.env.PROPR_AGENT_RUN_LIMIT = saved.limit;
        if (saved.fleet !== undefined) process.env.PROPR_FLEET_CONTROL_SECRET = saved.fleet;
    });
    setAgentRunnerDefinitions([{ id: 'second-docker', kind: 'docker', settings: {}, enabled: true }]);
    calls.length = 0;
    await assert.rejects(runAgent({ runtime: ['docker', 'second-docker'] }, spec(), {}), (error: Error) => {
        assert.equal(error.name, 'AgentRunnerListAdmissionError');
        assert.match(error.message, /Agent runner list \(docker, second-docker\) needs agent-run admission \(PROPR_AGENT_RUN_LIMIT and PROPR_INSTANCE_ID\)/);
        return true;
    });
    assert.equal(calls.length, 0, 'nothing launched');
    // A single runner needs no admission, as before.
    assert.equal((await runAgent({ runtime: 'second-docker' }, spec(), {})).exitCode, 0);
});

test('runAgent launches on the first capable listed runner and records it in the compute usage', async t => {
    t.after(() => setAgentRunnerDefinitions([]));
    // A Docker-kind runtime that does not provide the configured CLI version, listed first: the run skips it.
    registerAgentRuntime('old-cli', () => Object.assign(new DockerRuntime(), { kind: 'old-cli', unsupportedAgentConfig: () => 'CLI 2.0 is not provided' }));
    setAgentRunnerDefinitions([{ id: 'second-docker', kind: 'docker', settings: {}, enabled: true }]);
    calls.length = 0;
    const placed = await runAgent({ runtime: ['old-cli', 'second-docker'] }, spec(), { costCapExempt: true });
    assert.equal(placed.exitCode, 0);
    assert.equal(placed.computeUsage?.runner, 'second-docker');
    assert.equal(calls.length, 1, 'launched once, on the second runner');
    // Listed first and capable: the preferred runner takes it.
    const preferred = await runAgent({ runtime: ['second-docker', 'old-cli'] }, spec(), { costCapExempt: true });
    assert.equal(preferred.computeUsage?.runner, 'second-docker');
    // Every listed runner refuses: the run fails with each runner's reason and nothing launches.
    calls.length = 0;
    setAgentRunnerDefinitions([{ id: 'second-docker', kind: 'docker', settings: {}, enabled: false }]);
    await assert.rejects(runAgent({ runtime: ['old-cli', 'second-docker'] }, spec(), { costCapExempt: true }),
        /No listed agent runner can run claude-issue-1-abc: old-cli: .*CLI 2\.0 is not provided; second-docker: .*is disabled/);
    assert.equal(calls.length, 0);
});

test('native Docker goals and supported remote goals select the appropriate listed runner', () => {
    assert.equal(assertNativeGoalRuntime({ runtime: ['sprites', 'docker'] }, {}).id, 'docker');
    assert.equal(assertNativeGoalRuntime({ runtime: 'docker' }, {}).id, 'docker');
    assert.throws(() => assertNativeGoalRuntime({ runtime: ['sprites', 'fly-machines'] }, {}), /Goals on Sprites run only for Pi, Antigravity CLI; the agent type was not given/);
    assert.throws(() => assertNativeGoalRuntime({ runtime: ['sprites', 'fly-machines'], type: 'claude' }, {}), /Claude Code goals are not available on Sprites/);
    // Pi goals run as boundary steps on the first runner listed.
    assert.equal(assertNativeGoalRuntime({ runtime: ['sprites', 'docker'], type: 'pi' }, { PROPR_SPRITES_TOKEN: 'token' }).id, 'sprites');
    assert.equal(assertNativeGoalRuntime({ runtime: ['sprites', 'docker'], type: 'antigravity' }, { PROPR_SPRITES_TOKEN: 'token' }).id, 'sprites');
    assert.equal(assertNativeGoalRuntime({ runtime: ['docker', 'sprites'], type: 'antigravity' }, { PROPR_SPRITES_TOKEN: 'token' }).id, 'docker');
    for (const type of ['claude', 'codex'] as const) {
        const config = { runtime: ['sprites', 'docker'], type };
        const local = resolveNativeGoalLaunch(config, { PROPR_SPRITES_TOKEN: 'token' });
        assert.equal(local.remote, false);
        assert.equal(local.runner.id, 'docker');
        const verifiedRemote = resolveNativeGoalLaunch(config, { PROPR_SPRITES_TOKEN: 'token', PROPR_REMOTE_GOAL_VERIFY_AGENTS: type });
        assert.equal(verifiedRemote.remote, true);
        assert.equal(verifiedRemote.runner.id, 'sprites');
    }
});

test('compute usage keeps the runner a run was placed on', () => {
    const usage = normalizeComputeUsage({ runtime: 'docker', runner: 'gpu-docker', wallTimeMs: 1000, cpuSeconds: null, peakMemoryBytes: null, avgMemoryBytes: null, costUsd: null, costSource: null });
    assert.equal(usage?.runner, 'gpu-docker');
    assert.match(formatComputeUsage(usage!), /^docker \(gpu-docker\) · /);
});

// ---------------------------------------------------------------------------
// One atomic acquire over the candidates (needs a real Redis for the Lua script)

const binary = process.env.PROPR_TEST_REDIS_SERVER || 'redis-server';
const available = spawnSync(binary, ['--version']).status === 0;
const integration = { skip: !available && 'redis-server required', timeout: 60_000 };
let redis: Redis;
let server: ChildProcess | undefined;

before(async () => {
    if (!available) return;
    const probe = createServer();
    await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', resolve));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>(resolve => probe.close(() => resolve()));
    server = spawn(binary, ['--port', String(port), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
    redis = new Redis({ host: '127.0.0.1', port, retryStrategy: () => 20 });
    redis.on('error', () => {});
    await redis.ping();
});

after(() => {
    redis?.disconnect();
    server?.kill('SIGTERM');
});

const hooks = (identity: string) => ({ identity: async () => identity, assertEmpty: async () => {}, remove: async () => {} });
const candidate = (id: string, limit: number) => ({ runner: { id, limit }, hooks: hooks(`${id}:identity`), ownRemoval: 'caller' as const });

async function admitOn(instance: string, candidates: ReturnType<typeof candidate>[], spillAfterMs = 0) {
    return (await admitAgentExecution({
        config: { instance, limit: 10 }, runner: candidates[0].runner, hooks: candidates[0].hooks, candidates, spillAfterMs,
        client: redis, pollMs: 10, ownRemoval: 'caller', nesting: {},
    }))!;
}

test('the run is placed on the first listed runner with a free slot, in one acquire', integration, async () => {
    const runners = [candidate('preferred', 1), candidate('second', 1), candidate('third', 1)];
    const first = await admitOn('placement', runners);
    assert.equal(first.runner, 'preferred');
    const second = await admitOn('placement', runners);
    assert.equal(second.runner, 'second');
    // Each holder records the runner that admitted it.
    const holders = await redis.hgetall(agentAdmissionKeys('placement')[0]);
    assert.deepEqual(Object.values(holders).map(value => JSON.parse(value).runner).sort(), ['preferred', 'second']);
    await first.finish();
    // A freed preferred slot is taken again before any later runner.
    const third = await admitOn('placement', runners);
    assert.equal(third.runner, 'preferred');
    await Promise.all([second.finish(), third.finish()]);
});

test('with every runner full the run waits on the preferred runner and spills to the next after the threshold', integration, async () => {
    const runners = [candidate('near', 1), candidate('far', 1)];
    const near = await admitOn('spill', runners);
    const far = await admitOn('spill', runners);
    assert.deepEqual([near.runner, far.runner], ['near', 'far']);
    const spillAfterMs = 600;
    const started = Date.now();
    const waiting = admitOn('spill', runners, spillAfterMs);
    await delay(100);
    // The far runner frees up, but the run keeps waiting on the preferred one until the threshold passes.
    await far.finish();
    const hold = await waiting;
    assert.equal(hold.runner, 'far');
    assert.ok(Date.now() - started >= spillAfterMs - 50, `spilled after ${Date.now() - started}ms`);
    await Promise.all([hold.finish(), near.finish()]);
});

test('a spill threshold of 0 moves a waiting run to the next runner as soon as it has room', integration, async () => {
    const runners = [candidate('a', 1), candidate('b', 1)];
    const a = await admitOn('spill-now', runners);
    const b = await admitOn('spill-now', runners);
    const started = Date.now();
    const waiting = admitOn('spill-now', runners, 0);
    await delay(50);
    await b.finish();
    const hold = await waiting;
    assert.equal(hold.runner, 'b');
    assert.ok(Date.now() - started < 1_000);
    await Promise.all([hold.finish(), a.finish()]);
});

test('a waiting run is admitted on the preferred runner when it frees up before the threshold', integration, async () => {
    const runners = [candidate('home', 1), candidate('away', 1)];
    const home = await admitOn('stay', runners);
    const away = await admitOn('stay', runners);
    const waiting = admitOn('stay', runners, 30_000);
    await delay(50);
    await home.finish();
    const hold = await waiting;
    assert.equal(hold.runner, 'home');
    await Promise.all([hold.finish(), away.finish()]);
});
