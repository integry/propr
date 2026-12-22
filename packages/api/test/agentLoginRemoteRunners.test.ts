import assert from 'node:assert/strict';
import { after, afterEach, test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentConfig, RemoteLoginRequest } from '@propr/core';

const dataDir = mkdtempSync(join(tmpdir(), 'propr-runner-login-routing-'));
process.env.DATA_DIR = dataDir;
delete process.env.DB_FILENAME;
const { closeConnection, publishWorkerAgentRuntime, runMigrations, setAgentRunnerDefinitions, shutdownQueue } = await import('@propr/core');
const { NoLoginRuntimeError, createDefaultRemoteLoginResolver, runnerLoginBackend } = await import('../services/agentLoginRemote.js');

after(async () => {
  await shutdownQueue();
  await closeConnection();
  rmSync(dataDir, { recursive: true, force: true });
});
afterEach(() => setAgentRunnerDefinitions([]));

type Built = { kind: string; environment: NodeJS.ProcessEnv; closed: boolean; usesInstanceCredential: boolean };

/** A resolver whose runtimes record the environment they were built from instead of starting a login. */
function fakeResolver(environment: NodeJS.ProcessEnv) {
  const built: Built[] = [];
  const resolver = createDefaultRemoteLoginResolver(environment, () => false, {
    createRuntime: (kind, runnerEnvironment, credentials) => {
      const entry: Built = { kind, environment: runnerEnvironment, closed: false, usesInstanceCredential: Boolean(credentials) };
      built.push(entry);
      return {
        startLogin: async () => ({ location: `${kind}:${runnerEnvironment.PROPR_SPRITES_TOKEN ?? runnerEnvironment.PROPR_FLY_API_TOKEN}` }),
        close: async () => { entry.closed = true; },
      } as never;
    },
  });
  return { built, resolver };
}

const agent = (runtime: string) => ({ id: `agent-${runtime}`, type: 'claude', runtime } as AgentConfig);
const request = { agentType: 'claude' } as RemoteLoginRequest;
// An API with no Sprites or Fly configuration of its own: the runner's settings are the only source.
const apiEnvironment: NodeJS.ProcessEnv = { PROPR_AGENT_RUNTIME: 'docker' };

test('a named runner logs in with credentials that exist only in its settings', async () => {
  setAgentRunnerDefinitions([
    { id: 'fly-team', kind: 'fly-machines', enabled: true, settings: { PROPR_FLY_API_TOKEN: 'fly-team-token', PROPR_FLY_APP: 'team-app', PROPR_FLY_IMAGE: 'registry.fly.io/team:1' } },
  ]);
  const { built, resolver } = fakeResolver(apiEnvironment);
  const backend = await resolver.resolve(agent('fly-team'));
  assert.equal(backend?.runtime, 'fly-machines');
  const process = await backend!.start(request);
  assert.equal(process.location, 'fly-machines:fly-team-token');
  assert.equal(built.length, 1);
  assert.equal(built[0].environment.PROPR_FLY_APP, 'team-app');
  assert.equal(built[0].environment.PROPR_FLY_IMAGE, 'registry.fly.io/team:1');
});

test('two runners of one kind get separate login runtimes, each with its own account', async () => {
  setAgentRunnerDefinitions([
    { id: 'sprites-a', kind: 'sprites', enabled: true, settings: { PROPR_SPRITES_TOKEN: 'token-a' } },
    { id: 'sprites-b', kind: 'sprites', enabled: true, settings: { PROPR_SPRITES_TOKEN: 'token-b' } },
  ]);
  // The API environment configures a different account; each runner's settings win for that runner.
  const { built, resolver } = fakeResolver({ ...apiEnvironment, PROPR_SPRITES_TOKEN: 'environment-token' });
  const a = await resolver.resolve(agent('sprites-a'));
  const b = await resolver.resolve(agent('sprites-b'));
  assert.equal((await a!.start(request)).location, 'sprites:token-a');
  assert.equal((await b!.start(request)).location, 'sprites:token-b');
  assert.equal((await a!.start(request)).location, 'sprites:token-a');
  assert.equal(built.length, 2, 'one cached runtime per runner id');
  // Only the built-in runner asks the shared credential store (with its environment fallback).
  assert.equal((await (await resolver.resolve(agent('sprites')))!.start(request)).location, 'sprites:environment-token');
  assert.deepEqual(built.map(entry => entry.usesInstanceCredential), [false, false, true]);
  await resolver.close();
  assert.ok(built.every(entry => entry.closed));
});

test('a changed runner definition builds a new login runtime with the new settings', async () => {
  setAgentRunnerDefinitions([{ id: 'sprites-a', kind: 'sprites', enabled: true, settings: { PROPR_SPRITES_TOKEN: 'old-token' } }]);
  const { built, resolver } = fakeResolver(apiEnvironment);
  const backend = await resolver.resolve(agent('sprites-a'));
  assert.equal((await backend!.start(request)).location, 'sprites:old-token');
  setAgentRunnerDefinitions([{ id: 'sprites-a', kind: 'sprites', enabled: true, settings: { PROPR_SPRITES_TOKEN: 'new-token' } }]);
  // Even a backend resolved before the change starts with the current definition.
  assert.equal((await backend!.start(request)).location, 'sprites:new-token');
  assert.equal(built.length, 2);
  assert.equal(built[0].closed, false, 'a superseded runtime may still carry a login in progress');
  await resolver.close();
  assert.ok(built.every(entry => entry.closed));
});

test('a disabled runner refuses the login, also when disabled after the backend was resolved', async () => {
  setAgentRunnerDefinitions([{ id: 'sprites-a', kind: 'sprites', enabled: false, settings: { PROPR_SPRITES_TOKEN: 'token-a' } }]);
  const { built, resolver } = fakeResolver(apiEnvironment);
  await assert.rejects(resolver.resolve(agent('sprites-a')), /Agent runner "sprites-a" is disabled/);
  setAgentRunnerDefinitions([{ id: 'sprites-a', kind: 'sprites', enabled: true, settings: { PROPR_SPRITES_TOKEN: 'token-a' } }]);
  const backend = await resolver.resolve(agent('sprites-a'));
  setAgentRunnerDefinitions([{ id: 'sprites-a', kind: 'sprites', enabled: false, settings: { PROPR_SPRITES_TOKEN: 'token-a' } }]);
  await assert.rejects(backend!.start(request), /Agent runner "sprites-a" is disabled/);
  assert.equal(built.length, 0, 'no login runtime is built for a disabled runner');
  await resolver.close();
});

/** A resolver whose runner logins go to fake runner runtimes that record what they were asked. */
function runnerResolver(environment: NodeJS.ProcessEnv) {
  const started: Array<{ runner: string; image?: string }> = [];
  const lookup = (id: string) => ({
    startLogin: async (_request: RemoteLoginRequest, options?: { image?: string }) => {
      started.push({ runner: id, ...(options?.image ? { image: options.image } : {}) });
      return { location: `runner ${id}` } as never;
    },
  });
  const resolver = createDefaultRemoteLoginResolver(environment, () => false, {
    runnerLogin: (agentConfig, runnerEnvironment) => runnerLoginBackend(agentConfig, runnerEnvironment, lookup),
  });
  return { started, resolver };
}

test('without local Docker the login runs on the first enabled enrolled or provider-backed runner the agent lists', async () => {
  setAgentRunnerDefinitions([
    { id: 'old-box', kind: 'remote', enabled: false, settings: {} },
    { id: 'flym2', kind: 'plugin', enabled: true, settings: {} },
    { id: 'box', kind: 'remote', enabled: true, settings: {} },
  ]);
  const { started, resolver } = runnerResolver(apiEnvironment);
  const listed = { id: 'agent-o', type: 'opencode', runtime: ['old-box', 'flym2', 'box'], dockerImage: 'propr/agent:bundle-1' } as unknown as AgentConfig;
  const backend = await resolver.resolve(listed);
  assert.equal(backend?.runtime, 'plugin');
  assert.equal(backend?.label, 'runner flym2');
  assert.equal((await backend!.start(request)).location, 'runner flym2');
  assert.deepEqual(started, [{ runner: 'flym2', image: 'propr/agent:bundle-1' }]);
  const onBox = await resolver.resolve(agent('box'));
  assert.equal(onBox?.runtime, 'remote');
});

test('logins without an explicit runtime follow the published worker default, after agent and API overrides', async () => {
  await runMigrations();
  setAgentRunnerDefinitions([
    { id: 'worker-box', kind: 'remote', enabled: true, settings: {} },
    { id: 'api-box', kind: 'remote', enabled: true, settings: {} },
    { id: 'agent-box', kind: 'remote', enabled: true, settings: {} },
  ]);
  await publishWorkerAgentRuntime({ PROPR_AGENT_RUNTIME: 'worker-box' });

  const inherit: AgentConfig = { id: 'inherited', type: 'opencode' } as AgentConfig;
  const inherited = runnerResolver({});
  const backend = await inherited.resolver.resolve(inherit);
  assert.equal(backend?.label, 'runner worker-box');
  assert.equal((await backend!.start(request)).location, 'runner worker-box');
  assert.deepEqual(inherited.started, [{ runner: 'worker-box' }]);

  const overridden = runnerResolver({ PROPR_AGENT_RUNTIME: 'docker, api-box' });
  assert.equal((await overridden.resolver.resolve(inherit))?.label, 'runner api-box');
  assert.equal((await overridden.resolver.resolve({ ...inherit, runtime: 'agent-box' }))?.label, 'runner agent-box');
  await assert.rejects(inherited.resolver.resolve({ ...inherit, runtime: 'docker' }), NoLoginRuntimeError);
  await assert.rejects(runnerResolver({ PROPR_AGENT_RUNTIME: 'docker' }).resolver.resolve(inherit), NoLoginRuntimeError);
});

test('without local Docker and without a runner that can host it, the login fails with what to do instead', async () => {
  const { resolver } = runnerResolver(apiEnvironment);
  await assert.rejects(resolver.resolve(agent('docker')), (error: Error) =>
    error instanceof NoLoginRuntimeError && /no local Docker/.test(error.message) && /Paste a key or token/.test(error.message) && !/docker\.sock/.test(error.message));
});

test('when the listed runner is disabled, the login names it and offers an alternative', async () => {
  setAgentRunnerDefinitions([
    { id: 'old-box', kind: 'remote', enabled: false, settings: {} },
    { id: 'sprites-a', kind: 'sprites', enabled: true, settings: { PROPR_SPRITES_TOKEN: 'token-a' } },
  ]);
  const { started, resolver } = runnerResolver(apiEnvironment);
  const listed = { id: 'agent-r', type: 'opencode', runtime: ['old-box'] } as unknown as AgentConfig;
  await assert.rejects(resolver.resolve(listed), (error: Error) =>
    error instanceof NoLoginRuntimeError
    && /no runner the agent lists can run it now: Agent runner "old-box" is disabled\./.test(error.message)
    && /Paste a key or token/.test(error.message) && !/lists no runner/.test(error.message));
  assert.deepEqual(started, []);
});

test('login errors describe unavailable runners without exposing provider diagnostics or unsafe names', () => {
  const list = () => ['team-1', 'invalid\nname', 'team-3', 'team-4'].map(id => ({
    runner: { id, kind: 'plugin', enabled: true, settings: {} },
    refusal: 'synthetic private provider detail',
  }));
  assert.throws(() => runnerLoginBackend(agent('team-1'), apiEnvironment, undefined, list), (error: Error) =>
    error instanceof NoLoginRuntimeError
    && /Agent runner "team-1" is unavailable; An agent runner is unavailable/.test(error.message)
    && /additional runners are unavailable/.test(error.message)
    && !/synthetic|private|invalid|team-4/.test(error.message));
});

test('with local Docker the login keeps running in a local container, even for an agent on a runner', async () => {
  setAgentRunnerDefinitions([{ id: 'box', kind: 'remote', enabled: true, settings: {} }]);
  const resolver = createDefaultRemoteLoginResolver(apiEnvironment, () => true);
  assert.equal(await resolver.resolve(agent('box')), undefined);
});
