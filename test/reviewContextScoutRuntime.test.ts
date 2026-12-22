import { after, test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildDockerArgs } from '../packages/core/src/agents/impl/utils/dockerArgsBuilder.js';
import { buildOpenCodeDockerArgs } from '../packages/core/src/agents/impl/openCodeUtils.js';
import { CodexAgent } from '../packages/core/src/agents/impl/CodexAgent.js';
import { VibeAgent } from '../packages/core/src/agents/impl/VibeAgent.js';
import { AntigravityAgent } from '../packages/core/src/agents/impl/AntigravityAgent.js';
import {
    buildAntigravityRepositoryScoutMcpConfig,
    buildAntigravityRepositoryScoutPermissions,
    buildCodexRepositoryScoutArgs,
    buildOpenCodeRepositoryScoutConfig,
    buildVibeRepositoryScoutConfig,
    REPOSITORY_SCOUT_CONTAINER_ROOT,
    REPOSITORY_SCOUT_PREFIXED_MCP_TOOLS,
} from '../packages/core/src/agents/impl/utils/repositoryScoutMcpServer.js';
import { closeConnection } from '../packages/core/src/db/connection.js';
import type { AgentConfig } from '../packages/core/src/agents/types.js';

after(async () => closeConnection());

const ensureGitRepositoryMock = mock.fn();
const ensureRepoClonedMock = mock.fn(async (_options?: Record<string, unknown>) => '/tmp/review-context-repository');
const createWorktreeFromExistingBranchMock = mock.fn(async (..._args: unknown[]) => ({ worktreePath: '/tmp' }));
let loadedSettings: Record<string, unknown> = {};
const loadSettingsMock = mock.fn(async () => loadedSettings);
const resolveLlmLabelMock = mock.fn(async (label: string) => {
    const [agentAlias, model] = label.split(':');
    return { agentAlias, model: model || label };
});
await mock.module('@propr/core', {
    namedExports: {
        createWorktreeFromExistingBranch: createWorktreeFromExistingBranchMock,
        ensureGitRepository: ensureGitRepositoryMock,
        ensureRepoCloned: ensureRepoClonedMock,
        getRepoUrl: mock.fn((repository: { repoOwner: string; repoName: string }) => `https://github.com/${repository.repoOwner}/${repository.repoName}.git`),
        cleanupWorktree: mock.fn(async () => {}),
        pushBranch: mock.fn(async () => ({ rebased: false })),
        createHooklessGit: mock.fn(() => ({ raw: async (args: string[]) => (args[0] === 'merge-base' ? args[1] : '') })),
        loadSettings: loadSettingsMock,
        resolveLlmLabel: resolveLlmLabelMock,
    },
});
const { gatherReviewContext, prepareRelatedReviewContext } = await import('../src/jobs/reviewContextScout.js');
const { loadReviewRuntimeSettings } = await import('../src/jobs/reviewRuntimeSettings.js');

async function runMcpServer(
    source: string,
    repositoryRoot: string,
    requests: Array<Record<string, unknown>>,
): Promise<Array<Record<string, unknown>>> {
    const child = spawn(process.execPath, ['-e', source], {
        env: { ...process.env, PROPR_SCOUT_REPOSITORY_ROOT: repositoryRoot },
        stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    for (const request of requests) child.stdin.write(`${JSON.stringify(request)}\n`);
    child.stdin.end();

    const exitCode = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
    });
    assert.equal(exitCode, 0, stderr);
    return stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
}

test('review settings preserve dedicated and fast scout candidates separately', async () => {
    loadedSettings = {
        pr_review_context_model: '',
        analysis_model_fast: 'fast:analysis-model',
    };
    const logger = { info: mock.fn(), warn: mock.fn(), error: mock.fn(), debug: mock.fn() };

    const settings = await loadReviewRuntimeSettings(logger as never);

    assert.equal(settings.reviewContextModel, '');
    assert.equal(settings.fastAnalysisModel, 'fast:analysis-model');
});

test('workers explicitly disable epic review proof on off or corrupt settings; absent defaults on', async () => {
    const logger = { warn() {} } as never;
    loadedSettings = {};
    assert.equal((await loadReviewRuntimeSettings(logger)).epicReviewSubPrCoverage, 'on');
    for (const value of ['off', null, 'unexpected']) {
        loadedSettings = { epic_review_sub_pr_coverage: value };
        assert.equal((await loadReviewRuntimeSettings(logger)).epicReviewSubPrCoverage, 'off');
    }
    loadedSettings = {};
});

test('review settings ignore the retired fast model environment variable when no persisted value exists', async () => {
    const previousFastModel = process.env.ANALYSIS_MODEL_FAST;
    loadedSettings = {};
    process.env.ANALYSIS_MODEL_FAST = 'env-fast:analysis-model';
    const logger = { info: mock.fn(), warn: mock.fn(), error: mock.fn(), debug: mock.fn() };

    try {
        const settings = await loadReviewRuntimeSettings(logger as never);

        assert.equal(settings.fastAnalysisModel, '');
    } finally {
        if (previousFastModel === undefined) delete process.env.ANALYSIS_MODEL_FAST;
        else process.env.ANALYSIS_MODEL_FAST = previousFastModel;
    }
});

test('context scout runs every supported agent with repository-confined inspection options', async () => {
    const root = await mkdtemp(join(tmpdir(), 'propr-review-scout-runtime-'));
    const logger = { info: mock.fn(), warn: mock.fn(), error: mock.fn(), debug: mock.fn() };

    for (const type of ['claude', 'codex', 'opencode', 'antigravity', 'vibe', 'pi'] as const) {
        let receivedOptions: Record<string, unknown> | undefined;
        const analyze = mock.fn(async (_prompt: string, options: Record<string, unknown>) => {
            receivedOptions = options;
            return {
                success: true,
                response: '{"references":[]}',
                modelUsed: `${type}-model`,
                executionTimeMs: 1,
            };
        });
        const result = await gatherReviewContext({
            agent: { config: { type, alias: `${type}-scout` }, analyze } as never,
            model: `${type}-model`,
            worktreePath: root,
            prDiff: '## src/changed.ts\n+changed',
            changedFiles: ['src/changed.ts'],
            originalTaskSpec: 'Keep review scope focused',
            pullRequestNumber: 1762,
            repoOwner: 'integry',
            repoName: 'propr',
            taskId: 'task-1',
            correlationId: 'correlation-1',
            correlatedLogger: logger as never,
        });

        assert.equal(result.context, '');
        assert.equal(analyze.mock.callCount(), 1);
        assert.equal(receivedOptions?.timeoutMs, 30 * 60 * 1000);
        assert.equal(receivedOptions?.readOnlyWorkspacePath, root);
        assert.equal(receivedOptions?.allowReadOnlyCommands, true);
        assert.equal(receivedOptions?.responseFormat, 'json');
    }
});

test('context scout considers dedicated, fast, and reviewer candidates before deterministic fallback', async () => {
    const logger = { info: mock.fn(), warn: mock.fn(), error: mock.fn(), debug: mock.fn() };
    const initialEnsureGitCalls = ensureGitRepositoryMock.mock.callCount();
    const initialResolveCalls = resolveLlmLabelMock.mock.callCount();
    const agents = new Map([
        ['dedicated', { config: { type: 'future-agent', alias: 'dedicated' }, analyze: mock.fn() }],
        ['fast', { config: { type: 'future-agent', alias: 'fast' }, analyze: mock.fn() }],
        ['reviewer', { config: { type: 'future-agent', alias: 'reviewer' }, analyze: mock.fn() }],
    ]);
    const getAgentByAlias = mock.fn((alias: string) => agents.get(alias));
    const result = await prepareRelatedReviewContext({
        registry: { getAgentByAlias } as never,
        fallbackAssignment: { agentAlias: 'reviewer', model: 'reviewer-model' },
        configuredModel: 'dedicated:context-model',
        fastAnalysisModel: 'fast:analysis-model',
        state: { localRepoPath: undefined, worktreeInfo: undefined },
        githubToken: 'github-secret',
        target: { branchName: 'feature', repoOwner: 'integry', repoName: 'propr', isFork: false },
        prDiff: 'diff',
        changedFiles: ['src/changed.ts'],
        originalTaskSpec: 'objective',
        pullRequestNumber: 1762,
        repoOwner: 'integry',
        repoName: 'propr',
        taskId: 'task-unsupported',
        correlationId: 'correlation-unsupported',
        correlatedLogger: logger as never,
    });

    assert.equal(result, '');
    assert.deepEqual(
        resolveLlmLabelMock.mock.calls.slice(initialResolveCalls).map(call => call.arguments[0]),
        ['dedicated:context-model', 'fast:analysis-model'],
    );
    assert.deepEqual(getAgentByAlias.mock.calls.map(call => call.arguments[0]), ['dedicated', 'fast', 'reviewer']);
    for (const agent of agents.values()) assert.equal(agent.analyze.mock.callCount(), 0);
    assert.equal(ensureGitRepositoryMock.mock.callCount(), initialEnsureGitCalls);
});

test('context scout continues after an unsafe route and an exhausted synthetic fallback', async () => {
    const logger = { info: mock.fn(), warn: mock.fn(), error: mock.fn(), debug: mock.fn() };
    const agents = new Map([
        ['dedicated', { config: { type: 'claude', alias: 'dedicated' }, analyze: mock.fn() }],
        ['unsafe', { config: { type: 'future-agent', alias: 'unsafe' }, analyze: mock.fn() }],
        ['fast', { config: { type: 'claude', alias: 'fast' }, analyze: mock.fn() }],
        ['reviewer', { config: { type: 'codex', alias: 'reviewer' }, analyze: mock.fn() }],
    ]);
    const reviewerAnalyze = mock.fn(async () => ({
        success: true,
        response: '{"references":[]}',
        modelUsed: 'reviewer-model',
        executionTimeMs: 1,
    }));
    const beginRoutingSession = mock.fn((routingOptions: { requestedAgentAlias: string }) => {
        if (routingOptions.requestedAgentAlias === 'dedicated') {
            return { select: mock.fn(async () => ({ physicalAgentAlias: 'unsafe', physicalModel: 'unsafe-model' })) };
        }
        if (routingOptions.requestedAgentAlias === 'fast') {
            return { select: mock.fn(async () => { throw new Error('synthetic pool exhausted'); }) };
        }
        return {
            select: mock.fn(async () => ({ physicalAgentAlias: 'reviewer', physicalModel: 'reviewer-model' })),
            analyze: reviewerAnalyze,
        };
    });

    const result = await prepareRelatedReviewContext({
        registry: {
            getAgentByAlias: (alias: string) => agents.get(alias),
            beginRoutingSession,
        } as never,
        fallbackAssignment: { agentAlias: 'reviewer', model: 'reviewer-model' },
        configuredModel: 'dedicated:context-model',
        fastAnalysisModel: 'fast:analysis-model',
        state: { localRepoPath: undefined, worktreeInfo: undefined },
        githubToken: 'github-secret',
        target: { branchName: 'feature', repoOwner: 'integry', repoName: 'propr', isFork: false },
        prDiff: 'diff',
        changedFiles: ['src/changed.ts'],
        originalTaskSpec: 'objective',
        pullRequestNumber: 1762,
        repoOwner: 'integry',
        repoName: 'propr',
        taskId: 'task-fallback',
        correlationId: 'correlation-fallback',
        correlatedLogger: logger as never,
    });

    assert.equal(result, '');
    assert.deepEqual(
        beginRoutingSession.mock.calls.map(call => call.arguments[0].requestedAgentAlias),
        ['dedicated', 'fast', 'reviewer'],
    );
    const eligibility = beginRoutingSession.mock.calls[0].arguments[0].physicalAgentEligibility as (agent: unknown) => boolean;
    assert.equal(eligibility(agents.get('reviewer')), true);
    assert.equal(eligibility(agents.get('unsafe')), false);
    assert.equal(reviewerAnalyze.mock.callCount(), 1);
});

test('context scout inspects the fork that owns a fork PR head', async () => {
    const logger = { info: mock.fn(), warn: mock.fn(), error: mock.fn(), debug: mock.fn() };
    const initialCloneCalls = ensureRepoClonedMock.mock.callCount();
    const initialWorktreeCalls = createWorktreeFromExistingBranchMock.mock.callCount();
    const analyze = mock.fn(async () => ({
        success: true,
        response: '{"references":[]}',
        modelUsed: 'reviewer-model',
        executionTimeMs: 1,
    }));
    const agents = new Map([['reviewer', { config: { type: 'claude', alias: 'reviewer' }, analyze }]]);
    const beginRoutingSession = mock.fn(() => ({
        select: mock.fn(async () => ({ physicalAgentAlias: 'reviewer', physicalModel: 'reviewer-model' })),
        analyze,
    }));

    const result = await prepareRelatedReviewContext({
        registry: { getAgentByAlias: (alias: string) => agents.get(alias), beginRoutingSession } as never,
        fallbackAssignment: { agentAlias: 'reviewer', model: 'reviewer-model' },
        configuredModel: '',
        fastAnalysisModel: '',
        state: { localRepoPath: undefined, worktreeInfo: undefined },
        githubToken: 'github-secret',
        // A same-named branch in the base repository would supply unrelated context.
        target: { branchName: 'feature', repoOwner: 'contributor', repoName: 'propr', isFork: true },
        prDiff: 'diff',
        changedFiles: ['src/changed.ts'],
        originalTaskSpec: 'objective',
        pullRequestNumber: 1762,
        repoOwner: 'integry',
        repoName: 'propr',
        taskId: 'task-fork',
        correlationId: 'correlation-fork',
        correlatedLogger: logger as never,
    });

    assert.equal(result, '');
    const cloneOptions = ensureRepoClonedMock.mock.calls[initialCloneCalls].arguments[0] as { owner: string; repoName: string };
    assert.equal(cloneOptions.owner, 'contributor');
    assert.equal(cloneOptions.repoName, 'propr');
    const worktreeArgs = createWorktreeFromExistingBranchMock.mock.calls[initialWorktreeCalls].arguments as [string, string, { owner: string; repoName: string }];
    assert.equal(worktreeArgs[1], 'feature');
    assert.equal(worktreeArgs[2].owner, 'contributor');
    assert.equal(worktreeArgs[2].repoName, 'propr');
});

test('Claude scout Docker args expose only the confined repository MCP tools', () => {
    const config: AgentConfig = {
        id: 'claude-scout',
        type: 'claude',
        alias: 'claude-scout',
        enabled: true,
        dockerImage: 'propr/agent:latest',
        configPath: '/tmp/claude-scout-config',
        supportedModels: ['claude-sonnet'],
        envVars: {
            GITHUB_TOKEN: 'config-secret',
            GH_ENTERPRISE_TOKEN: 'enterprise-secret',
            SAFE_CONFIG_VALUE: 'kept',
        },
    };
    const args = buildDockerArgs(config, 1000, {
        worktreePath: '/tmp/scout-worktree',
        githubToken: 'direct-secret',
        issueNumber: 0,
        tools: 'Read,Grep,Glob,Bash',
        environment: {
            GITHUB_APP_PRIVATE_KEY: 'private-key-secret',
            SAFE_RUNTIME_VALUE: 'kept',
        },
        readOnlyWorkspace: true,
        repositoryInspection: true,
    });

    assert.equal(args[args.indexOf('--tools') + 1], '');
    assert.ok(args.includes('--strict-mcp-config'));
    assert.ok(args.includes('--disable-slash-commands'));
    assert.equal(args[args.indexOf('--setting-sources') + 1], '');
    assert.equal(
        args[args.indexOf('--allowedTools') + 1],
        [
            'mcp__propr_repository__read_repository_file',
            'mcp__propr_repository__glob_repository_paths',
            'mcp__propr_repository__search_repository_text',
        ].join(','),
    );
    assert.ok(args.includes(`/tmp/scout-worktree:${REPOSITORY_SCOUT_CONTAINER_ROOT}:ro`));
    assert.ok(!args.some(arg => arg.startsWith('/tmp/git-processor:/tmp/git-processor:')));
    assert.ok(!args.some(arg => /^(?:GH|GITHUB)_.*(?:TOKEN|KEY|SECRET|PASSWORD|PAT|PRIVATE_KEY)=/.test(arg)));
    assert.ok(!args.some(arg => arg.includes('direct-secret')));
    assert.ok(!args.some(arg => arg.includes('config-secret')));
    assert.ok(!args.some(arg => arg.includes('enterprise-secret')));
    assert.ok(!args.some(arg => arg.includes('private-key-secret')));
    assert.ok(args.includes('SAFE_CONFIG_VALUE=kept'));
    assert.ok(args.includes('SAFE_RUNTIME_VALUE=kept'));

    const argsWithoutCallerTools = buildDockerArgs(config, 1000, {
        worktreePath: '/tmp/scout-worktree',
        githubToken: 'direct-secret',
        issueNumber: 0,
        readOnlyWorkspace: true,
    });
    assert.equal(argsWithoutCallerTools[argsWithoutCallerTools.indexOf('--tools') + 1], '');
    assert.equal(argsWithoutCallerTools.includes('--mcp-config'), false);
});

test('non-Claude scout configs deny native tools and expose only repository MCP tools', () => {
    const codexArgs = buildCodexRepositoryScoutArgs();
    assert.ok(codexArgs.includes('--ignore-user-config'));
    assert.ok(codexArgs.includes('--ignore-rules'));
    assert.ok(codexArgs.includes('features.shell_tool=false'));
    // Codex 0.175.0 exits on `-c` keys outside its frozen legacy list; under
    // `tools` it only accepts experimental_request_user_input, update_plan and
    // web_search, so the image viewer is switched off through `features`.
    assert.ok(codexArgs.includes('features.view_image=false'));
    assert.ok(!codexArgs.some(arg => arg.startsWith('tools.')));
    assert.ok(codexArgs.includes('approval_policy="never"'));
    assert.ok(codexArgs.some(arg => arg.includes(`PROPR_SCOUT_REPOSITORY_ROOT=${JSON.stringify(REPOSITORY_SCOUT_CONTAINER_ROOT)}`)));

    const openCodeConfig = JSON.parse(buildOpenCodeRepositoryScoutConfig(true)) as {
        permission: Record<string, string>;
        tools: Record<string, boolean>;
        mcp: Record<string, { environment: Record<string, string> }>;
    };
    assert.equal(openCodeConfig.permission['*'], 'deny');
    assert.equal(openCodeConfig.permission['propr_repository_*'], 'allow');
    assert.equal(openCodeConfig.tools['*'], false);
    assert.equal(openCodeConfig.tools['propr_repository_*'], true);
    assert.equal(openCodeConfig.mcp.propr_repository.environment.PROPR_SCOUT_REPOSITORY_ROOT, REPOSITORY_SCOUT_CONTAINER_ROOT);

    const vibeConfig = buildVibeRepositoryScoutConfig();
    for (const tool of REPOSITORY_SCOUT_PREFIXED_MCP_TOOLS) assert.match(vibeConfig, new RegExp(tool.split('_').slice(2).join('_')));
    assert.match(vibeConfig, /transport = "stdio"/);

    const antigravityMcp = JSON.parse(buildAntigravityRepositoryScoutMcpConfig()) as {
        mcpServers: Record<string, { env: Record<string, string> }>;
    };
    assert.equal(antigravityMcp.mcpServers.propr_repository.env.PROPR_SCOUT_REPOSITORY_ROOT, REPOSITORY_SCOUT_CONTAINER_ROOT);
    const antigravityPermissions = JSON.parse(buildAntigravityRepositoryScoutPermissions()) as {
        permissions: { allow: string[]; deny: string[] };
    };
    assert.deepEqual(antigravityPermissions.permissions.allow, ['mcp(propr_repository/*)']);
    assert.ok(antigravityPermissions.permissions.deny.includes('command(*)'));
    assert.ok(antigravityPermissions.permissions.deny.includes('read_file(*)'));
});

test('Antigravity scout permissions never pair an allow rule with an ask rule for the same target', () => {
    // From Antigravity CLI 1.6.2 an allow rule no longer overrides an ask rule
    // for the same target. The scout runs headless, where an ask cannot be
    // answered, so ProPR writes no ask rules and allows only its MCP server.
    const { permissions } = JSON.parse(buildAntigravityRepositoryScoutPermissions()) as {
        permissions: { allow: string[]; deny: string[]; ask: string[] };
    };
    assert.deepEqual(permissions.ask, []);
    for (const target of permissions.allow) {
        assert.equal(permissions.ask.includes(target), false, `${target} is both allowed and asked`);
        assert.equal(permissions.deny.includes(target), false, `${target} is both allowed and denied`);
    }
    // The allowed MCP namespace is not covered by any ask or deny wildcard either.
    assert.equal([...permissions.ask, ...permissions.deny].some(rule => rule.startsWith('mcp(')), false);
});

test('OpenCode scout Docker args use the inline deny-first config and isolated repository mount', () => {
    const config: AgentConfig = {
        id: 'opencode-scout', type: 'opencode', alias: 'opencode-scout', enabled: true,
        dockerImage: 'propr/agent:latest', configPath: '/tmp/opencode-scout-config', supportedModels: [],
        envVars: { GITHUB_TOKEN: 'config-secret', SAFE_VALUE: 'kept' },
    };
    const args = buildOpenCodeDockerArgs({
        config,
        worktreePath: '/tmp/scout-worktree',
        githubToken: 'direct-secret',
        issueNumber: 0,
        readOnlyWorkspace: true,
        repositoryInspection: true,
        configPath: '/tmp/opencode-scout-config',
        ensureConfigPath: () => undefined,
    });

    assert.ok(args.includes(`/tmp/scout-worktree:${REPOSITORY_SCOUT_CONTAINER_ROOT}:ro`));
    assert.ok(args.includes('OPENCODE_CONFIG_PROJECT_DISABLE=1'));
    assert.ok(args.includes('OPENCODE_CONFIG_DIR=/tmp/propr-opencode-scout-config'));
    assert.ok(args.includes('--auto'));
    assert.ok(!args.includes('--dangerously-skip-permissions'));
    assert.ok(!args.some(arg => arg.includes('direct-secret') || arg.includes('config-secret')));
    assert.ok(!args.some(arg => arg.startsWith('/tmp/git-processor:/tmp/git-processor:')));
    const inlineConfigArg = args.find(arg => arg.startsWith('OPENCODE_CONFIG_CONTENT='));
    assert.ok(inlineConfigArg);
    const inlineConfig = JSON.parse(inlineConfigArg.slice('OPENCODE_CONFIG_CONTENT='.length));
    assert.deepEqual(inlineConfig.permissions, [
        { action: '*', resource: '*', effect: 'deny' },
        { action: 'propr_repository_*', resource: '*', effect: 'allow' },
    ]);
    assert.equal(inlineConfig.mcp.servers.propr_repository.codemode, false);
});

test('Codex scout Docker args disable shell access and omit review credentials', async () => {
    const configPath = await mkdtemp(join(tmpdir(), 'propr-codex-scout-config-'));
    const config: AgentConfig = {
        id: 'codex-scout', type: 'codex', alias: 'codex-scout', enabled: true,
        dockerImage: 'propr/agent:latest', configPath, supportedModels: [],
        envVars: { GITHUB_TOKEN: 'config-secret', SAFE_VALUE: 'kept' },
    };
    try {
        const agent = new CodexAgent(config);
        const build = (agent as unknown as {
            buildDockerArgs: (params: Record<string, unknown>) => string[];
        }).buildDockerArgs.bind(agent);
        const args = build({
            worktreePath: '/tmp/scout-worktree', githubToken: 'direct-secret', issueNumber: 0,
            readOnlyWorkspace: true, repositoryInspection: true,
        });

        assert.ok(args.includes(`/tmp/scout-worktree:${REPOSITORY_SCOUT_CONTAINER_ROOT}:ro`));
        assert.ok(args.includes('features.shell_tool=false'));
        assert.ok(args.includes('--ignore-user-config'));
        assert.ok(!args.includes('--dangerously-bypass-approvals-and-sandbox'));
        assert.ok(!args.some(arg => arg.includes('direct-secret') || arg.includes('config-secret')));
        assert.ok(!args.some(arg => arg.startsWith('/tmp/git-processor:/tmp/git-processor:')));
    } finally {
        await rm(configPath, { recursive: true, force: true });
    }
});

test('Vibe scout Docker args allowlist only the prefixed repository MCP tools', () => {
    const config: AgentConfig = {
        id: 'vibe-scout', type: 'vibe', alias: 'vibe-scout', enabled: true,
        dockerImage: 'propr/agent:latest', configPath: '/tmp/vibe-scout-config', supportedModels: [],
        envVars: { MISTRAL_API_KEY: 'mistral-secret', GITHUB_TOKEN: 'config-secret', SAFE_VALUE: 'kept' },
    };
    const agent = new VibeAgent(config);
    const build = (agent as unknown as {
        buildDockerArgs: (params: Record<string, unknown>) => string[];
    }).buildDockerArgs.bind(agent);
    const args = build({
        worktreePath: '/tmp/scout-worktree', githubToken: 'direct-secret', mistralApiKey: 'mistral-secret',
        issueNumber: 0, mode: 'analysis', repositoryInspection: true,
    });

    assert.ok(args.includes(`/tmp/scout-worktree:${REPOSITORY_SCOUT_CONTAINER_ROOT}:ro`));
    for (const tool of REPOSITORY_SCOUT_PREFIXED_MCP_TOOLS) {
        const index = args.indexOf('--enabled-tools');
        assert.ok(args.includes(tool));
        assert.ok(index >= 0);
    }
    assert.ok(args.some(arg => arg.startsWith('PROPR_REPOSITORY_SCOUT_VIBE_CONFIG=')));
    assert.ok(!args.some(arg => arg.includes('direct-secret') || arg.includes('config-secret')));
});

test('Antigravity scout Docker args install deny-first permissions without bypass mode', () => {
    const config: AgentConfig = {
        id: 'antigravity-scout', type: 'antigravity', alias: 'antigravity-scout', enabled: true,
        dockerImage: 'propr/agent:latest', configPath: '/tmp/antigravity-scout-config', supportedModels: [],
        envVars: { GITHUB_TOKEN: 'config-secret', SAFE_VALUE: 'kept' },
    };
    const agent = new AntigravityAgent(config);
    const build = (agent as unknown as {
        buildDockerArgs: (params: Record<string, unknown>) => string[];
    }).buildDockerArgs.bind(agent);
    const args = build({
        worktreePath: '/tmp/scout-worktree', githubToken: 'direct-secret', issueNumber: 0,
        readOnlyWorkspace: true, repositoryInspection: true,
    });

    assert.ok(args.includes(`/tmp/scout-worktree:${REPOSITORY_SCOUT_CONTAINER_ROOT}:ro`));
    assert.ok(args.some(arg => arg.includes('agy --sandbox --disable-slash-commands "$@"')));
    assert.ok(!args.some(arg => arg.includes('--dangerously-skip-permissions')));
    assert.ok(args.some(arg => arg.startsWith('PROPR_REPOSITORY_SCOUT_ANTIGRAVITY_PERMISSIONS=')));
    assert.ok(args.some(arg => arg.startsWith('PROPR_REPOSITORY_SCOUT_ANTIGRAVITY_MCP_CONFIG=')));
    assert.ok(!args.some(arg => arg.includes('direct-secret') || arg.includes('config-secret')));
    assert.ok(!args.some(arg => arg.startsWith('/tmp/git-processor:/tmp/git-processor:')));
});

test('repository scout MCP tools are read-only and reject traversal and escaping symlinks', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'propr-review-scout-mcp-'));
    const repositoryRoot = join(tempRoot, 'repository');
    const outsideRoot = join(tempRoot, 'outside');
    await mkdir(join(repositoryRoot, 'src'), { recursive: true });
    await mkdir(outsideRoot);
    await writeFile(join(repositoryRoot, 'src', 'consumer.ts'), 'first line\nneedle call\n');
    await writeFile(join(outsideRoot, 'secret.txt'), 'outside secret\n');
    await symlink(outsideRoot, join(repositoryRoot, 'escape'));

    const config: AgentConfig = {
        id: 'claude-scout', type: 'claude', alias: 'claude-scout', enabled: true,
        dockerImage: 'propr/agent:latest', configPath: '/tmp/claude-scout-config', supportedModels: [],
    };
    const args = buildDockerArgs(config, 1000, {
        worktreePath: repositoryRoot,
        githubToken: '',
        issueNumber: 0,
        readOnlyWorkspace: true,
        repositoryInspection: true,
    });
    const mcpConfig = JSON.parse(args[args.indexOf('--mcp-config') + 1]) as {
        mcpServers: { propr_repository: { args: string[] } };
    };
    const source = mcpConfig.mcpServers.propr_repository.args[1];
    const call = (id: number, name: string, toolArgs: Record<string, unknown>) => ({
        jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: toolArgs },
    });
    const responses = await runMcpServer(source, repositoryRoot, [
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
        { jsonrpc: '2.0', id: 2, method: 'tools/list' },
        call(3, 'read_repository_file', { path: 'src/consumer.ts', startLine: 2, endLine: 2 }),
        call(4, 'read_repository_file', { path: '../outside/secret.txt' }),
        call(5, 'read_repository_file', { path: 'escape/secret.txt' }),
        call(6, 'glob_repository_paths', { pattern: '*.ts' }),
        call(7, 'search_repository_text', { query: 'needle', glob: '*.ts' }),
    ]);
    const byId = new Map(responses.map(response => [response.id, response]));
    const resultFor = (id: number) => byId.get(id)?.result as {
        content?: Array<{ text: string }>;
        isError?: boolean;
        tools?: Array<{
            name: string;
            annotations?: {
                readOnlyHint?: boolean;
                destructiveHint?: boolean;
                idempotentHint?: boolean;
                openWorldHint?: boolean;
            };
        }>;
    };

    assert.deepEqual(resultFor(2).tools?.map(tool => tool.name), [
        'read_repository_file', 'glob_repository_paths', 'search_repository_text',
    ]);
    for (const tool of resultFor(2).tools || []) {
        assert.deepEqual(tool.annotations, {
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
        });
    }
    assert.match(resultFor(3).content?.[0].text || '', /needle call/);
    assert.equal(resultFor(4).isError, true);
    assert.match(resultFor(4).content?.[0].text || '', /outside the repository/);
    assert.equal(resultFor(5).isError, true);
    assert.match(resultFor(5).content?.[0].text || '', /resolves outside the repository/);
    assert.match(resultFor(6).content?.[0].text || '', /src\/consumer\.ts/);
    assert.match(resultFor(7).content?.[0].text || '', /needle call/);
});
