import assert from 'node:assert/strict';
import { after, test } from 'node:test';

const { closeConnection } = await import('../packages/core/src/db/connection.ts');
after(closeConnection);
const {
    agentRunnerEnvironment, agentRunners, closeAgentRuntimes, getAgentRuntime, registerAgentRuntime, resolveAgentRunner, resolveAgentRuntimeKind,
    AGENT_RUNTIME_ENV,
} = await import('../packages/core/src/agents/runtime/registry.ts');
const { dockerAgentRuntimeInUse, selectedAgentRuntimeKind, selectedAgentRuntimeName, setAgentRunnerDefinitions } = await import('../packages/core/src/agents/runtime/runtimeSelection.ts');
const { DockerRuntime } = await import('../packages/core/src/agents/runtime/dockerRuntime.ts');
const { SpritesRuntime } = await import('../packages/core/src/agents/runtime/spritesRuntime.ts');
const { FlyMachinesRuntime } = await import('../packages/core/src/agents/runtime/flyMachinesRuntime.ts');
const { parseAgentRunnerDefinitions, builtInAgentRunners } = await import('../packages/shared/src/agentRunners.ts');

type FakeRuntime = { kind: string; runnerId: string; settings: Record<string, unknown>; closed: boolean; capabilities: Record<string, unknown>; start(): never; close(): Promise<void> };
const built: FakeRuntime[] = [];
registerAgentRuntime('fake-kind', runner => {
    const runtime: FakeRuntime = {
        kind: 'fake-kind', runnerId: runner.id, settings: runner.settings, closed: false,
        capabilities: new DockerRuntime().capabilities as never,
        start() { throw new Error('not launched in tests'); },
        async close() { runtime.closed = true; },
    };
    built.push(runtime);
    return runtime as never;
});

const runner = (id: string, kind: string, settings: Record<string, string | number | boolean> = {}, extra: { enabled?: boolean; limit?: number } = {}) =>
    ({ id, kind, settings, enabled: extra.enabled ?? true, ...(extra.limit !== undefined && { limit: extra.limit }) });

test('with no operator-defined runners every existing selection resolves to the same runtime as before', () => {
    setAgentRunnerDefinitions([]);
    assert.equal(resolveAgentRuntimeKind(undefined, {}), 'docker');
    assert.equal(resolveAgentRuntimeKind(undefined, { [AGENT_RUNTIME_ENV]: 'Sprites' }), 'sprites');
    assert.equal(resolveAgentRuntimeKind({ runtime: 'fly-machines' }, { [AGENT_RUNTIME_ENV]: 'sprites' }), 'fly-machines');
    assert.ok(getAgentRuntime(undefined, {}) instanceof DockerRuntime);
    assert.ok(getAgentRuntime({ runtime: 'sprites' }, {}) instanceof SpritesRuntime);
    assert.ok(getAgentRuntime(undefined, { [AGENT_RUNTIME_ENV]: 'fly-machines' }) instanceof FlyMachinesRuntime);
    // One instance per built-in runner, whichever way it was selected.
    assert.equal(getAgentRuntime({ runtime: 'sprites' }, {}), getAgentRuntime(undefined, { [AGENT_RUNTIME_ENV]: 'sprites' }));
    assert.equal(getAgentRuntime(undefined, {}), getAgentRuntime({ runtime: 'docker' }, {}));
    // Built-in runners read the process environment itself, as before runners existed.
    assert.equal(agentRunnerEnvironment({ settings: {} }), process.env);
    assert.deepEqual(agentRunners().filter(item => item.builtIn).map(item => item.id), ['docker', 'fly-machines', 'sprites']);
    assert.deepEqual(builtInAgentRunners().map(item => [item.id, item.kind]), [['docker', 'docker'], ['sprites', 'sprites'], ['fly-machines', 'fly-machines']]);
    assert.equal(dockerAgentRuntimeInUse([{ runtime: 'sprites' }], {}), false);
    assert.equal(dockerAgentRuntimeInUse([{ runtime: 'sprites' }, {}], {}), true);
});

test('an unknown runner id fails at launch with a message naming it', () => {
    setAgentRunnerDefinitions([runner('team-a', 'fake-kind')]);
    assert.throws(() => getAgentRuntime({ runtime: 'nope' }, {}), /Unknown agent runtime "nope" \(set by agent configuration\).*team-a/);
    assert.throws(() => resolveAgentRuntimeKind(undefined, { [AGENT_RUNTIME_ENV]: 'missing' }), /Unknown agent runtime "missing" \(set by PROPR_AGENT_RUNTIME\)/);
    setAgentRunnerDefinitions([runner('orphan', 'no-such-kind'), runner('off', 'fake-kind', {}, { enabled: false })]);
    assert.throws(() => getAgentRuntime({ runtime: 'orphan' }, {}), /Agent runner "orphan".*unknown runtime kind "no-such-kind"/);
    assert.throws(() => getAgentRuntime({ runtime: 'off' }, {}), /Agent runner "off".*is disabled/);
    setAgentRunnerDefinitions([]);
});

test('two runners of one kind get separate runtime instances, each built from its own settings', () => {
    setAgentRunnerDefinitions([runner('east', 'fake-kind', { REGION: 'east' }, { limit: 2 }), runner('west', 'fake-kind', { REGION: 'west' })]);
    const east = getAgentRuntime({ runtime: 'east' }, {}) as unknown as FakeRuntime;
    const west = getAgentRuntime(undefined, { [AGENT_RUNTIME_ENV]: 'west' }) as unknown as FakeRuntime;
    assert.notEqual(east, west);
    assert.deepEqual([east.runnerId, east.settings], ['east', { REGION: 'east' }]);
    assert.deepEqual([west.runnerId, west.settings], ['west', { REGION: 'west' }]);
    assert.equal(getAgentRuntime({ runtime: 'east' }, {}), east);
    assert.equal(resolveAgentRunner({ runtime: 'east' }, {}).limit, 2);
    assert.equal(resolveAgentRuntimeKind({ runtime: 'west' }, {}), 'fake-kind');
    assert.equal(selectedAgentRuntimeName({ runtime: 'west' }, {}), 'west');
    assert.equal(selectedAgentRuntimeKind({ runtime: 'west' }, {}), 'fake-kind');
    setAgentRunnerDefinitions([]);
});

test('operator runners of a built-in kind report the kind and get their own instance built from their settings', () => {
    setAgentRunnerDefinitions([runner('sprites-b', 'sprites', { PROPR_SPRITES_TOKEN: 'b-token' }), runner('remote-fly', 'fly-machines')]);
    const own = getAgentRuntime({ runtime: 'sprites-b' }, {});
    assert.ok(own instanceof SpritesRuntime);
    assert.notEqual(own, getAgentRuntime({ runtime: 'sprites' }, {}));
    assert.equal(own.kind, 'sprites');
    assert.equal((own as unknown as { environment: NodeJS.ProcessEnv }).environment.PROPR_SPRITES_TOKEN, 'b-token');
    // Image preparation and Docker sweeps branch on kind: no Docker in use for these agents.
    assert.equal(dockerAgentRuntimeInUse([{ runtime: 'sprites-b' }, { runtime: 'remote-fly' }], {}), false);
    setAgentRunnerDefinitions([]);
});

test('agents on remote, ephemeral or provider-backed runners need no Docker on the worker', () => {
    // A Fly-hosted instance has no Docker: listing these runners must not start local image preparation,
    // or the worker never reports agent readiness and intake skips every issue.
    setAgentRunnerDefinitions([
        runner('mac-box', 'remote'), runner('ci-job', 'ephemeral'), runner('hetzner', 'plugin'), runner('gpu-box', 'docker'),
    ]);
    assert.equal(dockerAgentRuntimeInUse([{ runtime: ['mac-box', 'ci-job', 'hetzner', 'sprites'] }], {}), false);
    assert.equal(dockerAgentRuntimeInUse([{ runtime: ['mac-box', 'gpu-box'] }], {}), true);
    assert.equal(dockerAgentRuntimeInUse([{ runtime: 'mac-box' }], { PROPR_AGENT_RUNTIME: 'docker' }), false);
    assert.equal(dockerAgentRuntimeInUse([], { PROPR_AGENT_RUNTIME: 'mac-box,docker' }), true);
    setAgentRunnerDefinitions([]);
});

test('a settings reload closes changed or removed runners and keeps unchanged ones; shutdown closes every instance', async () => {
    setAgentRunnerDefinitions([runner('keep', 'fake-kind', { A: 1 }), runner('change', 'fake-kind', { A: 1 }), runner('drop', 'fake-kind')]);
    const keep = getAgentRuntime({ runtime: 'keep' }, {}) as unknown as FakeRuntime;
    const change = getAgentRuntime({ runtime: 'change' }, {}) as unknown as FakeRuntime;
    const drop = getAgentRuntime({ runtime: 'drop' }, {}) as unknown as FakeRuntime;
    setAgentRunnerDefinitions([runner('keep', 'fake-kind', { A: 1 }), runner('change', 'fake-kind', { A: 2 })]);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([keep.closed, change.closed, drop.closed], [false, true, true]);
    assert.equal(getAgentRuntime({ runtime: 'keep' }, {}), keep);
    const rebuilt = getAgentRuntime({ runtime: 'change' }, {}) as unknown as FakeRuntime;
    assert.notEqual(rebuilt, change);
    assert.deepEqual(rebuilt.settings, { A: 2 });
    assert.throws(() => getAgentRuntime({ runtime: 'drop' }, {}), /Unknown agent runtime "drop"/);
    await closeAgentRuntimes();
    assert.deepEqual([keep.closed, rebuilt.closed], [true, true]);
    assert.notEqual(getAgentRuntime({ runtime: 'keep' }, {}), keep);
    await closeAgentRuntimes();
    setAgentRunnerDefinitions([]);
});

test('shutdown waits for a retired runner whose close is still pending', async () => {
    let finishClose!: () => void;
    let closeStarted = false;
    registerAgentRuntime('slow-close', runner => ({
        kind: 'slow-close', runnerId: runner.id, capabilities: new DockerRuntime().capabilities,
        start() { throw new Error('not launched in tests'); },
        close: () => { closeStarted = true; return new Promise<void>(resolve => { finishClose = resolve; }); },
    }) as never);
    setAgentRunnerDefinitions([runner('slow', 'slow-close')]);
    getAgentRuntime({ runtime: 'slow' }, {});
    // Removing the runner retires its instance; its close is still in flight.
    setAgentRunnerDefinitions([]);
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(closeStarted);
    let shutDown = false;
    const shutdown = closeAgentRuntimes().then(() => { shutDown = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(shutDown, false, 'shutdown must not resolve before the retired runner has closed');
    finishClose();
    await shutdown;
    assert.equal(shutDown, true);
    // Settled retirements are not awaited again.
    await closeAgentRuntimes();
});

test('runner definitions are validated: built-in ids reserved, duplicates and bad limits refused', () => {
    const { runners, errors } = parseAgentRunnerDefinitions([
        { id: 'Team-A', kind: 'Sprites', settings: { PROPR_SPRITES_TOKEN: 't' }, limit: 3 },
        { id: 'team-b', kind: 'docker', enabled: false },
        { id: 'docker', kind: 'docker' },
        { id: 'team-a', kind: 'docker' },
        { id: 'team-c', kind: 'docker', limit: 0 },
        { id: 'team-d', kind: 'docker', settings: { nested: {} } },
        { id: '9bad', kind: 'docker' },
    ]);
    assert.deepEqual(runners, [
        { id: 'team-a', kind: 'sprites', settings: { PROPR_SPRITES_TOKEN: 't' }, enabled: true, limit: 3 },
        { id: 'team-b', kind: 'docker', settings: {}, enabled: false },
    ]);
    assert.equal(errors.length, 5);
    assert.match(errors.join('\n'), /"docker" is a built-in runner id/);
    assert.match(errors.join('\n'), /duplicate id/);
    assert.deepEqual(parseAgentRunnerDefinitions(undefined), { runners: [], errors: [] });
    assert.deepEqual(parseAgentRunnerDefinitions({}).errors, ['Runner definitions must be a list']);
});

test('remote readiness checks the selected runner with its own settings, per runner of one kind', async () => {
    const { checkAgentRunnerReadiness } = await import('../packages/core/src/agents/runtime/remoteRuntimeReadiness.ts');
    setAgentRunnerDefinitions([
        runner('sprites-a', 'sprites', { PROPR_SPRITES_TOKEN: 'token-a' }),
        runner('sprites-b', 'sprites', { PROPR_SPRITES_TOKEN: 'token-b' }),
        runner('fly-team', 'fly-machines', { PROPR_FLY_API_TOKEN: 'fly-token', PROPR_FLY_APP: 'team-app', PROPR_FLY_IMAGE: 'registry.fly.io/team:1' }),
    ]);
    const tokens: string[] = [];
    const apps: string[] = [];
    const deps = {
        listSprites: async (token: string) => { tokens.push(token); return []; },
        machines: (fly: { app: string }) => ({ list: async () => { apps.push(fly.app); return []; } }) as never,
        resolveFlyImage: async () => undefined,
    };
    const agent = (runtime: string) => ({ id: runtime, type: 'claude', runtime, cliVersionType: 'default' }) as never;
    const check = (runtime: string) => checkAgentRunnerReadiness(agent(runtime), {}, deps, { published: async () => undefined });
    // The environment has no Sprites or Fly configuration: only the runners' settings do.
    assert.equal((await check('sprites-a'))?.ready, true);
    assert.equal((await check('sprites-b'))?.ready, true);
    assert.deepEqual(tokens, ['token-a', 'token-b']);
    const fly = await check('fly-team');
    assert.equal(fly?.ready, true, fly?.error);
    assert.deepEqual(apps, ['team-app']);
    // The built-in runner still reads the environment, and reports its absence.
    assert.match((await check('sprites'))?.error ?? '', /PROPR_SPRITES_TOKEN/);
    // Docker runners have no remote readiness.
    assert.equal(await check('docker'), undefined);
    // A disabled runner reports the launch refusal instead of being checked (and reported ready).
    setAgentRunnerDefinitions([
        runner('sprites-a', 'sprites', { PROPR_SPRITES_TOKEN: 'token-a' }, { enabled: false }),
        runner('docker-off', 'docker', {}, { enabled: false }),
    ]);
    tokens.length = 0;
    await assert.rejects(check('sprites-a'), /Agent runner "sprites-a" is disabled/);
    await assert.rejects(check('docker-off'), /Agent runner "docker-off" is disabled/);
    assert.deepEqual(tokens, []);
    setAgentRunnerDefinitions([]);
});
