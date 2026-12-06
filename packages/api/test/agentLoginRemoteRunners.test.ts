import assert from 'node:assert/strict';
import { after, afterEach, test } from 'node:test';
import { closeConnection, setAgentRunnerDefinitions, shutdownQueue, type AgentConfig, type RemoteLoginRequest } from '@propr/core';
import { createDefaultRemoteLoginResolver } from '../services/agentLoginRemote.js';

after(async () => { await shutdownQueue(); await closeConnection(); });
afterEach(() => setAgentRunnerDefinitions([]));

type Built = { kind: string; environment: NodeJS.ProcessEnv; closed: boolean };

/** A resolver whose runtimes record the environment they were built from instead of starting a login. */
function fakeResolver(environment: NodeJS.ProcessEnv) {
  const built: Built[] = [];
  const resolver = createDefaultRemoteLoginResolver(environment, () => false, {
    createRuntime: (kind, runnerEnvironment) => {
      const entry: Built = { kind, environment: runnerEnvironment, closed: false };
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
  // The built-in runner keeps reading the environment.
  assert.equal((await (await resolver.resolve(agent('sprites')))!.start(request)).location, 'sprites:environment-token');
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
