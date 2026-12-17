import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VibeAgent } from '../src/agents/impl/VibeAgent.js';
import { resolveDefaultAgentCpuLimit } from '../src/agents/agentContainerResources.js';
import { splitVibeCliArgs, writeVibePromptFile } from '../src/agents/impl/utils/vibeAgentHelpers.js';
import { db } from '../src/db/connection.js';
import type { AgentConfig } from '../src/agents/types.js';

type VibeAgentPrivate = {
    buildDockerArgs(params: {
        worktreePath: string;
        githubToken: string;
        issueNumber: number;
        mode?: 'execute' | 'analysis';
    }): string[];
    buildRunSpec(params: {
        worktreePath: string;
        githubToken: string;
        issueNumber: number;
        mode: 'analysis';
        remoteScratch: boolean;
        gitMountArgs: string[];
        mistralApiKey?: string;
    }): import('../src/agents/runtime/types.js').AgentRunSpec;
};

const originalVibeCliArgs = process.env.VIBE_CLI_ARGS;
const originalMistralApiKey = process.env.MISTRAL_API_KEY;
const originalVibePromptCacheDir = process.env.VIBE_PROMPT_CACHE_DIR;

after(async () => {
    if (originalVibeCliArgs === undefined) {
        delete process.env.VIBE_CLI_ARGS;
    } else {
        process.env.VIBE_CLI_ARGS = originalVibeCliArgs;
    }
    if (originalMistralApiKey === undefined) {
        delete process.env.MISTRAL_API_KEY;
    } else {
        process.env.MISTRAL_API_KEY = originalMistralApiKey;
    }
    if (originalVibePromptCacheDir === undefined) {
        delete process.env.VIBE_PROMPT_CACHE_DIR;
    } else {
        process.env.VIBE_PROMPT_CACHE_DIR = originalVibePromptCacheDir;
    }
    await db.destroy();
});

function createAgent(envVars?: Record<string, string>, configPath = '/tmp/missing-vibe-config', runtime?: string): VibeAgentPrivate {
    const config: AgentConfig = {
        id: 'vibe-test',
        type: 'vibe',
        alias: 'vibe-test',
        enabled: true,
        dockerImage: 'propr/agent:latest',
        configPath,
        runtime,
        supportedModels: ['mistral-medium-3.5'],
        envVars
    };
    return new VibeAgent(config) as unknown as VibeAgentPrivate;
}

test('Vibe Docker args use supported default CLI invocation', () => {
    delete process.env.VIBE_CLI_ARGS;
    process.env.MISTRAL_API_KEY = 'test-key';
    const args = createAgent().buildDockerArgs({
        worktreePath: process.cwd(),
        githubToken: 'token',
        issueNumber: 0,
        mode: 'analysis'
    });

    const imageIndex = args.indexOf('propr/agent:latest');
    assert.deepEqual(args.slice(imageIndex + 1), ['--output', 'json']);
    assert.equal(args.some(arg => arg.includes('propr-vibe-prompt.md')), false);

    const networkIndex = args.indexOf('--network');
    assert.ok(networkIndex !== -1);
    assert.equal(args[networkIndex + 1], 'bridge');
    assert.deepEqual(args.slice(1, 10), [
        '--init',
        '--memory', '6g', '--memory-swap', '6g',
        '--cpus', resolveDefaultAgentCpuLimit(), '--pids-limit', '512'
    ]);
});

test('Vibe Docker args honor VIBE_CLI_ARGS override', () => {
    process.env.VIBE_CLI_ARGS = 'vibe --output json "two words"';
    process.env.MISTRAL_API_KEY = 'test-key';
    const args = createAgent().buildDockerArgs({
        worktreePath: process.cwd(),
        githubToken: 'token',
        issueNumber: 0,
        mode: 'analysis'
    });

    const imageIndex = args.indexOf('propr/agent:latest');
    assert.deepEqual(args.slice(imageIndex + 1), ['vibe', '--output', 'json', 'two words']);
});

test('Vibe Docker args can read CLI override from agent env vars', () => {
    delete process.env.VIBE_CLI_ARGS;
    process.env.MISTRAL_API_KEY = 'test-key';
    const args = createAgent({ VIBE_CLI_ARGS: 'vibe --plain --output json' }).buildDockerArgs({
        worktreePath: process.cwd(),
        githubToken: 'token',
        issueNumber: 0,
        mode: 'analysis'
    });

    const imageIndex = args.indexOf('propr/agent:latest');
    assert.deepEqual(args.slice(imageIndex + 1), ['vibe', '--plain', '--output', 'json']);
});

test('Vibe CLI arg splitter handles quotes and escaped spaces', () => {
    assert.deepEqual(
        splitVibeCliArgs('vibe --flag "two words" escaped\\ value'),
        ['vibe', '--flag', 'two words', 'escaped value']
    );
    assert.throws(() => splitVibeCliArgs("vibe 'unterminated"), /unmatched quote/);
});

test('Vibe Docker args accept mounted Vibe config env file credentials', () => {
    delete process.env.MISTRAL_API_KEY;
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-config-'));
    try {
        fs.writeFileSync(path.join(configDir, 'config.toml'), 'active_model = "mistral-medium-3.5"\n');
        fs.writeFileSync(path.join(configDir, '.env'), 'MISTRAL_API_KEY=test-key\n', { mode: 0o600 });

        const args = createAgent(undefined, configDir).buildDockerArgs({
            worktreePath: process.cwd(),
            githubToken: 'token',
            issueNumber: 191
        });

        assert.ok(args.includes(`${configDir}:/home/node/.vibe:ro`));
    } finally {
        fs.rmSync(configDir, { recursive: true, force: true });
    }
});

test('Vibe prompt files are readable by spawned agent container user', () => {
    const promptCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-prompts-'));
    process.env.VIBE_PROMPT_CACHE_DIR = promptCacheDir;
    try {
        const promptPath = writeVibePromptFile('test prompt');
        const promptDir = path.dirname(promptPath);
        assert.equal(fs.statSync(promptDir).mode & 0o777, 0o755);
        assert.equal(fs.statSync(promptPath).mode & 0o777, 0o644);
    } finally {
        fs.rmSync(promptCacheDir, { recursive: true, force: true });
        delete process.env.VIBE_PROMPT_CACHE_DIR;
    }
});

test('Vibe diagnostics use mounted authentication and do not claim historical credential context', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-diagnostic-context-'));
    const previous = process.env.VIBE_CONFIG_PATH;
    try {
        fs.writeFileSync(path.join(root, 'credentials.json'), '{"api_key":"opaque-native-canary"}');
        process.env.VIBE_CONFIG_PATH = root;
        type ContextAgent = { diagnosticContext(root: string, apiKey: string, token: string): { authenticationRoot: string; nativeCredentialContextComplete: boolean; credentials: Record<string, string> } };
        const agent = createAgent() as unknown as ContextAgent;
        const context = agent.diagnosticContext('/fresh/runtime', 'opaque-api-canary', 'opaque-git-canary');
        assert.equal(context.authenticationRoot, root);
        assert.equal(context.nativeCredentialContextComplete, false);
        assert.equal(context.credentials.GITHUB_TOKEN, 'opaque-git-canary');
        process.env.VIBE_CONFIG_PATH = path.join(root, 'missing');
        const fresh = agent.diagnosticContext('/fresh/runtime', 'opaque-api-canary', 'opaque-git-canary');
        assert.equal(fresh.authenticationRoot, '/fresh/runtime');
        assert.equal(fresh.nativeCredentialContextComplete, true);
    } finally {
        if (previous === undefined) delete process.env.VIBE_CONFIG_PATH; else process.env.VIBE_CONFIG_PATH = previous;
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test('Vibe remote launch recommends a key or usable directory and preserves both fallback modes', t => {
    const env = ['PROPR_CONTAINERIZED', 'VIBE_CLI_ARGS', 'VIBE_CONFIG_PATH', 'HOST_VIBE_DIR', 'MISTRAL_API_KEY'] as const;
    const saved = env.map(name => process.env[name]);
    const worktreePath = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-vibe-remote-'));
    t.after(() => {
        env.forEach((name, index) => {
            if (saved[index] === undefined) delete process.env[name];
            else process.env[name] = saved[index];
        });
        fs.rmSync(worktreePath, { recursive: true, force: true });
    });
    for (const name of env) delete process.env[name];
    process.env.PROPR_CONTAINERIZED = '1';
    const options = { worktreePath, githubToken: '', issueNumber: 0, mode: 'analysis' as const, remoteScratch: true, gitMountArgs: [] };
    const usesConfig = (spec: import('../src/agents/runtime/types.js').AgentRunSpec) =>
        spec.mounts.some(mount => mount.type === 'bind' && mount.credentialStore?.provider === 'vibe');
    const remote = createAgent(undefined, '~/.vibe', 'sprites');
    assert.throws(() => remote.buildRunSpec(options), (error: Error) => {
        assert.match(error.message, /Sprites.*Mistral API key.*directory the worker can read/);
        assert.doesNotMatch(error.message, /managed .*login|HOST_VIBE_DIR/);
        return true;
    });
    assert.equal(usesConfig(createAgent({ MISTRAL_API_KEY: 'synthetic-agent-key' }, '~/.vibe', 'sprites').buildRunSpec(options)), false);
    assert.equal(usesConfig(remote.buildRunSpec({ ...options, mistralApiKey: 'synthetic-settings-key' })), false);
    process.env.MISTRAL_API_KEY = 'synthetic-environment-key';
    assert.equal(usesConfig(remote.buildRunSpec(options)), false);
    delete process.env.MISTRAL_API_KEY;
    process.env.VIBE_CONFIG_PATH = worktreePath;
    fs.writeFileSync(path.join(worktreePath, '.env'), 'MISTRAL_API_KEY=synthetic-mapped-key\n', { mode: 0o600 });
    assert.equal(usesConfig(remote.buildRunSpec(options)), true);
});
