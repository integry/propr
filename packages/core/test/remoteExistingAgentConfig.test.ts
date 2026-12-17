import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { getManagedAgentConfigPath } from '@propr/shared';
import type { AgentConfig } from '../src/agents/types.js';
import { buildOpenCodeRunSpec } from '../src/agents/impl/openCodeUtils.js';
import { checkRemoteRuntimeReadiness } from '../src/agents/runtime/remoteRuntimeReadiness.js';
import { DEFAULT_CONFIG_PATHS, resolveAgentLaunchConfigPath } from '../src/config/agentConfigPaths.js';
import { closeConnection } from '../src/db/connection.js';

after(closeConnection);

const opencode: AgentConfig = {
    id: 'fixture', alias: 'opencode', type: 'opencode', enabled: true, dockerImage: 'propr/agent:fixture',
    configPath: DEFAULT_CONFIG_PATHS.opencode, supportedModels: [],
};
const environment: NodeJS.ProcessEnv = {
    PROPR_CONTAINERIZED: '1', PROPR_SPRITES_TOKEN: 'synthetic-sprites-token',
    PROPR_FLY_API_TOKEN: 'synthetic-machines-token', PROPR_FLY_APP: 'fixture', PROPR_FLY_IMAGE: 'registry.fly.io/fixture:test',
};

for (const runtime of ['sprites', 'fly-machines']) {
    test(`${runtime} reports an unmapped portable config before the runtime probe`, async () => {
        let probes = 0;
        const list = async () => { probes++; return []; };
        const deps = { listSprites: list, machines: () => ({ list }), resolveFlyImage: async () => {} };
        for (const type of ['opencode', 'claude', 'codex', 'antigravity'] as const) {
            const result = await checkRemoteRuntimeReadiness({ ...opencode, type, configPath: DEFAULT_CONFIG_PATHS[type] }, runtime, environment, deps);
            assert.equal(result?.ready, false);
            assert.match(result?.error ?? '', /Use a ProPR-managed .* login/);
            assert.doesNotMatch(result?.error ?? '', /HOST_.*_DIR|restart/);
        }
        assert.equal(probes, 0);
        // Both existing worker paths and isolated ProPR stores can travel through the remote credential broker.
        for (const configPath of [opencode.configPath, '/fixture/custom-opencode', getManagedAgentConfigPath('fixture', 'opencode')]) {
            const result = await checkRemoteRuntimeReadiness({ ...opencode, configPath }, runtime,
                { ...environment, HOST_OPENCODE_XDG_DIR: '/fixture/mapped-opencode' }, deps);
            assert.equal(result?.ready, true);
        }
        for (const type of ['pi', 'vibe'] as const) {
            const result = await checkRemoteRuntimeReadiness({ ...opencode, type, configPath: DEFAULT_CONFIG_PATHS[type] }, runtime, environment, deps);
            assert.equal(result?.ready, true, 'optional credential stores must not suppress working API-key modes');
        }
        assert.equal(probes, 5);
    });
}

test('mapped remote paths and Docker diagnostics retain their existing behavior', () => {
    assert.equal(resolveAgentLaunchConfigPath({ ...opencode, runtime: 'sprites' }, undefined,
        { ...environment, HOST_OPENCODE_XDG_DIR: '/fixture/mapped-opencode' }), '/fixture/mapped-opencode');
    assert.equal(resolveAgentLaunchConfigPath({ ...opencode, runtime: 'sprites' }, undefined,
        { PROPR_CONTAINERIZED: '0', HOME: '/fixture/native-worker' }), '/fixture/native-worker/.config/opencode');
    assert.throws(() => resolveAgentLaunchConfigPath({ ...opencode, runtime: 'docker' }, undefined, environment), /HOST_OPENCODE_XDG_DIR/);
});

test('OpenCode task launch reports the remote remedy before preparing a credential directory', t => {
    const names = ['PROPR_CONTAINERIZED', 'HOST_OPENCODE_XDG_DIR', 'OPENCODE_CONFIG_PATH'] as const;
    const saved = names.map(name => process.env[name]);
    t.after(() => names.forEach((name, index) => {
        if (saved[index] === undefined) delete process.env[name];
        else process.env[name] = saved[index];
    }));
    process.env.PROPR_CONTAINERIZED = '1';
    delete process.env.HOST_OPENCODE_XDG_DIR;
    delete process.env.OPENCODE_CONFIG_PATH;
    let prepared = false;
    assert.throws(() => buildOpenCodeRunSpec({
        config: { ...opencode, runtime: 'sprites' }, worktreePath: '/fixture/worktree', githubToken: '', issueNumber: 1,
        ensureConfigPath: () => { prepared = true; },
    }), /Sprites.*Use a ProPR-managed OpenCode login/);
    assert.equal(prepared, false);
});
