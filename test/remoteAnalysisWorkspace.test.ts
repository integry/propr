import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, mock, test } from 'node:test';
import type { AgentRunSpec } from '../packages/core/src/agents/runtime/types.js';
import type { AgentConfig } from '../packages/core/src/agents/types.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-remote-analysis-'));
process.env.OPENCODE_ANALYSIS_ROOT = root;
process.env.PI_ANALYSIS_ROOT = root;
process.env.MISTRAL_API_KEY = 'test-mistral-key';

const hostCommands: string[] = [];
const childProcess = await import('child_process');
mock.module('child_process', { namedExports: {
    ...childProcess,
    execSync: (command: string) => {
        hostCommands.push(command);
        throw new Error('Unexpected host command during remote analysis');
    },
} });

const githubAuth = await import('../packages/core/src/auth/githubAuth.js');
let githubAuthCalls = 0;
mock.module('../packages/core/src/auth/githubAuth.js', { namedExports: {
    ...githubAuth,
    getAuthenticatedOctokit: async () => {
        githubAuthCalls++;
        throw new Error('Unexpected GitHub auth during remote analysis');
    },
} });

const { ClaudeAgent } = await import('../packages/core/src/agents/impl/ClaudeAgent.js');
const { CodexAgent } = await import('../packages/core/src/agents/impl/CodexAgent.js');
const { AntigravityAgent } = await import('../packages/core/src/agents/impl/AntigravityAgent.js');
const { OpenCodeAgent } = await import('../packages/core/src/agents/impl/OpenCodeAgent.js');
const { PiAgent } = await import('../packages/core/src/agents/impl/PiAgent.js');
const { VibeAgent } = await import('../packages/core/src/agents/impl/VibeAgent.js');
const { registerAgentRuntime } = await import('../packages/core/src/agents/runtime/registry.js');
const { closeConnection } = await import('../packages/core/src/db/connection.js');

after(async () => {
    mock.restoreAll();
    await closeConnection();
    fs.rmSync(root, { recursive: true, force: true });
});

const adapters = [
    ['claude', ClaudeAgent, 'test-model', JSON.stringify({ type: 'result', subtype: 'success', result: 'OK' })],
    ['codex', CodexAgent, 'test-model', JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'OK' } })],
    ['antigravity', AntigravityAgent, 'antigravity-gemini-3.8-flash', [
        JSON.stringify({ event: 'init', conversation_id: 'analysis', init: { model: 'gemini-3.8-flash-medium', cwd: '/home/node/workspace', tools: [] } }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'analysis', status: 'SUCCESS', response: 'OK' } }),
    ].join('\n')],
    ['opencode', OpenCodeAgent, 'test-model', JSON.stringify({ type: 'text', text: 'OK' })],
    ['pi', PiAgent, 'pi-openrouter/mistralai/mistral-medium-3-5', [
        JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'OK' }], stopReason: 'stop' } }),
        JSON.stringify({ type: 'agent_settled', aborted: false }),
    ].join('\n')],
    ['vibe', VibeAgent, 'test-model', JSON.stringify({ type: 'final', response: 'OK' })],
] as const;

for (const [type, Adapter, model, stdout] of adapters) {
    test(`${type} analysis uses a disposable remote workspace with or without repository attribution`, async () => {
        const runtime = 'remote-analysis-test';
        const launches: AgentRunSpec[] = [];
        let released = 0;
        registerAgentRuntime(runtime, () => ({
            kind: runtime,
            capabilities: {
                supportsBindMounts: false, supportsMcpPrivateNetwork: false, supportsRestrictedNetwork: false,
                supportsRuntimePackages: true, reattach: false, workspaceTransports: ['clone', 'none'],
            },
            unsupportedMount: () => undefined,
            start(spec) {
                launches.push(spec);
                assert.ok(spec.envFiles.every(file => !/^(GH|GITHUB)_TOKEN=/m.test(fs.readFileSync(file.path, 'utf8'))));
                return {
                    spec, stdout: new PassThrough(), stderr: new PassThrough(),
                    wait: async () => ({ stdout, stderr: '', exitCode: 0, timedOut: false }),
                    inspect: async () => ({ name: spec.name, liveness: 'stopped' }),
                    isAlive: async () => false,
                    stop: async () => {},
                    release: async () => { released++; },
                    readFile: async () => assert.fail('Scratch runs have no workspace result to read'),
                };
            },
        }));
        const configPath = path.join(root, type);
        // A missing Pi credential directory exercises its API-key-only configuration.
        if (type !== 'pi') fs.mkdirSync(configPath);
        const config: AgentConfig = { type, id: type, alias: type, enabled: true, dockerImage: 'test', configPath, defaultModel: model, supportedModels: [model], runtime };
        const agent = new Adapter(config);
        const options = { suppressLlmLog: true, skipUsageTracking: true };
        for (const [index, repository] of [undefined, 'owner/repo'].entries()) {
            const result = await agent.analyze('Reply with OK', { ...options, repository });
            assert.equal(result.success, true, result.error);
            assert.equal(result.response, 'OK');
            assert.equal(launches.length, index + 1);
            assert.equal(released, index + 1);
        }
        for (const spec of launches) {
            assert.equal(spec.workspace.kind, 'scratch');
            assert.equal(spec.workspace.mode, 'none');
            assert.equal(spec.workspace.clone, undefined);
            assert.equal(spec.repoSetup, undefined);
            assert.ok(spec.mounts.every(mount => mount.purpose !== 'workspace' && mount.purpose !== 'git'));
            assert.ok(spec.env.filter(variable => /^(GH|GITHUB)_TOKEN$/.test(variable.name)).every(variable => variable.value === ''));
        }
        const repoResult = await agent.analyze('Inspect repo', { ...options, readOnlyWorkspacePath: root, allowReadOnlyCommands: true });
        assert.equal(repoResult.success, false);
        assert.match(repoResult.error ?? '', /cannot run .*: it needs a read-only workspace, which only a runner that bind-mounts the workspace/);
        assert.equal(launches.length, 2);
        assert.deepEqual(hostCommands, []);
        assert.equal(githubAuthCalls, 0);
    });
}
