import { test, beforeEach, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs-extra';
import path from 'node:path';
import os from 'node:os';
import knex from 'knex';
import { simpleGit, type SimpleGit } from 'simple-git';

// Use only fixture Git repositories and a fake Docker command. All production
// worktree records and storage-gate paths resolve inside this temporary tree.
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'propr-shared-mount-'));
process.env.GIT_CLONES_BASE_PATH = path.join(root, 'clones');
process.env.GIT_WORKTREES_BASE_PATH = path.join(root, 'worktrees');
process.env.GIT_CONFIG_GLOBAL = path.join(root, 'gitconfig');
process.env.PUSH_RESCUE_WORKTREE_RECORD_DIR = path.join(root, 'salvage-records');
const bin = path.join(root, 'bin');
await fs.ensureDir(bin);
await fs.writeFile(path.join(bin, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
const handoffDb = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
await handoffDb.schema.createTable('pr_followup_handoffs', table => {
    table.string('worktree_path'); table.string('status'); table.string('agent_runtime'); table.string('container_id');
});
await handoffDb.schema.createTable('system_configs', table => { table.string('key'); table.text('value'); });
await handoffDb.schema.createTable('tasks', table => { table.string('task_id'); table.string('repository'); });
await handoffDb.schema.createTable('task_history', table => {
    table.increments('history_id'); table.string('task_id'); table.string('state'); table.text('metadata');
});
await mock.module('../packages/core/src/db/connection.js', { namedExports: { db: handoffDb } });
const { cleanupWorktree } = await import('../packages/core/src/git/worktreeOperations.js');
const { sweepIdleWorktrees } = await import('../packages/core/src/git/worktreeReclaim.js');

let repo: string;
let git: SimpleGit;
let worktree: string;
let repoName: string;
let serial = 0;
beforeEach(async () => {
    await handoffDb('task_history').delete();
    await handoffDb('tasks').delete();
    await handoffDb('pr_followup_handoffs').delete();
    repoName = `repo-${++serial}`;
    repo = path.join(root, 'clones', 'owner', repoName);
    worktree = path.join(root, 'worktrees', 'owner', repoName, 'checkout');
    await fs.ensureDir(repo);
    git = simpleGit(repo);
    await git.init(['--initial-branch=main']);
    await git.addConfig('user.name', 'Fixture');
    await git.addConfig('user.email', 'fixture@example.com');
    await git.addConfig('commit.gpgsign', 'false');
    await fs.writeFile(path.join(repo, '.gitignore'), 'node_modules/\n');
    await fs.writeFile(path.join(repo, 'tracked'), 'ordinary fixture');
    await git.add('.').commit('initial');
});
after(async () => { await handoffDb.destroy(); await fs.remove(root); });

async function liveDockerTask() {
    await handoffDb('tasks').insert({ task_id: 'fixture-agent-task', repository: 'owner/other-repo' });
    await handoffDb('task_history').insert({ task_id: 'fixture-agent-task', state: 'processing', metadata: JSON.stringify({
        event: 'agent.runtime', agentRuntime: { agentAlias: 'fixture', agentType: 'claude', image: 'fixture' },
    }) });
}
async function finishedTask() {
    await fs.ensureDir(path.dirname(worktree));
    await git.raw(['worktree', 'add', '-b', 'task', worktree, 'main']);
    await fs.outputFile(path.join(worktree, 'node_modules', 'fixture', 'index.js'), 'module.exports = 1;');
}
const registered = async () => (await git.raw(['worktree', 'list', '--porcelain'])).includes(worktree);

const fixtureAgentLabels = { 'propr.task.id': 'fixture-agent-task', 'propr.task.attempt-generation': 'a'.repeat(64) };
const bindMount = (Source: string, Destination: string, readOnly: boolean) => ({
    Type: 'bind', Source, Destination, RW: !readOnly, Mode: readOnly ? 'ro' : 'rw', Propagation: 'rprivate',
});
const mountRow = (mounts: unknown[], labels: unknown = fixtureAgentLabels) => [['agent'], labels, mounts]
    .map(value => JSON.stringify(value)).join('\t');

async function sharedGitMountFixture(realActiveCheckout = true) {
    await finishedTask();
    await liveDockerTask();
    const storage = path.join(root, `shared-git-${serial}`, 'git-processor');
    const base = path.join(storage, 'worktrees');
    const moved = path.join(base, 'owner', repoName, 'checkout');
    await fs.ensureDir(path.dirname(moved));
    await git.raw(['worktree', 'move', worktree, moved]);
    worktree = moved;
    const active = path.join(base, 'owner', 'other-repo', 'active');
    await fs.ensureDir(path.dirname(active));
    if (realActiveCheckout) await git.raw(['worktree', 'add', '--detach', active, 'main']);
    else await fs.ensureDir(active);
    return { storage, base, active };
}

async function writeDockerMountFixture(row: string, laterRow?: string, threshold = 1) {
    const docker = path.join(bin, 'docker');
    const counter = path.join(root, `mount-snapshots-${serial}`);
    const emit = (value: string) => `cat <<'MOUNTS'\n${value}\nMOUNTS`;
    const inspect = laterRow ? `count=0
if [ -f '${counter}' ]; then read count < '${counter}'; fi
count=$((count + 1))
echo "$count" > '${counter}'
if [ "$count" -gt ${threshold} ]; then
${emit(laterRow)}
else
${emit(row)}
fi` : emit(row);
    await fs.writeFile(docker, `#!/bin/sh
if [ "$1" = ps ]; then echo fixture-container; else
${inspect}
fi
`, { mode: 0o755 });
    return async () => { await fs.writeFile(docker, '#!/bin/sh\nexit 0\n', { mode: 0o755 }); };
}

for (const cleanup of [true, false]) {
    for (const hostAlias of [false, true]) {
        test(`shared read-only agent Git mount permits ${cleanup ? 'job cleanup' : 'actual idle sweep'} of another checkout (host alias=${hostAlias})`, async () => {
            const { storage, base, active } = await sharedGitMountFixture();
            const previousBase = process.env.GIT_WORKTREES_BASE_PATH;
            process.env.GIT_WORKTREES_BASE_PATH = base;
            const hostStorage = hostAlias ? path.join('/fixture-host-mount', storage) : storage;
            const hostActive = path.join(hostStorage, path.relative(storage, active));
            const restoreDocker = await writeDockerMountFixture(mountRow([
                bindMount(hostStorage, '/tmp/git-processor', true),
                bindMount(hostActive, '/home/node/workspace', false),
                bindMount(path.join(hostActive, '.git'), '/home/node/workspace/.git', true),
            ]));
            try {
                const { worktreeMountSources } = await import('../packages/core/src/git/worktreeMounts.js');
                const { mountUsesWorktree } = await import('../packages/core/src/git/worktreeReclaim.js');
                const mounts = await worktreeMountSources();
                assert.ok(mounts.some(mount => mountUsesWorktree(mount, active, base)), 'the agent own checkout remains pinned');
                assert.ok(!mounts.some(mount => mountUsesWorktree(mount, worktree, base)), 'only its unrelated shared root is exempt');
                if (cleanup) await cleanupWorktree(repo, worktree, 'task');
                else {
                    const swept = await sweepIdleWorktrees({ minIdleHours: 1, now: Date.now() + 48 * 3_600_000,
                        worktreesBasePath: base, protectedPaths: async () => [], mountedPaths: () => worktreeMountSources() });
                    assert.ok(swept.removed.includes(worktree));
                    assert.ok(!swept.removed.includes(active));
                }
                assert.equal(await fs.pathExists(worktree), false);
                assert.equal(await fs.pathExists(active), true);
            } finally { process.env.GIT_WORKTREES_BASE_PATH = previousBase; await restoreDocker(); }
        });
    }
}

test('shared Git mount exemption rejects ambiguous identity, mount shape, paths and other overlapping mounts', async () => {
    const { storage, base, active } = await sharedGitMountFixture();
    const previousBase = process.env.GIT_WORKTREES_BASE_PATH;
    process.env.GIT_WORKTREES_BASE_PATH = base;
    const shared = bindMount(storage, '/tmp/git-processor', true);
    const workspace = bindMount(active, '/home/node/workspace', false);
    const alias = path.join('/fixture-host-mount', storage);
    const aliasWorkspace = bindMount(path.join(alias, path.relative(storage, active)), '/home/node/workspace', false);
    const { runningContainerMountSources } = await import('../packages/core/src/git/worktreeMounts.js');
    const { mountUsesWorktree } = await import('../packages/core/src/git/worktreeReclaim.js');
    const cases: Array<[string, unknown[], unknown?]> = [
        ['unidentified', [shared, workspace], null],
        ['task label alone', [shared, workspace], { 'propr.task.id': 'fixture' }],
        ['invalid generation', [shared, workspace], { ...fixtureAgentLabels, 'propr.task.attempt-generation': 'invalid' }],
        ['unrelated destination', [bindMount(storage, '/data', true), workspace]],
        ['read-write', [bindMount(storage, '/tmp/git-processor', false), workspace]],
        ['read-write host alias', [bindMount(alias, '/tmp/git-processor', false), aliasWorkspace]],
        ['unknown mode', [{ ...shared, RW: undefined }, workspace]],
        ['unknown type', [{ ...shared, Type: 'volume' }, workspace]],
        ['missing workspace', [shared]],
        ['duplicate workspace', [shared, workspace, bindMount(worktree, '/home/node/workspace', false)]],
        ['other ancestor', [shared, workspace, bindMount(path.dirname(storage), '/extra', true)]],
        ['other mapped ancestor', [bindMount(alias, '/tmp/git-processor', true), aliasWorkspace, bindMount(path.dirname(alias), '/extra', true)]],
        ['own workspace', [shared, bindMount(worktree, '/home/node/workspace', false)]],
        ['other child', [shared, workspace, bindMount(path.join(worktree, 'tracked'), '/extra', true)]],
        ['unresolved extra host source', [shared, workspace, bindMount(path.join(root, 'missing-extra-source'), '/extra', true)]],
        ['unknown extra mount type', [shared, workspace, { Source: path.join(root, 'unknown'), Destination: '/extra' }]],
        ['traversal spelling', [{ ...shared, Source: `${storage}/../git-processor` }, workspace]],
        ['unexpected root', [bindMount(path.dirname(storage), '/tmp/git-processor', true), workspace]],
    ];
    try {
        for (const [label, rows, labels] of cases) {
            const restore = await writeDockerMountFixture(mountRow(rows, labels === undefined ? fixtureAgentLabels : labels));
            try {
                const mounts = await runningContainerMountSources();
                assert.ok(mounts.some(mount => mountUsesWorktree(mount, worktree, base)), label);
                await cleanupWorktree(repo, worktree, 'task');
                assert.equal(await fs.pathExists(worktree), true, label);
                assert.equal(await registered(), true, label);
            } finally { await restore(); }
        }
        // A second bind outside the shared root can still resolve into a checkout.
        const externalAlias = path.join(root, `external-alias-${serial}`);
        await fs.symlink(worktree, externalAlias);
        const restoreAlias = await writeDockerMountFixture(mountRow([shared, workspace, bindMount(externalAlias, '/extra', true)]));
        try {
            await cleanupWorktree(repo, worktree, 'task');
            assert.equal(await fs.pathExists(worktree), true);
        } finally { await restoreAlias(); }
        // A syntactically valid separate workspace may resolve through a symlink.
        const symlink = path.join(base, 'owner', 'other-repo', 'alias');
        await fs.symlink(worktree, symlink);
        const restore = await writeDockerMountFixture(mountRow([shared, bindMount(symlink, '/home/node/workspace', false)]));
        try {
            await cleanupWorktree(repo, worktree, 'task');
            assert.equal(await fs.pathExists(worktree), true);
        } finally { await restore(); }
    } finally { process.env.GIT_WORKTREES_BASE_PATH = previousBase; }
});

for (const cleanup of [true, false]) {
    test(`shared read-only agent Git mount rechecks own workspace appearing after detach (${cleanup ? 'job' : 'sweep'})`, async () => {
        const { storage, base, active } = await sharedGitMountFixture(false);
        const previousBase = process.env.GIT_WORKTREES_BASE_PATH;
        process.env.GIT_WORKTREES_BASE_PATH = base;
        const shared = bindMount(storage, '/tmp/git-processor', true);
        const row = (workspace: string) => mountRow([shared, bindMount(workspace, '/home/node/workspace', false)]);
        // The second liveness pass sees the candidate actively bound.
        const restore = await writeDockerMountFixture(row(active), row(worktree), cleanup ? 1 : 2);
        try {
            const { worktreeMountSources } = await import('../packages/core/src/git/worktreeMounts.js');
            if (cleanup) await cleanupWorktree(repo, worktree, 'task');
            else await sweepIdleWorktrees({ minIdleHours: 1, now: Date.now() + 48 * 3_600_000, worktreesBasePath: base,
                protectedPaths: async () => [], mountedPaths: () => worktreeMountSources() });
            assert.equal(await fs.pathExists(worktree), true);
            assert.equal(await registered(), true);
        } finally { process.env.GIT_WORKTREES_BASE_PATH = previousBase; await restore(); }
    });
}



test('shared mount inspection tolerates a definite stopped container but not incomplete or mixed failures', async () => {
    const { storage, base, active } = await sharedGitMountFixture();
    const previousBase = process.env.GIT_WORKTREES_BASE_PATH;
    process.env.GIT_WORKTREES_BASE_PATH = base;
    const { runningContainerMountSources } = await import('../packages/core/src/git/worktreeMounts.js');
    const { mountUsesWorktree } = await import('../packages/core/src/git/worktreeReclaim.js');
    const row = mountRow([bindMount(storage, '/tmp/git-processor', true), bindMount(active, '/home/node/workspace', false)]);
    const inspect = (response: { exitCode: number; stdout: string; stderr: string }) =>
        runningContainerMountSources(async (_command, args) => args[0] === 'ps'
            ? { exitCode: 0, stdout: 'running-fixture\nstopped-fixture\n', stderr: '' } : response);
    try {
        const mounts = await inspect({ exitCode: 1, stdout: row, stderr: 'Error: No such object: stopped-fixture' });
        assert.ok(mounts.some(mount => mountUsesWorktree(mount, active, base)));
        assert.ok(!mounts.some(mount => mountUsesWorktree(mount, worktree, base)));
        await assert.rejects(inspect({ exitCode: 1, stdout: row, stderr: 'Error: No such object: stopped-fixture\npermission denied' }), /docker inspect failed/);
        await assert.rejects(inspect({ exitCode: 0, stdout: row, stderr: '' }), /incomplete mount information/);
        await assert.rejects(runningContainerMountSources(async (_command, args) => args[0] === 'ps'
            ? { exitCode: 0, stdout: 'running-fixture', stderr: '' }
            : { exitCode: null, stdout: '', stderr: 'Error: No such object: running-fixture' }), /docker inspect failed/);
    } finally { process.env.GIT_WORKTREES_BASE_PATH = previousBase; }
});

test('shared read-only agent Git mount cannot override durable references or dirty Git state', async () => {
    const { storage, base, active } = await sharedGitMountFixture();
    const previousBase = process.env.GIT_WORKTREES_BASE_PATH;
    process.env.GIT_WORKTREES_BASE_PATH = base;
    const restore = await writeDockerMountFixture(mountRow([
        bindMount(storage, '/tmp/git-processor', true), bindMount(active, '/home/node/workspace', false),
    ]));
    try {
        const { worktreeMountSources } = await import('../packages/core/src/git/worktreeMounts.js');
        const options = { minIdleHours: 1, now: Date.now() + 48 * 3_600_000, worktreesBasePath: base };
        await sweepIdleWorktrees({ ...options, protectedPaths: async () => [path.dirname(worktree)], mountedPaths: () => worktreeMountSources() });
        assert.equal(await fs.pathExists(worktree), true, 'durable repository reference still pins the checkout');
        await sweepIdleWorktrees({ ...options, protectedPaths: async () => [], mountedPaths: async () => [...await worktreeMountSources(), path.dirname(worktree)] });
        assert.equal(await fs.pathExists(worktree), true, 'a remote-runtime liveness path still pins it');
        await handoffDb('pr_followup_handoffs').insert({ worktree_path: worktree, status: 'active', agent_runtime: 'docker' });
        await cleanupWorktree(repo, worktree, 'task');
        assert.equal(await fs.pathExists(worktree), true, 'a durable handoff still pins it');
        await handoffDb('pr_followup_handoffs').delete();
        await fs.writeFile(path.join(worktree, 'ordinary-untracked.txt'), 'retain this synthetic local change');
        await cleanupWorktree(repo, worktree, 'task');
        assert.equal(await fs.readFile(path.join(worktree, 'ordinary-untracked.txt'), 'utf8'), 'retain this synthetic local change');
    } finally { process.env.GIT_WORKTREES_BASE_PATH = previousBase; await restore(); }
});
