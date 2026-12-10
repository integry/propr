import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildPiRunSpec } from '../packages/core/src/agents/impl/utils/piDockerArgsBuilder.ts';
import { piGoalSessionCliArgs, preparePiGoalSession } from '../packages/core/src/agents/impl/utils/piGoalSession.ts';
import { GOAL_SESSION_CARRY_SCRIPT, REMOTE_GOAL_SESSION_DIR, REMOTE_GOAL_SESSION_SEED, stageRemoteGoalSession } from '../packages/core/src/agents/runtime/goalSessionState.ts';
import { unsupportedMount as unsupportedSpriteMount } from '../packages/core/src/agents/runtime/sprites/spritesRun.ts';
import { unsupportedFlyMount } from '../packages/core/src/agents/runtime/fly/launch.ts';
import type { AgentConfig } from '../packages/core/src/agents/types.ts';
import { closeConnection } from '../packages/core/src/db/connection.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-pi-remote-goal-'));
const worktreePath = path.join(root, 'worktree');
const configPath = path.join(root, 'pi-agent');
fs.mkdirSync(worktreePath);
fs.mkdirSync(configPath);
after(async () => {
    fs.rmSync(root, { recursive: true, force: true });
    await closeConnection();
});

const config: AgentConfig = {
    id: 'pi', type: 'pi', alias: 'pi', enabled: true, dockerImage: 'propr/agent:test', configPath, supportedModels: ['pi-openrouter/x'], defaultModel: 'pi-openrouter/x',
};

function remoteSpec(resume: boolean) {
    const sessions = path.join(root, resume ? 'sessions-resume' : 'sessions-new');
    const session = preparePiGoalSession('goal-1', undefined, sessions);
    if (resume) {
        fs.writeFileSync(path.join(session.hostDir, `2026-12-10_${session.sessionId}.jsonl`), '{"type":"session"}\n');
        Object.assign(session, preparePiGoalSession('goal-1', session.sessionId, sessions));
    }
    session.remote = stageRemoteGoalSession(session.hostDir, root);
    const { spec } = buildPiRunSpec({ config, worktreePath, configPath, modelName: 'pi-openrouter/x', issueNumber: 0, goalSession: session, gitMountArgs: [] }, 'gh-token');
    return { spec, session };
}

test('a remote Pi goal step carries its session instead of mounting the store', () => {
    const { spec, session } = remoteSpec(true);
    try {
        const binds = spec.mounts.filter(mount => mount.type === 'bind');
        assert.equal(binds.some(mount => mount.source === session.hostDir), false, 'the worker store is never mounted');
        const home = binds.find(mount => mount.target === REMOTE_GOAL_SESSION_DIR)!;
        assert.equal(home.purpose, 'runtime-home');
        assert.equal(home.source, session.remote!.outDir);
        const seed = binds.find(mount => mount.target === REMOTE_GOAL_SESSION_SEED)!;
        assert.deepEqual([seed.purpose, seed.readOnly, seed.source], ['prompt', true, session.remote!.seedPath]);
        // Remote runtimes stage a per-run copy of the credentials.
        assert.equal(binds.find(mount => mount.credentialStore)?.credentialStore?.perRun, true);
        // The workspace and git binds are replaced by the clone workspace transport before launch.
        for (const mount of binds.filter(item => !['workspace', 'git'].includes(item.purpose))) {
            assert.equal(unsupportedSpriteMount(mount), undefined, mount.target);
            assert.equal(unsupportedFlyMount(mount), undefined, mount.target);
        }
        assert.equal(spec.env.find(variable => variable.name === 'PROPR_PI_GOAL_SESSION_DIR')?.value, REMOTE_GOAL_SESSION_DIR);
        // The wrapper runs Pi; Pi opens the exact saved session in the run's session directory.
        assert.deepEqual(spec.args.slice(0, 6), ['/usr/bin/python3', '-I', '-c', GOAL_SESSION_CARRY_SCRIPT, REMOTE_GOAL_SESSION_DIR, REMOTE_GOAL_SESSION_SEED]);
        const pi = spec.args.slice(6);
        assert.equal(pi[0], 'pi');
        assert.deepEqual(pi.slice(pi.indexOf('--session-dir'), pi.indexOf('--session-dir') + 4), piGoalSessionCliArgs(session));
        assert.equal(pi[pi.indexOf('--session') + 1], `${REMOTE_GOAL_SESSION_DIR}/${session.resumeFile}`);
    } finally {
        session.remote?.cleanup();
    }
});

test('a first remote Pi goal step uploads no seed', () => {
    const { spec, session } = remoteSpec(false);
    try {
        assert.equal(session.remote!.seedPath, undefined);
        assert.equal(spec.mounts.some(mount => mount.type === 'bind' && mount.target === REMOTE_GOAL_SESSION_SEED), false);
        assert.equal(spec.args[spec.args.indexOf('--session-id') + 1], session.sessionId);
    } finally {
        session.remote?.cleanup();
    }
});

test('a Docker Pi goal keeps the mounted store and the direct credential mount', () => {
    const session = preparePiGoalSession('goal-docker', undefined, path.join(root, 'sessions-docker'));
    const { spec } = buildPiRunSpec({ config, worktreePath, configPath, modelName: 'pi-openrouter/x', issueNumber: 0, goalSession: session, gitMountArgs: [] }, 'gh-token');
    const binds = spec.mounts.filter(mount => mount.type === 'bind');
    assert.ok(binds.some(mount => mount.source === session.hostDir && mount.target === '/home/node/.propr-pi-goal-session'));
    assert.equal(binds.find(mount => mount.credentialStore)?.credentialStore?.perRun, false);
    assert.equal(spec.args[0], 'pi');
});
