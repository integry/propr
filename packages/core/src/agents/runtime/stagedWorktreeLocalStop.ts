import { AsyncLocalStorage } from 'node:async_hooks';
import type { DurableIssueWorktreeAuthority } from '../../queue/issueDispatchWorktreeAuthority.js';
import type { DockerCommandOptions } from '../../claude/docker/dockerExecutor.js';
import { startsContainer } from './agentRunLaunch.js';
import type { IssueExecutionEvidence } from './issueExecutionEvidence.js';
import type { LocalWorkerStorageObservation } from '../../git/localWorkerStorageProof.js';
import { readLocalDockerStopProof, type LocalDockerStopProof } from './localDockerStopProbe.js';

declare const launchBrand: unique symbol;
export interface StagedLocalDockerLaunch { readonly [launchBrand]: true }
declare const receiptBrand: unique symbol;
/** Positive observation only; never authorizes path retirement or exact coverage. */
export interface StagedLocalWorktreeStop { readonly [receiptBrand]: true }
export interface StagedCheckoutMount { readonly source: string; readonly destination: string; readonly worktreesRoot: string }
export interface LocalDockerObservation {
    readonly daemonId: string;
    readonly containerId: string;
    readonly socketIdentity: string;
    readonly checkoutMount: StagedCheckoutMount;
    readonly workerStorage?: LocalWorkerStorageObservation;
}
interface Scope {
    authority: DurableIssueWorktreeAuthority;
    evidence: IssueExecutionEvidence;
    root: string;
    sealed: boolean;
    uncertain: boolean;
    providerCalls: number;
    localBind: boolean;
    providerHostDrained: boolean;
    activeHostOperations: number;
    launch?: { token: StagedLocalDockerLaunch; taskId: string; worktree: string; mount: StagedCheckoutMount; observation?: LocalDockerObservation; recheckWorkerStorage?: () => Promise<LocalWorkerStorageObservation | null> };
}
interface Receipt {
    authority: DurableIssueWorktreeAuthority;
    taskId: string;
    root: string;
    worktree: string;
    runtime: LocalDockerObservation;
}
const current = new AsyncLocalStorage<Scope>();
const receipts = new WeakMap<StagedLocalWorktreeStop, Receipt>();

function completedLaunch(scope: Scope): (NonNullable<Scope['launch']> & { observation: LocalDockerObservation }) | null {
    const launch = scope.launch;
    const evidence = scope.evidence;
    if (!scope.sealed || scope.uncertain || scope.providerCalls !== 1 || !scope.localBind || !scope.providerHostDrained
        || scope.activeHostOperations !== 0 || !launch?.observation || !evidence.invoked || evidence.observedRuntimeCalls !== 1
        || evidence.activeRuntimeCalls !== 0 || launch.taskId !== evidence.taskId || launch.worktree !== evidence.worktree) return null;
    return launch as NonNullable<Scope['launch']> & { observation: LocalDockerObservation };
}

/** Covers the actual awaited issue processor, not just its provider wait. Exceptions,
 * deferrals, or any missing/extra launch evidence cannot produce an observation. */
export async function withStagedLocalWorktreeStop<T>(authority: DurableIssueWorktreeAuthority, evidence: IssueExecutionEvidence, root: string,
    operation: () => Promise<T>): Promise<{ result: T; stop?: StagedLocalWorktreeStop }> {
    if (current.getStore()) throw new Error('Nested staged local stop scope is not supported');
    const scope: Scope = { authority, evidence, root, sealed: false, uncertain: false, providerCalls: 0, localBind: false, providerHostDrained: false, activeHostOperations: 0 };
    return current.run(scope, async () => {
        let result: T;
        try { result = await operation(); }
        finally { scope.sealed = true; }
        const launch = completedLaunch(scope);
        if (!launch) return { result };
        const observation = launch.observation;
        const workerStorage = await launch.recheckWorkerStorage?.();
        // The physical recheck awaits filesystem/daemon I/O. Any legacy
        // execution metadata that changed during it invalidates the opaque stop.
        if (completedLaunch(scope) !== launch || launch.observation !== observation) return { result };
        const stop = Object.freeze({}) as StagedLocalWorktreeStop;
        const runtime = Object.freeze({ ...observation, ...(workerStorage && { workerStorage }) });
        receipts.set(stop, Object.freeze({ authority, taskId: launch.taskId, root: scope.root, worktree: launch.worktree, runtime }));
        return { result, stop };
    });
}

/** All tracked provider and Docker launch entry points refuse late starts within
 * the completed processor's async context, including previously queued callbacks. */
export function assertStagedLocalStartOpen(): void {
    if (current.getStore()?.sealed) throw new Error('Staged issue runtime launch scope is sealed');
}

/** Refresh the exact SQLite admission before the actual staged launch, after
 * asynchronous preparation. The legacy runtime does not perform this read. */
export async function assertStagedLocalLaunchAuthority(): Promise<void> {
    const scope = current.getStore();
    if (!scope) return;
    assertStagedLocalStartOpen();
    const { checkWorktreeOwnerAdmission } = await import('../../git/worktreeAttemptAuthority.js');
    const { database, owner, admission } = scope.authority;
    if (!await checkWorktreeOwnerAdmission(database, owner, admission)) {
        scope.uncertain = true;
        throw new Error('Staged issue lost launch authority; checkout retained');
    }
    assertStagedLocalStartOpen();
}

/** Any second provider invocation (including remote/auxiliary calls) makes
 * the deliberately narrow single-launch observation incomplete. */
export function noteStagedProviderInvocation(): void {
    const scope = current.getStore();
    if (!scope) return;
    assertStagedLocalStartOpen();
    if (++scope.providerCalls !== 1) scope.uncertain = true;
}

export function noteStagedProviderPlacement(kind: string, mode: string): void {
    const scope = current.getStore();
    if (!scope) return;
    assertStagedLocalStartOpen();
    if (scope.providerCalls !== 1 || scope.localBind || kind !== 'docker' || mode !== 'bind') scope.uncertain = true;
    else scope.localBind = true;
}

/** Called after the real provider wrapper has awaited transport/copyback,
 * remote-stop watcher closure and credential completion. */
export function noteStagedProviderHostDrained(): void {
    const scope = current.getStore();
    if (!scope) return;
    if (scope.sealed || scope.providerCalls !== 1 || !scope.localBind || scope.providerHostDrained) scope.uncertain = true;
    else scope.providerHostDrained = true;
}

/** Track audited host-path users with an explicit awaited boundary. A detached
 * callback still using the scope at processor return cannot produce evidence. */
export async function withStagedLocalHostOperation<T>(authority: DurableIssueWorktreeAuthority, operation: () => Promise<T>): Promise<T> {
    const scope = current.getStore();
    if (!scope) return operation();
    assertStagedLocalStartOpen();
    if (scope.authority !== authority) {
        scope.uncertain = true;
        throw new Error('Staged host operation has a different authority');
    }
    scope.activeHostOperations++;
    try { return await operation(); }
    finally { scope.activeHostOperations--; }
}

/** One primary writable local bind launch is the sole supported receipt shape.
 * Any helper/second/unidentified container invalidates it, never guesses coverage. */
export function beginStagedLocalDockerLaunch(input: { taskId?: string; worktree?: string; destination?: string; supported: boolean }): StagedLocalDockerLaunch | undefined {
    const scope = current.getStore();
    if (!scope) return undefined;
    assertStagedLocalStartOpen();
    if (scope.launch || !scope.localBind || !input.supported || !input.taskId || !input.worktree || !input.destination || !scope.evidence.invoked
        || input.taskId !== scope.evidence.taskId || input.worktree !== scope.evidence.worktree) {
        scope.uncertain = true;
        return undefined;
    }
    const token = Object.freeze({}) as StagedLocalDockerLaunch;
    scope.launch = { token, taskId: input.taskId, worktree: input.worktree, mount: Object.freeze({ source: input.worktree, destination: input.destination, worktreesRoot: scope.root }) };
    return token;
}

/** Physical admission is an additional gate, including callers bypassing the
 * ordinary executor. No caller-supplied container name is proof. */
export function stagedLocalAdmissionMount(token?: StagedLocalDockerLaunch): StagedCheckoutMount | null {
    const scope = current.getStore();
    if (!scope) return null;
    assertStagedLocalStartOpen();
    if (!token || scope.launch?.token !== token || scope.uncertain) {
        scope.uncertain = true;
        return null;
    }
    return scope.launch.mount;
}

/** Called only after physical admission and its exact immutable-ID stop check. */
export function observeStagedLocalDockerStop(token: StagedLocalDockerLaunch, proof: LocalDockerStopProof): void {
    const scope = current.getStore();
    if (!scope || scope.sealed || scope.uncertain || scope.launch?.token !== token || scope.launch.observation) return;
    const observed = readLocalDockerStopProof(proof);
    if (observed?.launch === token && observed.observation.checkoutMount.source === scope.launch.mount.source
        && observed.observation.checkoutMount.destination === scope.launch.mount.destination
        && observed.observation.checkoutMount.worktreesRoot === scope.launch.mount.worktreesRoot) {
        scope.launch.observation = observed.observation;
        scope.launch.recheckWorkerStorage = observed.recheckWorkerStorage;
    }
}

/** Issued record, tied to the exact original admission and root connection. */
export function readStagedLocalWorktreeStop(stop: StagedLocalWorktreeStop): Readonly<Receipt> | undefined {
    return receipts.get(stop);
}

export function rawDockerStarts(command: string, args: readonly string[]): boolean {
    return command === 'docker' && ['create', 'start', 'restart', 'unpause', 'exec'].includes(args[0]);
}

export function stagedDockerLaunch(command: string, args: readonly string[], options: DockerCommandOptions): StagedLocalDockerLaunch | undefined {
    const workspace = options.agentRun?.spec.workspace;
    if (startsContainer(command, args, options)) {
        return beginStagedLocalDockerLaunch({ taskId: options.taskId, worktree: options.worktreePath || workspace?.hostPath, destination: workspace?.containerPath,
            supported: Boolean(command === 'docker' && workspace && (workspace.mode === 'bind' || workspace.mode === undefined)
                && !workspace.readOnly && workspace.hostPath === (options.worktreePath || workspace.hostPath)) });
    }
    if (rawDockerStarts(command, args)) beginStagedLocalDockerLaunch({ supported: false });
    return undefined;
}
