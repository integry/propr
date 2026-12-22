import { after, afterEach, beforeEach, describe, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import type { Request, Response } from 'express';

process.env.NODE_ENV = 'test';

// Route-level coverage for the default-path branch of OpenCode model discovery:
// the saved agent keeps `~/.config/opencode` and only the launcher mapping varies.
import type { AgentConfig } from '@propr/core';

const actualCore = await import('@propr/core');
let effectiveRuntime = 'docker';
let dockerFailure: (Error & { code?: string | number; stderr?: string }) | undefined;
const remoteCalls: Array<{ config: AgentConfig; stores: { config: string; data?: string }; signal?: AbortSignal }> = [];
let remoteFailure: Error | undefined;
mock.module('@propr/core', {
    namedExports: {
        ...actualCore,
        effectiveAgentRuntimeName: async () => effectiveRuntime,
        runRemoteOpenCodeModelProbe: async (config: AgentConfig, stores: { config: string; data?: string }, opts: { signal?: AbortSignal }) => {
            remoteCalls.push({ config, stores, signal: opts.signal });
            if (remoteFailure) throw remoteFailure;
            return ['opencode-openai/gpt-5.5'];
        },
        loadAgents: async () => [{
            id: 'opencode-1', type: 'opencode', alias: 'opencode', enabled: true,
            dockerImage: 'propr/agent:test', configPath: '~/.config/opencode', supportedModels: [],
        }],
    },
});
const dockerCalls: string[][] = [];
const actualChildProcess = await import('node:child_process');
mock.module('child_process', {
    namedExports: {
        ...actualChildProcess,
        execFile: (_command: string, args: string[], _options: unknown, callback: (error: Error | null, result: { stdout: string; stderr: string }) => void) => {
            dockerCalls.push(args);
            callback(dockerFailure ?? null, { stdout: 'openai/gpt-5.5\n', stderr: '' });
        },
    },
});
const remoteLoginModule = await import('../packages/api/services/agentLoginRemote.ts');
mock.module('../packages/api/services/agentLoginRemote.ts', {
    namedExports: { ...remoteLoginModule, localDockerAvailable: () => Boolean(process.env.DOCKER_HOST) },
});
const { createAgentRoutes } = await import('../packages/api/routes/agentRoutes.ts');

after(async () => {
    await actualCore.closeConnection();
});

const ENV_KEYS = [
    'HOME', 'PROPR_CONTAINERIZED', 'AGENT_DOCKER_IMAGE', 'OPENCODE_CONFIG_PATH', 'HOST_OPENCODE_XDG_DIR',
    'HOST_OPENCODE_DATA_DIR', 'OPENCODE_DATA_PATH', 'DOCKER_HOST',
] as const;
let previousEnv: Record<string, string | undefined>;

beforeEach(() => {
    previousEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
    for (const key of ENV_KEYS) delete process.env[key];
    process.env.HOME = '/root';
    process.env.PROPR_CONTAINERIZED = '1';
    process.env.AGENT_DOCKER_IMAGE = 'propr/agent:test';
    dockerCalls.length = 0;
    remoteCalls.length = 0;
    effectiveRuntime = 'docker';
    dockerFailure = undefined;
    remoteFailure = undefined;
});

afterEach(() => {
    for (const key of ENV_KEYS) {
        if (previousEnv[key] === undefined) delete process.env[key];
        else process.env[key] = previousEnv[key];
    }
});

type RouteLayer = { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: (req: Request, res: Response) => Promise<void> }> } };

async function discover(agentId: string | null = 'opencode-1'): Promise<{ statusCode: number; body: Record<string, unknown> | undefined }> {
    const { router } = createAgentRoutes() as unknown as { router: { stack: RouteLayer[] } };
    const route = router.stack.find(layer => layer.route?.path === '/opencode/models' && layer.route.methods.get)!.route!;
    const handler = route.stack[route.stack.length - 1].handle; // after the permission guard
    const res = {
        statusCode: 200,
        body: undefined as Record<string, unknown> | undefined,
        status(code: number) { this.statusCode = code; return this; },
        json(payload: Record<string, unknown>) { this.body = payload; return this; },
    };
    await handler({ query: agentId === null ? {} : { agentId } } as unknown as Request, res as unknown as Response);
    return res;
}

function mountSource(args: string[], target: string): string | undefined {
    return args.find((arg, index) => args[index - 1] === '-v' && arg.endsWith(`:${target}:rw`))?.split(':')[0];
}

describe('GET /api/agents/opencode/models default credential path', () => {
    test('HOST_OPENCODE_XDG_DIR alone maps the default config and its sibling data directory', async () => {
        process.env.HOST_OPENCODE_XDG_DIR = '/home/desktop-user/.config/opencode';

        const res = await discover();

        assert.equal(res.statusCode, 200);
        assert.deepEqual(res.body?.models, ['opencode-openai/gpt-5.5']);
        assert.equal(dockerCalls.length, 1);
        assert.equal(mountSource(dockerCalls[0], '/home/node/.config/opencode'), '/home/desktop-user/.config/opencode');
        assert.equal(mountSource(dockerCalls[0], '/home/node/.local/share/opencode'), '/home/desktop-user/.local/share/opencode');
    });

    test('an unmapped containerized default still reports the credential mapping when Docker is configured', async () => {
        process.env.DOCKER_HOST = 'unix:///propr-unit-test-docker.sock';
        const res = await discover();

        assert.equal(res.statusCode, 502);
        assert.match(String(res.body?.details), /no host mapping.*HOST_OPENCODE_XDG_DIR/);
        assert.equal(dockerCalls.length, 0);
    });
});

describe('GET /api/agents/opencode/models remote fallback', () => {
    for (const runtime of ['sprites', 'fly-machines']) {
        test(`uses ${runtime} and the same canonical stores as the saved agent login`, async () => {
            effectiveRuntime = runtime;
            process.env.HOST_OPENCODE_XDG_DIR = '/home/desktop-user/.config/opencode';
            process.env.HOST_OPENCODE_DATA_DIR = '/home/desktop-user/opencode-data';
            const res = await discover();
            assert.equal(res.statusCode, 200);
            assert.deepEqual(res.body?.models, ['opencode-openai/gpt-5.5']);
            assert.equal(dockerCalls.length, 0);
            assert.equal(remoteCalls.length, 1);
            assert.equal(remoteCalls[0].config.id, 'opencode-1');
            assert.equal(remoteCalls[0].config.runtime, runtime);
            assert.deepEqual(remoteCalls[0].stores, {
                config: '/home/desktop-user/.config/opencode', data: '/home/desktop-user/opencode-data',
            });
            assert.equal(remoteCalls[0].signal?.aborted, false);
        });
    }

    test('keeps local Docker on a host with a configured daemon, even if the agent selects a remote runtime', async () => {
        effectiveRuntime = 'fly-machines';
        process.env.DOCKER_HOST = 'unix:///propr-unit-test-docker.sock';
        process.env.HOST_OPENCODE_XDG_DIR = '/home/desktop-user/.config/opencode';
        assert.equal((await discover()).statusCode, 200);
        assert.equal(dockerCalls.length, 1);
        assert.equal(remoteCalls.length, 0);
    });

    test('falls back after the local Docker CLI reports that its daemon is unreachable', async () => {
        effectiveRuntime = 'sprites';
        process.env.DOCKER_HOST = 'unix:///propr-unit-test-docker.sock';
        process.env.HOST_OPENCODE_XDG_DIR = '/home/desktop-user/.config/opencode';
        dockerFailure = Object.assign(new Error('private Docker command detail'), {
            code: 125, stderr: 'Cannot connect to the Docker daemon at unix:///propr-unit-test-docker.sock',
        });
        assert.equal((await discover()).statusCode, 200);
        assert.equal(dockerCalls.length, 1);
        assert.equal(remoteCalls.length, 1);
    });

    test('does not fall back when the selected Docker daemon refuses permission', async () => {
        effectiveRuntime = 'fly-machines';
        process.env.DOCKER_HOST = 'unix:///propr-unit-test-docker.sock';
        process.env.HOST_OPENCODE_XDG_DIR = '/home/desktop-user/.config/opencode';
        dockerFailure = Object.assign(new Error('private Docker command detail'), {
            code: 125, stderr: 'error during connect: dial unix /propr-unit-test-docker.sock: connect: permission denied',
        });
        assert.equal((await discover()).statusCode, 502);
        assert.equal(dockerCalls.length, 1);
        assert.equal(remoteCalls.length, 0);
    });

    test('a provider command failure does not fall back or disclose native stderr', async () => {
        effectiveRuntime = 'sprites';
        process.env.DOCKER_HOST = 'unix:///propr-unit-test-docker.sock';
        process.env.HOST_OPENCODE_XDG_DIR = '/home/desktop-user/.config/opencode';
        dockerFailure = Object.assign(new Error('local-provider-private-value'), { code: 1, stderr: 'local-provider-private-value' });
        const res = await discover();
        assert.equal(res.statusCode, 502);
        assert.doesNotMatch(JSON.stringify(res.body), /local-provider-private-value/);
        assert.equal(remoteCalls.length, 0);
    });

    test('a native remote error returns a fixed public message', async () => {
        effectiveRuntime = 'fly-machines';
        process.env.HOST_OPENCODE_XDG_DIR = '/home/desktop-user/.config/opencode';
        remoteFailure = new Error('remote-provider-private-value');
        const res = await discover();
        assert.equal(res.statusCode, 502);
        assert.equal(res.body?.code, 'OPENCODE_MODEL_DISCOVERY_UNAVAILABLE');
        assert.doesNotMatch(JSON.stringify(res.body), /remote-provider-private-value/);
    });

    test('an unsaved draft never discovers through the saved agent’s remote store', async () => {
        effectiveRuntime = 'sprites';
        const res = await discover('not-a-saved-agent');
        assert.equal(res.statusCode, 409);
        assert.match(String(res.body?.error), /Save and sign in/);
        assert.equal(remoteCalls.length, 0);
        assert.equal(dockerCalls.length, 0);
    });

    test('an omitted agent ID never uses the first saved agent’s remote store', async () => {
        effectiveRuntime = 'sprites';
        const res = await discover(null);
        assert.equal(res.statusCode, 409);
        assert.equal(remoteCalls.length, 0);
        assert.equal(dockerCalls.length, 0);
    });

    test('without a Docker endpoint, remote runtime or host mapping, explains both recovery paths', async () => {
        const res = await discover();
        assert.equal(res.statusCode, 409);
        assert.equal(res.body?.code, 'OPENCODE_MODEL_DISCOVERY_UNAVAILABLE');
        assert.match(String(res.body?.error), /Docker endpoint.*credential path/);
        assert.match(String(res.body?.error), /configure Docker for a native database login/);
        assert.match(String(res.body?.error), /Sprites or Fly Machines.*file-based login/);
        assert.equal(dockerCalls.length, 0);
        assert.equal(remoteCalls.length, 0);
    });

    test('without either runtime, gives a readable unavailable reason rather than native Docker output', async () => {
        process.env.HOST_OPENCODE_XDG_DIR = '/home/desktop-user/.config/opencode';
        dockerFailure = Object.assign(new Error('docker not installed'), { code: 'ENOENT' });
        const res = await discover();
        assert.equal(res.statusCode, 409);
        assert.match(String(res.body?.error), /No local Docker daemon and no supported remote runtime/);
        assert.equal(remoteCalls.length, 0);
    });
});
