import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, mock, test } from 'node:test';

// Two operator-defined Docker runners must each address the daemon their own
// settings name (#4076, #4077): admission identity, the capacity probe and every
// launch's Docker client, not the worker's default daemon.

const launches: Array<Record<string, any>> = [];
await mock.module('../packages/core/src/claude/docker/dockerExecutor.js', {
    namedExports: {
        executeDockerCommand: async (_command: string, _args: string[], options: Record<string, any> = {}) => {
            launches.push(options);
            return { stdout: '', stderr: '', exitCode: 0, messageTimestamps: new Map() };
        },
    },
});

// A fake `docker` that answers as the daemon its DOCKER_HOST names.
const bin = mkdtempSync(join(tmpdir(), 'propr-fake-docker-'));
writeFileSync(join(bin, 'docker'), `#!/bin/sh
if [ "$1" = info ] && [ "$3" = '{{.ID}}' ]; then echo "daemon-\${DOCKER_HOST:-default}"; exit 0; fi
if [ "$1" = info ]; then
  case "$DOCKER_HOST" in
    *gpu*) echo '{"NCPU":64,"MemTotal":274877906944}' ;;
    *) echo '{"NCPU":2,"MemTotal":4294967296}' ;;
  esac
  exit 0
fi
exit 1
`);
chmodSync(join(bin, 'docker'), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;
delete process.env.DOCKER_HOST;
delete process.env.DOCKER_CONTEXT;

const { closeConnection } = await import('../packages/core/src/db/connection.ts');
after(closeConnection);
const { setAgentRunnerDefinitions } = await import('../packages/core/src/agents/runtime/runtimeSelection.ts');
const { agentRunnerAdmissionHooks, getAgentRunnerRuntime } = await import('../packages/core/src/agents/runtime/registry.ts');
const { AgentRunSpecBuilder, agentRunNetwork } = await import('../packages/core/src/agents/runtime/agentRunSpec.ts');

function spec(name: string) {
    return new AgentRunSpecBuilder({
        agentType: 'claude', image: 'propr/agent:test', name, stdin: true,
        network: agentRunNetwork('bridge'),
        workspace: { hostPath: '/tmp/w', containerPath: '/home/node/workspace', readOnly: false },
    }).workspaceMount().command('claude', '-p', '-').build();
}

setAgentRunnerDefinitions([
    { id: 'gpu-box', kind: 'docker', settings: { DOCKER_HOST: 'tcp://gpu:2375' }, enabled: true },
    { id: 'small-box', kind: 'docker', settings: { DOCKER_HOST: 'tcp://small:2375' }, enabled: true },
]);
after(() => setAgentRunnerDefinitions([]));

test('two Docker runners are admitted on their own daemons, not as one daemon twice', async () => {
    assert.equal(await agentRunnerAdmissionHooks('gpu-box')!.identity(), 'daemon-tcp://gpu:2375');
    assert.equal(await agentRunnerAdmissionHooks('small-box')!.identity(), 'daemon-tcp://small:2375');
    // The built-in runner keeps the worker's own Docker environment.
    assert.equal(await agentRunnerAdmissionHooks('docker')!.identity(), 'daemon-default');
});

test('each Docker runner infers its limit from its own daemon', async () => {
    const gpu = await getAgentRunnerRuntime('gpu-box')!.capacity!();
    const small = await getAgentRunnerRuntime('small-box')!.capacity!();
    assert.ok(gpu.limit !== null && small.limit !== null, `${gpu.source} / ${small.source}`);
    assert.ok(gpu.limit! > small.limit!, `gpu ${gpu.limit} > small ${small.limit}`);
});

test("a launch's Docker client addresses the runner's daemon, over the caller's environment", async () => {
    launches.length = 0;
    await getAgentRunnerRuntime('gpu-box')!.start(spec('claude-issue-1-gpu'), { extraEnvVars: { DOCKER_HOST: 'tcp://elsewhere:2375', KEEP: '1' } }).wait();
    const launch = launches.at(-1)!;
    assert.equal(launch.extraEnvVars?.DOCKER_HOST, 'tcp://gpu:2375');
    assert.equal(launch.extraEnvVars?.KEEP, '1');

    launches.length = 0;
    await getAgentRunnerRuntime('docker')!.start(spec('claude-issue-2-default')).wait();
    assert.equal(launches.at(-1)!.extraEnvVars?.DOCKER_HOST, undefined);
});
