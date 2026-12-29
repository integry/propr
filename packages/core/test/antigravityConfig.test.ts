import { resolveCustomLabel, resolveReviewModels, getModelName, getModelShortName, getOpenRouterId } from '../src/config/modelAliases.js';
import { validatePrReviewModelValue } from '../src/config/prReviewModelValidator.js';
import { toAntigravityCliModelId } from '../src/agents/impl/antigravityModelIds.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { AGENT_TYPES, ANTIGRAVITY_MODELS } from '@propr/shared';
import {
    AGENT_DEFAULTS,
    AGENT_MODELS,
    MODEL_INFO_MAP,
    ANTIGRAVITY_MODELS
} from '../src/config/modelDefinitions.js';
import { getEffectiveTokenLimit, getModelHardLimit } from '../src/config/modelLimits.js';
import { resolveLlmLabel, resolveModelAlias } from '../src/config/modelAliases.js';
import { AgentRegistry } from '../src/agents/AgentRegistry.js';
import { AntigravityAgent } from '../src/agents/impl/AntigravityAgent.js';
import { aggregateDeltaMessages, convertEventToClaudeFormat, filterAntigravityAnalysisEvents, parseAntigravityJsonl } from '../src/agents/impl/utils/antigravityOutputParser.js';
import type { AntigravityOutputEvent } from '../src/agents/impl/utils/antigravityOutputParser.js';
import type { ModelReasoningLevel } from '@propr/shared';
import type { AgentExecutionResult, Agent, AgentConfig } from '../src/agents/types.js';
import { db } from '../src/db/connection.js';
import { renderDockerRunArgs } from '../src/agents/runtime/dockerRunArgs.js';
import type { AgentRunSpec } from '../src/agents/runtime/types.js';

// Native-host fixtures: provider `~/...` defaults expand against HOME rather
// than requiring a launcher host mapping, even when the suite runs in a container.
const previousContainerized = process.env.PROPR_CONTAINERIZED;
process.env.PROPR_CONTAINERIZED = '0';
after(() => {
    if (previousContainerized === undefined) delete process.env.PROPR_CONTAINERIZED;
    else process.env.PROPR_CONTAINERIZED = previousContainerized;
});

after(async () => {
    await db.destroy();
});

function createAntigravityConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
    return {
        id: 'antigravity-test',
        type: 'antigravity',
        alias: 'antigravity',
        enabled: true,
        dockerImage: 'propr/agent:latest',
        configPath: '~/.gemini',
        supportedModels: ['antigravity-gemini-3.8-flash', 'antigravity-gemini-4-argon', 'antigravity-claude-opus-5.5'],
        defaultModel: 'antigravity-gemini-4-argon',
        ...overrides
    };
}

const antigravityEnvKeys = ['ANTIGRAVITY_CONFIG_PATH'] as const;

function withAntigravityEnv(env: Partial<Record<typeof antigravityEnvKeys[number], string>>, fn: () => void): void {
    const previous = new Map<typeof antigravityEnvKeys[number], string | undefined>();
    for (const key of antigravityEnvKeys) {
        previous.set(key, process.env[key]);
        delete process.env[key];
    }
    for (const [key, value] of Object.entries(env)) {
        process.env[key as typeof antigravityEnvKeys[number]] = value;
    }

    try {
        fn();
    } finally {
        for (const key of antigravityEnvKeys) {
            const value = previous.get(key);
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
}

function buildDockerArgs(agent: AntigravityAgent, params: {
    worktreePath?: string;
    githubToken?: string;
    modelName?: string;
    issueNumber?: number;
    taskId?: string;
    printTimeoutMs?: number;
} = {}): string[] {
    return (agent as unknown as {
        buildDockerArgs(params: {
            worktreePath: string;
            githubToken: string;
            modelName?: string;
            issueNumber: number;
            taskId?: string;
            printTimeoutMs?: number;
        }): string[];
    }).buildDockerArgs({
        worktreePath: params.worktreePath || '/tmp/workspace',
        githubToken: params.githubToken || 'token',
        modelName: params.modelName,
        issueNumber: params.issueNumber ?? 123,
        taskId: params.taskId,
        printTimeoutMs: params.printTimeoutMs
    });
}

test('Antigravity is the canonical selectable agent type', () => {
    assert.ok(AGENT_TYPES.includes('antigravity'));
    assert.equal(AGENT_TYPES.includes('gemini' as never), false);
    assert.equal(AGENT_DEFAULTS.antigravity.defaultAlias, 'antigravity');
    assert.equal(AGENT_DEFAULTS.antigravity.configPath, '~/.gemini');
    assert.equal(AGENT_DEFAULTS.antigravity.dockerImage, 'propr/agent:latest');
    assert.equal(AGENT_MODELS.antigravity, ANTIGRAVITY_MODELS);
});

test('Antigravity metadata includes non-Google model families', () => {
    const opusModel = MODEL_INFO_MAP['antigravity-claude-opus-5.5'];
    assert.equal(opusModel.name, 'Antigravity Claude Opus 5.5');
    assert.equal(opusModel.openRouterId, 'anthropic/claude-opus-5.5');
    assert.equal(getModelHardLimit('antigravity-claude-opus-5.5'), 980000);
});

test('Antigravity model aliases identify families independently of reasoning', () => {
    for (const family of ['opus', 'sonnet']) {
        const id = `antigravity-claude-${family}-5.5`;
        assert.equal(resolveModelAlias(`antigravity-${family}55`), id);
        assert.equal(getModelHardLimit(id), 980000);
    }
    assert.equal(getModelHardLimit('antigravity-gemini-3.8-flash'), 980000);
});

test('AgentRegistry creates AntigravityAgent for antigravity configs', () => {
    const registry = AgentRegistry.getInstance();
    const agent = registry.createAgentFromConfig(createAntigravityConfig());
    assert.ok(agent instanceof AntigravityAgent);
});

test('Antigravity execution lets agy read the prompt from non-TTY stdin', () => {
    withAntigravityEnv({}, () => {
        const agent = new AntigravityAgent(createAntigravityConfig());
        const args = buildDockerArgs(agent, { modelName: 'antigravity:antigravity-gemini-4-argon' });
        const imageIndex = args.indexOf('propr/agent:latest');
        const entrypointIndex = args.indexOf('/home/node/antigravity-entrypoint.sh');

        assert.ok(imageIndex > -1);
        assert.ok(entrypointIndex > imageIndex);
        assert.equal(args[entrypointIndex + 1], '/bin/bash');
        assert.equal(args[entrypointIndex + 2], '-lc');
        assert.match(args[entrypointIndex + 3], /--dangerously-skip-permissions/);
        assert.doesNotMatch(args[entrypointIndex + 3], /--print|\s-p(?:\s|$)/);
        assert.match(args[entrypointIndex + 3], /--dangerously-skip-permissions "\$@"/);
        assert.doesNotMatch(args[entrypointIndex + 3], /prompt="\$\(cat\)"/);
        assert.equal(args[entrypointIndex + 4], 'propr-antigravity');
        assert.ok(!args.includes('--output-format'));
        assert.ok(!args.includes('--yolo'));
        assert.ok(!args.includes('--skip-trust'));
        assert.ok(args.includes('--model'));
        assert.equal(args[args.indexOf('--model') + 1], 'gemini-4-hydrogen');
        assert.ok(!args.includes('--effort'));
    });
});

test('Antigravity aligns its print-mode timeout with the ProPR execution timeout', () => {
    withAntigravityEnv({}, () => {
        const agent = new AntigravityAgent(createAntigravityConfig());
        const args = buildDockerArgs(agent, { printTimeoutMs: 1_800_001 });

        const timeoutIndex = args.indexOf('--print-timeout');
        assert.ok(timeoutIndex > -1);
        assert.equal(args[timeoutIndex + 1], '1801s');
    });
});

test('Antigravity output parser falls back to plain print output', () => {
    const parsed = parseAntigravityJsonl('antigravity-ok\n');

    assert.equal(parsed.summary, 'antigravity-ok');
    assert.deepEqual(parsed.conversationLog, []);
    assert.equal(parsed.hasStreamEnvelopes, false);
});

test('Antigravity output parser preserves plain responses that are valid JSON values', () => {
    const numeric = parseAntigravityJsonl('2\n');
    const object = parseAntigravityJsonl('{"answer":2}\n');
    const commonType = parseAntigravityJsonl('{"type":"result","value":2}\n');
    const sourceAndType = parseAntigravityJsonl('{"source":"data","type":"answer","content":"42"}\n');
    const commonError = parseAntigravityJsonl('{"type":"error","message":"No issues"}\n');
    const commonMessage = parseAntigravityJsonl('{"type":"message","role":"assistant","content":"plain JSON"}\n');

    assert.equal(numeric.summary, '2');
    assert.equal(object.summary, '{"answer":2}');
    assert.equal(commonType.summary, '{"type":"result","value":2}');
    assert.equal(sourceAndType.summary, '{"source":"data","type":"answer","content":"42"}');
    assert.equal(commonError.summary, '{"type":"error","message":"No issues"}');
    assert.equal(commonMessage.summary, '{"type":"message","role":"assistant","content":"plain JSON"}');
    assert.deepEqual(numeric.conversationLog, []);
    assert.deepEqual(object.conversationLog, []);
    assert.deepEqual(commonType.conversationLog, []);
    assert.deepEqual(sourceAndType.conversationLog, []);
    assert.deepEqual(commonError.conversationLog, []);
    assert.deepEqual(commonMessage.conversationLog, []);
});

test('Antigravity output parser does not filter TUI substrings from fallback JSON', () => {
    const line = '{"answer":"Press Enter"}';
    const parsed = parseAntigravityJsonl(line);

    assert.equal(parsed.summary, line);
    assert.deepEqual(parsed.conversationLog, []);
});

test('Antigravity output parser treats prototype keys as plain fallback JSON', () => {
    for (const type of ['__proto__', 'constructor', 'toString']) {
        const line = JSON.stringify({ type });
        const parsed = parseAntigravityJsonl(line);

        assert.equal(parsed.summary, line);
        assert.deepEqual(parsed.conversationLog, []);
    }
});

test('Antigravity output parser requires framing for ambiguous standalone protocol shapes', () => {
    for (const value of [
        { type: 'result', status: 'success' },
        { type: 'tool_use', tool_name: 'shell', tool_id: 'tool-1', parameters: {} },
        { type: 'tool_result', tool_id: 'tool-1', status: 'success', output: 'done' },
    ]) {
        const line = JSON.stringify(value);
        const parsed = parseAntigravityJsonl(line);
        assert.equal(parsed.summary, line);
        assert.deepEqual(parsed.conversationLog, []);
    }
});

test('Antigravity output parser reads real transcript JSONL events', () => {
    const transcript = [
        JSON.stringify({
            step_index: 0,
            source: 'USER_EXPLICIT',
            type: 'USER_INPUT',
            status: 'DONE',
            created_at: '2026-06-06T09:40:25Z',
            content: '<USER_REQUEST>\nReply with exactly: transcript-ok\n</USER_REQUEST>'
        }),
        JSON.stringify({
            step_index: 2,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-06-06T09:40:25Z',
            content: 'transcript-ok'
        })
    ].join('\n');

    const parsed = parseAntigravityJsonl(transcript);

    assert.equal(parsed.summary, 'transcript-ok');
    assert.equal(parsed.conversationLog.length, 2);
});

test('Antigravity output parser reads the sanitized 1.1.12 stream envelope exactly', () => {
    const fixture = fs.readFileSync(new URL('./fixtures/antigravity-stream-1.1.12.jsonl', import.meta.url), 'utf8');
    const parsed = parseAntigravityJsonl(fixture);

    assert.equal(parsed.sessionId, 'conversation-sanitized');
    assert.equal(parsed.conversationId, 'conversation-sanitized');
    assert.equal(parsed.modelUsed, 'antigravity-gemini-3.7-flash');
    assert.equal(parsed.summary, 'STREAM_OK\n');
    assert.equal(parsed.terminalStatus, 'success');
    assert.equal(parsed.hasStreamEnvelopes, true);
    assert.deepEqual(parsed.tokenUsage, {
        input_tokens: 15050,
        output_tokens: 33,
        cache_read_input_tokens: 0,
        reasoning_output_tokens: 27,
    });
    assert.equal(parsed.conversationLog.length, 3);
});

test('Antigravity stream response is useful in analysis and conversation logs without duplicating the result', () => {
    const fixture = fs.readFileSync(new URL('./fixtures/antigravity-stream-1.1.12.jsonl', import.meta.url), 'utf8');
    const parsed = parseAntigravityJsonl(fixture);
    const analysisEvents = filterAntigravityAnalysisEvents(parsed.conversationLog);

    assert.equal(analysisEvents.length, 1);
    const converted = convertEventToClaudeFormat(analysisEvents[0]) as {
        type: string;
        message: { content: Array<{ type: string; text: string }>; usage: Record<string, number> };
    };
    assert.equal(converted.type, 'assistant');
    assert.deepEqual(converted.message.content, [{ type: 'text', text: 'STREAM_OK\n' }]);
    assert.deepEqual(converted.message.usage, {
        input_tokens: 14952,
        output_tokens: 30,
        cache_read_input_tokens: 0,
        reasoning_output_tokens: 27,
    });
    assert.doesNotMatch(JSON.stringify(converted.message.content), /\\{\"event\"/);
});

test('Antigravity stream response deltas remain one assistant turn without duplicating the result', () => {
    const parsed = parseAntigravityJsonl([
        JSON.stringify({ event: 'init', conversation_id: 'conversation-sanitized', init: { model: 'Gemini 3.8 Flash (High)' } }),
        JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conversation-sanitized', step_index: 2, state: 'RUNNING', step_type: 'agent_response', text_delta: 'STREAM' } }),
        JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conversation-sanitized', step_index: 2, state: 'RUNNING', step_type: 'agent_response', text_delta: ' ' } }),
        JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conversation-sanitized', step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: 'OK\n' } }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'conversation-sanitized', status: 'SUCCESS', response: 'STREAM OK\n' } }),
    ].join('\n'));
    const analysisEvents = filterAntigravityAnalysisEvents(aggregateDeltaMessages(parsed.conversationLog));

    assert.equal(analysisEvents.length, 1);
    const converted = convertEventToClaudeFormat(analysisEvents[0]) as {
        type: string;
        message: { content: Array<{ type: string; text: string }> };
    };
    assert.equal(converted.type, 'assistant');
    assert.deepEqual(converted.message.content, [{ type: 'text', text: 'STREAM OK\n' }]);
});

test('Antigravity preserves the order of a burst of response deltas', () => {
    const deltas = Array.from({ length: 512 }, (_, index) => String(index) + ' ');
    const output = deltas.map((text_delta, index) => JSON.stringify({
        event: 'step_update',
        step_update: {
            conversation_id: 'burst', step_index: 1, step_type: 'agent_response',
            state: index === deltas.length - 1 ? 'DONE' : 'RUNNING', text_delta,
        },
    })).join('\n');
    const events = filterAntigravityAnalysisEvents(aggregateDeltaMessages(parseAntigravityJsonl(output).conversationLog));
    assert.equal(events.length, 1);
    const converted = convertEventToClaudeFormat(events[0]) as { message: { content: unknown } };
    assert.deepEqual(converted.message.content, [{ type: 'text', text: deltas.join('') }]);
});

test('Antigravity stream prefers a mismatched terminal response over partial deltas', () => {
    const parsed = parseAntigravityJsonl([
        JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conversation-sanitized', step_index: 2, state: 'RUNNING', step_type: 'agent_response', text_delta: 'PARTIAL' } }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'conversation-sanitized', status: 'SUCCESS', response: 'AUTHORITATIVE FINAL' } }),
    ].join('\n'));
    const analysisEvents = filterAntigravityAnalysisEvents(aggregateDeltaMessages(parsed.conversationLog));

    assert.equal(analysisEvents.length, 1);
    assert.deepEqual(analysisEvents[0], parsed.conversationLog[1]);
    assert.equal((convertEventToClaudeFormat(analysisEvents[0]) as { message: { content: Array<{ text: string }> } })
        .message.content[0].text, 'AUTHORITATIVE FINAL');
});

test('Antigravity stream retains an ERROR result instead of stale deltas', () => {
    const parsed = parseAntigravityJsonl([
        JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conversation-sanitized', step_index: 2, state: 'RUNNING', step_type: 'agent_response', text_delta: 'STALE' } }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'conversation-sanitized', status: 'ERROR', response: 'provider failed' } }),
    ].join('\n'));
    const analysisEvents = filterAntigravityAnalysisEvents(parsed.conversationLog);

    assert.equal(analysisEvents.length, 1);
    assert.deepEqual(analysisEvents[0], parsed.conversationLog[1]);
});

test('Antigravity stream only deduplicates responses from the same conversation', () => {
    const parsed = parseAntigravityJsonl([
        JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conversation-a', step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: 'SAME' } }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'conversation-b', status: 'SUCCESS', response: 'SAME' } }),
    ].join('\n'));

    assert.equal(filterAntigravityAnalysisEvents(parsed.conversationLog).length, 2);
});

test('Antigravity output parser reverse-maps a canonical 3.8 ID to its ProPR identity', () => {
    const parsed = parseAntigravityJsonl(JSON.stringify({
        event: 'init',
        conversation_id: 'conversation-sanitized',
        init: { model: 'gemini-3.8-flash-low' },
    }));

    assert.equal(parsed.modelUsed, 'antigravity-gemini-3.8-flash');
});

test('Antigravity final response remains usable when no agent-response step is present', () => {
    const parsed = parseAntigravityJsonl([
        JSON.stringify({ event: 'init', conversation_id: 'conversation-sanitized', init: { model: 'Gemini 3.7 Flash (Low)', cwd: '/tmp', tools: [] } }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'conversation-sanitized', status: 'SUCCESS', response: 'RESULT_ONLY\n', duration_seconds: 1.1, num_turns: 1 } }),
    ].join('\n'));
    const analysisEvents = filterAntigravityAnalysisEvents(parsed.conversationLog);

    assert.equal(parsed.summary, 'RESULT_ONLY\n');
    assert.equal(analysisEvents.length, 1);
    const converted = convertEventToClaudeFormat(analysisEvents[0]) as { type: string; message: { content: unknown[] } };
    assert.equal(converted.type, 'result');
    assert.deepEqual(converted.message.content, [{ type: 'text', text: 'RESULT_ONLY\n' }]);
});

test('Antigravity output parser tracks malformed stream envelopes as protocol failures', () => {
    const malformed = [
        { event: 'step_update', step_update: { conversation_id: 'conversation-sanitized', step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: 42 } },
        { event: 'step_update', step_update: { conversation_id: 'conversation-sanitized', step_index: '2', state: 'DONE', step_type: 'agent_response', text_delta: 'bad' } },
        { event: 'result', result: { conversation_id: 'conversation-sanitized', status: 'SUCCESS', response: 'bad usage', usage: { input_tokens: '15050' } } },
        { event: 'result', result: { conversation_id: 'conversation-sanitized', status: 'DONE', response: 'bad status' } },
    ].map(JSON.stringify);
    const parsed = parseAntigravityJsonl(malformed.join('\n'));

    assert.equal(parsed.summary, undefined);
    assert.deepEqual(parsed.conversationLog, []);
    assert.equal(parsed.terminalStatus, undefined);
    assert.equal(parsed.protocolError, 'Malformed Antigravity stream envelope: step_update');
});

test('Antigravity output parser ignores mixed diagnostics when a structured final response exists', () => {
    const parsed = parseAntigravityJsonl([
        'Antigravity diagnostic: authenticated',
        JSON.stringify({ level: 'debug', message: 'starting stream' }),
        JSON.stringify({ event: 'init', conversation_id: 'conversation-sanitized', init: { model: 'Gemini 3.7 Flash (Medium)', cwd: '/tmp', tools: [] } }),
        JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conversation-sanitized', step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: 'MIXED_OK\n' } }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'conversation-sanitized', status: 'SUCCESS', response: 'MIXED_OK\n', duration_seconds: 1.2, num_turns: 1 } }),
    ].join('\n'));

    assert.equal(parsed.summary, 'MIXED_OK\n');
    assert.equal(parsed.conversationLog.length, 3);
    assert.equal(parsed.terminalStatus, 'success');
});

test('Antigravity output parser handles uppercase ERROR terminal results', () => {
    const parsed = parseAntigravityJsonl([
        JSON.stringify({ event: 'init', conversation_id: 'conversation-sanitized', init: { model: 'gemini-3.8-flash-high' } }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'conversation-sanitized', status: 'ERROR', response: 'provider failed' } }),
    ].join('\n'));

    assert.equal(parsed.sessionId, 'conversation-sanitized');
    assert.equal(parsed.conversationId, 'conversation-sanitized');
    assert.equal(parsed.summary, 'provider failed');
    assert.equal(parsed.terminalStatus, 'error');
});

test('Antigravity output parser rejects a changed-model second initialization', () => {
    const parsed = parseAntigravityJsonl([
        JSON.stringify({ event: 'init', conversation_id: 'conversation-sanitized', init: { model: 'gemini-3.8-flash-high' } }),
        JSON.stringify({ event: 'init', conversation_id: 'conversation-sanitized', init: { model: 'gemini-4-argon-low' } }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'conversation-sanitized', status: 'SUCCESS', response: 'first' } }),
    ].join('\n'));

    assert.equal(parsed.modelUsed, 'antigravity-gemini-3.8-flash');
    assert.equal(parsed.terminalStatus, 'success');
    assert.equal(parsed.protocolError, 'Conflicting Antigravity stream init model: gemini-3.8-flash-high then gemini-4-argon-low');
    assert.equal(parsed.summary, 'first');
    assert.equal(parsed.conversationLog.length, 2);
});

test('Antigravity output parser rejects stream updates after a terminal result', () => {
    const parsed = parseAntigravityJsonl([
        JSON.stringify({ event: 'init', conversation_id: 'conversation-sanitized', init: { model: 'gemini-3.8-flash-high' } }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'conversation-sanitized', status: 'SUCCESS', response: 'first', usage: { output_tokens: 5 } } }),
        JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conversation-sanitized', step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: 'late', usage: { output_tokens: 99 } } }),
    ].join('\n'));

    assert.equal(parsed.terminalStatus, 'success');
    assert.equal(parsed.protocolError, 'Antigravity step_update envelope arrived after terminal result');
    assert.equal(parsed.summary, 'first');
    assert.equal(parsed.tokenUsage.output_tokens, 5);
    assert.equal(parsed.conversationLog.length, 2);
});

test('Antigravity output parser rejects duplicate terminal results', () => {
    const parsed = parseAntigravityJsonl([
        JSON.stringify({ event: 'init', conversation_id: 'conversation-sanitized', init: { model: 'gemini-3.8-flash-high' } }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'conversation-sanitized', status: 'SUCCESS', response: 'first' } }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'conversation-sanitized', status: 'SUCCESS', response: 'second' } }),
    ].join('\n'));

    assert.equal(parsed.terminalStatus, 'success');
    assert.equal(parsed.protocolError, 'Antigravity result envelope arrived after terminal result');
    assert.equal(parsed.summary, 'first');
    assert.equal(parsed.conversationLog.length, 2);
});

test('Antigravity output parser requires a non-empty init before stream updates', () => {
    const beforeInit = parseAntigravityJsonl(JSON.stringify({
        event: 'step_update',
        step_update: { conversation_id: 'conversation-sanitized', step_index: 1, state: 'RUNNING', step_type: 'agent_response' },
    }));
    const emptyInit = parseAntigravityJsonl(JSON.stringify({
        event: 'init', conversation_id: ' ', init: { model: 'gemini-3.8-flash-high' },
    }));

    assert.equal(beforeInit.protocolError, 'Antigravity step_update envelope arrived before an initiating conversation_id');
    assert.equal(emptyInit.protocolError, 'Antigravity init envelope has no conversation_id');
    assert.equal(beforeInit.terminalStatus, undefined);
    assert.equal(emptyInit.conversationId, undefined);
});

test('Antigravity agent rejects stream results from a different conversation', async () => {
    const stdout = [
        JSON.stringify({ event: 'init', conversation_id: 'conversation-sanitized', init: { model: 'Gemini 4 Carbon (High)', cwd: '/tmp', tools: [] } }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'conversation-unrelated', status: 'SUCCESS', response: 'must not succeed' } }),
    ].join('\n');
    const agent = new AntigravityAgent(createAntigravityConfig());
    const internals = agent as unknown as {
        persistImplementationLog(options: unknown): Promise<void>;
        processExecutionResult(options: {
            result: { stdout: string; stderr: string; exitCode: number };
            executionTime: number;
            issueRef: { number: number; repoOwner: string; repoName: string };
            effectiveModel: string;
            prompt: string;
            worktreePath: string;
            worktreeGitContent: null;
        }): Promise<{ success: boolean; error?: string; sessionId?: string; conversationId?: string; conversationLog?: unknown[]; modelUsed?: string }>;
    };
    internals.persistImplementationLog = async () => undefined;

    const result = await internals.processExecutionResult({
        result: { stdout, stderr: '', exitCode: 0 },
        executionTime: 10,
        issueRef: { number: 1884, repoOwner: 'integry', repoName: 'propr' },
        effectiveModel: 'antigravity-gemini-4-carbon',
        prompt: 'test',
        worktreePath: '/tmp',
        worktreeGitContent: null,
    });

    assert.equal(result.success, false);
    assert.equal(result.error, 'Antigravity result envelope expected conversation_id "conversation-sanitized", got "conversation-unrelated"');
    assert.equal(result.sessionId, 'conversation-sanitized');
    assert.equal(result.conversationId, 'conversation-sanitized');
    assert.equal(result.modelUsed, 'antigravity-gemini-4-carbon');
});

test('Antigravity agent rejects differing stdout and transcript conversation identities', async () => {
    const stdout = [
        JSON.stringify({ event: 'init', conversation_id: 'stdout-conversation', init: { model: 'gemini-3.8-flash-high', cwd: '/tmp', tools: [] } }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'stdout-conversation', status: 'SUCCESS', response: 'must not succeed' } }),
    ].join('\n');
    const transcript = [
        JSON.stringify({ event: 'init', conversation_id: 'transcript-conversation', init: { model: 'gemini-3.8-flash-high', cwd: '/tmp', tools: [] } }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'transcript-conversation', status: 'SUCCESS', response: 'unrelated success' } }),
    ].join('\n');
    const transcriptDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-antigravity-conflict-'));
    const transcriptPath = path.join(transcriptDirectory, 'transcript.jsonl');
    fs.writeFileSync(transcriptPath, transcript);
    const agent = new AntigravityAgent(createAntigravityConfig());
    const internals = agent as unknown as {
        persistImplementationLog(options: unknown): Promise<void>;
        processExecutionResult(options: {
            result: { stdout: string; stderr: string; exitCode: number };
            executionTime: number;
            issueRef: { number: number; repoOwner: string; repoName: string };
            effectiveModel: string;
            prompt: string;
            worktreePath: string;
            worktreeGitContent: null;
            transcriptPath: string;
        }): Promise<{ success: boolean; error?: string; modelUsed?: string }>;
    };
    internals.persistImplementationLog = async () => undefined;

    try {
        const result = await internals.processExecutionResult({
            result: { stdout, stderr: '', exitCode: 0 },
            executionTime: 10,
            issueRef: { number: 1884, repoOwner: 'integry', repoName: 'propr' },
            effectiveModel: 'antigravity-gemini-3.8-flash',
            prompt: 'test',
            worktreePath: '/tmp',
            worktreeGitContent: null,
            transcriptPath,
        });

        assert.equal(result.success, false);
        assert.equal(result.error, 'Conflicting Antigravity conversation identities: stdout reported "stdout-conversation" but transcript reported "transcript-conversation"');
        assert.equal(result.modelUsed, 'unknown');
    } finally {
        fs.rmSync(transcriptDirectory, { recursive: true, force: true });
    }
});

test('Antigravity agent rejects and persists a reported model that differs from the request', async () => {
    const stdout = [
        JSON.stringify({ event: 'init', conversation_id: 'conversation-sanitized', init: { model: 'gemini-4-carbon-low', cwd: '/tmp', tools: [] } }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'conversation-sanitized', status: 'SUCCESS', response: 'unexpected fallback' } }),
    ].join('\n');
    const agent = new AntigravityAgent(createAntigravityConfig());
    const internals = agent as unknown as {
        persistImplementationLog(options: { resolvedModel: string }): Promise<void>;
        processExecutionResult(options: {
            result: { stdout: string; stderr: string; exitCode: number };
            executionTime: number;
            issueRef: { number: number; repoOwner: string; repoName: string };
            effectiveModel: string;
            prompt: string;
            worktreePath: string;
            worktreeGitContent: null;
        }): Promise<{ success: boolean; error?: string; modelUsed?: string }>;
    };
    let persistedModel: string | undefined;
    internals.persistImplementationLog = async options => { persistedModel = options.resolvedModel; };

    const result = await internals.processExecutionResult({
        result: { stdout, stderr: '', exitCode: 0 },
        executionTime: 10,
        issueRef: { number: 1884, repoOwner: 'integry', repoName: 'propr' },
        effectiveModel: 'antigravity-gemini-4-argon',
        prompt: 'test',
        worktreePath: '/tmp',
        worktreeGitContent: null,
    });

    assert.equal(result.success, false);
    assert.equal(result.error, 'Antigravity reported model "antigravity-gemini-4-carbon" but "antigravity-gemini-4-hydrogen" was requested');
    assert.equal(result.modelUsed, 'antigravity-gemini-4-carbon');
    assert.equal(persistedModel, 'antigravity-gemini-4-carbon');
});

test('Antigravity agent accepts a base model reported with its exact CLI effort argument', async () => {
    const stdout = [
        JSON.stringify({ event: 'init', conversation_id: 'conversation-custom', init: { model: 'gemini-4-carbon-low', cwd: '/tmp', tools: [] } }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'conversation-custom', status: 'SUCCESS', response: 'custom model response' } }),
    ].join('\n');
    const agent = new AntigravityAgent(createAntigravityConfig());
    const internals = agent as unknown as {
        persistImplementationLog(options: { resolvedModel: string }): Promise<void>;
        processExecutionResult(options: {
            result: { stdout: string; stderr: string; exitCode: number };
            executionTime: number;
            issueRef: { number: number; repoOwner: string; repoName: string };
            effectiveModel: string;
            prompt: string;
            worktreePath: string;
            worktreeGitContent: null;
        }): Promise<{ success: boolean; error?: string; modelUsed?: string }>;
    };
    let persistedModel: string | undefined;
    internals.persistImplementationLog = async options => { persistedModel = options.resolvedModel; };

    const result = await internals.processExecutionResult({
        result: { stdout, stderr: '', exitCode: 0 },
        executionTime: 10,
        issueRef: { number: 1884, repoOwner: 'integry', repoName: 'propr' },
        effectiveModel: 'antigravity-gemini-4-carbon',
        prompt: 'test',
        worktreePath: '/tmp',
        worktreeGitContent: null,
    });

    assert.equal(result.success, true);
    assert.equal(result.error, undefined);
    assert.equal(result.modelUsed, 'antigravity-gemini-4-carbon');
    assert.equal(persistedModel, 'antigravity-gemini-4-carbon');
});

test('Antigravity agent accepts a configured custom model reported with its exact CLI identity', async () => {
    const stdout = [
        JSON.stringify({ event: 'init', conversation_id: 'conversation-custom', init: { model: 'custom-preview-model', cwd: '/tmp', tools: [] } }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'conversation-custom', status: 'SUCCESS', response: 'custom model response' } }),
    ].join('\n');
    const agent = new AntigravityAgent(createAntigravityConfig({ supportedModels: ['antigravity-custom-preview-model'], defaultModel: 'antigravity-custom-preview-model' }));
    const internals = agent as unknown as {
        persistImplementationLog(options: { resolvedModel: string }): Promise<void>;
        processExecutionResult(options: {
            result: { stdout: string; stderr: string; exitCode: number };
            executionTime: number;
            issueRef: { number: number; repoOwner: string; repoName: string };
            effectiveModel: string;
            prompt: string;
            worktreePath: string;
            worktreeGitContent: null;
        }): Promise<{ success: boolean; error?: string; modelUsed?: string }>;
    };
    let persistedModel: string | undefined;
    internals.persistImplementationLog = async options => { persistedModel = options.resolvedModel; };

    const result = await internals.processExecutionResult({
        result: { stdout, stderr: '', exitCode: 0 },
        executionTime: 10,
        issueRef: { number: 1884, repoOwner: 'integry', repoName: 'propr' },
        effectiveModel: 'antigravity-custom-preview-model',
        prompt: 'test',
        worktreePath: '/tmp',
        worktreeGitContent: null,
    });

    assert.equal(result.success, true);
    assert.equal(result.error, undefined);
    assert.equal(result.modelUsed, 'antigravity-custom-preview-model');
    assert.equal(persistedModel, 'antigravity-custom-preview-model');
});

test('Antigravity agent rejects a stream result before its initiating conversation', async () => {
    const stdout = JSON.stringify({
        event: 'result',
        result: {
            conversation_id: 'conversation-result-only',
            status: 'SUCCESS',
            response: 'RESULT_ONLY\n',
            usage: { cache_read_tokens: 321 },
        },
    });
    const agent = new AntigravityAgent(createAntigravityConfig());
    const internals = agent as unknown as {
        persistImplementationLog(options: { resolvedModel: string }): Promise<void>;
        processExecutionResult(options: {
            result: { stdout: string; stderr: string; exitCode: number };
            executionTime: number;
            issueRef: { number: number; repoOwner: string; repoName: string };
            effectiveModel: string;
            prompt: string;
            worktreePath: string;
            worktreeGitContent: null;
        }): Promise<{
            success: boolean;
            error?: string;
            modelUsed?: string;
            summary?: string;
            tokenUsage?: { cache_read_input_tokens?: number };
        }>;
    };
    let persistedModel: string | undefined;
    internals.persistImplementationLog = async options => { persistedModel = options.resolvedModel; };

    const result = await internals.processExecutionResult({
        result: { stdout, stderr: '', exitCode: 0 },
        executionTime: 10,
        issueRef: { number: 1884, repoOwner: 'integry', repoName: 'propr' },
        effectiveModel: 'antigravity-gemini-3.8-flash',
        prompt: 'test',
        worktreePath: '/tmp',
        worktreeGitContent: null,
    });

    assert.equal(result.success, false);
    assert.equal(result.error, 'Antigravity result envelope arrived before an initiating conversation_id');
    assert.equal(result.modelUsed, 'unknown');
    assert.equal(result.summary, undefined);
    assert.equal(result.tokenUsage?.cache_read_input_tokens, undefined);
    assert.equal(persistedModel, 'unknown');
});

test('Antigravity agent rejects a malformed terminal result with exit code 0', async () => {
    const stdout = [
        JSON.stringify({ event: 'init', conversation_id: 'conversation-sanitized', init: { model: 'Gemini 3.8 Flash (High)', cwd: '/tmp', tools: [] } }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'conversation-sanitized', status: 'DONE', response: 'must not succeed' } }),
    ].join('\n');
    const agent = new AntigravityAgent(createAntigravityConfig());
    const internals = agent as unknown as {
        persistImplementationLog(options: unknown): Promise<void>;
        processExecutionResult(options: {
            result: { stdout: string; stderr: string; exitCode: number };
            executionTime: number;
            issueRef: { number: number; repoOwner: string; repoName: string };
            effectiveModel: string;
            prompt: string;
            worktreePath: string;
            worktreeGitContent: null;
        }): Promise<{ success: boolean; error?: string; summary?: string }>;
    };
    internals.persistImplementationLog = async () => undefined;

    const result = await internals.processExecutionResult({
        result: { stdout, stderr: '', exitCode: 0 },
        executionTime: 10,
        issueRef: { number: 1884, repoOwner: 'integry', repoName: 'propr' },
        effectiveModel: 'antigravity-gemini-3.8-flash',
        prompt: 'test',
        worktreePath: '/tmp',
        worktreeGitContent: null,
    });

    assert.equal(result.success, false);
    assert.equal(result.error, 'Malformed Antigravity stream envelope: result');
    assert.equal(result.summary, undefined);
});

test('Antigravity agent rejects a truncated stream even when a legacy result reports success', async () => {
    const stdout = [
        JSON.stringify({ event: 'init', conversation_id: 'conversation-sanitized', init: { model: 'Gemini 3.8 Flash (High)', cwd: '/tmp', tools: [] } }),
        JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conversation-sanitized', step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: 'must not succeed' } }),
        JSON.stringify({ type: 'result', status: 'success' }),
    ].join('\n');
    const agent = new AntigravityAgent(createAntigravityConfig());
    const internals = agent as unknown as {
        persistImplementationLog(options: unknown): Promise<void>;
        processExecutionResult(options: {
            result: { stdout: string; stderr: string; exitCode: number };
            executionTime: number;
            issueRef: { number: number; repoOwner: string; repoName: string };
            effectiveModel: string;
            prompt: string;
            worktreePath: string;
            worktreeGitContent: null;
        }): Promise<{ success: boolean; error?: string; summary?: string }>;
    };
    internals.persistImplementationLog = async () => undefined;

    const result = await internals.processExecutionResult({
        result: { stdout, stderr: '', exitCode: 0 },
        executionTime: 10,
        issueRef: { number: 1884, repoOwner: 'integry', repoName: 'propr' },
        effectiveModel: 'antigravity-gemini-3.8-flash',
        prompt: 'test',
        worktreePath: '/tmp',
        worktreeGitContent: null,
    });

    assert.equal(result.success, false);
    assert.equal(result.error, 'Antigravity stream ended without a terminal SUCCESS result');
    assert.equal(result.summary, 'must not succeed');
});

test('Antigravity output parser accepts camelCase result token stats', () => {
    const parsed = parseAntigravityJsonl(JSON.stringify({
        type: 'result',
        status: 'success',
        stats: { inputTokens: 12, outputTokens: 4 },
        timestamp: '2026-06-06T09:40:25Z'
    }));

    assert.deepEqual(parsed.tokenUsage, { input_tokens: 12, output_tokens: 4 });
});

test('Antigravity output parser accepts optional protocol fields and mixed plain output', () => {
    const parsed = parseAntigravityJsonl([
        JSON.stringify({ type: 'init', session_id: 'session-1', model: 'provider-model' }),
        'provider progress text',
        JSON.stringify({ type: 'error', message: 'provider failed' }),
        JSON.stringify({ type: 'result', status: 'error' }),
    ].join('\n'));

    assert.equal(parsed.sessionId, 'session-1');
    assert.equal(parsed.modelUsed, 'provider-model');
    assert.equal(parsed.summary, 'provider progress text');
    assert.equal(parsed.conversationLog.length, 3);
});

test('Antigravity output parser rejects protocol and transcript events with malformed optional fields', () => {
    const malformedLines = [
        { type: 'message', role: 'assistant', content: 'bad delta', delta: 'yes', timestamp: '2026-06-06T09:40:25Z' },
        { type: 'result', status: 'success', stats: { inputTokens: 'twelve' }, timestamp: '2026-06-06T09:40:25Z' },
        { type: 'error', message: 'bad timestamp', timestamp: 123 },
        { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 42 },
    ].map(value => JSON.stringify(value));
    const parsed = parseAntigravityJsonl(malformedLines.join('\n'));

    assert.equal(parsed.summary, malformedLines.join('\n'));
    assert.deepEqual(parsed.conversationLog, []);
    assert.deepEqual(parsed.tokenUsage, {});
});

test('Antigravity output parser preserves internal blank lines in plain and mixed output', () => {
    const plain = parseAntigravityJsonl('first paragraph\n\nsecond paragraph');
    const mixed = parseAntigravityJsonl([
        JSON.stringify({ type: 'init', session_id: 'session-1', model: 'provider-model' }),
        'first paragraph',
        '',
        'second paragraph',
        JSON.stringify({ type: 'result', status: 'success' }),
    ].join('\n'));

    assert.equal(plain.summary, 'first paragraph\n\nsecond paragraph');
    assert.equal(mixed.summary, 'first paragraph\n\nsecond paragraph');
    assert.equal(mixed.conversationLog.length, 2);
});

test('Antigravity output parser accepts lower-case transcript identifiers without optional metadata', () => {
    const parsed = parseAntigravityJsonl(JSON.stringify({
        source: ' model ',
        type: ' planner_response ',
        content: 'schema-compatible response',
    }));

    assert.equal(parsed.summary, 'schema-compatible response');
    assert.equal(parsed.conversationLog.length, 1);
    assert.equal(filterAntigravityAnalysisEvents(parsed.conversationLog).length, 1);
});

test('Antigravity display log keeps planner analysis and drops tool output', () => {
    const transcript: AntigravityOutputEvent[] = [
        {
            step_index: 2,
            source: 'MODEL',
            type: 'PLANNER_RESPONSE',
            status: 'DONE',
            created_at: '2026-06-09T10:37:04Z',
            content: 'I will inspect the stylesheet.'
        },
        {
            step_index: 3,
            source: 'MODEL',
            type: 'VIEW_FILE',
            status: 'DONE',
            created_at: '2026-06-09T10:37:04Z',
            content: 'Created At: 2026-06-09T10:37:04Z\n750: .quick-table{'
        },
        {
            step_index: 8,
            source: 'MODEL',
            type: 'CODE_ACTION',
            status: 'DONE',
            created_at: '2026-06-09T10:37:10Z',
            content: '[diff_block_start]\n+  margin-bottom:22px;'
        }
    ];

    const filtered = filterAntigravityAnalysisEvents(transcript);

    assert.equal(filtered.length, 1);
    assert.deepEqual(filtered[0], transcript[0]);
});

test('Antigravity session recovery reads and removes the exported transient transcript', async () => {
    const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'propr-antigravity-transcript-'));
    const previousTranscriptRoot = process.env.PROPR_ANTIGRAVITY_TRANSCRIPT_ROOT;
    process.env.PROPR_ANTIGRAVITY_TRANSCRIPT_ROOT = tempDir;

    try {
        const sessionId = '758451e9-8997-4c87-b246-c99436a3629d';
        const transcriptPath = path.join(tempDir, 'transcript.jsonl');
        await fs.promises.writeFile(
            transcriptPath,
            `${'x'.repeat(1024 * 1024 + 100)}\n` +
            JSON.stringify({
                step_index: 2,
                source: 'MODEL',
                type: 'PLANNER_RESPONSE',
                status: 'DONE',
                created_at: '2026-06-06T09:40:25Z',
                content: 'persisted-session-ok'
            }) + '\n',
            'utf8'
        );

        const agent = new AntigravityAgent(createAntigravityConfig());
        const recovered = await (agent as unknown as {
            readTransientSessionOutput(transcriptPath: string, sessionId: string): Promise<{ sessionId?: string; summary?: string; conversationLog: unknown[]; tokenUsage?: { input_tokens?: number; output_tokens?: number } }>;
        }).readTransientSessionOutput(transcriptPath, sessionId);

        assert.equal(recovered.sessionId, sessionId);
        assert.equal(recovered.summary, 'persisted-session-ok');
        assert.equal(recovered.conversationLog.length, 1);
        assert.equal(fs.existsSync(transcriptPath), false);
    } finally {
        if (previousTranscriptRoot === undefined) delete process.env.PROPR_ANTIGRAVITY_TRANSCRIPT_ROOT;
        else process.env.PROPR_ANTIGRAVITY_TRANSCRIPT_ROOT = previousTranscriptRoot;
        await fs.promises.rm(tempDir, { recursive: true, force: true });
    }
});

test('Antigravity config path uses ANTIGRAVITY_CONFIG_PATH env override', () => {
    withAntigravityEnv({ ANTIGRAVITY_CONFIG_PATH: '/tmp/antigravity-config' }, () => {
        const agent = new AntigravityAgent(createAntigravityConfig({ configPath: '/tmp/stored-config' }));
        const args = buildDockerArgs(agent);

        assert.ok(args.includes('/tmp/antigravity-config:/home/node/.gemini-source:rw'));
    });
});

test('Antigravity config path uses stored config when no env override is set', () => {
    withAntigravityEnv({}, () => {
        const agent = new AntigravityAgent(createAntigravityConfig({ configPath: '~/.gemini-test' }));
        const args = buildDockerArgs(agent);

        assert.ok(args.includes(`${os.homedir()}/.gemini-test:/home/node/.gemini-source:rw`));
    });
});

test('Antigravity labels resolve to Antigravity models', async (t) => {
    const registry = AgentRegistry.getInstance() as unknown as {
        initialized: boolean;
        agents: Map<string, Agent>;
        agentsByAlias: Map<string, Agent>;
        defaultAgentAlias: string | null;
        ensureInitialized(): Promise<void>;
    };
    const config = createAntigravityConfig();
    const fakeAgent = { config } as Agent;

    t.mock.method(registry, 'ensureInitialized', async () => undefined);
    registry.initialized = true;
    registry.defaultAgentAlias = config.alias;
    registry.agents = new Map([[config.id, fakeAgent]]);
    registry.agentsByAlias = new Map([[config.alias, fakeAgent]]);

    const resolution = await resolveLlmLabel('antigravity-flash38');
    assert.deepEqual(resolution, {
        agentAlias: 'antigravity',
        model: 'antigravity-gemini-3.8-flash'
    });
    assert.equal(resolveModelAlias('antigravity-flash38'), 'antigravity-gemini-3.8-flash');

    const prefixedResolution = await resolveLlmLabel('llm-antigravity-flash38'.replace(/^llm-/, ''));
    assert.deepEqual(prefixedResolution, resolution);

    const scopedResolution = await resolveLlmLabel('antigravity:antigravity-gemini-3.8-flash');
    assert.deepEqual(scopedResolution, resolution);
    // agy no longer serves Gemini 3.8 Flash, so the retained label launches Hydrogen.
    assert.equal(toAntigravityCliModelId(resolution.model), 'gemini-4-hydrogen-medium');
});


interface AntigravityTestInternals {
    persistImplementationLog(options: unknown): Promise<void>;
    processExecutionResult(options: {
        result: { stdout: string; stderr: string; exitCode: number }; executionTime: number;
        issueRef: { number: number; repoOwner: string; repoName: string }; effectiveModel: string;
        requestedCliModel: string; prompt: string; worktreePath: string; worktreeGitContent: null; transcriptPath?: string;
    }): Promise<AgentExecutionResult>;
    resolveSessionOutput(stdout: string, transcriptPath: string): Promise<{ response: { protocolError?: string } }>;
    buildDockerArgs(params: { worktreePath: string; githubToken: string; modelName?: string; reasoningLevel?: ModelReasoningLevel; issueNumber: number }): string[];
    buildRunSpec(params: { worktreePath: string; githubToken: string; modelName?: string; reasoningLevel?: ModelReasoningLevel; issueNumber: number }): AgentRunSpec;
}

test('Antigravity compatibility aliases, review values and custom labels retain their effort', async t => {
    const config = createAntigravityConfig({ alias: 'my-agy', supportedModels: ANTIGRAVITY_MODELS.map(m => m.id),
        modelCustomLabels: { 'antigravity-gemini-3.8-flash-low': 'quick-work', 'antigravity-gemini-3.8-flash-high': 'deep-review' } });
    const registry = AgentRegistry.getInstance();
    t.mock.method(registry, 'ensureInitialized', async () => undefined);
    t.mock.method(registry, 'getAllAgents', () => [{ config } as Agent]);
    t.mock.method(registry, 'getAgentByAlias', alias => alias === config.alias ? { config } as Agent : undefined);
    for (const [label, id, cli] of [
        // Legacy Flash, Pro and Argon routes keep their effort on Hydrogen.
        ['antigravity-flash38-high', 'antigravity-gemini-3.8-flash-high', 'gemini-4-hydrogen-high'],
        ['antigravity-pro-high', 'antigravity-gemini-3.1-pro-high', 'gemini-4-hydrogen-high'],
        ['antigravity-pro-low', 'antigravity-gemini-3.1-pro-low', 'gemini-4-hydrogen-low'],
        ['antigravity-argon-high', 'antigravity-gemini-4-argon-high', 'gemini-4-hydrogen-high'],
        ['antigravity-hydrogen-low', 'antigravity-gemini-4-hydrogen-low', 'gemini-4-hydrogen-low'],
        ['antigravity-hydrogen-xhigh', 'antigravity-gemini-4-hydrogen-xhigh', 'gemini-4-hydrogen-xhigh'],
        ['antigravity-neon-high', 'antigravity-gemini-4-neon-high', 'gemini-4-neon-high'],
        ['antigravity-neon-xhigh', 'antigravity-gemini-4-neon-xhigh', 'gemini-4-neon-xhigh'],
        ['antigravity-opus46-thinking', 'antigravity-claude-opus-4.6-thinking', 'claude-opus-5-5-high'],
        ['antigravity-sonnet46-thinking', 'antigravity-claude-sonnet-4.6-thinking', 'claude-sonnet-5-5-high'],
    ]) {
        assert.equal(resolveModelAlias(label), id);
        assert.deepEqual(await resolveLlmLabel(label), { agentAlias: config.alias, model: id });
        assert.deepEqual(await resolveLlmLabel(`${config.alias}:${id}`), { agentAlias: config.alias, model: id });
        assert.equal(toAntigravityCliModelId(id), cli);
        assert.equal(getModelHardLimit(id), 980000);
        assert.ok(!getModelShortName(id).includes('Thinking'));
        assert.ok(!getOpenRouterId(id).startsWith('antigravity-'));
        assert.equal(getOpenRouterId(label), getOpenRouterId(id));
        assert.equal((await resolveReviewModels([label]))[0].model, id);
        assert.equal((await validatePrReviewModelValue(`${config.alias}:${id}`)).valid, true);
    }
    for (const [label, effort] of [['quick-work', 'low'], ['deep-review', 'high']]) {
        const resolution = await resolveCustomLabel(label);
        assert.equal(toAntigravityCliModelId(resolution!.model), `gemini-4-hydrogen-${effort}`);
    }
});

test('retired Gemini 3.1 Pro and Argon labels run on Gemini 4 Hydrogen', async t => {
    const config = createAntigravityConfig({ alias: 'my-agy', supportedModels: ANTIGRAVITY_MODELS.map(m => m.id) });
    const registry = AgentRegistry.getInstance();
    t.mock.method(registry, 'ensureInitialized', async () => undefined);
    t.mock.method(registry, 'getAllAgents', () => [{ config } as Agent]);
    t.mock.method(registry, 'getAgentByAlias', alias => alias === config.alias ? { config } as Agent : undefined);
    const pro = 'antigravity-gemini-3.1-pro';
    assert.equal(resolveModelAlias('antigravity-pro'), pro);
    assert.deepEqual(await resolveLlmLabel('antigravity-pro'), { agentAlias: config.alias, model: pro });
    assert.deepEqual(await resolveLlmLabel('my-agy-pro'), { agentAlias: config.alias, model: pro });
    const argon = await resolveLlmLabel('antigravity-argon');
    assert.equal(argon.agentAlias, config.alias);
    assert.equal(toAntigravityCliModelId(argon.model), 'gemini-4-hydrogen-medium');
    assert.equal(toAntigravityCliModelId('antigravity-gemini-3.1-pro'), 'gemini-4-hydrogen-medium');
    assert.equal(toAntigravityCliModelId('antigravity-gemini-3.1-pro', 'high'), 'gemini-4-hydrogen-high');
    assert.equal(getModelShortName('antigravity-gemini-3.1-pro'), 'Gemini 4 Hydrogen');
    assert.equal(getModelHardLimit('antigravity-gemini-3.1-pro'), 980000);
});

test('Antigravity rejects same-model effort mismatches using the actual launch argument', async () => {
    const agent = new AntigravityAgent(createAntigravityConfig());
    const internals = agent as unknown as AntigravityTestInternals;
    internals.persistImplementationLog = async () => undefined;
    const stdout = [
        JSON.stringify({ event: 'init', conversation_id: 'effort', init: { model: 'gemini-3.8-flash-low', cwd: '/tmp', tools: [] } }),
        JSON.stringify({ event: 'result', result: { conversation_id: 'effort', status: 'SUCCESS', response: 'wrong effort' } }),
    ].join('\n');
    const result = await internals.processExecutionResult({ result: { stdout, stderr: '', exitCode: 0 }, executionTime: 1,
        issueRef: { number: 1, repoOwner: 'integry', repoName: 'propr' }, effectiveModel: 'antigravity-gemini-3.8-flash',
        requestedCliModel: 'gemini-3.8-flash-high', prompt: '', worktreePath: '/tmp', worktreeGitContent: null });
    assert.equal(result.success, false);
    assert.match(result.error, /requested CLI model "gemini-3.8-flash-high"/);
    assert.equal(result.modelUsed, 'antigravity-gemini-3.8-flash');
});

test('Antigravity parser retains effort evidence and rejects conflicting initializations', () => {
    for (const stream of [true, false]) {
        const init = (effort: string) => JSON.stringify(stream
            ? { event: 'init', conversation_id: 'effort', init: { model: `gemini-3.8-flash-${effort}`, cwd: '/tmp', tools: [] } }
            : { type: 'init', session_id: 'effort', model: `gemini-3.8-flash-${effort}` });
        const parsed = parseAntigravityJsonl([init('high'), init('low')].join('\n'));
        assert.equal(parsed.modelUsed, 'antigravity-gemini-3.8-flash');
        assert.equal(parsed.reportedModel, 'gemini-3.8-flash-high');
        assert.match(parsed.protocolError!, /Conflicting Antigravity.*init model/);
    }
});

test('Antigravity rejects stdout and transcript effort conflicts', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-effort-'));
    const file = path.join(dir, 'transcript.jsonl');
    const init = (effort: string) => JSON.stringify({ event: 'init', conversation_id: 'effort', init: { model: `gemini-3.8-flash-${effort}`, cwd: '/tmp', tools: [] } });
    const result = JSON.stringify({ event: 'result', result: { conversation_id: 'effort', status: 'SUCCESS', response: 'done' } });
    fs.writeFileSync(file, [init('low'), result].join('\n'));
    try {
        const agent = new AntigravityAgent(createAntigravityConfig());
        const { response } = await (agent as unknown as AntigravityTestInternals).resolveSessionOutput([init('high'), result].join('\n'), file);
        assert.match(response.protocolError, /Conflicting Antigravity model identities/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Antigravity preserves explicit effort when merging base-only and effort-bearing identities', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-effort-merge-'));
    const file = path.join(dir, 'transcript.jsonl');
    const agent = new AntigravityAgent(createAntigravityConfig());
    const internals = agent as unknown as AntigravityTestInternals;
    internals.persistImplementationLog = async () => undefined;
    try {
        for (const [model, requestedCliModel, wrongEffort] of [
            ['antigravity-gemini-4-carbon', 'gemini-4-carbon-low', 'gemini-4-carbon-high'],
            ['antigravity-claude-sonnet-5.5', 'claude-sonnet-5-5-low', 'claude-sonnet-5-5-high'],
        ]) {
            for (const stream of [true, false]) {
                const output = (identity: string) => [
                    JSON.stringify(stream
                        ? { event: 'init', conversation_id: 'effort', init: { model: identity, cwd: '/tmp', tools: [] } }
                        : { type: 'init', session_id: 'effort', model: identity }),
                    JSON.stringify(stream
                        ? { event: 'result', result: { conversation_id: 'effort', status: 'SUCCESS', response: 'done' } }
                        : { type: 'result', status: 'success' }),
                ].join('\n');
                for (const explicitInTranscript of [true, false]) {
                    for (const explicitIdentity of [wrongEffort, requestedCliModel]) {
                        const stdout = output(explicitInTranscript ? model : explicitIdentity);
                        fs.writeFileSync(file, output(explicitInTranscript ? explicitIdentity : model));
                        const result = await internals.processExecutionResult({
                            result: { stdout, stderr: '', exitCode: 0 }, executionTime: 1,
                            issueRef: { number: 1, repoOwner: 'integry', repoName: 'propr' }, effectiveModel: model,
                            requestedCliModel, prompt: '', worktreePath: dir, worktreeGitContent: null, transcriptPath: file,
                        });
                        assert.equal(result.providerModel, explicitIdentity);
                        assert.equal(result.success, explicitIdentity === requestedCliModel);
                        if (explicitIdentity !== requestedCliModel) {
                            assert.ok(result.error?.includes(`requested CLI model "${requestedCliModel}"`));
                            assert.ok(result.error?.includes(`reported "${wrongEffort}"`));
                        } else assert.equal(result.error, undefined);
                    }
                }
            }
        }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Antigravity analysis inherits reasoning only when enabled', async t => {
    const model = 'antigravity-gemini-4-carbon';
    // The inherited level reaches agy only for a model that takes --effort;
    // declare support on the catalog entry for this test.
    const carbon = ANTIGRAVITY_MODELS.find(candidate => candidate.id === model)!;
    carbon.cliEffort = true;
    try {
        for (const inherit of [undefined, false, true]) {
            for (const explicit of [undefined, 'low'] as const) {
                const agent = new AntigravityAgent(createAntigravityConfig({ modelReasoningLevels: { [model]: 'high' } }));
                let args: string[] = [];
                const internals = agent as unknown as AntigravityTestInternals;
                // analyze() describes its launch as an AgentRunSpec; capture it there
                // and render the argv the Docker runtime would launch.
                const build = internals.buildRunSpec.bind(agent);
                t.mock.method(internals, 'buildRunSpec', params => { args = renderDockerRunArgs(build(params)); throw new Error('captured launch'); });
                await agent.analyze('test', { model, useConfiguredReasoningLevel: inherit, reasoningLevel: explicit, suppressLlmLog: true });
                assert.equal(args[args.indexOf('--model') + 1], 'gemini-4-carbon');
                assert.equal(args[args.indexOf('--effort') + 1], explicit ?? (inherit ? 'high' : 'medium'));
            }
        }
    } finally { delete carbon.cliEffort; }
});


test('retired Gemini 3.6/3.7/3.8 Flash labels, aliases and saved IDs run on Gemini 4 Hydrogen', async t => {
    const config = createAntigravityConfig({ alias: 'my-agy', supportedModels: ANTIGRAVITY_MODELS.map(m => m.id) });
    const registry = AgentRegistry.getInstance();
    t.mock.method(registry, 'ensureInitialized', async () => undefined);
    t.mock.method(registry, 'getAllAgents', () => [{ config } as Agent]);
    t.mock.method(registry, 'getAgentByAlias', alias => alias === config.alias ? { config } as Agent : undefined);
    for (const version of ['3.6', '3.7', '3.8']) {
        const base = `antigravity-gemini-${version}-flash`;
        const shortAlias = `flash${version.replace('.', '')}`;
        // Labels keep the old ID so the runtime can report the reroute.
        assert.equal(resolveModelAlias(`antigravity-${shortAlias}`), base);
        assert.deepEqual(await resolveLlmLabel(`antigravity-${shortAlias}`), { agentAlias: config.alias, model: base });
        assert.deepEqual(await resolveLlmLabel(`my-agy-${shortAlias}`), { agentAlias: config.alias, model: base });
        assert.deepEqual(await resolveLlmLabel(`llm-antigravity-${shortAlias}`.replace(/^llm-/, '')), { agentAlias: config.alias, model: base });
        assert.equal(toAntigravityCliModelId(base), 'gemini-4-hydrogen-medium');
        assert.equal(toAntigravityCliModelId(base, 'high'), 'gemini-4-hydrogen-high');
        assert.equal(toAntigravityCliModelId(`antigravity:${base}`), 'gemini-4-hydrogen-medium');
        assert.equal(getOpenRouterId(base), 'google/gemini-4-hydrogen');
        assert.equal(getModelShortName(base), 'Gemini 4 Hydrogen');
        assert.equal(getModelHardLimit(base), 980000);
        assert.equal(getEffectiveTokenLimit(base, 50), 490000);
        for (const effort of ['low', 'medium', 'high'] as const) {
            const saved = `${base}-${effort}`;
            const alias = `antigravity-${shortAlias}-${effort}`;
            assert.equal(resolveModelAlias(alias), saved);
            assert.deepEqual(await resolveLlmLabel(alias), { agentAlias: config.alias, model: saved });
            assert.equal(toAntigravityCliModelId(saved), `gemini-4-hydrogen-${effort}`);
            assert.equal(getOpenRouterId(alias), 'google/gemini-4-hydrogen');
            assert.equal(getModelName(saved), 'Antigravity Gemini 4 Hydrogen');
            assert.equal((await resolveReviewModels([alias]))[0].model, saved);
            assert.equal((await validatePrReviewModelValue(`${config.alias}:${saved}`)).valid, true);
        }
    }
});

test('retired Flash selections launch Gemini 4 Hydrogen and still match old reported identities', async () => {
    for (const version of ['3.6', '3.7', '3.8']) {
        for (const effort of ['low', 'medium', 'high'] as const) {
            const saved = `antigravity-gemini-${version}-flash-${effort}`;
            const level = `${effort[0].toUpperCase()}${effort.slice(1)}`;
            const requestedCliModel = toAntigravityCliModelId(saved);
            assert.equal(requestedCliModel, `gemini-4-hydrogen-${effort}`);
            const agent = new AntigravityAgent(createAntigravityConfig({ supportedModels: [saved], defaultModel: saved }));
            const internals = agent as unknown as AntigravityTestInternals;
            internals.persistImplementationLog = async () => undefined;
            const wrong = effort === 'low' ? 'High' : 'Low';
            for (const [reported, matches] of [
                [requestedCliModel, true], [`Gemini 4 Hydrogen (${level})`, true],
                [`Gemini ${version} Flash (${level})`, true], [`gemini-${version}-flash-${effort}`, true],
                [`Gemini 4 Hydrogen (${wrong})`, false], [`Gemini ${version} Flash (${wrong})`, false], ['gemini-4-carbon-medium', false],
            ] as const) {
                const stdout = [
                    JSON.stringify({ event: 'init', conversation_id: 'retained', init: { model: reported, cwd: '/tmp', tools: [] } }),
                    JSON.stringify({ event: 'result', result: { conversation_id: 'retained', status: 'SUCCESS', response: 'done' } }),
                ].join('\n');
                const result = await internals.processExecutionResult({
                    result: { stdout, stderr: '', exitCode: 0 }, executionTime: 1,
                    issueRef: { number: 1, repoOwner: 'integry', repoName: 'propr' }, effectiveModel: saved,
                    requestedCliModel, prompt: '', worktreePath: '/tmp', worktreeGitContent: null,
                });
                assert.equal(result.success, matches, `${reported}: ${result.error}`);
                if (matches) assert.equal(result.modelUsed, 'antigravity-gemini-4-hydrogen');
            }
        }
    }
});
