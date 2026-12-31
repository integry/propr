import { after, describe, test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'node:child_process';
import { VibeAgent, getMistralApiKeyFromSettings, parseVibeConversationLog, parseVibeOutput, readLatestVibeSessionTokenUsage } from '../packages/core/src/agents/impl/VibeAgent.js';
import { executeDockerCommand } from '../packages/core/src/claude/docker/dockerExecutor.js';
import { getForwardedVibeEnvVars, isSuccessfulVibeResult, splitVibeCliArgs } from '../packages/core/src/agents/impl/utils/vibeAgentHelpers.js';
import { buildVibeDockerEnvVars } from '../packages/core/src/agents/impl/utils/vibeDockerEnvironment.js';
import type { AgentConfig } from '../packages/core/src/agents/types.js';
import { closeConnection } from '../packages/core/src/db/connection.js';

// Native-host fixtures: provider `~/...` defaults expand against HOME rather
// than requiring a launcher host mapping, even when the suite runs in a container.
const previousContainerized = process.env.PROPR_CONTAINERIZED;
process.env.PROPR_CONTAINERIZED = '0';
after(() => {
    if (previousContainerized === undefined) delete process.env.PROPR_CONTAINERIZED;
    else process.env.PROPR_CONTAINERIZED = previousContainerized;
});

after(async () => {
    await closeConnection();
});

const envKeys = ['MISTRAL_API_KEY', 'VIBE_CLI_ARGS', 'VIBE_CONFIG_PATH'] as const;

function withRestoredEnv(run: () => void): void {
    const previous = Object.fromEntries(envKeys.map(key => [key, process.env[key]]));
    try {
        run();
    } finally {
        for (const key of envKeys) {
            const value = previous[key];
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
    }
}

function createAgent(overrides: Partial<AgentConfig> = {}): VibeAgent {
    return new VibeAgent({
        id: 'vibe-test',
        type: 'vibe',
        alias: 'vibe-test',
        enabled: true,
        dockerImage: 'propr/agent:bundle-test',
        configPath: '/tmp/missing-vibe-config',
        supportedModels: ['mistral-medium-3.5'],
        defaultModel: 'mistral-medium-3.5',
        ...overrides
    } satisfies AgentConfig);
}

function buildArgs(agent: VibeAgent, params: {
    worktreePath?: string;
    githubToken?: string;
    modelName?: string;
    issueNumber?: number;
    taskId?: string;
    executionType?: string;
    maxTurns?: number;
    mode?: 'execute' | 'analysis';
    mistralApiKey?: string;
    envFilePath?: string;
    runtimeHomePath?: string;
} = {}): string[] {
    return (agent as unknown as {
        buildDockerArgs(params: {
            worktreePath: string;
            githubToken: string;
            modelName?: string;
            mistralApiKey?: string;
            issueNumber: number;
            taskId?: string;
            executionType?: string;
            maxTurns?: number;
            mode?: 'execute' | 'analysis';
            envFilePath?: string;
            runtimeHomePath?: string;
        }): string[];
    }).buildDockerArgs({
        worktreePath: params.worktreePath || '/tmp/vibe-worktree',
        githubToken: params.githubToken || 'github-token',
        modelName: params.modelName || 'mistral-medium-3.5',
        mistralApiKey: params.mistralApiKey,
        issueNumber: params.issueNumber ?? 1477,
        taskId: params.taskId || 'task-1234567890',
        executionType: params.executionType,
        maxTurns: params.maxTurns,
        mode: params.mode,
        envFilePath: params.envFilePath,
        runtimeHomePath: params.runtimeHomePath
    });
}

describe('parseVibeOutput', () => {
    test('returns plain output as the summary when output is not JSON', () => {
        assert.deepStrictEqual(parseVibeOutput('Plain analysis result\n'), {
            summary: 'Plain analysis result'
        });
    });

    test('parses nested message content and metadata from JSON output', () => {
        const parsed = parseVibeOutput(JSON.stringify({
            type: 'final',
            session_id: 'session-123',
            model: 'mistral-medium-3.5',
            message: {
                content: [{ text: 'Nested final summary' }]
            },
            usage: {
                input_tokens: 10,
                output_tokens: 20
            }
        }));

        assert.strictEqual(parsed.sessionId, 'session-123');
        assert.strictEqual(parsed.model, 'mistral-medium-3.5');
        assert.strictEqual(parsed.summary, 'Nested final summary');
        assert.deepStrictEqual(parsed.tokenUsage, { input_tokens: 10, output_tokens: 20 });
    });

    test('extracts text from common Vibe content object shapes', () => {
        const parsed = parseVibeOutput(JSON.stringify({
            type: 'final',
            content: [
                { text: 'First line' },
                { message: { content: [{ text: '\nSecond line' }] } }
            ]
        }));

        assert.strictEqual(parsed.summary, 'First line\nSecond line');
    });

    test('separates adjacent structured array text parts', () => {
        const parsed = parseVibeOutput(JSON.stringify({
            type: 'final',
            content: [
                { text: 'First block' },
                { text: 'Second block' }
            ]
        }));

        assert.strictEqual(parsed.summary, 'First block\nSecond block');
    });

    test('does not promote nested metadata objects to output events', () => {
        const parsed = parseVibeOutput(JSON.stringify({
            type: 'final',
            session_id: 'session-top',
            model: 'mistral-medium-3.5',
            message: {
                content: [{ text: 'Actual final summary' }]
            },
            metadata: {
                session_id: 'session-nested',
                model: 'metadata-model',
                text: 'metadata text'
            }
        }));

        assert.strictEqual(parsed.sessionId, 'session-top');
        assert.strictEqual(parsed.model, 'mistral-medium-3.5');
        assert.strictEqual(parsed.summary, 'Actual final summary');
    });

    test('prefers known final events over trailing metadata text', () => {
        const output = [
            JSON.stringify({ type: 'final', response: 'Final response' }),
            JSON.stringify({ type: 'log', text: 'Wrote session metadata' })
        ].join('\n');

        assert.strictEqual(parseVibeOutput(output).summary, 'Final response');
    });

    test('keeps the final answer after a large Vibe history in JSON and streaming modes', () => {
        const entries = Array.from({ length: 128 }, (_, i) => ({
            sessionId: 'large', id: String(i), type: 'message', role: 'assistant',
            generationStatus: 'completed', content: [{ type: 'text', text: 'x'.repeat(65536) }]
        }));
        entries.at(-1)!.content[0].text = 'Complete';
        for (const output of [JSON.stringify(entries), entries.map(entry => JSON.stringify(entry)).join('\n')]) {
            assert.equal(parseVibeOutput(output).summary, 'Complete');
        }
    });

    test('parses Vibe 3 history arrays and streamed entries', () => {
        const base = { sessionId: 'session-3', generationStatus: 'completed' };
        const entries = [
            { ...base, id: 'thought', type: 'reasoning', text: 'Inspect the file' },
            { ...base, id: 'action', type: 'effect', toolCallId: 'call',
                detail: { toolName: 'read_file', input: { path: 'index.ts' } },
                state: { status: 'failed', error: { message: 'Missing file' } } },
            { ...base, id: 'answer', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Finished' }] },
            { ...base, id: 'draft', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Draft' }],
                outcome: { type: 'discarded' } }
        ];
        for (const output of [JSON.stringify(entries), entries.map(entry => JSON.stringify(entry)).join('\n')]) {
            assert.equal(parseVibeOutput(output).summary, 'Finished');
            const log = parseVibeConversationLog(output);
            assert.equal(log.length, 4);
            assert.equal(log[0].message.content[0].internalReasoning, true);
            assert.deepEqual(log[1].message.content[0], { type: 'tool_use', id: 'call', name: 'read_file', input: { path: 'index.ts' } });
            assert.deepEqual(log[2].message.content[0], { type: 'tool_result', tool_use_id: 'call', content: 'Missing file', is_error: true });
            assert.equal(log[3].message.id, 'answer');
        }
        assert.equal(parseVibeOutput(JSON.stringify(entries.slice(-1))).incomplete, true);
        assert.equal(isSuccessfulVibeResult(0, parseVibeOutput('[]')), false);
    });

    test('treats assistant transcript arrays as complete Vibe output', () => {
        const parsed = parseVibeOutput(JSON.stringify([
            { role: 'system', content: 'System prompt should not be selected' },
            { role: 'user', content: 'Do the task' },
            { role: 'assistant', content: 'Implemented the requested change.' }
        ]));

        assert.strictEqual(parsed.summary, 'Implemented the requested change.');
        assert.strictEqual(parsed.incomplete, false);
        assert.strictEqual(isSuccessfulVibeResult(0, parsed), true);
    });

    test('converts Vibe transcript arrays into structured conversation log entries', () => {
        const conversationLog = parseVibeConversationLog(JSON.stringify([
            { role: 'system', content: 'System prompt should not be logged' },
            { role: 'user', content: 'speed it up', message_id: 'user-1' },
            {
                role: 'assistant',
                content: '',
                reasoning_content: 'I need to inspect the file.',
                message_id: 'assistant-1',
                tool_calls: [{
                    id: 'tool-1',
                    function: {
                        name: 'read_file',
                        arguments: '{"path":"vibe_test.py"}'
                    }
                }]
            },
            {
                role: 'tool',
                name: 'read_file',
                tool_call_id: 'tool-1',
                content: 'path: /home/node/workspace/vibe_test.py\ncontent: print("Hello from Vibe")'
            },
            {
                role: 'assistant',
                content: 'Updated vibe_test.py.',
                message_id: 'assistant-2'
            }
        ]));

        assert.strictEqual(conversationLog.length, 4);
        assert.strictEqual(conversationLog[0].type, 'user');
        assert.deepStrictEqual(conversationLog[1].message.content, [
            { type: 'text', text: 'I need to inspect the file.', internalReasoning: true },
            { type: 'tool_use', id: 'tool-1', name: 'read_file', input: { path: 'vibe_test.py' } }
        ]);
        assert.deepStrictEqual(conversationLog[2].message.content, [{
            type: 'tool_result',
            tool_use_id: 'tool-1',
            content: 'path: /home/node/workspace/vibe_test.py\ncontent: print("Hello from Vibe")',
            is_error: false
        }]);
        assert.deepStrictEqual(conversationLog[3].message.content, [{ type: 'text', text: 'Updated vibe_test.py.', internalReasoning: false }]);
        assert.ok(!JSON.stringify(conversationLog).includes('System prompt should not be logged'));
    });

    test('captures explicit error events', () => {
        const output = [
            JSON.stringify({ type: 'final', response: 'Final response' }),
            JSON.stringify({ type: 'error', error: { message: 'Rate limit exceeded' } })
        ].join('\n');

        const parsed = parseVibeOutput(output);
        assert.strictEqual(parsed.summary, 'Final response');
        assert.strictEqual(parsed.error, 'Rate limit exceeded');
    });

    test('ignores transient errors followed by a final response', () => {
        const output = [
            JSON.stringify({ type: 'error', error: 'Transient retryable error' }),
            JSON.stringify({ type: 'final', response: 'Recovered response' })
        ].join('\n');

        const parsed = parseVibeOutput(output);
        assert.strictEqual(parsed.summary, 'Recovered response');
        assert.strictEqual(parsed.error, undefined);
    });

    test('marks JSON text output incomplete when no final event is present and treats it as failure', () => {
        const output = [
            JSON.stringify({ type: 'message', text: 'Successful streamed response' }),
            JSON.stringify({ type: 'error', error: 'Stale diagnostic from retry' })
        ].join('\n');

        const parsed = parseVibeOutput(output);
        assert.strictEqual(parsed.summary, 'Successful streamed response');
        assert.strictEqual(parsed.error, undefined);
        assert.strictEqual(parsed.incomplete, true);
        assert.strictEqual(isSuccessfulVibeResult(0, parsed), false);
    });
});

describe('readLatestVibeSessionTokenUsage', () => {
    test('reads token totals from Vibe session meta stats', () => {
        const runtimeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-meta-test-'));
        try {
            const sessionDir = path.join(runtimeHome, 'logs', 'session', 'session_20260603_131445_ae284605');
            fs.mkdirSync(sessionDir, { recursive: true });
            fs.writeFileSync(path.join(sessionDir, 'meta.json'), JSON.stringify({
                stats: {
                    session_prompt_tokens: 7462,
                    session_completion_tokens: 4,
                    session_total_llm_tokens: 7466,
                    session_cost: 0.0007474
                }
            }));

            assert.deepStrictEqual(readLatestVibeSessionTokenUsage(runtimeHome), {
                input_tokens: 7462,
                output_tokens: 4
            });
        } finally {
            fs.rmSync(runtimeHome, { recursive: true, force: true });
        }
    });
    test('reads Vibe 3 export.json usage when an absolute session_logging.save_dir sends sessions outside the runtime home', () => {
        const runtimeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-export-test-'));
        const hostSessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-host-sessions-'));
        try {
            // Real Vibe-written configs pin save_dir to the user's absolute host path, which the entrypoint does not rewrite.
            fs.writeFileSync(path.join(runtimeHome, 'config.toml'), `[session_logging]\nsave_dir = "${hostSessionDir}"\n`);
            const sessionId = 'f0e1d2c3-b4a5-4697-8899-aabbccddeeff';
            const unifiedDir = path.join(hostSessionDir, 'unified', sessionId);
            fs.mkdirSync(path.join(unifiedDir, 'generations', '0000000000000001'), { recursive: true });
            fs.writeFileSync(path.join(unifiedDir, 'CURRENT'), JSON.stringify({ generation: '0000000000000001' }));
            fs.writeFileSync(path.join(unifiedDir, 'generations', '0000000000000001', 'projection-state.json'), JSON.stringify({
                snapshot: { session: { tokenUsage: { inputTokens: 1, outputTokens: 1 } } }
            }));

            assert.strictEqual(readLatestVibeSessionTokenUsage(runtimeHome, sessionId), undefined);

            fs.mkdirSync(path.join(runtimeHome, 'propr-export'));
            fs.writeFileSync(path.join(runtimeHome, 'propr-export', 'export.json'), JSON.stringify({
                outcome: 'completed',
                stop_reason: 'end_turn',
                usage: { input_tokens: 8211, output_tokens: 2, cached_input_tokens: 3200, total_tokens: 8213 }
            }));

            // Vibe's input_tokens already includes the cached subset; only the uncached rest stays in input_tokens.
            assert.deepStrictEqual(readLatestVibeSessionTokenUsage(runtimeHome, sessionId), {
                input_tokens: 5011,
                output_tokens: 2,
                cache_read_input_tokens: 3200
            });
        } finally {
            fs.rmSync(runtimeHome, { recursive: true, force: true });
            fs.rmSync(hostSessionDir, { recursive: true, force: true });
        }
    });

    test('falls back to the runtime-home session store when export.json has no usable usage', () => {
        const runtimeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-export-fallback-test-'));
        try {
            fs.mkdirSync(path.join(runtimeHome, 'propr-export'));
            fs.writeFileSync(path.join(runtimeHome, 'propr-export', 'export.json'), JSON.stringify({ outcome: 'error' }));
            const sessionId = 'session-fallback';
            const unifiedDir = path.join(runtimeHome, 'logs', 'session', 'unified', sessionId);
            fs.mkdirSync(path.join(unifiedDir, 'generations', '0000000000000002'), { recursive: true });
            fs.writeFileSync(path.join(unifiedDir, 'CURRENT'), JSON.stringify({ generation: '0000000000000002' }));
            fs.writeFileSync(path.join(unifiedDir, 'generations', '0000000000000002', 'projection-state.json'), JSON.stringify({
                snapshot: { session: { tokenUsage: { inputTokens: 120, outputTokens: 7 } } }
            }));

            assert.deepStrictEqual(readLatestVibeSessionTokenUsage(runtimeHome, sessionId), {
                input_tokens: 120,
                output_tokens: 7
            });
        } finally {
            fs.rmSync(runtimeHome, { recursive: true, force: true });
        }
    });

    test('falls back to the pinned container session dir when export.json is missing', () => {
        const runtimeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-pinned-session-test-'));
        try {
            // The runtime home is mounted at /tmp/propr-vibe-home and VIBE_SESSION_LOGGING__SAVE_DIR
            // points at /tmp/propr-vibe-home/logs/session, so sessions land under <runtime home>/logs/session.
            const sessionId = 'a1b2c3d4-e5f6-4789-8abc-def012345678';
            const unifiedDir = path.join(runtimeHome, 'logs', 'session', 'unified', sessionId);
            fs.mkdirSync(path.join(unifiedDir, 'generations', '0000000000000004'), { recursive: true });
            fs.writeFileSync(path.join(unifiedDir, 'CURRENT'), JSON.stringify({ generation: '0000000000000004' }));
            fs.writeFileSync(path.join(unifiedDir, 'generations', '0000000000000004', 'projection-state.json'), JSON.stringify({
                snapshot: { session: { tokenUsage: { inputTokens: 34171, outputTokens: 347, cachedInputTokens: 27904 } } }
            }));
            assert.ok(!fs.existsSync(path.join(runtimeHome, 'propr-export', 'export.json')));

            assert.deepStrictEqual(readLatestVibeSessionTokenUsage(runtimeHome, sessionId), {
                input_tokens: 6267,
                output_tokens: 347,
                cache_read_input_tokens: 27904
            });
        } finally {
            fs.rmSync(runtimeHome, { recursive: true, force: true });
        }
    });

    test('moves Vibe 3 cached input into cache_read_input_tokens without counting it twice', () => {
        const runtimeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-cached-usage-test-'));
        try {
            const sessionId = 'session-cached';
            const unifiedDir = path.join(runtimeHome, 'logs', 'session', 'unified', sessionId);
            fs.mkdirSync(path.join(unifiedDir, 'generations', '0000000000000003'), { recursive: true });
            fs.writeFileSync(path.join(unifiedDir, 'CURRENT'), JSON.stringify({ generation: '0000000000000003' }));
            fs.writeFileSync(path.join(unifiedDir, 'generations', '0000000000000003', 'projection-state.json'), JSON.stringify({
                snapshot: { session: { tokenUsage: { inputTokens: 16573, outputTokens: 14, totalTokens: 16587, cachedInputTokens: 12288 } } }
            }));
            const sessionUsage = readLatestVibeSessionTokenUsage(runtimeHome, sessionId);
            assert.deepStrictEqual(sessionUsage, { input_tokens: 4285, output_tokens: 14, cache_read_input_tokens: 12288 });
            // Billed input (uncached + cached) must equal Vibe's prompt total, not exceed it.
            assert.strictEqual((sessionUsage?.input_tokens ?? 0) + (sessionUsage?.cache_read_input_tokens ?? 0), 16573);

            fs.mkdirSync(path.join(runtimeHome, 'propr-export'));
            const writeExport = (usage: Record<string, number>) => fs.writeFileSync(path.join(runtimeHome, 'propr-export', 'export.json'), JSON.stringify({ outcome: 'completed', usage }));
            writeExport({ input_tokens: 900, output_tokens: 5, cached_input_tokens: 0, total_tokens: 905 });
            assert.deepStrictEqual(readLatestVibeSessionTokenUsage(runtimeHome, sessionId), { input_tokens: 900, output_tokens: 5, cache_read_input_tokens: 0 });
            // A cached count above the prompt total is clamped, never producing negative input.
            writeExport({ input_tokens: 100, output_tokens: 1, cached_input_tokens: 250, total_tokens: 101 });
            assert.deepStrictEqual(readLatestVibeSessionTokenUsage(runtimeHome, sessionId), { input_tokens: 0, output_tokens: 1, cache_read_input_tokens: 100 });
        } finally {
            fs.rmSync(runtimeHome, { recursive: true, force: true });
        }
    });
});

describe('Vibe CLI args', () => {
    test('splits shell-like VIBE_CLI_ARGS without invoking a shell', () => {
        assert.deepStrictEqual(
            splitVibeCliArgs('vibe --flag "two words" --empty "" escaped\\ value'),
            ['vibe', '--flag', 'two words', '--empty', '', 'escaped value']
        );
        assert.throws(() => splitVibeCliArgs('vibe "unterminated'), /unmatched quote/);
    });

    test('does not forward VIBE_CLI_ARGS into the container environment', () => {
        const forwarded = getForwardedVibeEnvVars({
            VIBE_CLI_ARGS: 'vibe --output json',
            MISTRAL_API_KEY: 'mistral-key',
            EXTRA_VIBE_ENV: 'extra-value'
        });

        assert.deepStrictEqual(forwarded, {
            dockerArgs: ['-e', 'EXTRA_VIBE_ENV=extra-value'],
            skipped: []
        });
    });

    test('reports which VIBE_CLI_ARGS source is invalid', () => {
        withRestoredEnv(() => {
            process.env.VIBE_CLI_ARGS = 'vibe "unterminated';
            process.env.MISTRAL_API_KEY = 'test-key';
            assert.throws(
                () => buildArgs(createAgent()),
                /Invalid process\.env\.VIBE_CLI_ARGS: unmatched quote/
            );
        });
    });
});

describe('VibeAgent Docker args', () => {
    test('turns off the built-in web_search tool unless the operator sets VIBE_DISABLED_TOOLS', () => {
        const config = (envVars?: Record<string, string>): AgentConfig => ({
            id: 'vibe-test', type: 'vibe', alias: 'vibe-test', enabled: true, dockerImage: 'propr/agent:bundle-test',
            configPath: '/tmp/missing-vibe-config', supportedModels: ['mistral-medium-3.5'], ...(envVars && { envVars }),
        });
        const defaults = buildVibeDockerEnvVars(config(), { mode: 'execute', maxTurns: 5 });
        assert.equal(defaults.filter(arg => arg.startsWith('VIBE_DISABLED_TOOLS=')).length, 1);
        assert.ok(defaults.includes('VIBE_DISABLED_TOOLS=["web_search"]'));

        const operator = buildVibeDockerEnvVars(config({ VIBE_DISABLED_TOOLS: '[]' }), { mode: 'execute', maxTurns: 5 });
        assert.deepEqual(operator.filter(arg => arg.startsWith('VIBE_DISABLED_TOOLS=')), ['VIBE_DISABLED_TOOLS=[]']);
    });

    test('resolves Mistral API key from ProPR settings when explicit env is absent', () => {
        assert.strictEqual(getMistralApiKeyFromSettings({ mistral_api_key: ' settings-mistral-key ' }), 'settings-mistral-key');
        assert.strictEqual(getMistralApiKeyFromSettings({ vibe_mistral_api_key: 'vibe-settings-key' }), 'vibe-settings-key');
        assert.strictEqual(getMistralApiKeyFromSettings({ mistral_api_key: '   ' }), undefined);
    });

    test('uses stdin-oriented structured default command and read-only sandbox for analysis', () => {
        const configPath = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-config-test-'));
        fs.writeFileSync(path.join(configPath, 'config.toml'), 'active_model = "mistral-medium-3.5"\n');
        fs.writeFileSync(path.join(configPath, '.env'), 'MISTRAL_API_KEY=test-key\n', { mode: 0o600 });
        try {
            const args = buildArgs(createAgent({ configPath }), {
                issueNumber: 0,
                executionType: 'context-analysis',
                maxTurns: 5,
                mode: 'analysis'
            });

            assert.ok(args.includes('/tmp/vibe-worktree:/home/node/workspace:ro'));
            assert.ok(args.includes(`${configPath}:/home/node/.vibe:ro`));
            assert.ok(args.includes('--read-only'));
            assert.ok(args.includes('VIBE_READ_ONLY_CONFIG=1'));
            assert.ok(args.includes('VIBE_ACTIVE_MODEL=mistral-medium-3.5'));
            assert.ok(args.includes('VIBE_MAX_TURNS=5'));
            assert.ok(!args.some(arg => arg.includes('propr-vibe-prompt.md')));
            assert.ok(args.includes('PROPR_AGENT_TYPE=vibe'));
            // Vibe 3.2 defaults to OIDC sign-in; ProPR keeps the stored API-key flow.
            assert.ok(args.includes('VIBE_CLI_OIDC_ENABLED=0'));
            // Vibe 3.2.10's built-in web_search stays off by default.
            assert.ok(args.includes('VIBE_DISABLED_TOOLS=["web_search"]'));

            const imageIndex = args.indexOf('propr/agent:bundle-test');
            assert.deepStrictEqual(args.slice(imageIndex + 1), ['--output', 'json']);
        } finally {
            fs.rmSync(configPath, { recursive: true, force: true });
        }
    });

    test('always pins Vibe session logs inside the container runtime home', () => {
        withRestoredEnv(() => {
            process.env.MISTRAL_API_KEY = 'test-key';
            // Real configs carry an absolute host save_dir; a user override must not win either.
            const agent = createAgent({ envVars: { VIBE_SESSION_LOGGING__SAVE_DIR: '/home/someone/.vibe/logs/session' } });
            for (const params of [{}, { runtimeHomePath: '/tmp/vibe-runtime-home' }, { mode: 'analysis' as const, issueNumber: 0 }]) {
                const args = buildArgs(agent, params);
                const values = args.filter((arg, index) => args[index - 1] === '-e' && arg.startsWith('VIBE_SESSION_LOGGING__SAVE_DIR='));
                assert.strictEqual(values.at(-1), 'VIBE_SESSION_LOGGING__SAVE_DIR=/tmp/propr-vibe-home/logs/session', JSON.stringify(params));
                assert.ok(args.indexOf(values.at(-1)!) < args.indexOf('propr/agent:bundle-test'), 'override must be a docker env arg, not a Vibe CLI arg');
            }
        });
    });

    test('analysis mode uses bridge network for outbound Mistral API access', () => {
        withRestoredEnv(() => {
            process.env.MISTRAL_API_KEY = 'test-key';
            const args = buildArgs(createAgent(), {
                issueNumber: 0,
                maxTurns: 5,
                mode: 'analysis'
            });

            const networkIndex = args.indexOf('--network');
            assert.ok(networkIndex !== -1, 'expected --network flag in docker args');
            assert.strictEqual(args[networkIndex + 1], 'bridge');
        });
    });

    test('hasUsableConfigDir requires config.toml or credentials.json', () => {
        const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-empty-'));
        const cacheOnlyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-cache-'));
        fs.writeFileSync(path.join(cacheOnlyDir, 'history.json'), '[]');
        const validDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-valid-'));
        fs.writeFileSync(path.join(validDir, 'config.toml'), 'active_model = "mistral-medium-3.5"\n');
        try {
            process.env.MISTRAL_API_KEY = 'test-key';

            const emptyArgs = buildArgs(createAgent({ configPath: emptyDir }));
            assert.ok(!emptyArgs.some(a => a.includes(`${emptyDir}:`)), 'empty dir should not be mounted');

            const cacheArgs = buildArgs(createAgent({ configPath: cacheOnlyDir }));
            assert.ok(!cacheArgs.some(a => a.includes(`${cacheOnlyDir}:`)), 'dir with only cache files should not be mounted');

            const validArgs = buildArgs(createAgent({ configPath: validDir }));
            assert.ok(validArgs.some(a => a.includes(`${validDir}:/home/node/.vibe:ro`)), 'dir with config.toml should be mounted');
        } finally {
            delete process.env.MISTRAL_API_KEY;
            fs.rmSync(emptyDir, { recursive: true, force: true });
            fs.rmSync(cacheOnlyDir, { recursive: true, force: true });
            fs.rmSync(validDir, { recursive: true, force: true });
        }
    });

    test('wraps implementation runs for repo setup and honors VIBE_CLI_ARGS', () => {
        withRestoredEnv(() => {
            process.env.VIBE_CLI_ARGS = 'vibe --plain --output json "two words"';
            process.env.MISTRAL_API_KEY = 'test-key';
            const args = buildArgs(createAgent(), { maxTurns: 12, envFilePath: '/tmp/propr-vibe-agent.env' });

            assert.ok(args.includes('/tmp/vibe-worktree:/home/node/workspace:rw'));
            const envFileIndex = args.indexOf('--env-file');
            assert.notStrictEqual(envFileIndex, -1);
            assert.strictEqual(args[envFileIndex + 1], '/tmp/propr-vibe-agent.env');
            assert.ok(args.includes('PROPR_AGENT_TYPE=vibe'));
            assert.ok(args.includes('PROPR_WORKSPACE=/home/node/workspace'));
            assert.ok(args.includes('PROPR_CACHE_DIR=/tmp/propr-setup-cache/vibe'));
            assert.ok(args.includes('VIBE_MAX_TURNS=12'));
            assert.ok(!args.some(arg => arg.includes('propr-vibe-prompt.md')));

            const imageIndex = args.indexOf('propr/agent:bundle-test');
            assert.deepStrictEqual(args.slice(imageIndex + 4), ['vibe', '--plain', '--output', 'json', 'two words']);
        });
    });

    test('mounts Vibe runtime home through the shared prompt cache host path', () => {
        withRestoredEnv(() => {
            process.env.MISTRAL_API_KEY = 'test-key';
            process.env.VIBE_PROMPT_CACHE_HOST_MOUNTED = '1';
            process.env.VIBE_PROMPT_CACHE_DIR = '/tmp/propr-vibe-prompts';
            process.env.HOST_VIBE_PROMPT_CACHE_DIR = '/host/propr-vibe-prompts';

            const args = buildArgs(createAgent(), {
                runtimeHomePath: '/tmp/propr-vibe-prompts/propr-vibe-runtime/task-home'
            });

            assert.ok(args.includes('/host/propr-vibe-prompts/propr-vibe-runtime/task-home:/tmp/propr-vibe-home:rw'));
            assert.ok(args.includes('VIBE_RUNTIME_HOME=/tmp/propr-vibe-home'));
            assert.ok(args.includes('HOME=/tmp/propr-vibe-home'));
        });
    });

    test('asks Vibe 3 to write export.json into the runtime home mount', () => {
        withRestoredEnv(() => {
            process.env.MISTRAL_API_KEY = 'test-key';
            const runtimeHomePath = '/tmp/propr-vibe-runtime/task-home';

            const args = buildArgs(createAgent({ cliVersionResolved: '3.1.5' }), { runtimeHomePath });
            const outputDirIndex = args.indexOf('--output-dir');
            assert.notStrictEqual(outputDirIndex, -1);
            assert.strictEqual(args[outputDirIndex + 1], '/tmp/propr-vibe-home/propr-export');

            const analysisArgs = buildArgs(createAgent({ cliVersionResolved: '3.1.5' }), { runtimeHomePath, issueNumber: 0, mode: 'analysis' });
            assert.strictEqual(analysisArgs[analysisArgs.indexOf('--output-dir') + 1], '/tmp/propr-vibe-home/propr-export');

            assert.ok(!buildArgs(createAgent({ cliVersionResolved: '3.1.5' })).includes('--output-dir'));
            assert.ok(!buildArgs(createAgent({ cliVersionResolved: '2.25.8' }), { runtimeHomePath }).includes('--output-dir'));

            process.env.VIBE_CLI_ARGS = 'vibe --output json --output-dir /tmp/custom-export';
            const customArgs = buildArgs(createAgent({ cliVersionResolved: '3.1.5' }), { runtimeHomePath });
            assert.strictEqual(customArgs.filter(arg => arg === '--output-dir').length, 1);
            assert.strictEqual(customArgs[customArgs.indexOf('--output-dir') + 1], '/tmp/custom-export');
        });
    });

    test('expands tilde config paths before checking Docker mountability', () => {
        const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-home-'));
        const configPath = path.join(homeDir, '.vibe');
        fs.mkdirSync(configPath);
        fs.writeFileSync(path.join(configPath, 'config.toml'), 'active_model = "mistral-medium-3.5"\n');
        fs.writeFileSync(path.join(configPath, '.env'), 'MISTRAL_API_KEY=test-key\n', { mode: 0o600 });
        const previousHome = process.env.HOME;
        try {
            process.env.HOME = homeDir;
            const args = buildArgs(createAgent({ configPath: '~/.vibe' }), {
                issueNumber: 0,
                maxTurns: 5,
                mode: 'analysis'
            });

            assert.ok(args.includes(`${configPath}:/home/node/.vibe:ro`));
        } finally {
            if (previousHome === undefined) {
                delete process.env.HOME;
            } else {
                process.env.HOME = previousHome;
            }
            fs.rmSync(homeDir, { recursive: true, force: true });
        }
    });

    test('containerized API-key-only execution runs without a mapped default config directory', () => {
        // A usable backend-HOME ~/.vibe must never be mounted in place of the missing host mapping.
        const backendHome = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-backend-home-'));
        fs.mkdirSync(path.join(backendHome, '.vibe'));
        fs.writeFileSync(path.join(backendHome, '.vibe', 'credentials.json'), '{}');
        const keys = ['HOME', 'PROPR_CONTAINERIZED', 'HOST_VIBE_DIR', 'VIBE_CONFIG_PATH', 'MISTRAL_API_KEY'] as const;
        const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
        try {
            for (const key of keys) delete process.env[key];
            process.env.HOME = backendHome;
            process.env.PROPR_CONTAINERIZED = '1';
            const agent = createAgent({ configPath: '~/.vibe' });
            const args = buildArgs(agent, { mistralApiKey: 'mistral-key', envFilePath: '/tmp/propr-vibe-agent.env' });

            assert.ok(!args.some(arg => arg.endsWith(':/home/node/.vibe:ro')), 'no config directory is mounted');
            assert.ok(!args.some(arg => arg.startsWith(backendHome)), 'backend HOME is never mounted');
            const diagnostics = (agent as unknown as {
                diagnosticContext(nativeRoot: string, mistralApiKey?: string): { configPath?: string; authenticationRoot?: string; nativeCredentialContextComplete?: boolean };
            }).diagnosticContext('/tmp/vibe-runtime-home', 'mistral-key');
            assert.strictEqual(diagnostics.configPath, undefined);
            assert.strictEqual(diagnostics.authenticationRoot, '/tmp/vibe-runtime-home');
            assert.strictEqual(diagnostics.nativeCredentialContextComplete, true);

            // Without an API key the directory is required, so the unmapped default is refused.
            assert.throws(() => buildArgs(agent), /no host mapping.*HOST_VIBE_DIR/);
        } finally {
            for (const key of keys) {
                if (previous[key] === undefined) delete process.env[key];
                else process.env[key] = previous[key];
            }
            fs.rmSync(backendHome, { recursive: true, force: true });
        }
    });

    test('entrypoint forces Vibe runtime home after dropping privileges', () => {
        const script = fs.readFileSync(path.resolve('scripts/vibe-entrypoint.sh'), 'utf8');
        const readOnlyIndex = script.indexOf('VIBE_READ_ONLY_CONFIG" = "1"');
        const suExecIndex = script.indexOf('command -v su-exec');
        const sudoIndex = script.indexOf('command -v sudo', suExecIndex);

        assert.match(script, /export HOME="\$RUNTIME_VIBE_HOME"/);
        assert.match(script, /env HOME="\$RUNTIME_VIBE_HOME" VIBE_HOME="\$RUNTIME_VIBE_HOME"/);
        assert.ok(readOnlyIndex !== -1, 'entrypoint should handle read-only analysis mode before user switching');
        assert.ok(readOnlyIndex < suExecIndex, 'read-only analysis mode should not call su-exec');
        assert.ok(suExecIndex !== -1, 'entrypoint should support su-exec for restricted containers');
        assert.ok(sudoIndex > suExecIndex, 'entrypoint should prefer su-exec before sudo');
        assert.match(script, /normalize_vibe_config_paths/);
        assert.match(script, /ensure_runtime_dirs/);
        assert.match(script, /chown -R node:node "\$RUNTIME_VIBE_HOME"/);
        assert.match(script, /export VIBE_BYPASS_TOOL_PERMISSIONS=true/);
        assert.match(script, /^export VIBE_HEADLESS_KEEP_PROCESSES=false$/m);
        // Vibe's env layer outranks config.toml, so absolute host save_dir values cannot break the run.
        const saveDirIndex = script.indexOf('export VIBE_SESSION_LOGGING__SAVE_DIR="$RUNTIME_VIBE_HOME/logs/session"');
        assert.ok(saveDirIndex !== -1, 'entrypoint should pin the Vibe session dir inside the runtime home');
        assert.ok(saveDirIndex < suExecIndex, 'session dir override should be exported before dropping privileges');
        assert.match(
            script,
            /if \[ -n "\$VIBE_PROMPT_FILE_TO_INJECT" \]; then\s+exec env PROPR_VIBE_PROMPT_FILE="\$VIBE_PROMPT_FILE_TO_INJECT" "\$@"\s+fi\s+exec "\$@"/
        );
        assert.doesNotMatch(script, /sudo -E -u node -H/);
    });

    test('Vibe image provides a su-exec-compatible helper for no-new-privileges user switching', () => {
        const dockerfile = fs.readFileSync(path.resolve('Dockerfile.agent'), 'utf8');

        assert.match(dockerfile, /apt-get install -y[\s\S]*--no-install-recommends[\s\S]*\bgosu\b/);
        assert.match(dockerfile, /ln -sf "\$\(command -v gosu\)" \/usr\/local\/bin\/su-exec/);
        assert.match(dockerfile, /if \[ ! -e \/usr\/local\/bin\/vibe-acp \]; then ln -s \/usr\/local\/bin\/vibe \/usr\/local\/bin\/vibe-acp; fi/);
    });

    test('propagates Mistral API key through the explicit credential path', () => {
        const emptyConfigPath = fs.mkdtempSync(path.join(os.tmpdir(), 'empty-vibe-config-'));
        try {
            const args = buildArgs(createAgent({
                configPath: emptyConfigPath,
                envVars: {
                    MISTRAL_API_KEY: ' configured-mistral-api-key ',
                    VIBE_CLI_ARGS: 'vibe --output json',
                    EXTRA_VIBE_ENV: 'extra-value',
                    'BAD-ENV': 'skipped',
                    MULTILINE_ENV: 'skip\nme'
                }
            }), { mistralApiKey: 'configured-mistral-api-key', envFilePath: '/tmp/propr-vibe-agent.env' });

            const envFileIndex = args.indexOf('--env-file');
            assert.notStrictEqual(envFileIndex, -1);
            assert.strictEqual(args[envFileIndex + 1], '/tmp/propr-vibe-agent.env');
            assert.ok(!args.includes('MISTRAL_API_KEY=configured-mistral-api-key'));
            assert.ok(args.includes('EXTRA_VIBE_ENV=extra-value'));
            assert.ok(!args.includes('VIBE_CLI_ARGS=vibe --output json'));
            assert.ok(!args.includes('BAD-ENV=skipped'));
            assert.ok(!args.includes('MULTILINE_ENV=skip\nme'));
            assert.ok(!args.includes(`${emptyConfigPath}:/home/node/.vibe:ro`));
        } finally {
            delete process.env.MISTRAL_API_KEY;
            fs.rmSync(emptyConfigPath, { recursive: true, force: true });
        }
    });

    test('uses structured output in the default execution command', () => {
        withRestoredEnv(() => {
            process.env.MISTRAL_API_KEY = 'test-key';
            const args = buildArgs(createAgent(), { maxTurns: 12 });

            const imageIndex = args.indexOf('propr/agent:bundle-test');
            assert.deepStrictEqual(
                args.slice(imageIndex + 4),
                ['--output', 'streaming']
            );
        });
    });
});

describe('Docker command stdin delivery', () => {
    test('passes prompt data through stdin', async () => {
        const result = await executeDockerCommand(process.execPath, [
            '-e',
            'let input = ""; process.stdin.on("data", chunk => input += chunk); process.stdin.on("end", () => process.stdout.write(input));'
        ], {
            stdinData: 'prompt from stdin',
            timeout: 5000
        });

        assert.strictEqual(result.exitCode, 0);
        assert.strictEqual(result.stdout, 'prompt from stdin');
    });
});


test('GLM selection supplies a Mistral preset for execution and read-only analysis', () => {
    withRestoredEnv(() => {
        process.env.MISTRAL_API_KEY = 'test-key';
        for (const requested of ['zai-glm-5-4', 'zai-glm-5-3', 'zai-glm-5-2']) {
            const modelName = requested === 'zai-glm-5-2' ? 'zai-glm-5-3' : requested;
            for (const mode of ['execute', 'analysis'] as const) {
                const args = buildArgs(createAgent(), { modelName: requested, mode });
                assert.ok(!args.some(arg => arg.startsWith('VIBE_') && arg.includes('zai-glm-5-2')));
                assert.ok(args.includes(`VIBE_ACTIVE_MODEL=${modelName}`));
                const prefix = `VIBE_MODELS__${modelName}=`;
                const preset = JSON.parse(args.find(arg => arg.startsWith(prefix))!.slice(prefix.length));
                assert.strictEqual(preset.name, modelName);
                assert.strictEqual(preset.alias, modelName);
                assert.strictEqual(preset.provider, 'mistral');
                assert.strictEqual(preset.thinking, 'high');
                assert.ok(!args.some(arg => arg.includes('test-key')));
            }
        }
        assert.ok(!buildArgs(createAgent()).some(arg => arg.startsWith('VIBE_MODELS__')));
    });
});


// Optional contract check against the actual pinned PyPI package (no API calls).
// PROPR_VIBE_PYTHON=/path/to/venv/bin/python npx tsx --test test/vibeAgent.test.ts
// Install mistral-vibe==3.2.10 in that venv first.
test('installed Vibe resolves Docker model overrides and preserves user models', {
    skip: !process.env.PROPR_VIBE_PYTHON,
}, () => {
    withRestoredEnv(() => {
        process.env.MISTRAL_API_KEY = 'test-key';
        const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-contract-'));
        try {
            fs.writeFileSync(path.join(home, 'config.toml'),
                'active_model = "private"\n[[models]]\nname = "private-model"\nprovider = "llamacpp"\nalias = "private"\n');
            for (const modelName of ['mistral-medium-3.5', 'zai-glm-5-4', 'zai-glm-5-3']) {
                const args = buildArgs(createAgent(), { modelName, mode: 'analysis' });
                // Offline: no live plan catalog, only Vibe's built-in models and ProPR's presets.
                const env = { ...process.env, VIBE_HOME: home, VIBE_ENABLE_MODEL_CATALOG: 'false' };
                for (let i = 0; i < args.length - 1; i++) {
                    if (args[i] !== '-e') continue;
                    const entry = args[++i];
                    const separator = entry.indexOf('=');
                    if (entry.startsWith('VIBE_ACTIVE_MODEL=') || entry.startsWith('VIBE_MODELS__')) {
                        env[entry.slice(0, separator)] = entry.slice(separator + 1);
                    }
                }
                const result = spawnSync(process.env.PROPR_VIBE_PYTHON!, ['-c', `
import asyncio, json
from importlib.metadata import version
from vibe.core.config.harness_files import init_harness_files_manager
from vibe.core.config.default_orchestrator import build_default_orchestrator
assert version("mistral-vibe") == "3.2.10"
init_harness_files_manager("user")
async def main():
    config = (await build_default_orchestrator()).config
    model = config.get_active_model()
    assert "private" in config.models and "mistral-large-4-0" in config.models
    assert config.get_provider_for_model(model).api_key_env_var == "MISTRAL_API_KEY"
    print(json.dumps({"alias": model.alias, "name": model.name, "provider": model.provider}))
asyncio.run(main())
`], { env, encoding: 'utf8' });
                assert.equal(result.status, 0, result.stderr);
                const selected = JSON.parse(result.stdout);
                assert.equal(selected.provider, 'mistral');
                if (modelName === 'mistral-medium-3.5') {
                    // Vibe 3.2 no longer builds in Medium 3.5; only a plan catalog that
                    // lists it runs it. Otherwise Vibe warns and runs its default, Large 4.
                    assert.equal(selected.alias, 'mistral-large-4-0');
                } else {
                    assert.equal(selected.alias, modelName);
                    assert.equal(selected.name, modelName);
                }
            }
        } finally {
            fs.rmSync(home, { recursive: true, force: true });
        }
    });
});

test('installed Vibe cleans up a background process on successful local headless completion', {
    skip: !process.env.PROPR_VIBE_PYTHON || process.platform !== 'linux',
}, () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-cleanup-'));
    try {
        fs.writeFileSync(path.join(home, 'config.toml'), 'headless_keep_processes = true\n');
        const setup = fs.readFileSync('scripts/vibe-entrypoint.sh', 'utf8').split('copy_vibe_home() {')[0];
        const result = spawnSync('bash', ['-c', setup + '\nexec "$1" -I -', 'entrypoint', process.env.PROPR_VIBE_PYTHON!], {
            env: { PATH: process.env.PATH, VIBE_RUNTIME_HOME: home, VIBE_ENABLE_MODEL_CATALOG: 'false',
                VIBE_HEADLESS_KEEP_PROCESSES: 'true', MISTRAL_API_KEY: 'test-key' },
            encoding: 'utf8', timeout: 30_000,
            input: `
import asyncio, os
from pathlib import Path
from vibe.core.config.harness_files import init_harness_files_manager
from vibe.core.config.default_orchestrator import build_default_orchestrator
from vibe.app_server._runtime import _release_processes_offered
from mistralai_vibe_local_harness.vibe._processes._manager import SessionProcessManager, ProcessStartRequest
from mistralai_vibe_local_harness.vibe._processes._posix import PosixTerminalBackend

init_harness_files_manager("user")
async def main():
    config = (await build_default_orchestrator()).config
    assert config.headless_keep_processes is False
    release = _release_processes_offered(config, entrypoint="programmatic", headless=True,
        runtime_type="local", sandboxed=False, command_environment="unix")
    assert not release
    manager = SessionProcessManager(session_root=Path.home(), backend=PosixTerminalBackend(),
        terminal_callback=lambda _: None)
    try:
        child = await manager.start("start", "0"*64, ProcessStartRequest(
            "probe", "exec sleep 20", Path.home(), dict(os.environ), "/bin/sh", "2026-12-26T00:00:00Z"))
        assert child.pid and manager.has_live_process("probe")
    finally:
        await manager.shutdown(release=release)
    assert not Path(f"/proc/{child.pid}").exists()
asyncio.run(main())
`,
        });
        assert.equal(result.status, 0, result.stderr);
    } finally {
        fs.rmSync(home, { recursive: true, force: true });
    }
});
