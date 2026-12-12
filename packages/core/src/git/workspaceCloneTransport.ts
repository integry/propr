import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { SimpleGit } from 'simple-git';
import type { AgentRunHandle, AgentRunMount, AgentRunResult, AgentRunSpec, AgentRunWorkspaceClone } from '../agents/runtime/types.js';
import { getAuthenticatedOctokit, getGitHubInstallationToken } from '../auth/githubAuth.js';
import { revokeScopedGitHubToken, scopeFromGrant, freshScopedGrant, type MintedGitHubToken } from '../auth/githubTokenScope.js';
import { recordGitHubTokenScope } from '../auth/githubTokenScopeStore.js';
import { getExecutionAbortError } from '../claude/docker/dockerExecutionOwnership.js';
import logger from '../utils/logger.js';
import { createHooklessGit } from './hooklessGit.js';
import { configureGitAuthentication } from './repoBranching.js';
import { redactAuthenticatedGitUrl } from './redactGitUrl.js';
import { assertGitHubRepositoryIdentity } from './repositoryPaths.js';
import { WorkspaceTransportError, type PreparedWorkspace, type WorkspaceRunOutcome, type WorkspaceTransport } from './workspaceTransport.js';
import {
    WORKSPACE_RESULT_BUNDLE_FILE, WORKSPACE_RESULT_BUNDLE_REF, WORKSPACE_RESULT_STATUS_FILE, WORKSPACE_TRANSPORT_ENVIRONMENT,
    WORKSPACE_TRANSPORT_RESULT_DIR, WORKSPACE_TRANSPORT_SCRIPT, WORKSPACE_TRANSPORT_TOKEN_ENV, cloneRunStartsAsRoot,
} from './workspaceTransportScript.js';

/** Namespace of the temporary refs a clone-mode run uses on the repository. */
export const WORKSPACE_RUN_REF_PREFIX = 'refs/propr/runs';

export interface GitHubRepository { owner: string; repo: string }

export interface CloneWorkspaceTransportDependencies {
    /** A short-lived installation token scoped to this one repository. */
    mintToken(repository: GitHubRepository, access: 'read' | 'write'): Promise<MintedGitHubToken>;
    recordScope?: typeof recordGitHubTokenScope;
    revokeToken(token: string): Promise<void>;
    /** The worker's own token for publishing the base and fetching/deleting run refs; undefined for unauthenticated remotes. */
    workerToken(repository: GitHubRepository): Promise<string | undefined>;
    /** Credential-free URL both the worker and the sandbox use for the repository. */
    remoteUrl(repository: GitHubRepository): string;
    createRunId(spec: AgentRunSpec): string;
}

async function mintRepositoryToken(repository: GitHubRepository, access: 'read' | 'write'): Promise<MintedGitHubToken> {
    const octokit = await getAuthenticatedOctokit();
    const { data } = await octokit.request('GET /repos/{owner}/{repo}', { owner: repository.owner, repo: repository.repo });
    const auth = await freshScopedGrant(octokit, {
        repositoryIds: [data.id],
        permissions: { contents: access, metadata: 'read' },
    });
    try {
        const granted = auth.permissions ?? {};
        if (granted.contents !== access || Object.entries(granted).some(([key, value]) => !['contents', 'metadata'].includes(key) || (key === 'metadata' && value !== 'read'))) {
            throw new WorkspaceTransportError(`GitHub did not return a ${access} token scoped to ${repository.owner}/${repository.repo} contents; refusing to launch`);
        }
        const scope = await scopeFromGrant(auth, 'clone-transport', [{ id: data.id, fullName: data.full_name }]);
        return { token: auth.token, scope };
    } catch (error) {
        await revokeScopedGitHubToken(auth.token).catch(() => undefined);
        throw error;
    }
}

export const defaultCloneWorkspaceTransportDependencies: CloneWorkspaceTransportDependencies = {
    mintToken: mintRepositoryToken,
    revokeToken: revokeScopedGitHubToken,
    workerToken: () => getGitHubInstallationToken(),
    remoteUrl: ({ owner, repo }) => `https://github.com/${owner}/${repo}.git`,
    createRunId: spec => {
        const normalizedName = spec.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-');
        let start = 0;
        let end = normalizedName.length;
        while (start < end && normalizedName[start] === '-') start++;
        while (end > start && normalizedName[end - 1] === '-') end--;
        const prefix = normalizedName.slice(start, Math.min(end, start + 64)) || 'run';
        return `${prefix}-${randomBytes(4).toString('hex')}`;
    },
};

/** `owner/repo` of a GitHub remote URL (https or ssh, with or without credentials). */
export function parseGitHubRepository(url: string): GitHubRepository {
    const match = /^(?:https:\/\/(?:[^/@]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url.trim());
    if (!match) throw new WorkspaceTransportError(`Clone workspace transport needs a GitHub origin; found ${redactAuthenticatedGitUrl(url) || 'none'}`);
    assertGitHubRepositoryIdentity(match[1], match[2]);
    return { owner: match[1], repo: match[2] };
}

function isWithin(target: string, root: string): boolean {
    const relative = path.posix.relative(root, target);
    return relative === '' || (!relative.startsWith('..') && !path.posix.isAbsolute(relative));
}

/** Mounts that exposed the worker worktree or its git metadata; a clone-mode run gets neither. */
function isWorkspaceMount(mount: AgentRunMount, containerPath: string): boolean {
    return mount.purpose === 'workspace' || mount.purpose === 'git' || isWithin(mount.target, containerPath);
}

/** In bind mode the agent owns git only when its git metadata is mounted writable (orchestrated goals). */
function agentOwnsCommits(spec: AgentRunSpec): boolean {
    return spec.mounts.some(mount => mount.type === 'bind' && mount.purpose === 'git' && !mount.readOnly);
}

async function rev(git: SimpleGit, ref: string): Promise<string> {
    return (await git.raw(['rev-parse', '--verify', '-q', ref])).trim();
}

const execFileAsync = promisify(execFile);
const CARRIED_WORK_IDENTITY = { GIT_AUTHOR_NAME: 'ProPR', GIT_AUTHOR_EMAIL: 'propr@localhost', GIT_COMMITTER_NAME: 'ProPR', GIT_COMMITTER_EMAIL: 'propr@localhost' };

/**
 * A commit on top of `head` holding the worktree's uncommitted changes
 * (untracked files included, ignored ones not), built in a temporary index so
 * the worktree, its index and its branch are left as they are. Plumbing only:
 * no hook runs.
 */
async function carriedWorkCommit(worktree: string, head: string): Promise<string> {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'propr-carried-work-'));
    try {
        const env = { ...process.env, ...CARRIED_WORK_IDENTITY, GIT_INDEX_FILE: path.join(directory, 'index') };
        const git = async (...args: string[]) => (await execFileAsync('git', ['-c', 'core.hooksPath=/dev/null', '-C', worktree, ...args], { env, maxBuffer: 1024 * 1024 })).stdout.trim();
        await git('read-tree', head);
        await git('add', '-A', '.');
        const tree = await git('write-tree');
        return await git('commit-tree', tree, '-p', head, '-m', 'ProPR: uncommitted goal work carried into the run');
    } finally {
        await fs.rm(directory, { recursive: true, force: true });
    }
}

interface CloneRun {
    worktree: string;
    /** The worker worktree's HEAD; the clone's base unless uncommitted work is carried. */
    workerHead: string;
    /** Set when the clone's base is a commit carrying the worktree's uncommitted changes. */
    carried?: boolean;
    repository: GitHubRepository;
    remote: string;
    runId: string;
    clone: AgentRunWorkspaceClone;
    localRef: string;
    ownsCommits: boolean;
    token?: string;
    bundlePath?: string;
    /**
     * Where the run's result stands once {@link CloneWorkspaceTransport.complete} started:
     * `pending` until the snapshot is verified in the worker's local ref, `retrieved`
     * while only that local ref holds it, `applied` once it is in the worktree.
     * Cleanup deletes only copies that are no longer the last recoverable one.
     */
    result?: 'pending' | 'retrieved' | 'applied';
    /** What the sandbox reported in its status file (`pushed`, `bundle`, `failed`), when it was readable. */
    reportedState?: string;
    /**
     * The run's files were read and it left no bundle: the kept run holds no returnable
     * copy of the result, so cleanup releases it even while the result is `pending`
     * (a pooled Sprite would otherwise stay checked out; issue #4207).
     */
    sandboxEmpty?: boolean;
}

/**
 * Clone mode: the run clones the repository at the worker worktree's HEAD
 * (published to `refs/propr/runs/<runId>/base`) using a repository-scoped
 * token, and returns a snapshot commit on `refs/propr/runs/<runId>/result`
 * or, when it cannot push, as a bundle read through the runtime file API.
 * The worker applies the snapshot to its worktree as uncommitted changes (or,
 * when the agent owns git, moves the branch to the agent's commits), so the
 * normal commit/PR/review/follow-up flow continues unchanged.
 */
export class CloneWorkspaceTransport implements WorkspaceTransport {
    readonly mode = 'clone' as const;

    constructor(private readonly deps: CloneWorkspaceTransportDependencies = defaultCloneWorkspaceTransportDependencies) {}

    private async workerGit(run: Pick<CloneRun, 'worktree' | 'repository'>): Promise<SimpleGit> {
        const git = createHooklessGit(run.worktree);
        const token = await this.deps.workerToken(run.repository);
        if (token) configureGitAuthentication(git, token);
        return git;
    }

    async prepare(spec: AgentRunSpec, taskId?: string): Promise<PreparedWorkspace> {
        // A read-only workspace is a kernel read-only mount in bind mode. A sandbox checkout
        // cannot give the same guarantee: file modes do not stop an agent that runs as root
        // (Vibe's read-only analysis config does), and an agent-owned parent directory lets the
        // agent move the checkout away and put altered content in its place. Refuse before
        // anything is published or a token is minted.
        if (spec.workspace.readOnly) {
            throw new WorkspaceTransportError(`Clone workspace transport cannot enforce a read-only workspace for ${spec.name}; run it with the bind transport`);
        }
        // The token's only boundary inside the run is the user ID: a process under the
        // wrapper's identity can read its initial environment (`/proc/<pid>/environ`) and
        // memory. The wrapper must start as root so the setup hook, agent and snapshot run as
        // the separate unprivileged agent user. Refuse before a token exists.
        if (!cloneRunStartsAsRoot(spec.user)) {
            throw new WorkspaceTransportError(`Clone workspace transport needs ${spec.name} to start as root so its credential-holding wrapper runs under a different user ID from the setup hook and agent; it starts as ${spec.user ? `"${spec.user}"` : 'the image user'}`);
        }
        const worktree = spec.workspace.hostPath;
        const local = createHooklessGit(worktree);
        let baseCommit: string;
        try {
            baseCommit = await rev(local, 'HEAD');
        } catch (cause) {
            throw new WorkspaceTransportError(`Clone workspace transport needs a git worktree with a commit at ${worktree}`, { cause });
        }
        const workerHead = baseCommit;
        const dirty = (await local.raw(['status', '--porcelain', '--untracked-files=all'])).trim();
        // A goal step may continue earlier steps' uncommitted work: it clones a
        // commit that carries it. An agent that owns git commits on the branch
        // itself, so its run never starts from a commit the branch does not have.
        const carried = Boolean(dirty) && Boolean(spec.workspace.carryUncommitted) && !agentOwnsCommits(spec);
        if (dirty && !carried) throw new WorkspaceTransportError(`Clone workspace transport needs a clean worktree; ${worktree} has uncommitted changes`);
        if (carried) baseCommit = await carriedWorkCommit(worktree, workerHead);
        const repository = parseGitHubRepository((await local.raw(['config', '--get', 'remote.origin.url']).catch(() => '')).trim());
        const runId = this.deps.createRunId(spec);
        const branch = (await local.raw(['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => '')).trim() || `propr/run-${runId}`;
        const prefix = `${WORKSPACE_RUN_REF_PREFIX}/${runId}`;
        const remote = this.deps.remoteUrl(repository);
        const run: CloneRun = {
            worktree, workerHead, ...(carried && { carried }), repository, remote, runId, localRef: prefix, ownsCommits: agentOwnsCommits(spec),
            clone: {
                remote, baseRef: `${prefix}/base`, baseCommit, branch, resultRef: `${prefix}/result`,
                resultDir: WORKSPACE_TRANSPORT_RESULT_DIR, script: WORKSPACE_TRANSPORT_SCRIPT,
            },
        };
        try {
            await (await this.workerGit(run)).raw(['push', '--no-verify', '--quiet', remote, `${baseCommit}:${run.clone.baseRef}`]);
            const minted = await this.deps.mintToken(repository, 'write');
            run.token = minted.token;
            await (this.deps.recordScope ?? recordGitHubTokenScope)(minted.scope, {
                repository: `${repository.owner}/${repository.repo}`, taskId: taskId ?? spec.labels['propr.task.id'], runName: spec.name,
            });
        } catch (error) {
            await this.cleanup(run);
            if (error instanceof WorkspaceTransportError) throw error;
            throw new WorkspaceTransportError(`Could not publish the task base for ${repository.owner}/${repository.repo}: ${redactAuthenticatedGitUrl((error as Error).message)}`, { cause: error });
        }
        logger.info({ run: spec.name, runId, repository: `${repository.owner}/${repository.repo}`, baseCommit, carriedUncommittedWork: carried }, 'Prepared clone-mode workspace');
        return {
            spec: this.cloneSpec(spec, run.clone),
            launchEnvironment: { [WORKSPACE_TRANSPORT_TOKEN_ENV]: run.token! },
            complete: (handle, result, options) => this.complete(run, handle, result, options?.signal),
            cleanup: handle => this.cleanup(run, handle),
        };
    }

    private cloneSpec(spec: AgentRunSpec, clone: AgentRunWorkspaceClone): AgentRunSpec {
        const { containerPath } = spec.workspace;
        let order = Math.max(-1, ...spec.mounts.map(m => m.order), ...spec.env.map(v => v.order), ...spec.envFiles.map(f => f.order)) + 1;
        const E = WORKSPACE_TRANSPORT_ENVIRONMENT;
        const variables: Array<[string, string | undefined]> = [
            [E.path, containerPath], [E.remote, clone.remote], [E.baseRef, clone.baseRef], [E.baseCommit, clone.baseCommit],
            [E.branch, clone.branch], [E.resultRef, clone.resultRef ?? ''], [E.resultDir, clone.resultDir],
            // Name only: the value travels in the launch environment, never in the spec or argv.
            [WORKSPACE_TRANSPORT_TOKEN_ENV, undefined],
        ];
        return {
            ...spec,
            workspace: { ...spec.workspace, mode: 'clone', clone },
            mounts: spec.mounts.filter(mount => !isWorkspaceMount(mount, containerPath)),
            env: [...spec.env, ...variables.map(([name, value]) => ({ name, ...(value === undefined ? {} : { value }), order: order++ }))],
        };
    }

    /** A result file from the run: null when it does not exist, undefined when it could not be read. */
    private async readResultFile(handle: AgentRunHandle, name: string): Promise<Buffer | null | undefined> {
        if (!handle.readFile) return undefined;
        try {
            return await handle.readFile(path.posix.join(WORKSPACE_TRANSPORT_RESULT_DIR, name));
        } catch (error) {
            logger.warn({ run: handle.spec.name, file: name, error: (error as Error).message }, 'Could not read a workspace result file from the run');
            return undefined;
        }
    }

    private async complete(run: CloneRun, handle: AgentRunHandle, result: AgentRunResult, signal?: AbortSignal): Promise<WorkspaceRunOutcome> {
        // Cancelled before anything was returned: like a run aborted while it ran, nothing is retrieved or kept.
        const aborted = getExecutionAbortError(signal);
        if (aborted) throw aborted;
        run.result = 'pending';
        try {
            const outcome = await this.retrieveAndApply(run, handle, result, signal);
            run.result = 'applied';
            return outcome;
        } catch (error) {
            const kept = this.preservedLocations(run, handle);
            const recovery = kept.length ? `the run's result is kept for recovery at ${kept.join(' and ')}` : 'no recoverable copy of the run\'s result remains';
            throw new WorkspaceTransportError(`${(error as Error).message}; ${recovery}`, { cause: error });
        }
    }

    /** Where an unapplied result stays: the worker's local ref once retrieved, otherwise the run's result ref and the kept run. */
    private preservedLocations(run: CloneRun, handle?: AgentRunHandle, keptRemoteResult = run.reportedState !== 'bundle' && run.reportedState !== 'failed'): string[] {
        if (run.result === 'retrieved') return [`${run.localRef} in ${run.worktree}`];
        return [...(keptRemoteResult ? [`${run.clone.resultRef} on ${run.remote}`] : []),
            ...(handle?.release && !run.sandboxEmpty ? [handle.recoveryLocation ?? `the kept run ${handle.spec.name}`] : [])];
    }

    private async retrieveAndApply(run: CloneRun, handle: AgentRunHandle, result: AgentRunResult, signal?: AbortSignal): Promise<WorkspaceRunOutcome> {
        const status = (await this.readResultFile(handle, WORKSPACE_RESULT_STATUS_FILE))?.toString('utf8').trim();
        const [state, commit] = status?.split(/\s+/) ?? [];
        run.reportedState = state;
        // A run that left a bundle (or whose status is unknown) may hold the only copy of its
        // result: cancel the runtime's automatic removal before retrieving it, so neither a slow
        // retrieval nor a failed one loses it. Cleanup releases it explicitly once the worker
        // holds the result. A pushed result's copy is the result ref; a failed run has none.
        if (state !== 'pushed' && state !== 'failed') handle.retain?.();
        if (state === 'failed') throw new WorkspaceTransportError(`The run could not return its workspace (${status}; exit ${result.exitCode})`);
        const git = await this.workerGit(run);
        let via: WorkspaceRunOutcome['via'];
        if (state !== 'bundle') {
            try {
                await git.raw(['fetch', '--no-tags', '--quiet', run.remote, `+${run.clone.resultRef}:${run.localRef}`]);
                via = 'ref';
            } catch (error) {
                logger.warn({ run: handle.spec.name, error: redactAuthenticatedGitUrl((error as Error).message) }, 'Run result ref not fetched; trying the bundle fallback');
            }
        }
        if (!via && await this.fetchBundle(run, handle, git)) via = 'bundle';
        if (!via) throw new WorkspaceTransportError(`The run returned no workspace result (exit ${result.exitCode})`);
        const snapshot = await rev(git, run.localRef);
        if (commit && snapshot !== commit) throw new WorkspaceTransportError(`Run result ${snapshot} does not match the reported snapshot ${commit}`);
        // The verified snapshot is now on the worker: the sandbox copies are no longer the only ones.
        run.result = 'retrieved';
        await this.apply(run, git, snapshot, signal);
        return { applied: true, via, commit: snapshot };
    }

    private async fetchBundle(run: CloneRun, handle: AgentRunHandle, git: SimpleGit): Promise<boolean> {
        const bundle = await this.readResultFile(handle, WORKSPACE_RESULT_BUNDLE_FILE);
        if (bundle === null) run.sandboxEmpty = true;
        if (!bundle) return false;
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'propr-run-bundle-'));
        run.bundlePath = path.join(directory, WORKSPACE_RESULT_BUNDLE_FILE);
        await fs.writeFile(run.bundlePath, bundle, { mode: 0o600 });
        await git.raw(['bundle', 'verify', '--quiet', run.bundlePath]);
        await git.raw(['fetch', '--no-tags', '--quiet', run.bundlePath, `+${WORKSPACE_RESULT_BUNDLE_REF}:${run.localRef}`]);
        return true;
    }

    /** Lay the snapshot over the worktree: working tree = snapshot, index and branch = worker HEAD (or the agent's own commits). */
    private async apply(run: CloneRun, git: SimpleGit, snapshot: string, signal?: AbortSignal): Promise<void> {
        const head = await rev(git, 'HEAD');
        if (head !== run.workerHead) {
            throw new WorkspaceTransportError(`Worktree ${run.worktree} moved from ${run.workerHead} to ${head} during the run; not applying its result`);
        }
        const agentHead = await rev(git, `${snapshot}^`);
        // Last point before the worktree changes: a run cancelled during retrieval applies
        // nothing, and its retrieved snapshot stays on the local ref for recovery. Once the
        // first git command below starts, the result is applied whatever happens next.
        const aborted = getExecutionAbortError(signal);
        if (aborted) throw new WorkspaceTransportError(`${aborted.message}; not applying the run's result`, { cause: aborted });
        if (run.ownsCommits && agentHead !== head) await git.raw(['reset', '--quiet', '--hard', agentHead]);
        // The carried work is the worktree's starting point: indexing it first
        // lets the update below also remove carried files the run deleted.
        if (run.carried) await git.raw(['read-tree', '--reset', run.clone.baseCommit]);
        await git.raw(['read-tree', '--reset', '-u', snapshot]);
        await git.raw(['reset', '--quiet']);
    }

    private async cleanup(run: CloneRun, handle?: AgentRunHandle): Promise<void> {
        const failures: string[] = [];
        const attempt = async (step: string, action: () => Promise<unknown>) => {
            try { await action(); } catch (error) { failures.push(`${step}: ${redactAuthenticatedGitUrl((error as Error).message)}`); }
        };
        // Credentials go whatever happened to the result.
        if (run.token) await attempt('revoke token', () => this.deps.revokeToken(run.token!));
        run.token = undefined;
        // A result that was returned but never applied keeps its last recoverable copy:
        // the worker's local ref once retrieved, otherwise the run's result ref and kept run.
        const keepSandboxResult = run.result === 'pending';
        const keepLocalResult = run.result === 'retrieved';
        // A kept run holds a runtime resource (a pooled Sprite and its lease): keep it only while it has a copy of the result.
        if (handle?.release && !(keepSandboxResult && !run.sandboxEmpty)) await attempt('release run', () => handle.release!());
        const git = createHooklessGit(run.worktree);
        if (!keepLocalResult) await attempt('local ref', () => git.raw(['update-ref', '-d', run.localRef]).catch(() => undefined));
        // Unless the listing shows otherwise, an undeleted result ref may still be there.
        let keptRemoteResult = keepSandboxResult;
        await attempt('remote refs', async () => {
            const authenticated = await this.workerGit(run);
            const listed = await authenticated.raw(['ls-remote', run.remote, `${run.localRef}/*`]);
            const listedRefs = listed.split('\n').map(line => line.split('\t')[1]?.trim()).filter((ref): ref is string => !!ref);
            keptRemoteResult = keepSandboxResult && listedRefs.includes(run.clone.resultRef!);
            const refs = keptRemoteResult ? listedRefs.filter(ref => ref !== run.clone.resultRef) : listedRefs;
            if (refs.length) await authenticated.raw(['push', '--no-verify', '--quiet', run.remote, ...refs.map(ref => `:${ref}`)]);
        });
        if (run.bundlePath) await attempt('bundle', () => fs.rm(path.dirname(run.bundlePath!), { recursive: true, force: true }));
        if (keepSandboxResult || keepLocalResult) {
            const kept = this.preservedLocations(run, handle, keptRemoteResult);
            logger.warn({ runId: run.runId, kept }, kept.length
                ? 'Run result was not applied; kept its recoverable copies'
                : 'Run result was not applied and no recoverable copy of it was found');
        }
        if (failures.length) throw new WorkspaceTransportError(`Clone workspace cleanup for ${run.runId} incomplete: ${failures.join('; ')}`);
    }
}
