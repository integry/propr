import { after, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PiAgent } from '../packages/core/src/agents/impl/PiAgent.js';
import { createAgentFromConfig } from '../packages/core/src/agents/createAgentFromConfig.js';
import { buildPiExecutionResult } from '../packages/core/src/agents/impl/utils/piExecutionResult.js';
import { agentResultToMetricsResult } from '../packages/core/src/agents/impl/utils/failedAgentExecution.js';
import { buildPiCliArgs, buildPiDockerArgs, buildPiRunSpec, forwardablePiEnvVars, PI_CONTAINER_RUNTIME_HOME, PI_CONTAINER_SESSION_DIR } from '../packages/core/src/agents/impl/utils/piDockerArgsBuilder.js';
import { isSuccessfulPiResult, parsePiOutput, parsePiJsonLines } from '../packages/core/src/agents/impl/utils/piOutputParser.js';
import { resolvePiThinkingLevel, toPiCliModel, toPiOpenRouterId, toProprPiModelId } from '../packages/core/src/agents/impl/piModelIds.js';
import { resolvePiReasoningLevel } from '../packages/core/src/config/configManagerReasoning.js';
import { getAgentTypeFromModel, getModelShortName, getOpenRouterId, resolveModelAlias } from '../packages/core/src/config/modelAliases.js';
import { AgentActivityWatchdog, type AgentWatchdogTrip } from '../packages/core/src/claude/docker/agentActivityWatchdog.js';
import { classifyAgentOutputLine } from '../packages/core/src/claude/docker/agentOutputActivity.js';
import type { AgentConfig } from '../packages/core/src/agents/types.js';
import { renderDockerRunArgs } from '../packages/core/src/agents/runtime/dockerRunArgs.js';
import { buildAgentContainerResourceArgs, wrapDockerRunArgsWithRepoSetup } from '../packages/core/src/claude/docker/repoSetupWrapper.js';
import { buildAgentGitCredentialArgs } from '../packages/core/src/agents/agentGitAccess.js';
import { closeConnection } from '../packages/core/src/db/connection.js';
import { getPiLoginProviders, normalizePiModelId } from '../packages/shared/src/agentLogin.js';

after(async () => {
    await closeConnection();
});

const FIXTURE = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/pi/pi-1.6.1-json-tool-task.jsonl'), 'utf8');
const MODEL = 'pi-openrouter/mistralai/mistral-medium-3-5';

function piConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
    return {
        id: 'pi-test', type: 'pi', alias: 'pi-test', enabled: true, dockerImage: 'propr/agent:latest',
        configPath: '/nonexistent/propr-pi-test/agent', supportedModels: [MODEL], defaultModel: MODEL, ...overrides,
    };
}

function valueAfter(args: string[], flag: string): string | undefined {
    const index = args.indexOf(flag);
    return index >= 0 ? args[index + 1] : undefined;
}

function mounts(args: string[]): string[] {
    return args.flatMap((arg, index) => (arg === '-v' ? [args[index + 1]] : []));
}

describe('Pi JSON output parser (Pi 1.6.1 fixture)', () => {
    const parsed = parsePiOutput(FIXTURE);

    test('reads the session id from the session header', () => {
        assert.equal(parsed.sessionId, '01a21d71-9198-74eb-978e-565639986934');
    });

    test('takes the summary from the last assistant message_end text', () => {
        assert.equal(parsed.summary, 'Done. Added subtract(a, b) to math.js, exported it, and added a test; node --test passes.');
        assert.equal(parsed.providerModel, 'openrouter/mistralai/devstral-2512', 'the recorded Pi 1.6.1 run used Devstral 2');
    });

    test('a settled, unaborted run that exited 0 with a stop reason of "stop" succeeds', () => {
        assert.equal(parsed.settled, true);
        assert.equal(parsed.aborted, false);
        assert.equal(parsed.stopReason, 'stop');
        assert.equal(isSuccessfulPiResult(0, parsed), true);
        assert.equal(isSuccessfulPiResult(1, parsed), false, 'a non-zero exit fails the run');
    });

    test('sums per-response usage across every assistant message', () => {
        assert.deepEqual(parsed.tokenUsage, { input_tokens: 1583 + 2202, output_tokens: 65 + 164, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
    });

    test('uses the provider cost when every response reports totalFromProvider', () => {
        assert.ok(parsed.costUsd !== undefined);
        assert.ok(Math.abs(parsed.costUsd - (0.000755568 + 0.001196712)) < 1e-12);
    });

    test('builds Claude-shaped conversation events', () => {
        const log = parsed.conversationLog;
        assert.equal(log[0].type, 'user');
        assert.match(log[0].message.content[0].text ?? '', /add subtract\(a, b\)/);

        const toolUses = log.flatMap(entry => entry.message.content.filter(item => item.type === 'tool_use'));
        // The edit call survives only in its tool_execution_end: it is announced from that record.
        assert.deepEqual(toolUses.map(item => [item.id, item.name]), [['HEFIeQfFW', 'read'], ['7Rc4Yw8fp', 'read'], ['4vK53wBZb', 'bash'], ['6UNoPXH4u', 'edit']]);
        assert.deepEqual(toolUses[2].input, { command: 'cat missing.txt', timeout: 5 });
        const firstAssistant = log.find(entry => entry.type === 'assistant')!;
        assert.equal(firstAssistant.message.id, 'gen-1795790312-9VMDdqzYpui5kDqt0P0f');
        assert.deepEqual(firstAssistant.message.usage, { input_tokens: 1583, output_tokens: 65, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });

        const results = log.flatMap(entry => entry.message.content.filter(item => item.type === 'tool_result'));
        // turn_end repeats the bash result; each call appears once.
        assert.deepEqual(results.map(item => [item.tool_use_id, item.is_error]), [['4vK53wBZb', true], ['6UNoPXH4u', false], ['HEFIeQfFW', false]]);
        assert.match(results[0].content ?? '', /No such file or directory/);
        // Every stored result follows the call it answers.
        const items = log.flatMap(entry => entry.message.content);
        for (const result of results) {
            const callIndex = items.findIndex(item => item.type === 'tool_use' && item.id === result.tool_use_id);
            assert.ok(callIndex >= 0 && callIndex < items.indexOf(result), `call for ${result.tool_use_id}`);
        }
        const failedEntry = log.find(entry => entry.message.content.some(item => item.tool_use_id === '4vK53wBZb'))!;
        assert.equal(failedEntry.isError, true, 'the failed bash call is a failed persisted event');

        const last = log.at(-1)!;
        assert.equal(last.type, 'assistant');
        assert.deepEqual(last.message.content, [{ type: 'text', text: parsed.summary }]);
    });

    test('announces a call once, from its earliest execution record, whichever of it or its assistant block comes first', () => {
        const output = [
            JSON.stringify({ type: 'tool_execution_update', toolCallId: 'c1', toolName: 'bash', args: { command: 'ls' } }),
            JSON.stringify({ type: 'tool_execution_end', toolCallId: 'c1', toolName: 'bash', result: { content: [{ type: 'text', text: 'a' }] } }),
            JSON.stringify({ type: 'tool_execution_start', toolCallId: 'c2', toolName: 'read', args: { path: 'x' } }),
            JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c2', name: 'read', arguments: { path: 'x' } }, { type: 'text', text: 'done' }] } }),
            JSON.stringify({ type: 'message_end', message: { role: 'toolResult', toolCallId: 'c3', toolName: 'write', content: [{ type: 'text', text: 'ok' }] } }),
        ].join('\n');
        const items = parsePiOutput(output).conversationLog.flatMap(entry => entry.message.content);
        assert.deepEqual(items.filter(item => item.type === 'tool_use').map(item => [item.id, item.name, item.input]), [
            ['c1', 'bash', { command: 'ls' }], ['c2', 'read', { path: 'x' }], ['c3', 'write', {}],
        ]);
        assert.deepEqual(items.map(item => item.type), ['tool_use', 'tool_result', 'tool_use', 'text', 'tool_use', 'tool_result']);
    });

    test('keeps completed streamed blocks when the stream ends before message_end', () => {
        const lines = fs.readFileSync(new URL('./fixtures/pi/pi-1.6.1-json-streamed-blocks.jsonl', import.meta.url), 'utf8').split('\n');
        const cut = lines.slice(0, lines.findIndex(line => line.includes('"text_end"')) + 1).join('\n');
        const parsed = parsePiOutput(cut);
        assert.equal(parsed.assistantMessages, 0, 'an unended message is not a completed response');
        assert.equal(parsed.settled, false);
        assert.deepEqual(parsed.conversationLog.at(-1)?.message.content, [
            { type: 'thinking', thinking: 'Read the file first, then fix.' },
            { type: 'text', text: 'Reading math.js before editing.' },
        ]);
        // With its message_end, the final message replaces the streamed blocks.
        const whole = parsePiOutput(lines.slice(0, 20).join('\n')).conversationLog.filter(entry => entry.type === 'assistant');
        assert.equal(whole.length, 1);
    });

    test('keeps thinking blocks as thinking content', () => {
        const output = [
            JSON.stringify({ type: 'session', id: 's1', timestamp: '2026-11-27T00:00:00.000Z' }),
            JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Plan first.' }, { type: 'text', text: 'Done.' }], provider: 'anthropic', model: 'claude-sonnet-5-5', usage: { input: 10, output: 5, cacheRead: 100, cacheWrite: 20, cost: { total: 0.01 } }, stopReason: 'stop', timestamp: 1 } }),
            JSON.stringify({ type: 'agent_settled', aborted: false }),
        ].join('\n');
        const result = parsePiOutput(output);
        assert.deepEqual(result.conversationLog[0].message.content, [{ type: 'thinking', thinking: 'Plan first.' }, { type: 'text', text: 'Done.' }]);
        assert.deepEqual(result.tokenUsage, { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 });
        assert.equal(result.costUsd, undefined, 'a total not marked totalFromProvider leaves cost to ProPR pricing');
    });

    test('splits records on LF only', () => {
        const text = 'line\u2028separator';
        const events = parsePiJsonLines(`${JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } })}\r\n`);
        assert.equal(events.length, 1);
        assert.equal((events[0].message?.content as Array<{ text: string }>)[0].text, text);
    });
});

describe('Pi run outcome', () => {
    test('a provider error stops the run even though Pi exits 0', () => {
        // Pi 1.6.1 with a rejected OpenRouter key.
        const output = [
            JSON.stringify({ type: 'session', version: 3, id: 'err-session', timestamp: '2026-11-27T16:37:51.458Z', cwd: '/home/node/workspace' }),
            JSON.stringify({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: 'Say hi' }], timestamp: 1795797471505 } }),
            JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [], provider: 'openrouter', model: 'mistralai/mistral-medium-3-5', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } }, stopReason: 'error', errorMessage: '401: {"message":"Missing Authentication header","code":401}', timestamp: 1795797471582 } }),
            JSON.stringify({ type: 'agent_end', messages: [], willRetry: false }),
            JSON.stringify({ type: 'agent_settled', aborted: false }),
        ].join('\n');
        const { response } = buildPiExecutionResult({ result: { stdout: output, stderr: '', exitCode: 0 }, modelUsed: MODEL, executionTimeMs: 10 });
        assert.equal(response.success, false);
        assert.match(response.error ?? '', /401/);
        assert.equal(response.sessionId, 'err-session');
    });

    const retryRun = (retryEnd: Record<string, unknown>, afterRetry: Record<string, unknown>[] = []): string => [
        JSON.stringify({ type: 'session', version: 3, id: 'retry-session', timestamp: '2026-11-27T16:37:51.458Z', cwd: '/home/node/workspace' }),
        JSON.stringify({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: 'Say hi' }], timestamp: 1795797471505 } }),
        JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Working on it.' }], provider: 'openrouter', model: 'mistralai/mistral-medium-3-5', stopReason: 'stop', timestamp: 1795797471582 } }),
        JSON.stringify({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 1000, errorMessage: '429 rate limited' }),
        ...afterRetry.map(event => JSON.stringify(event)),
        JSON.stringify({ type: 'auto_retry_end', ...retryEnd }),
        JSON.stringify({ type: 'agent_end', messages: [], willRetry: false }),
        JSON.stringify({ type: 'agent_settled', aborted: false }),
    ].join('\n');

    test('exhausted retries after an earlier successful assistant reply fail the run', () => {
        const output = retryRun({ success: false, attempt: 3, finalError: '429 rate limited after 3 attempts' });
        const parsed = parsePiOutput(output);
        assert.equal(parsed.stopReason, 'stop', 'the last assistant reply itself did not fail');
        assert.equal(isSuccessfulPiResult(0, parsed), false);
        const { response } = buildPiExecutionResult({ result: { stdout: output, stderr: '', exitCode: 0 }, modelUsed: MODEL, executionTimeMs: 1 });
        assert.equal(response.success, false);
        assert.equal(response.error, '429 rate limited after 3 attempts');
    });

    test('a retry that succeeds clears the error and the run succeeds', () => {
        const output = retryRun({ success: true, attempt: 2 }, [
            { type: 'message_end', message: { role: 'assistant', content: [], provider: 'openrouter', model: 'mistralai/mistral-medium-3-5', stopReason: 'error', errorMessage: '429 rate limited', timestamp: 1795797471600 } },
            { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Hi.' }], provider: 'openrouter', model: 'mistralai/mistral-medium-3-5', stopReason: 'stop', timestamp: 1795797471700 } },
        ]);
        const parsed = parsePiOutput(output);
        assert.equal(parsed.error, undefined);
        assert.equal(isSuccessfulPiResult(0, parsed), true);
        const { response } = buildPiExecutionResult({ result: { stdout: output, stderr: '', exitCode: 0 }, modelUsed: MODEL, executionTimeMs: 1 });
        assert.equal(response.success, true);
        assert.equal(response.error, undefined);
        assert.equal(response.summary, 'Hi.');
    });

    test('an aborted or unsettled run fails', () => {
        const aborted = FIXTURE.replace('"aborted":false', '"aborted":true');
        assert.equal(isSuccessfulPiResult(0, parsePiOutput(aborted)), false);
        assert.match(buildPiExecutionResult({ result: { stdout: aborted, stderr: '', exitCode: 0 }, modelUsed: MODEL, executionTimeMs: 1 }).response.error ?? '', /aborted/);
        const unsettled = FIXTURE.split('\n').filter(line => !line.includes('agent_settled')).join('\n');
        const { response } = buildPiExecutionResult({ result: { stdout: unsettled, stderr: 'killed', exitCode: 137 }, modelUsed: MODEL, executionTimeMs: 1 });
        assert.equal(response.success, false);
        assert.match(response.error ?? '', /before settling: killed/);
    });

    test('builds the agent result recorded for metrics from the fixture', () => {
        const { response } = buildPiExecutionResult({ result: { stdout: FIXTURE, stderr: '', exitCode: 0 }, modelUsed: MODEL, thinkingLevel: 'high', prompt: 'p', executionTimeMs: 42 });
        assert.equal(response.success, true);
        assert.equal(response.error, undefined);
        assert.equal(response.modelUsed, MODEL, 'the ProPR id keeps labels and pricing');
        assert.equal(response.providerModel, 'openrouter/mistralai/devstral-2512');
        assert.equal(response.reasoningLevel, 'high');
        assert.equal(response.sessionId, '01a21d71-9198-74eb-978e-565639986934');
        assert.equal(response.summary, parsePiOutput(FIXTURE).summary);
        assert.equal(response.providerCostUsd, response.cost);
        assert.deepEqual(response.tokenUsage, { input_tokens: 3785, output_tokens: 229, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 });
        assert.equal(response.conversationLog?.length, 7);
        assert.equal(agentResultToMetricsResult(response).providerCostUsd, response.providerCostUsd, 'metrics record the provider cost');
    });

    test('a watchdog stop fails an otherwise successful run', () => {
        const watchdogTrip = { rule: 'inactivity', terminationReason: 'stalled', threshold: 1, message: 'stalled' } as AgentWatchdogTrip;
        const { response } = buildPiExecutionResult({ result: { stdout: FIXTURE, stderr: '', exitCode: 0, watchdogTrip }, modelUsed: MODEL, executionTimeMs: 1 });
        assert.equal(response.success, false);
        assert.equal(response.terminationReason, 'stalled');
    });
});

describe('Pi Docker args', () => {
    test('runs pi in JSON mode with model, thinking, session dir and --no-approve', () => {
        assert.deepEqual(buildPiCliArgs({ modelName: MODEL, thinkingLevel: 'high', mode: 'execute' }), [
            'pi', '-p', '--mode', 'json', '--model', 'openrouter/mistralai/mistral-medium-3-5', '--thinking', 'high', '--session-dir', PI_CONTAINER_SESSION_DIR, '--no-approve',
        ]);
        // A thinking suffix on the ProPR id never reaches --model: one level is sent, as --thinking.
        assert.deepEqual(buildPiCliArgs({ modelName: 'pi-anthropic/claude-opus-5-5:low', mode: 'execute' }).slice(4, 8), ['--model', 'anthropic/claude-opus-5-5', '--thinking', 'low']);
        const overridden = buildPiCliArgs({ modelName: 'pi-anthropic/claude-opus-5-5:low', thinkingLevel: 'max', mode: 'execute' });
        assert.equal(valueAfter(overridden, '--model'), 'anthropic/claude-opus-5-5');
        assert.equal(valueAfter(overridden, '--thinking'), 'max');
        assert.equal(overridden.filter(arg => arg === '--thinking').length, 1);
        assert.equal(buildPiCliArgs({ modelName: MODEL, mode: 'execute' }).includes('--thinking'), false, 'no level leaves the model default');
    });

    test('task runs mount the workspace and an existing Pi dir, pass the prompt on stdin, and keep secrets out of argv', () => {
        const piDir = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-pi-agent-'));
        try {
            const config = piConfig({ envVars: { OPENROUTER_API_KEY: 'sk-or-secret', PI_CODING_AGENT_DIR: '/tmp/evil', PROPR_PI_SOURCE_DIR: '/', GH_TOKEN: 'ghp_user', 'BAD-NAME': 'x' } });
            const { args, secretEnv } = buildPiDockerArgs({ config, worktreePath: '/tmp/git-processor/worktrees/w1', configPath: piDir, modelName: MODEL, thinkingLevel: 'medium', issueNumber: 7, taskId: 'task-1', gitMountArgs: [] }, 'ghs_scoped');
            const joined = args.join(' ');
            assert.ok(args.includes('-i'), 'stdin stays open for the prompt');
            assert.equal(valueAfter(args, '--user'), '0:0', 'the entrypoint starts as root only to seed the disposable home');
            assert.ok(args.includes('/opt/propr/pi-entrypoint.sh'));
            assert.match(args[args.indexOf('-lc') + 1], /^export PROPR_PI_NODE_PATH="\$PATH"\nexport PATH=\/usr\/local\/sbin:\/usr\/local\/bin:\/usr\/sbin:\/usr\/bin:\/sbin:\/bin\n/);
            assert.ok(mounts(args).includes('/tmp/git-processor/worktrees/w1:/home/node/workspace:rw'));
            assert.ok(mounts(args).includes(`${piDir}:/root/propr-pi-source:rw`));
            assert.ok(args.includes('PROPR_PI_SOURCE_DIR=/root/propr-pi-source'));
            assert.ok(args.includes('PROPR_AGENT_TYPE=pi'));
            assert.ok(args.includes(`PROPR_PI_RUNTIME_HOME=${PI_CONTAINER_RUNTIME_HOME}`));
            assert.ok(args.includes('--no-approve'));
            assert.equal(valueAfter(args, '--session-dir'), PI_CONTAINER_SESSION_DIR);
            assert.ok(PI_CONTAINER_SESSION_DIR.startsWith(`${PI_CONTAINER_RUNTIME_HOME}/`), 'sessions live in the node-owned disposable home');
            assert.deepEqual(secretEnv, { OPENROUTER_API_KEY: 'sk-or-secret', GH_TOKEN: 'ghs_scoped', GITHUB_TOKEN: 'ghs_scoped' });
            assert.ok(!joined.includes('sk-or-secret') && !joined.includes('ghs_scoped') && !joined.includes('ghp_user'));
            assert.ok(args.includes('OPENROUTER_API_KEY') && args.includes('GH_TOKEN'));
            assert.ok(!joined.includes('/tmp/evil') && !args.includes('PROPR_PI_SOURCE_DIR=/'));
        } finally {
            fs.rmSync(piDir, { recursive: true, force: true });
        }
    });

    test('the run spec preserves the legacy Docker argv for tasks and read-only analysis', t => {
        const configPath = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-pi-legacy-argv-'));
        t.after(() => fs.rmSync(configPath, { recursive: true, force: true }));
        const worktreePath = '/tmp/worktree';
        const config = piConfig({ envVars: { OPENROUTER_API_KEY: 'synthetic-key' } });
        for (const mode of ['execute', 'analysis'] as const) {
            const analysis = mode === 'analysis';
            const gitMountArgs = ['-v', '/tmp/git-processor:/tmp/git-processor:ro'];
            const { spec } = buildPiRunSpec({ config, configPath, worktreePath, gitMountArgs, modelName: MODEL, issueNumber: analysis ? 0 : 7,
                taskId: 'snapshot', mode, thinkingLevel: 'medium' }, 'synthetic-git-token');
            const legacy = [
                'run', '--rm', '-i', '--name', spec.name, '--security-opt', 'no-new-privileges', '--network', 'bridge', '--user', '0:0',
                '-v', `${worktreePath}:/home/node/workspace:${analysis ? 'ro' : 'rw'}`, ...gitMountArgs, '-v', `${configPath}:/root/propr-pi-source:rw`,
                '-e', 'PROPR_AGENT_TYPE=pi', '-e', 'PROPR_PI_SOURCE_DIR=/root/propr-pi-source', '-e', 'PROPR_PI_RUNTIME_HOME=/tmp/propr-pi-home',
                ...(analysis ? ['-e', 'PROPR_REPO_SETUP=0'] : []),
                '-e', 'OPENROUTER_API_KEY', '-e', 'GH_TOKEN', '-e', 'GITHUB_TOKEN', ...buildAgentGitCredentialArgs(),
                '-w', '/home/node/workspace', config.dockerImage,
                'pi', '-p', '--mode', 'json', '--model', 'openrouter/mistralai/mistral-medium-3-5', '--thinking', 'medium',
                ...(analysis ? ['--no-session', '--no-tools'] : ['--session-dir', '/tmp/propr-pi-home/agent/sessions']), '--no-approve',
            ];
            assert.deepEqual(renderDockerRunArgs(spec), analysis
                ? ['run', ...buildAgentContainerResourceArgs(), ...legacy.slice(1)]
                : wrapDockerRunArgsWithRepoSetup(legacy, config.dockerImage, 'pi'));
        }
    });

    test('never creates root-owned paths: no missing host dir mount, nothing mounted into the disposable home', () => {
        const missing = path.join(os.tmpdir(), `propr-pi-missing-${process.pid}`, 'agent');
        const { args } = buildPiDockerArgs({ config: piConfig({ envVars: { ANTHROPIC_API_KEY: 'k' } }), worktreePath: '/tmp/w', configPath: missing, modelName: MODEL, issueNumber: 1, gitMountArgs: [] }, '');
        assert.equal(mounts(args).some(mount => mount.includes('/root/propr-pi-source')), false, 'Docker would create a missing host dir as root');
        assert.equal(fs.existsSync(missing), false);
        assert.equal(mounts(args).some(mount => mount.split(':')[1]?.startsWith(PI_CONTAINER_RUNTIME_HOME)), false);
        assert.equal(args.includes('GH_TOKEN'), false, 'no token, no token variable');
    });

    test('analysis runs are read-only, keep no session and run no writing tool', () => {
        const { args } = buildPiDockerArgs({ config: piConfig(), worktreePath: '/tmp/a', modelName: MODEL, issueNumber: 0, mode: 'analysis', gitMountArgs: [] }, '');
        assert.ok(mounts(args).includes('/tmp/a:/home/node/workspace:ro'));
        assert.ok(args.includes('--no-session') && args.includes('--no-tools') && args.includes('--no-approve'));
        assert.equal(args.includes('--session-dir'), false);
        assert.ok(args.includes('PROPR_REPO_SETUP=0'));
        // The scout alone gets tools: only the repository MCP server's (test/piScoutAndExtensions.test.ts).
        const inspected = buildPiDockerArgs({ config: piConfig(), worktreePath: '/tmp/a', modelName: MODEL, issueNumber: 0, mode: 'analysis', repositoryInspection: true, gitMountArgs: [] }, '').args;
        assert.equal(valueAfter(inspected, '--tools')?.split(',').every(tool => tool.startsWith('mcp__propr_repository__')), true);
    });

    test('analysis and scout use the same protected credential source as tasks', () => {
        const piDir = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-pi-analysis-source-'));
        try {
            for (const repositoryInspection of [false, true]) {
                const { args } = buildPiDockerArgs({ config: piConfig(), worktreePath: '/tmp/a', configPath: piDir, modelName: MODEL, issueNumber: 0, mode: 'analysis', repositoryInspection, gitMountArgs: [] }, '');
                assert.deepEqual(mounts(args).filter(mount => mount.startsWith(`${piDir}:`)), [`${piDir}:/root/propr-pi-source:rw`]);
                assert.ok(args.includes('PROPR_PI_SOURCE_DIR=/root/propr-pi-source'));
            }
        } finally {
            fs.rmSync(piDir, { recursive: true, force: true });
        }
    });

    test('rejects a credential source also exposed through any task-readable workspace, git or goal mount', () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-pi-source-overlap-'));
        try {
            const source = path.join(root, 'agent');
            const alias = path.join(root, 'alias');
            fs.mkdirSync(source);
            fs.symlinkSync(source, alias);
            const params = { config: piConfig(), configPath: alias, worktreePath: '/tmp/w', modelName: MODEL, issueNumber: 1, gitMountArgs: [] };
            assert.throws(() => buildPiDockerArgs({ ...params, worktreePath: root }, ''), /credential source overlaps/);
            assert.throws(() => buildPiDockerArgs({ ...params, gitMountArgs: ['-v', `${source}:/somewhere:rw`] }, ''), /credential source overlaps/);
            assert.throws(() => buildPiDockerArgs({ ...params, goalSession: { hostDir: root, sessionId: 'goal' } }, ''), /credential source overlaps/);
            assert.throws(() => buildPiDockerArgs({ ...params, gitMountArgs: ['-v', `${source}:/somewhere:ro`] }, ''), /credential source overlaps/);
            // The read-only analysis workspace and the scout's repository root are readable paths to the same files.
            assert.throws(() => buildPiDockerArgs({ ...params, worktreePath: root, mode: 'analysis' }, ''), /credential source overlaps/);
            assert.throws(() => buildPiDockerArgs({ ...params, worktreePath: root, mode: 'analysis', repositoryInspection: true }, ''), /credential source overlaps/);
            assert.throws(() => buildPiDockerArgs({ ...params, worktreePath: source, mode: 'analysis', repositoryInspection: true }, ''), /credential source overlaps/);
            assert.doesNotThrow(() => buildPiDockerArgs({ ...params, mode: 'analysis', repositoryInspection: true }, ''));
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test('forwards only safe, non-reserved agent env vars', () => {
        assert.deepEqual(forwardablePiEnvVars({ OPENAI_API_KEY: 'a', PROPR_X: 'b', HOME: '/root', GITHUB_TOKEN: 'c', MULTI: 'x\ny', PI_OFFLINE: '0' }), { OPENAI_API_KEY: 'a', PI_OFFLINE: '0' });
    });
});

describe('Pi agent type wiring', () => {
    test('createAgentFromConfig builds a PiAgent', () => {
        assert.ok(createAgentFromConfig(piConfig()) instanceof PiAgent);
    });

    test('model ids map between ProPR and Pi', () => {
        assert.deepEqual(toPiCliModel('pi-openrouter/qwen/qwen3-coder:free'), { model: 'openrouter/qwen/qwen3-coder:free', provider: 'openrouter' });
        assert.deepEqual(toPiCliModel('pi:pi-anthropic/claude-opus-5-5:xhigh'), { model: 'anthropic/claude-opus-5-5', provider: 'anthropic', thinking: 'xhigh' });
        // IDs are normalized when created (UI, API, CLI): provider lowercased, model part as typed.
        assert.equal(normalizePiModelId(' Pi-OpenRouter/Qwen/Qwen3-Coder:HIGH '), 'pi-openrouter/Qwen/Qwen3-Coder:HIGH');
        assert.equal(normalizePiModelId('pi:pi-Anthropic/claude-opus-5-5'), 'pi:pi-anthropic/claude-opus-5-5');
        assert.equal(normalizePiModelId('claude-opus-5-5'), 'claude-opus-5-5');
        // So the login, the credential check and --model agree on the provider.
        const id = normalizePiModelId('pi-OpenRouter/qwen/qwen3-coder');
        assert.equal(getPiLoginProviders([id])[0], toPiCliModel(id).provider);
        // Provider ids are lowercase wherever they are compared; the model part keeps its case.
        assert.deepEqual(toPiCliModel('pi-OpenRouter/Qwen/Qwen3-Coder'), { model: 'openrouter/Qwen/Qwen3-Coder', provider: 'openrouter' });
        assert.equal(toProprPiModelId('anthropic/claude-sonnet-5-5'), 'pi-anthropic/claude-sonnet-5-5');
        assert.equal(toPiOpenRouterId('pi-openrouter/qwen/qwen3-coder:free'), 'qwen/qwen3-coder:free');
        assert.throws(() => toPiCliModel('pi-claude'), /provider and model/);
    });

    test('model labels, aliases and pricing resolve to the underlying model', () => {
        assert.equal(getAgentTypeFromModel('pi-anthropic/claude-opus-5-5'), 'pi');
        assert.equal(getModelShortName('pi-anthropic/claude-opus-5-5:high'), 'Claude Opus 5.5');
        assert.equal(getModelShortName('pi-openrouter/qwen/qwen3-coder:free'), 'Qwen3 Coder');
        assert.equal(resolveModelAlias('pi-mistral-medium35'), MODEL);
        // The retired Devstral 2 preset, its alias and its saved ID run on Mistral Medium 3.5.
        assert.equal(resolveModelAlias('pi-devstral2'), MODEL);
        assert.equal(resolveModelAlias('pi-openrouter/mistralai/devstral-2512'), MODEL);
        assert.equal(toPiCliModel('pi-openrouter/mistralai/devstral-2512:high').model, 'openrouter/mistralai/mistral-medium-3-5');
        assert.equal(getOpenRouterId('pi-openrouter/mistralai/devstral-2512'), 'mistralai/mistral-medium-3-5');
        assert.equal(getOpenRouterId(MODEL), 'mistralai/mistral-medium-3-5');
        assert.equal(getOpenRouterId('pi-openrouter/qwen/qwen3-coder'), 'qwen/qwen3-coder');
    });

    test('one thinking level wins: task level, then the agent’s model setting, then the model suffix, then the global default', () => {
        const suffixed = 'pi-anthropic/claude-opus-5-5:high';
        // An explicit per-model suffix beats the global default (the reported bug: `:high` with a global `low`).
        assert.equal(resolvePiThinkingLevel({ modelId: suffixed, globalDefault: 'low' }), 'high');
        assert.equal(resolvePiThinkingLevel({ modelId: 'pi-anthropic/claude-opus-5-5', globalDefault: 'low' }), 'low');
        assert.equal(resolvePiThinkingLevel({ modelId: suffixed, agentModel: 'xhigh', globalDefault: 'low' }), 'xhigh');
        // A task's explicit reasoning label beats both.
        assert.equal(resolvePiThinkingLevel({ modelId: suffixed, explicit: 'medium', agentModel: 'xhigh', globalDefault: 'low' }), 'medium');
        assert.equal(resolvePiThinkingLevel({ modelId: 'pi-anthropic/claude-opus-5-5' }), null);
        assert.equal(resolvePiThinkingLevel({ modelId: 'not-a-pi-model', globalDefault: 'max' }), 'max');
    });

    test('GPT-6.3 Astra never gets the off or minimal thinking level; it runs at low instead', () => {
        const astra63 = 'pi-openai-codex/gpt-6.3-astra';
        for (const level of ['off', 'minimal'] as const) {
            assert.equal(resolvePiThinkingLevel({ modelId: astra63, explicit: level }), 'low', level);
            assert.equal(resolvePiThinkingLevel({ modelId: astra63, agentModel: level }), 'low', level);
            assert.equal(resolvePiThinkingLevel({ modelId: astra63, globalDefault: level }), 'low', level);
            assert.equal(resolvePiThinkingLevel({ modelId: `${astra63}:${level}` }), 'low', level);
            assert.equal(resolvePiThinkingLevel({ modelId: `pi:${astra63.toUpperCase()}:${level}` }), 'low', level);
            // The CLI args clamp too, whatever level the caller passes or the ID carries.
            for (const args of [
                buildPiCliArgs({ modelName: astra63, thinkingLevel: level, mode: 'execute' }),
                buildPiCliArgs({ modelName: `${astra63}:${level}`, mode: 'analysis' }),
            ]) {
                assert.equal(args[args.indexOf('--thinking') + 1], 'low', level);
            }
        }
        // Supported levels pass through, and no level still leaves the model default.
        for (const level of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
            assert.equal(resolvePiThinkingLevel({ modelId: astra63, explicit: level }), level);
        }
        assert.equal(resolvePiThinkingLevel({ modelId: astra63 }), null);
        assert.equal(buildPiCliArgs({ modelName: astra63, mode: 'execute' }).includes('--thinking'), false);
        // Other models keep off and minimal.
        assert.equal(resolvePiThinkingLevel({ modelId: 'pi-openai-codex/gpt-6.2-astra', explicit: 'minimal' }), 'minimal');
        assert.equal(resolvePiThinkingLevel({ modelId: 'pi-anthropic/claude-opus-5-5', explicit: 'off' }), 'off');
    });

    test('ProPR reasoning levels map to Pi thinking levels', () => {
        assert.equal(resolvePiReasoningLevel(''), null);
        assert.equal(resolvePiReasoningLevel('auto'), null);
        assert.equal(resolvePiReasoningLevel('low'), 'low');
        assert.equal(resolvePiReasoningLevel('xhigh'), 'xhigh');
        assert.equal(resolvePiReasoningLevel('max'), 'max');
        assert.equal(resolvePiReasoningLevel('ultra'), 'max');
        assert.equal(resolvePiReasoningLevel('ultracode'), 'max');
    });
});

describe('Pi activity detection', () => {
    const SETTINGS = { stallTimeoutMs: 1_000, toolStallTimeoutMs: 5_000, degenerateOutputLimit: 3 };

    function harness() {
        let now = 0;
        const watchdog = new AgentActivityWatchdog(SETTINGS, { now: () => now, onTrip: () => undefined });
        return { watchdog, advance: (ms: number) => { now += ms; return watchdog.check(); } };
    }

    test('classifies Pi tool calls, executions and results', () => {
        const lines = FIXTURE.split('\n');
        const kinds = (needle: string) => classifyAgentOutputLine(lines.find(line => line.includes(needle))!);
        assert.deepEqual(kinds('"toolcall_start"'), [{ kind: 'tool_start', id: 'HEFIeQfFW' }]);
        assert.deepEqual(kinds('"tool_execution_start"'), [{ kind: 'tool_start', id: 'HEFIeQfFW' }]);
        assert.deepEqual(kinds('"toolCallId":"4vK53wBZb","toolName":"bash","result"'), [{ kind: 'tool_end', id: '4vK53wBZb' }]);
        assert.deepEqual(kinds('"role":"toolResult"'), [{ kind: 'tool_end', id: 'HEFIeQfFW' }]);
        assert.deepEqual(kinds('"stopReason":"toolUse"').map(activity => activity.kind), ['tool_start', 'tool_start', 'tool_start']);
        assert.deepEqual(classifyAgentOutputLine(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Hi' } })), [{ kind: 'text', text: 'Hi' }]);
        assert.deepEqual(classifyAgentOutputLine(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: ' ' } })), [{ kind: 'activity' }]);
    });

    test('a long tool run is held to the tool threshold, and the final answer closes open calls', () => {
        const { watchdog, advance } = harness();
        const lines = FIXTURE.split('\n').filter(Boolean);
        const toolStart = lines.findIndex(line => line.includes('"tool_execution_start"'));
        for (const line of lines.slice(0, toolStart + 1)) watchdog.observeLine(line);
        assert.equal(watchdog.openTools, 3);
        assert.equal(advance(3_000), null, 'a quiet tool is not a stall below the tool threshold');
        for (const line of lines.slice(toolStart + 1)) watchdog.observeLine(line);
        assert.equal(watchdog.openTools, 0);
        assert.equal(advance(999), null);
        assert.equal(advance(1)?.rule, 'inactivity');
    });
});
