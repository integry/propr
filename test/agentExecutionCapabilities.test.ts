import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { AGENT_TYPES } from '@propr/shared';
import { buildAgentExecutionCapabilities, describeAgentExecutionRuntime, goalRuntimeRefusal } from '../packages/core/src/agents/runtime/agentExecutionCapabilities.ts';
import { AgentRunSpecBuilder, agentRunNetwork } from '../packages/core/src/agents/runtime/agentRunSpec.ts';
import { EXTENSION_CLASSES, extensionClassRefusal } from '../packages/core/src/agents/runtime/extensionCapabilities.ts';
import { assertNativeGoalRuntime, getAgentRuntime, restrictedNetworkRefusal, runtimePackagesRefusal, runtimeSupportsMcpReachableUrl } from '../packages/core/src/agents/runtime/registry.ts';
import type { AgentConfig, AgentType } from '../packages/core/src/agents/types.ts';
import { closeConnection } from '../packages/core/src/db/connection.ts';

after(closeConnection);

function spec(type: AgentType) {
  return new AgentRunSpecBuilder({
    agentType: type, image: 'propr/agent:test', name: 'fixture', stdin: true, user: '0:0',
    network: agentRunNetwork('bridge'),
    workspace: { hostPath: '/tmp/work', containerPath: '/home/node/workspace', readOnly: false },
  }).command(type).build();
}

const agent: AgentConfig = {
  id: 'codex', alias: 'codex', type: 'codex', enabled: true,
  dockerImage: 'propr/agent:test', configPath: '/tmp/codex', supportedModels: [],
  cliVersionType: 'specific', cliVersion: '0.0.1',
};

for (const runtime of ['docker', 'sprites', 'fly-machines']) {
  test(`${runtime} capabilities agree with descriptor fields and launch refusals`, () => {
    const provider = getAgentRuntime({ runtime });
    const summary = describeAgentExecutionRuntime(runtime, {});
    const { capabilities } = provider;
    assert.equal(summary.bindMounts, capabilities.supportsBindMounts);
    assert.deepEqual(summary.workspaceTransports, capabilities.workspaceTransports);
    assert.equal(summary.restrictedNetwork === 'refused', !!restrictedNetworkRefusal(provider));
    assert.equal(summary.runtimePackages, !runtimePackagesRefusal(provider, ['ripgrep']));
    assert.equal(summary.mcpPrivateNetwork, capabilities.supportsMcpPrivateNetwork);
    assert.equal(summary.mcpReachableUrl, runtimeSupportsMcpReachableUrl(capabilities));
    assert.equal(summary.mcpReverseForward, capabilities.supportsMcpReverseForward === true);
    assert.equal(summary.reattach, capabilities.reattach);
    const supportsScratch = summary.workspaceTransports.includes('none');
    const supportsBind = summary.bindMounts && summary.workspaceTransports.includes('bind');
    assert.equal(summary.playgroundWithoutRepository, supportsScratch || supportsBind);
    assert.equal(summary.goals, (summary.goalAgentTypes ?? []).length > 0);
    for (const type of ['claude', 'codex', 'antigravity', 'pi'] as const) {
      if (summary.goalAgentTypes?.includes(type)) assert.doesNotThrow(() => assertNativeGoalRuntime({ runtime, type }, {}));
      else assert.throws(() => assertNativeGoalRuntime({ runtime, type }, {}), /not available on|support only/);
    }
    for (const extensionClass of EXTENSION_CLASSES) {
      assert.equal(summary.extensions[extensionClass], !extensionClassRefusal(provider, extensionClass));
    }
    for (const type of AGENT_TYPES) {
      assert.equal(summary.agentTypes.includes(type), type !== 'dot' && !provider.unsupportedAgentConfig?.({ type }, spec(type)));
    }
    const [configured] = buildAgentExecutionCapabilities([{ ...agent, runtime }], 'docker', {}).agents;
    assert.equal(configured?.cliVersionRefusal, provider.unsupportedAgentConfig?.(agent, spec('codex')));
    if (configured?.pinnedCliVersion) {
      assert.equal(provider.unsupportedAgentConfig?.({ ...agent, cliVersion: configured.pinnedCliVersion }, spec('codex')), undefined);
    }
  });
}

test('goals run on Docker with live steering, and on Sprites and Fly Machines for Pi and Antigravity at boundaries', () => {
  const docker = describeAgentExecutionRuntime('docker', {});
  assert.equal(docker.goals, true);
  assert.equal(docker.goalSteering, 'live');
  assert.deepEqual(docker.goalAgentTypes, ['claude', 'codex', 'antigravity', 'pi']);
  for (const runtime of ['sprites', 'fly-machines']) {
    const summary = describeAgentExecutionRuntime(runtime, {});
    assert.equal(summary.goals, true);
    assert.equal(summary.goalSteering, 'boundary');
    assert.deepEqual(summary.goalAgentTypes, ['pi', 'antigravity']);
    assert.equal(goalRuntimeRefusal(runtime), undefined);
    for (const type of ['antigravity', 'pi']) {
      assert.equal(goalRuntimeRefusal(runtime, type), undefined);
      assert.doesNotThrow(() => assertNativeGoalRuntime({ runtime, type: type as AgentType }, {}));
    }
    // Claude Code and Codex boundary steps stay refused until verified on a real Sprite and Fly Machine.
    for (const type of ['claude', 'codex']) {
      assert.match(goalRuntimeRefusal(runtime, type) ?? '', /goals are not available on (Sprites|Fly Machines) yet: its boundary-mode goal steps have not been verified/);
      assert.throws(() => assertNativeGoalRuntime({ runtime, type: type as AgentType }, {}), /have not been verified on a real/);
    }
    // A verification run (the spike, the live runtime suite) opts in explicitly.
    const verifying = { PROPR_REMOTE_GOAL_VERIFY_AGENTS: 'claude,codex' };
    assert.deepEqual(describeAgentExecutionRuntime(runtime, verifying).goalAgentTypes, ['claude', 'codex', 'pi', 'antigravity']);
    for (const type of ['claude', 'codex']) assert.doesNotThrow(() => assertNativeGoalRuntime({ runtime, type: type as AgentType }, verifying));
    assert.throws(() => assertNativeGoalRuntime({ runtime, type: 'codex' }, { PROPR_REMOTE_GOAL_VERIFY_AGENTS: 'claude' }), /Codex goals are not available/);
    // OpenCode and Mistral Vibe have no goal-session path anywhere.
    assert.ok(goalRuntimeRefusal(runtime, 'opencode'));
    assert.ok(goalRuntimeRefusal(runtime, 'vibe'));
  }
  assert.equal(goalRuntimeRefusal('docker', 'claude'), undefined);
});

test('the instance workspace transport override also applies to goal availability', () => {
  const environment = { PROPR_WORKSPACE_TRANSPORT: 'clone' };
  assert.equal(describeAgentExecutionRuntime('docker', environment).goals, false);
  assert.throws(() => assertNativeGoalRuntime({ runtime: 'docker' }, environment), /bind.*workspace transport/);
});

test('MCP setup guidance follows the effective transport for Sprites and Fly Machines', () => {
  const publicApi = { API_PUBLIC_URL: 'https://propr.example.com' };
  const forwardOff = { PROPR_SPRITES_MCP_FORWARD: '0' };
  const spriteGuidance = (environment: NodeJS.ProcessEnv) => describeAgentExecutionRuntime('sprites', environment).mcpUnavailable;
  assert.equal(spriteGuidance({ FLY_APP_NAME: 'propr', ...publicApi }), undefined);
  assert.equal(spriteGuidance({}), undefined);
  assert.match(spriteGuidance(forwardOff) ?? '', /Set PROPR_SPRITES_MCP_FORWARD=1.*PROPR_SPRITES_MCP_URL/);
  assert.equal(spriteGuidance({ ...publicApi, ...forwardOff }), undefined);
  assert.match(spriteGuidance({ ...publicApi, ...forwardOff, PROPR_SPRITES_MCP_TRANSPORT: 'forward' }) ?? '', /Set PROPR_SPRITES_MCP_FORWARD=1/);

  const flyGuidance = (environment: NodeJS.ProcessEnv) => describeAgentExecutionRuntime('fly-machines', environment).mcpUnavailable;
  assert.match(flyGuidance({}) ?? '', /Set PROPR_FLY_MCP_URL/);
  assert.equal(flyGuidance(publicApi), undefined);
  assert.equal(flyGuidance({ FLY_APP_NAME: 'propr', FLY_PRIVATE_IP: 'fdaa::1' }), undefined);
});

test('restricted Sprites require a public HTTPS endpoint when an explicit MCP URL takes precedence', () => {
  const explicitHttp = { PROPR_SPRITES_MCP_URL: 'http://propr.example.com/api/mcp' };
  const guidance = (environment: NodeJS.ProcessEnv, mode: 'open' | 'restricted' = 'restricted') =>
    describeAgentExecutionRuntime('sprites', environment, mode).mcpUnavailable;

  assert.equal(guidance(explicitHttp), 'Set PROPR_SPRITES_MCP_URL to a public HTTPS MCP URL.');
  assert.equal(guidance({ ...explicitHttp, PROPR_SPRITES_MCP_FORWARD: '0' }), guidance(explicitHttp));
  assert.equal(guidance(explicitHttp, 'open'), undefined);
  assert.equal(guidance({ PROPR_SPRITES_MCP_URL: 'https://propr.example.com/api/mcp' }), undefined);
  assert.equal(guidance({}), undefined);
  assert.equal(guidance({ ...explicitHttp, PROPR_SPRITES_MCP_TRANSPORT: 'forward' }), undefined);
});
