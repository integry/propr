import { test, describe, after, mock } from 'node:test';
import assert from 'node:assert';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

process.env.GH_APP_ID ||= '1';
process.env.GH_INSTALLATION_ID ||= '1';
const privateKeyPath = join(tmpdir(), 'propr-test-private-key.pem');
writeFileSync(privateKeyPath, '-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----\n');
process.env.GH_PRIVATE_KEY_PATH ||= privateKeyPath;
process.env.DEFAULT_CLAUDE_MODEL ||= 'haiku';
// Every execution runs under the run's network policy; recorded here instead of read from the settings database.
const networkPolicyRuns: Array<{ taskId?: string; workflow?: unknown }> = [];
const realNetworkEgress = await import('../src/jobs/networkEgress.js');
mock.module('../src/jobs/networkEgress.js', {
    namedExports: {
        ...realNetworkEgress,
        runWithNetworkPolicy: async (options: { taskId?: string; workflow?: unknown }, execute: () => Promise<unknown>) => {
            networkPolicyRuns.push({ taskId: options.taskId, workflow: options.workflow });
            return execute();
        },
    },
});
// The structured validation outcome is recorded here instead of in the task timeline database.
const validationEvents: Array<{ taskId: string; result: unknown }> = [];
mock.module('../src/jobs/repositoryValidationEvent.js', {
    namedExports: {
        recordRepositoryValidationEvent: async (taskId: string, result: unknown) => {
            if (result) validationEvents.push({ taskId, result });
        },
    },
});
const { generateSummaryTitle, resolveAndExecuteAgent } = await import('../src/jobs/prCommentAgentUtils.js');
const { buildCompletionComment } = await import('../src/jobs/prCompletionComment.js');
const { AgentRegistry } = await import('@propr/core');
const { db } = await import('@propr/core');

after(async () => {
    await db.destroy();
});

const logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
};

function baseOptions(overrides = {}) {
    return {
        combinedCommentBody: '',
        fallbackSubtitle: 'Fix requested without additional context.',
        worktreeInfo: { worktreePath: '/tmp/worktree', branchName: 'feature' },
        githubToken: { token: 'token' },
        pullRequestNumber: 123,
        prTitle: 'Add OAuth refresh handling',
        workflowLabel: 'Fix',
        repoOwner: 'integry',
        repoName: 'propr',
        correlationId: 'corr-1',
        taskId: 'task-1',
        correlatedLogger: logger,
        summarizationSettingsLoader: async () => ({ agent_alias: 'test-agent:test-summary-model' }),
        ...overrides,
    };
}

describe('generateSummaryTitle fallback behavior', () => {
    test('returns deterministic fallback for empty context without invoking the LLM', async () => {
        let analysisCalls = 0;
        const title = await generateSummaryTitle(baseOptions({
            titleContext: '',
            analysisRunner: async () => {
                analysisCalls += 1;
                return 'unused';
            },
        }));

        assert.strictEqual(title, 'Fix requested without additional context.');
        assert.strictEqual(analysisCalls, 0);
    });

    test('skips generated section headers when LLM summary generation fails', async () => {
        const title = await generateSummaryTitle(baseOptions({
            titleContext: [
                'Task: Fix PR #123: Add OAuth refresh handling',
                '',
                'Review feedback to address:',
                'Handle null refresh tokens in src/auth.ts before calling persistSession().',
            ].join('\n'),
            analysisRunner: async () => {
                throw new Error('LLM unavailable');
            },
        }));

        assert.strictEqual(title, 'Fix: Handle null refresh tokens in src/auth.ts before calling persistSession().');
    });

    test('does not silently select a model when summarization is not configured', async () => {
        let analysisCalls = 0;
        const title = await generateSummaryTitle(baseOptions({
            titleContext: 'Review feedback to address:\nHandle null refresh tokens.',
            summarizationSettingsLoader: async () => ({ agent_alias: '' }),
            analysisRunner: async () => {
                analysisCalls += 1;
                return 'unused';
            },
        }));

        assert.strictEqual(title, 'Fix: Handle null refresh tokens.');
        assert.strictEqual(analysisCalls, 0);
    });

    test('records workflow-specific title generation metadata without a reasoning level', async () => {
        let taskKind: unknown;
        let timeoutMs: unknown;
        let reasoningLevel: unknown;
        let useConfiguredReasoningLevel: unknown;
        const title = await generateSummaryTitle(baseOptions({
            workflowLabel: 'Ultrafix',
            titleContext: 'Review feedback to address:\nKeep iterating on lint failures.',
            titleGenerationTimeoutMs: 1234,
            analysisRunner: async options => {
                taskKind = options.metadata?.taskKind;
                timeoutMs = options.timeoutMs;
                reasoningLevel = options.reasoningLevel;
                useConfiguredReasoningLevel = options.useConfiguredReasoningLevel;
                return 'Resolve lint failures';
            },
        }));

        assert.strictEqual(title, 'Resolve lint failures');
        assert.strictEqual(taskKind, 'pr-ultrafix-title-generation');
        assert.strictEqual(timeoutMs, 1234);
        assert.strictEqual(reasoningLevel, undefined);
        assert.strictEqual(useConfiguredReasoningLevel, undefined);
    });

    test('allows enough time for a cold agent launch by default', async () => {
        let timeoutMs: unknown;
        const title = await generateSummaryTitle(baseOptions({
            titleContext: 'Review feedback to address:\nKeep iterating on lint failures.',
            analysisRunner: async options => {
                timeoutMs = options.timeoutMs;
                return 'Resolve lint failures';
            },
        }));

        assert.strictEqual(title, 'Resolve lint failures');
        assert.strictEqual(timeoutMs, 30_000);
    });

    test('removes surrounding quotes from generated subtitles', async () => {
        const title = await generateSummaryTitle(baseOptions({
            titleContext: 'Review feedback to address:\nHandle refresh token expiry.',
            analysisRunner: async () => '"Handle refresh token expiry"',
        }));

        assert.strictEqual(title, 'Handle refresh token expiry');
    });

    test('falls back to previous comment context when generated subtitle repeats implementation-summary text', async () => {
        const title = await generateSummaryTitle(baseOptions({
            workflowLabel: 'Ultrafix',
            prTitle: 'AI Implementation Summary',
            fallbackSubtitle: 'Ultrafix cycle requested without additional context.',
            titleContext: [
                'Task: Ultrafix PR #1492: Untitled pull request',
                '',
                'Recent useful PR comments (newest first):',
                '- @integry (PR comment): The titles should describe the recent request instead of repeating the implementation summary.',
            ].join('\n'),
            analysisRunner: async () => 'Ultrafix: AI Implementation Summary',
        }));

        assert.strictEqual(title, 'Ultrafix: The titles should describe the recent request instead of repeating the impl...');
    });

    test('does not include generic PR titles in the title-generation prompt', async () => {
        let prompt = '';
        await generateSummaryTitle(baseOptions({
            workflowLabel: 'Ultrafix',
            prTitle: 'AI Implementation Summary',
            titleContext: 'Recent useful PR comments (newest first):\n- @integry (PR comment): Use previous comment context.',
            analysisRunner: async options => {
                prompt = options.prompt;
                return 'Use previous comment context';
            },
        }));

        assert.ok(prompt.includes('for PR #123.'));
        assert.ok(!prompt.includes('PR #123: AI Implementation Summary'));
    });

    test('falls back when title generation exceeds the timeout', async () => {
        const title = await generateSummaryTitle(baseOptions({
            titleContext: 'Review feedback to address:\nHandle refresh token expiry quickly.',
            titleGenerationTimeoutMs: 1,
            analysisRunner: async () => new Promise<string>(resolve => {
                setTimeout(() => resolve('Too late'), 25);
            }),
        }));

        assert.strictEqual(title, 'Fix: Handle refresh token expiry quickly.');
    });

    test('does not duplicate workflow wording in fallback subtitles', async () => {
        const title = await generateSummaryTitle(baseOptions({
            titleContext: 'Review feedback to address:\nFix broken auth refresh handling.',
            analysisRunner: async () => {
                throw new Error('LLM unavailable');
            },
        }));

        assert.strictEqual(title, 'Fix broken auth refresh handling.');
    });
});

describe('resolveAndExecuteAgent reasoning levels', () => {
    test('passes PR follow-up reasoning level to the selected agent', async (t) => {
        const registry = AgentRegistry.getInstance();
        let capturedIssueRef: unknown;
        let capturedReasoningLevel: unknown;
        const agent = {
            config: { alias: 'claude', type: 'claude', enabled: true, defaultModel: 'claude-sonnet-test' },
            executeTask: async (options: { issueRef: unknown; reasoningLevel?: string }) => {
                capturedIssueRef = options.issueRef;
                capturedReasoningLevel = options.reasoningLevel;
                return {
                    success: true,
                    modelUsed: 'claude-sonnet-test',
                    reasoningLevel: 'ultracode',
                    executionTimeMs: 12,
                    summary: 'done',
                    conversationLog: [],
                };
            },
        };

        t.mock.method(registry, 'ensureInitialized', async () => undefined);
        t.mock.method(registry, 'getDefaultAgent', () => agent);
        t.mock.method(registry, 'getAgentByAlias', () => agent);

        const stateManager = {
            updateTaskState: async () => undefined,
            updateHistoryMetadata: async () => undefined,
            getTaskState: async () => null,
        };

        const result = await resolveAndExecuteAgent({
            llm: null,
            worktreePath: '/tmp/worktree',
            branchName: 'feature',
            prompt: 'Fix the PR',
            pullRequestNumber: 1705,
            repoOwner: 'integry',
            repoName: 'propr',
            taskId: 'task-pr-followup',
            stateManager: stateManager as never,
            correlatedLogger: logger as never,
            githubToken: 'token',
            redisClient: { set: async () => undefined, eval: async () => 1 } as never,
            reasoningLevel: 'ultracode',
        });

        assert.strictEqual(result.claudeResult.success, true);
        assert.strictEqual(result.claudeResult.reasoningLevel, 'ultracode');
        assert.strictEqual(capturedReasoningLevel, 'ultracode');
        assert.deepStrictEqual(capturedIssueRef, {
            number: 1705,
            repoOwner: 'integry',
            repoName: 'propr',
        });
    });
});

describe('PR follow-up repository validation reports', () => {
    for (const repositoryValidation of [
        '### Repository validation\n\n- npm test: Passed\n- npm run lint: Failed (exit 1)\n- npm run build: Timed out\n- npm run check: Not run (execution ended before validation)',
        undefined,
    ]) {
        test(`preserves ${repositoryValidation ? 'observed validation results' : 'absent validation'} through execution and both completion branches`, async (t) => {
            const registry = AgentRegistry.getInstance();
            const agent = {
                config: { alias: 'claude', type: 'claude', enabled: true, defaultModel: 'claude-sonnet-test' },
                executeTask: async () => ({
                    success: true,
                    modelUsed: 'claude-sonnet-test',
                    executionTimeMs: 12,
                    summary: 'Checked the requested follow-up.',
                    conversationLog: [],
                    repositoryValidation,
                }),
            };
            t.mock.method(registry, 'ensureInitialized', async () => undefined);
            t.mock.method(registry, 'getDefaultAgent', () => agent);
            t.mock.method(registry, 'getAgentByAlias', () => agent);

            const { claudeResult } = await resolveAndExecuteAgent({
                llm: null,
                worktreePath: '/tmp/worktree',
                branchName: 'feature',
                prompt: 'Fix the PR',
                pullRequestNumber: 2663,
                repoOwner: 'integry',
                repoName: 'propr',
                taskId: 'task-pr-validation',
                stateManager: {
                    updateTaskState: async () => undefined,
                    updateHistoryMetadata: async () => undefined,
                    getTaskState: async () => null,
                } as never,
                correlatedLogger: logger as never,
                githubToken: 'token',
                redisClient: { set: async () => undefined, eval: async () => 1 } as never,
            });

            assert.strictEqual(claudeResult.repositoryValidation, repositoryValidation);
            for (const commitResult of [{ commitHash: 'abcdef1234567' }, null]) {
                const comment = await buildCompletionComment(commitResult, [], {
                    changesSummary: claudeResult.summary!,
                    commitMessage: 'Fix requested behavior',
                    llm: 'claude-sonnet-test',
                    authorsText: '@example',
                }, claudeResult);
                if (repositoryValidation) {
                    assert.ok(comment.includes(repositoryValidation));
                    assert.strictEqual(comment.split('### Repository validation').length - 1, 1);
                } else {
                    assert.doesNotMatch(comment, /Repository validation/);
                }
            }
        });
    }

    test('bounds a report for a long accepted command in both completion branches', async () => {
        const { buildRepositoryValidationReport, REPOSITORY_VALIDATION_REPORT_MAX_LENGTH } = await import('@propr/core');
        const command = ': #' + 'a'.repeat(75_000);
        for (const status of ['Passed', 'Failed (exit 1)', 'Not run (execution ended before validation)']) {
            const repositoryValidation = buildRepositoryValidationReport([{ command, status }, { command: 'npm test', status: 'Passed' }]);
            assert.ok(repositoryValidation.length <= REPOSITORY_VALIDATION_REPORT_MAX_LENGTH);
            for (const commitResult of [{ commitHash: 'abcdef1234567' }, null]) {
                const comment = await buildCompletionComment(commitResult, [], {
                    changesSummary: 'Checked the requested follow-up.',
                    commitMessage: 'Fix requested behavior',
                    llm: 'claude-sonnet-test',
                    authorsText: '@example',
                }, { success: true, summary: 'Checked the requested follow-up.', repositoryValidation } as never);
                assert.ok(comment.length < 65_536, `completion comment has ${comment.length} characters`);
                assert.match(comment, new RegExp(`- \\[1\\] : #a+…: ${status.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
                assert.match(comment, /- \[2\] npm test: Passed/);
            }
        }
    });
});


test('PR follow-ups carry the structured validation result and record it on the task timeline', async (t) => {
    const registry = AgentRegistry.getInstance();
    const repositoryValidationResult = {
        overall: 'failed', commands: [{ index: 0, command: 'npm test', status: 'failed', exitCode: 1, verified: true }],
    };
    const agent = {
        config: { alias: 'claude', type: 'claude', enabled: true, defaultModel: 'claude-sonnet-test' },
        executeTask: async () => ({
            success: true, modelUsed: 'claude-sonnet-test', executionTimeMs: 1, summary: 'done', conversationLog: [],
            repositoryValidation: '### Repository validation\n\n- [1] npm test: Failed (exit 1)', repositoryValidationResult,
        }),
    };
    t.mock.method(registry, 'ensureInitialized', async () => undefined);
    t.mock.method(registry, 'getDefaultAgent', () => agent);
    t.mock.method(registry, 'getAgentByAlias', () => agent);
    validationEvents.length = 0;
    const { claudeResult } = await resolveAndExecuteAgent({
        llm: null, worktreePath: '/tmp/worktree', branchName: 'feature', prompt: 'Fix the PR',
        pullRequestNumber: 2663, repoOwner: 'integry', repoName: 'propr', taskId: 'task-pr-structured', applyRepositoryWorkflow: true,
        stateManager: { updateTaskState: async () => undefined, getTaskState: async () => ({ state: 'processing' }) } as never,
        correlatedLogger: logger as never, githubToken: 'token', redisClient: { eval: async () => 1 } as never,
    });
    assert.deepStrictEqual(claudeResult.repositoryValidationResult, repositoryValidationResult);
    assert.deepStrictEqual(validationEvents, [{ taskId: 'task-pr-structured', result: repositoryValidationResult }]);
});

test('out-of-scope executions with terminal task IDs bypass workflow admission and cancellation', async (t) => {
    const registry = AgentRegistry.getInstance();
    let executions = 0;
    const agent = {
        config: { alias: 'claude', type: 'claude', enabled: true, defaultModel: 'claude-sonnet-test' },
        executeTask: async () => {
            executions++;
            return { success: true, modelUsed: 'test', executionTimeMs: 1, summary: 'done', conversationLog: [] };
        },
    };
    t.mock.method(registry, 'ensureInitialized', async () => undefined);
    t.mock.method(registry, 'getDefaultAgent', () => agent);
    t.mock.method(registry, 'getAgentByAlias', () => agent);
    for (const state of ['completed', 'failed', 'cancelled']) {
        let stateReads = 0;
        const params = {
            llm: null, worktreePath: '/tmp/worktree', branchName: 'feature', prompt: 'Resolve conflicts',
            pullRequestNumber: 2663, repoOwner: 'integry', repoName: 'propr', taskId: `original-${state}`,
            stateManager: { getTaskState: async () => { stateReads++; return { state }; } } as never,
            correlatedLogger: logger as never, githubToken: 'token',
            redisClient: { eval: async () => assert.fail('out-of-scope caller entered repository slot') } as never,
        };
        networkPolicyRuns.length = 0;
        assert.equal((await resolveAndExecuteAgent(params)).claudeResult.success, true);
        assert.equal(stateReads, 0);
        assert.deepEqual(networkPolicyRuns, [{ taskId: `original-${state}`, workflow: undefined }], 'outside the workflow the agent still runs under the network policy');
        await assert.rejects(resolveAndExecuteAgent({ ...params, applyRepositoryWorkflow: true }), /Task ended/);
    }
    assert.equal(executions, 3);
});

test('follow-up persists the resolved route before the agent executes', async t => {
    const registry = AgentRegistry.getInstance();
    const events: string[] = [];
    const agent = {
        config: { alias: 'codex', type: 'codex', enabled: true, defaultModel: 'gpt-6-astra', supportedModels: ['gpt-6-astra'] },
        executeTask: async (options: { model: string }) => {
            assert.equal(options.model, 'gpt-6-astra');
            events.push('execute');
            return { success: true, modelUsed: options.model, executionTimeMs: 1, summary: 'done', conversationLog: [] };
        },
    };
    t.mock.method(registry, 'ensureInitialized', async () => undefined);
    t.mock.method(registry, 'getDefaultAgent', () => agent);
    t.mock.method(registry, 'getAgentByAlias', () => agent);
    t.mock.method(registry, 'getAllAgents', () => [agent]);
    // No override uses the runtime selection; PR-inherited labels use the same persistence path.
    for (const llm of [null, 'codex:gpt-6-astra']) {
        await resolveAndExecuteAgent({
            llm, worktreePath: '/tmp/worktree', branchName: 'followup', prompt: 'Fix the PR',
            pullRequestNumber: 7, repoOwner: 'acme', repoName: 'widget', taskId: 'followup', applyRepositoryWorkflow: true,
            stateManager: {
                getTaskState: async () => ({ state: 'processing' }),
                updateTaskState: async (_id: string, state: string, update: { historyMetadata: unknown }) => {
                    assert.equal(state, 'processing');
                    assert.deepEqual(update.historyMetadata, { model: 'gpt-6-astra', executionRouting: { model: 'gpt-6-astra', agentAlias: 'codex' } });
                    events.push('persist');
                },
            } as never,
            correlatedLogger: logger as never, githubToken: 'token', redisClient: {} as never,
        });
    }
    assert.deepEqual(events, ['persist', 'execute', 'persist', 'execute']);
});

test('a follow-up launch is refused when the agent would run on a runtime other than the one its handoff recorded', async t => {
    const registry = AgentRegistry.getInstance();
    let executions = 0;
    const agent = {
        config: { alias: 'claude', type: 'claude', enabled: true, defaultModel: 'claude-sonnet-test', runtime: 'fly-machines' },
        executeTask: async () => {
            executions++;
            return { success: true, modelUsed: 'test', executionTimeMs: 1, summary: 'done', conversationLog: [] };
        },
    };
    t.mock.method(registry, 'ensureInitialized', async () => undefined);
    t.mock.method(registry, 'getDefaultAgent', () => agent);
    t.mock.method(registry, 'getAgentByAlias', () => agent);
    const params = {
        llm: null, worktreePath: '/tmp/worktree', branchName: 'feature', prompt: 'Fix the PR',
        pullRequestNumber: 7, repoOwner: 'acme', repoName: 'widget', taskId: 'task-runtime',
        stateManager: { getTaskState: async () => ({ state: 'processing' }) } as never,
        correlatedLogger: logger as never, githubToken: 'token', redisClient: {} as never,
    };
    // The handoff recorded Docker, but the agent was reconfigured to Fly Machines before launch.
    await assert.rejects(resolveAndExecuteAgent({ ...params, expectedRuntime: 'docker' }), /would launch on runtime "fly-machines", not the recorded "docker"/);
    assert.equal(executions, 0, 'no agent runs on an unrecorded runtime');
    assert.equal((await resolveAndExecuteAgent({ ...params, expectedRuntime: 'fly-machines' })).claudeResult.success, true);
    assert.equal(executions, 1);
});
