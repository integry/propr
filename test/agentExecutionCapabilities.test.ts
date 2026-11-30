import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { AGENT_TYPES } from '@propr/shared';
import { buildAgentExecutionCapabilities, describeAgentExecutionRuntime } from '../packages/core/src/agents/runtime/agentExecutionCapabilities.ts';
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
    if (summary.goals) assert.doesNotThrow(() => assertNativeGoalRuntime({ runtime }, {}));
    else assert.throws(() => assertNativeGoalRuntime({ runtime }, {}), /support only/);
    for (const extensionClass of EXTENSION_CLASSES) {
      assert.equal(summary.extensions[extensionClass], !extensionClassRefusal(provider, extensionClass));
    }
    for (const type of AGENT_TYPES) {
      assert.equal(summary.agentTypes.includes(type), !provider.unsupportedAgentConfig?.({ type }, spec(type)));
    }
    const [configured] = buildAgentExecutionCapabilities([{ ...agent, runtime }], 'docker', {}).agents;
    assert.equal(configured?.cliVersionRefusal, provider.unsupportedAgentConfig?.(agent, spec('codex')));
    if (configured?.pinnedCliVersion) {
      assert.equal(provider.unsupportedAgentConfig?.({ ...agent, cliVersion: configured.pinnedCliVersion }, spec('codex')), undefined);
    }
  });
}

test('the instance workspace transport override also applies to goal availability', () => {
  const environment = { PROPR_WORKSPACE_TRANSPORT: 'clone' };
  assert.equal(describeAgentExecutionRuntime('docker', environment).goals, false);
  assert.throws(() => assertNativeGoalRuntime({ runtime: 'docker' }, environment), /bind.*workspace transport/);
});
