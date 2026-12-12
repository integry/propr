import { mintedCloneToken } from '../../../test/fixtures/mintedCloneToken.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, test } from 'node:test';
import { AgentRunSpecBuilder, agentRunNetwork } from '../src/agents/runtime/agentRunSpec.js';
import type { AgentRunHandle, AgentRunResult, AgentRunSpec, AgentRuntime } from '../src/agents/runtime/types.js';
import { performConflictResolution, type ConflictResolverContext } from '../src/git/conflictResolution.js';
import { CloneWorkspaceTransport } from '../src/git/workspaceCloneTransport.js';
import { runWithWorkspaceTransport } from '../src/git/workspaceTransport.js';
import { WORKSPACE_RESULT_STATUS_FILE, WORKSPACE_TRANSPORT_RESULT_DIR } from '../src/git/workspaceTransportScript.js';

const MESSAGE = 'merge: resolve conflicts from main into feature\n\nAutomatically resolved merge conflicts.\n\nPR: #7';
const RESOLVED = 'export const greeting = "hello from the PR and main";\nexport const other = 1;\n';
const directories: string[] = [];

afterEach(() => {
    for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, {
        cwd, encoding: 'utf8',
        env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_NOSYSTEM: '1' },
    }).trimEnd();
}

interface Fixture { root: string; remote: string; worktree: string; prHead: string; baseHead: string }

/**
 * A bare "GitHub" remote where `main` and the PR branch `feature` changed the
 * same line (or, with `conflicting: false`, different files), and a worker
 * clone on `feature` whose origin is a GitHub URL, as clone mode requires.
 */
function fixture({ conflicting = true } = {}): Fixture {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-clone-conflict-'));
    directories.push(root);
    const remote = path.join(root, 'remote.git');
    git(root, 'init', '-q', '--bare', '-b', 'main', remote);
    const seed = path.join(root, 'seed');
    git(root, 'init', '-q', '-b', 'main', seed);
    fs.writeFileSync(path.join(seed, 'config.ts'), 'export const greeting = "hello";\nexport const other = 1;\n');
    git(seed, 'add', '-A');
    git(seed, 'commit', '-q', '-m', 'initial');
    git(seed, 'push', '-q', remote, 'main');
    git(seed, 'checkout', '-q', '-b', 'feature');
    fs.writeFileSync(path.join(seed, 'config.ts'), 'export const greeting = "hello from the PR";\nexport const other = 1;\n');
    git(seed, 'commit', '-q', '-am', 'pr change');
    git(seed, 'push', '-q', remote, 'feature');
    git(seed, 'checkout', '-q', 'main');
    if (conflicting) {
        fs.writeFileSync(path.join(seed, 'config.ts'), 'export const greeting = "hello from main";\nexport const other = 1;\n');
    } else {
        fs.writeFileSync(path.join(seed, 'other.ts'), 'export const fromMain = true;\n');
    }
    git(seed, 'add', '-A');
    git(seed, 'commit', '-q', '-m', 'base change');
    git(seed, 'push', '-q', remote, 'main');

    const worktree = path.join(root, 'worktree');
    git(root, 'clone', '-q', '--branch', 'feature', remote, worktree);
    git(worktree, 'remote', 'set-url', 'origin', 'https://github.com/acme/widgets.git');
    return { root, remote, worktree, prHead: git(remote, 'rev-parse', 'refs/heads/feature'), baseHead: git(remote, 'rev-parse', 'refs/heads/main') };
}

/**
 * A remote runtime without bind mounts (like Sprites or Fly Machines), stubbed:
 * instead of running the transport wrapper in a sandbox, it does what the
 * wrapper does in JS — clones the published base, runs the "agent" on that
 * checkout, commits a snapshot on top of the base and pushes it to the result ref.
 */
function stubRemoteRuntime(f: Fixture, agent: (checkout: string) => void): AgentRuntime & { runs: AgentRunSpec[] } {
    const runtime = {
        kind: 'stub-remote', runs: [] as AgentRunSpec[],
        capabilities: { supportsBindMounts: false, supportsRestrictedNetwork: false, supportsMcpPrivateNetwork: false, reattach: false, workspaceTransports: ['clone' as const] },
        start(spec: AgentRunSpec): AgentRunHandle {
            runtime.runs.push(spec);
            const clone = spec.workspace.clone!;
            assert.equal(spec.workspace.mode, 'clone');
            assert.ok(!spec.mounts.some(mount => mount.purpose === 'workspace' || mount.purpose === 'git'), 'the worktree is not mounted');
            const checkout = fs.mkdtempSync(path.join(f.root, 'sandbox-'));
            git(checkout, 'init', '-q');
            git(checkout, 'fetch', '-q', clone.remote, clone.baseRef);
            git(checkout, 'checkout', '-q', '-B', clone.branch, clone.baseCommit);
            agent(checkout);
            git(checkout, 'add', '-A');
            git(checkout, 'commit', '-q', '--allow-empty', '-m', 'snapshot');
            const snapshot = git(checkout, 'rev-parse', 'HEAD');
            git(checkout, 'push', '-q', clone.remote, `HEAD:${clone.resultRef}`);
            const result: AgentRunResult = { stdout: '', stderr: '', exitCode: 0, messageTimestamps: new Map() };
            return {
                spec, stdout: new PassThrough(), stderr: new PassThrough(),
                wait: async () => result,
                stop: async () => undefined,
                inspect: async () => ({ liveness: 'stopped', name: spec.name }),
                isAlive: async () => false,
                readFile: async file => file === path.posix.join(WORKSPACE_TRANSPORT_RESULT_DIR, WORKSPACE_RESULT_STATUS_FILE) ? Buffer.from(`pushed ${snapshot}\n`) : null,
            } as AgentRunHandle;
        },
    };
    return runtime;
}

function cloneTransport(f: Fixture): CloneWorkspaceTransport {
    return new CloneWorkspaceTransport({
        recordScope: async () => {}, mintToken: async () => mintedCloneToken('ghs_cloneConflictTestToken'),
        revokeToken: async () => undefined,
        workerToken: async () => undefined,
        remoteUrl: () => f.remote,
        createRunId: () => 'merge-run',
    });
}

function resolverSpec(worktree: string): AgentRunSpec {
    return new AgentRunSpecBuilder({
        agentType: 'claude', image: 'propr/agent:test', name: 'claude-merge-7', stdin: true, user: '0:0',
        network: agentRunNetwork('bridge'),
        workspace: { hostPath: worktree, containerPath: '/home/node/workspace', readOnly: false },
    }).workspaceMount().command('agent-cli').build();
}

/** Runs the resolver through the clone transport, as an agent on Sprites or Fly Machines does. */
function cloneResolver(f: Fixture, agent: (checkout: string) => void) {
    const runtime = stubRemoteRuntime(f, agent);
    const resolveConflicts = async (context: ConflictResolverContext) => {
        await runWithWorkspaceTransport(runtime, resolverSpec(context.worktreePath), {}, { transport: cloneTransport(f) });
        return 'resolved by the agent';
    };
    return { runtime, resolveConflicts };
}

function options(f: Fixture, resolveConflicts: (context: ConflictResolverContext) => Promise<string>, pushes: string[]) {
    return {
        worktreePath: f.worktree,
        baseBranch: 'main',
        branchName: 'feature',
        expectedHeadSha: f.prHead,
        // The worker's origin is a GitHub URL for the transport; the base and the PR head live in the local remote.
        merge: { baseRepoUrl: f.remote },
        commitMessage: MESSAGE,
        author: { name: 'propr-dev[bot]', email: 'bot@propr.dev' },
        resolveConflicts,
        push: async ({ worktreePath, headSha }: { worktreePath: string; headSha: string }) => {
            pushes.push(headSha);
            git(worktreePath, 'push', '-q', f.remote, `${headSha}:refs/heads/feature`);
        },
    };
}

test('clone transport: the resolver sees the conflict markers and the pushed head is a two-parent merge without markers', async () => {
    const f = fixture();
    const seen: string[] = [];
    const { runtime, resolveConflicts } = cloneResolver(f, checkout => {
        seen.push(fs.readFileSync(path.join(checkout, 'config.ts'), 'utf8'));
        fs.writeFileSync(path.join(checkout, 'config.ts'), RESOLVED);
    });
    const pushes: string[] = [];

    const outcome = await performConflictResolution(options(f, resolveConflicts, pushes));

    assert.equal(outcome.status, 'resolved');
    assert.equal(runtime.runs.length, 1);
    assert.match(seen[0], /^<<<<<<< /m, 'the sandbox checkout holds the conflicted file with its markers');
    assert.match(seen[0], /^>>>>>>> /m);

    const head = git(f.remote, 'rev-parse', 'refs/heads/feature');
    assert.deepEqual(pushes, [head]);
    assert.equal(outcome.status === 'resolved' && outcome.headSha, head);
    assert.deepEqual(git(f.remote, 'rev-list', '--parents', '-n', '1', head).split(' ').slice(1), [f.prHead, f.baseHead],
        'a two-parent merge of the previous PR head and the base; the temporary conflict commit is not in its history');
    assert.equal(git(f.remote, 'show', `${head}:config.ts`) + '\n', RESOLVED);
    assert.equal(git(f.remote, 'merge-base', f.baseHead, head), f.baseHead, 'the base is an ancestor');
    assert.equal(git(f.remote, 'log', '-1', '--format=%B', head).trim(), MESSAGE);
    assert.equal(git(f.remote, 'log', '-1', '--format=%an <%ae>', head), 'propr-dev[bot] <bot@propr.dev>');
    assert.equal(git(f.worktree, 'rev-parse', 'HEAD'), head);
    assert.equal(git(f.worktree, 'status', '--porcelain'), '');
    assert.equal(git(f.remote, 'for-each-ref', 'refs/propr'), '', 'the transport\'s temporary refs are gone');
});

test('clone transport: a merge without conflicts still works', async () => {
    const f = fixture({ conflicting: false });
    const { runtime, resolveConflicts } = cloneResolver(f, () => undefined);
    const pushes: string[] = [];

    const outcome = await performConflictResolution({ ...options(f, resolveConflicts, pushes), resolveCleanMerges: true });

    assert.equal(outcome.status, 'clean');
    assert.equal(runtime.runs.length, 1, 'the agent verified the clean merge through the clone transport');
    const head = git(f.remote, 'rev-parse', 'refs/heads/feature');
    assert.deepEqual(git(f.remote, 'rev-list', '--parents', '-n', '1', head).split(' ').slice(1), [f.prHead, f.baseHead]);
    assert.equal(git(f.remote, 'merge-base', f.baseHead, head), f.baseHead);
});

test('clone transport: a resolver that leaves markers yields unresolved and pushes nothing', async () => {
    const f = fixture();
    const { resolveConflicts } = cloneResolver(f, () => undefined);
    const pushes: string[] = [];

    const outcome = await performConflictResolution(options(f, resolveConflicts, pushes));

    assert.equal(outcome.status, 'unresolved');
    assert.ok(outcome.status === 'unresolved' && outcome.remainingMarkers.some(marker => marker.startsWith('config.ts:1:<<<<<<<')));
    assert.deepEqual(pushes, []);
    assert.equal(git(f.remote, 'rev-parse', 'refs/heads/feature'), f.prHead, 'the remote PR head is untouched');
    assert.equal(git(f.worktree, 'rev-parse', 'HEAD'), f.prHead, 'the worktree is back at the PR head');
    assert.equal(git(f.worktree, 'status', '--porcelain'), '');
    assert.throws(() => git(f.worktree, 'rev-parse', '--verify', '-q', 'MERGE_HEAD'));
});

const RUNTIME_OUTPUT = path.join('.propr', 'cache', 'build', 'state.json');

test('clone transport: generated runtime output is not published with the conflicted tree and is restored afterwards', async () => {
    const f = fixture();
    // Untracked and not ignored: `git add -A` would pick it up.
    fs.mkdirSync(path.join(f.worktree, path.dirname(RUNTIME_OUTPUT)), { recursive: true });
    fs.writeFileSync(path.join(f.worktree, RUNTIME_OUTPUT), '{"secret":"local runtime output"}\n');
    const published: string[][] = [];
    const { resolveConflicts } = cloneResolver(f, checkout => {
        published.push(git(checkout, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n'));
        assert.equal(fs.existsSync(path.join(checkout, RUNTIME_OUTPUT)), false, 'the resolver checkout has no runtime output');
        fs.writeFileSync(path.join(checkout, 'config.ts'), RESOLVED);
    });
    const pushes: string[] = [];

    const outcome = await performConflictResolution(options(f, resolveConflicts, pushes));

    assert.equal(outcome.status, 'resolved');
    assert.deepEqual(published, [['config.ts']], 'the published base tree carries only the conflicted tree, not .propr/cache');
    const head = git(f.remote, 'rev-parse', 'refs/heads/feature');
    assert.equal(git(f.remote, 'ls-tree', '-r', '--name-only', head), 'config.ts');
    assert.equal(fs.readFileSync(path.join(f.worktree, RUNTIME_OUTPUT), 'utf8'), '{"secret":"local runtime output"}\n', 'local runtime output is restored');
    assert.equal(git(f.worktree, 'status', '--porcelain', '--untracked-files=all'), `?? ${RUNTIME_OUTPUT}`);
});

test('clone transport: generated runtime output is restored when the resolver leaves markers', async () => {
    const f = fixture();
    fs.mkdirSync(path.join(f.worktree, path.dirname(RUNTIME_OUTPUT)), { recursive: true });
    fs.writeFileSync(path.join(f.worktree, RUNTIME_OUTPUT), 'kept\n');
    const { resolveConflicts } = cloneResolver(f, checkout => {
        assert.equal(fs.existsSync(path.join(checkout, RUNTIME_OUTPUT)), false);
    });
    const pushes: string[] = [];

    const outcome = await performConflictResolution(options(f, resolveConflicts, pushes));

    assert.equal(outcome.status, 'unresolved');
    assert.deepEqual(pushes, []);
    assert.equal(git(f.worktree, 'rev-parse', 'HEAD'), f.prHead);
    assert.equal(fs.readFileSync(path.join(f.worktree, RUNTIME_OUTPUT), 'utf8'), 'kept\n');
});

const NOTES = path.join('docs', 'notes.txt');

/** Local work the merge leaves alone: an untracked file outside generated runtime output that neither branch tracks. */
function writeLocalNotes(f: Fixture): void {
    fs.mkdirSync(path.join(f.worktree, path.dirname(NOTES)), { recursive: true });
    fs.writeFileSync(path.join(f.worktree, NOTES), 'my local notes\n');
}

test('clone transport: a pre-existing untracked file survives a resolver that throws', async () => {
    const f = fixture();
    writeLocalNotes(f);
    const pushes: string[] = [];
    const resolveConflicts = async (context: ConflictResolverContext) => {
        assert.equal(fs.existsSync(path.join(context.worktreePath, NOTES)), false, 'the local file is moved aside while resolving');
        assert.equal(git(context.worktreePath, 'ls-tree', '-r', '--name-only', 'HEAD'), 'config.ts', 'the temporary commit does not carry it');
        throw new Error('resolver crashed');
    };

    await assert.rejects(performConflictResolution(options(f, resolveConflicts, pushes)), /resolver crashed/);

    assert.deepEqual(pushes, []);
    assert.equal(git(f.worktree, 'rev-parse', 'HEAD'), f.prHead);
    assert.equal(fs.readFileSync(path.join(f.worktree, NOTES), 'utf8'), 'my local notes\n', 'the local file is restored');
    assert.equal(git(f.worktree, 'status', '--porcelain', '--untracked-files=all'), `?? ${NOTES}`);
});

test('clone transport: a pre-existing untracked file survives a resolver that leaves markers and is never published', async () => {
    const f = fixture();
    writeLocalNotes(f);
    const published: string[][] = [];
    const { resolveConflicts } = cloneResolver(f, checkout => {
        published.push(git(checkout, 'ls-tree', '-r', '--name-only', 'HEAD').split('\n'));
    });
    const pushes: string[] = [];

    const outcome = await performConflictResolution(options(f, resolveConflicts, pushes));

    assert.equal(outcome.status, 'unresolved');
    assert.deepEqual(published, [['config.ts']]);
    assert.equal(git(f.worktree, 'rev-parse', 'HEAD'), f.prHead);
    assert.equal(fs.readFileSync(path.join(f.worktree, NOTES), 'utf8'), 'my local notes\n');
});

test('clone transport: a pre-existing untracked file stays local after a successful resolution', async () => {
    const f = fixture();
    writeLocalNotes(f);
    const { resolveConflicts } = cloneResolver(f, checkout => {
        fs.writeFileSync(path.join(checkout, 'config.ts'), RESOLVED);
    });
    const pushes: string[] = [];

    const outcome = await performConflictResolution(options(f, resolveConflicts, pushes));

    assert.equal(outcome.status, 'resolved');
    const head = git(f.remote, 'rev-parse', 'refs/heads/feature');
    assert.equal(git(f.remote, 'ls-tree', '-r', '--name-only', head), 'config.ts');
    assert.equal(fs.readFileSync(path.join(f.worktree, NOTES), 'utf8'), 'my local notes\n');
    assert.equal(git(f.worktree, 'status', '--porcelain', '--untracked-files=all'), `?? ${NOTES}`);
});

test('clone transport: uncommitted changes to tracked files are refused on conflicts and kept', async () => {
    const f = fixture();
    // A tracked file the merge does not touch, modified locally.
    fs.writeFileSync(path.join(f.worktree, 'local.ts'), 'committed\n');
    git(f.worktree, 'add', 'local.ts');
    git(f.worktree, 'commit', '-q', '-m', 'local tracked file');
    const localHead = git(f.worktree, 'rev-parse', 'HEAD');
    fs.writeFileSync(path.join(f.worktree, 'local.ts'), 'uncommitted edit\n');
    let resolverCalls = 0;
    const pushes: string[] = [];

    await assert.rejects(
        performConflictResolution({ ...options(f, async () => { resolverCalls++; return ''; }, pushes), expectedHeadSha: localHead }),
        /uncommitted changes to tracked files \(local\.ts\)/,
    );

    assert.equal(resolverCalls, 0);
    assert.deepEqual(pushes, []);
    assert.equal(git(f.worktree, 'rev-parse', 'HEAD'), localHead);
    assert.throws(() => git(f.worktree, 'rev-parse', '--verify', '-q', 'MERGE_HEAD'));
    assert.equal(fs.readFileSync(path.join(f.worktree, 'local.ts'), 'utf8'), 'uncommitted edit\n');
});

test('clone transport: a staging failure after the temporary commit is dropped restores the PR head tree and index', async () => {
    const f = fixture();
    writeLocalNotes(f);
    const prConfig = fs.readFileSync(path.join(f.worktree, 'config.ts'), 'utf8');
    const pushes: string[] = [];
    const resolveConflicts = async (context: ConflictResolverContext) => {
        fs.writeFileSync(path.join(context.worktreePath, 'config.ts'), RESOLVED);
        // A nested repository without a commit (e.g. left by a scaffolding command): `git add -A` refuses it.
        git(context.worktreePath, 'init', '-q', 'scaffold');
        return '';
    };

    await assert.rejects(performConflictResolution(options(f, resolveConflicts, pushes)), /does not have a commit checked out/);

    assert.deepEqual(pushes, []);
    assert.equal(git(f.worktree, 'rev-parse', 'HEAD'), f.prHead);
    assert.throws(() => git(f.worktree, 'rev-parse', '--verify', '-q', 'MERGE_HEAD'));
    assert.equal(git(f.worktree, 'diff', '--cached', '--name-only'), '', 'no merge changes stay staged');
    assert.equal(git(f.worktree, 'status', '--porcelain', '--untracked-files=no'), '', 'tracked files match the PR head');
    assert.equal(fs.readFileSync(path.join(f.worktree, 'config.ts'), 'utf8'), prConfig);
    assert.equal(fs.readFileSync(path.join(f.worktree, NOTES), 'utf8'), 'my local notes\n', 'the relocated local file is restored');
});
