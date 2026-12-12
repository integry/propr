import { Job, UnrecoverableError } from 'bullmq';
import type { Logger } from 'pino';
import {
    db, findIssueSubmission, resolveTaskSubmissionRetry, admittedSubmissionTriggers, logger, selectRetryRun, consumeIssueRetryRequest,
    confirmIssueRetryPublication, redisRetryOutcomeEvidence, queueRetryRunEvidence, enqueueIssueRetryRun, recordIssueRetryRunReceipt,
    submissionTriggerEvents, settleDispatchedIssueCommand, claimIssueExecution, markIssueExecutionEnqueued, generateCorrelationId, parentScopeFromIssueBody,
    getAuthenticatedOctokit, withRetry, retryConfigs, validateRepositoryInfo, issueQueue, UnknownAgentAliasError,
    getDefaultModel, resolveLlmLabel, findPlanBaseBranchForIssue, resolveCustomLabel, getAllCustomLabels,
    type IssueRetryRequest, type RetryPublicationOutcome, type RetryRun, type RetryRunChild, type RetryRunReceipt, type SubmissionRetry,
    type RunReceiptFence, type TriggerLabelEvent, type DispatchQueue, type IssueCommandSettlement, type RepoValidationResult, type IssueJobData, type JobResult,
} from '@propr/core';
import { childOptions, claimChildren, hasOwnChildIds, isSupersededDispatch, type IssueExecutionStore } from './issueDispatchChildren.js';
import { resolveDefaultAgentForDispatcher, resolveDispatchTargets, type CurrentIssueData, type DispatchTargetDeps } from './issueDispatchTargets.js';
import { resolveCurrentRun, receiptFence, recordAcceptedRun } from './issueRetryRunSelection.js';
import { publishRepeatedNotice } from './repeatedNoticeComment.js';

type IssueQueueAdd = typeof issueQueue.add;

export type Submission = Awaited<ReturnType<typeof findIssueSubmission>>;

interface RetryRequestStore {
    /**
     * The run a delivery dispatches for the issue's open request: it on its
     * own admitted trigger, none, or a deferral while it cannot be reconciled.
     */
    select(issue: IssueJobData, delivery: { submission: Submission }): Promise<RetryRun>;
    /** The outcome of the request's current trigger write that the route could not record and kept as durable evidence, if any. */
    evidence(issue: IssueJobData, request: IssueRetryRequest): Promise<RetryPublicationOutcome | null>;
    /** Durably records the outcome of the request's trigger write, as the route learned it, then drops its evidence. */
    confirm(issue: IssueJobData, request: IssueRetryRequest, publication: RetryPublicationOutcome): Promise<void>;
    /**
     * Adds the request's children together with the queue's record of its run, which
     * keeps it carried until it is recorded consumed, and fences any later add of them;
     * `receiptEventId` is the latest trigger the run consumes. Resolves false when the
     * queue had already accepted the run from another dispatch, and added nothing.
     */
    enqueue(issue: IssueJobData, request: IssueRetryRequest, children: RetryRunChild[], receiptEventId: string | null): Promise<boolean>;
    /** The run the queue accepted for the request, by whichever dispatch, retired or not, or null when it accepted none. */
    accepted(issue: IssueJobData, request: IssueRetryRequest): Promise<RetryRunReceipt | null>;
    /** Durably records that the dispatch carried the request into its run, which releases it and retires the record of its run. */
    consume(issue: IssueJobData, request: IssueRetryRequest): Promise<void>;
}

export interface DispatcherDeps extends DispatchTargetDeps {
    findSubmission: typeof findIssueSubmission;
    /** Records the submission's dispatch receipt through `triggerEventId`, fenced on the receipt the dispatch read. */
    recordDispatch: (id: string, triggerEventId: string | undefined, fence: RunReceiptFence) => Promise<void>;
    /** The trigger events of the submission's issue, read afresh, keeping the receipts `retained` names whatever their label, which order a receipt another dispatch recorded since. */
    submissionTriggers?: (submission: NonNullable<Submission>, retained?: Array<string | null | undefined>) => Promise<TriggerLabelEvent[]>;
    resolveSubmissionRetry: typeof resolveTaskSubmissionRetry;
    recordDispatchFailure: (id: string, error: string) => Promise<void>;
    getAuthenticatedOctokit: typeof getAuthenticatedOctokit;
    withRetry: typeof withRetry;
    retryConfigs: typeof retryConfigs;
    validateRepositoryInfo: typeof validateRepositoryInfo;
    issueQueue: { add: IssueQueueAdd };
    retryRequests?: RetryRequestStore;
    /** Durably stores the dispatch job's data, so a retry of the job reads what its first attempt saved. */
    saveDispatchData?: (job: Job<IssueJobData>, data: IssueJobData) => Promise<void>;
    /**
     * Places the children's request in the issue's request order, once, before any is enqueued,
     * so a child that runs after a later request's children is still known to be older.
     */
    registerRequest?: (issueRef: IssueJobData) => Promise<void>;
    /** The execution records of the issue's dispatches; a job without a dispatch record adds its children without them. */
    executions?: IssueExecutionStore;
    /**
     * Marks the issue's plugin command intent this job names (`pluginCommandIntent`)
     * as carried, before any child is added: the intake's own settlement of it may
     * have failed after queueing this job. Resolves `retired` when ProPR gave the
     * command up (it was reported as not started) after this job was queued with
     * it; the job then runs without the command. Rejects when the intent cannot be
     * settled, failing this attempt so its retry settles it before starting work.
     */
    settleIssueCommand?: (issueRef: IssueJobData) => Promise<IssueCommandSettlement>;
}

export async function handleDispatch(job: Job<IssueJobData>): Promise<JobResult> {
    // Read through the issue queue's own connection, and only when a request is deferred.
    const retryOutcomes = redisRetryOutcomeEvidence(() => issueQueue.client);
    const retryRuns = queueRetryRunEvidence(() => issueQueue);
    return handleDispatchWithDeps(job, {
        findSubmission: findIssueSubmission,
        resolveSubmissionRetry: resolveTaskSubmissionRetry,
        recordDispatchFailure: async (id, error) => { await db('task_submissions').where({ id, dispatch_complete: false }).update({ state: 'failed', error }); },
        recordDispatch: async (id, triggerEventId, fence) => { await recordIssueRetryRunReceipt(db, id, triggerEventId, fence); },
        submissionTriggers: (submission, retained) => submissionTriggerEvents(submission, undefined, undefined, retained),
        getAuthenticatedOctokit,
        withRetry,
        retryConfigs,
        validateRepositoryInfo,
        issueQueue,
        getDefaultModel,
        resolveLlmLabel,
        resolveCustomLabel,
        getAllCustomLabels,
        resolveDefaultAgentForDispatcher, planBaseBranch: findPlanBaseBranchForIssue,
        saveDispatchData: (dispatchJob, data) => dispatchJob.updateData(data),
        // Loaded on use, like registerRequest: the worker's Redis connection holds the intake's records.
        settleIssueCommand: async issue => {
            const { redisClient } = await import('./issueJob/config.js');
            return settleDispatchedIssueCommand(redisClient, issue);
        },
        // Loaded on use: the obligation module opens the worker's Redis connection.
        registerRequest: async issue => {
            const { registerNoChangeRequest, noChangeRequestId } = await import('./noChangeCompletionObligation.js');
            await registerNoChangeRequest(issue, noChangeRequestId(issue));
        },
        executions: {
            claim: claim => claimIssueExecution(claim, { queue: issueQueue as unknown as DispatchQueue }),
            enqueued: childJobId => markIssueExecutionEnqueued(childJobId),
        },
        retryRequests: {
            select: (issue, { submission }) => selectRetryRun(issue, submission
                ? { admitted: events => admittedSubmissionTriggers(submission, events), consumedEventId: submission.retry_event_id, runs: request => retryRuns.read(request) }
                : { runs: request => retryRuns.read(request), accepted: request => retryRuns.accepted(request) }),
            evidence: (_issue, request) => retryOutcomes.read(request),
            confirm: async (_issue, request, publication) => { await confirmIssueRetryPublication({ database: db, evidence: retryOutcomes }, request, publication); },
            enqueue: (_issue, request, children, receiptEventId) => enqueueIssueRetryRun(issueQueue, request, children, { receiptEventId }),
            accepted: (_issue, request) => retryRuns.accepted(request),
            consume: async (_issue, request) => consumeIssueRetryRequest({ database: db, evidence: retryOutcomes, runs: retryRuns }, request),
        },
    });
}

/**
 * A run of the selected request runs for its requester, whether or not the
 * submission's initial dispatch receipt was recorded: the request, not the
 * receipt or the trigger the run is suffixed with, decides whose run it is.
 * Deliveries without a request keep the submitter.
 */
function submissionRunOwner(submitterId: string, request: IssueRetryRequest | null): string {
    return request ? request.requesterId : submitterId;
}

/**
 * Fixes who the run is for and which retry request it carries. A relabel
 * delivery recovering a requested retry carries neither the requester nor the
 * comment to exempt; the selected request does. A job the route queued whose
 * trigger run is another, independent one runs without its request.
 */
function applyRunRequest(issueRef: IssueJobData, submission: Submission, request: IssueRetryRequest | null, retry: SubmissionRetry | null): void {
    if (request) {
        issueRef.retryRequesterId = request.requesterId;
        if (request.commentId !== null) issueRef.retryCommentId = request.commentId;
    } else if (submission && issueRef.retryCommentId !== undefined) {
        logger.info({ issue: issueRef.number, triggerEventId: retry?.eventId }, 'Queued retry request does not own the dispatched trigger; dispatching it without the request');
        delete issueRef.retryRequesterId;
        delete issueRef.retryCommentId;
        delete issueRef.retryPublishedAt;
    }
    if (submission) {
        issueRef.userId = submissionRunOwner(submission.user_id, request);
        issueRef.correlationId = retry ? `${submission.id}-${retry.eventId}` : submission.id;
    } else if (issueRef.retryRequesterId) {
        issueRef.userId = issueRef.retryRequesterId;
    }
}

/**
 * A requested retry's children run under IDs of the request's own, the same
 * across restarts of its publication, so they are never taken for another
 * request's children, nor another request's for its own; other runs keep the
 * IDs of their trigger, or of the issue.
 */
function childRunSuffix(request: IssueRetryRequest | null, retry: SubmissionRetry | null): string {
    if (request) return `-request-${request.id}-${request.commentId}`;
    return retry ? `-trigger-${retry.eventId}` : '';
}

/**
 * Once the children carry the request it is consumed, durably, so neither a
 * redelivery nor a later trigger runs it again. A submission's consumed
 * trigger also releases it. Until then, the queue's record of its run, which
 * its children were added with, keeps it carried: a request whose
 * consumption cannot be recorded fails the dispatch, whose retry, or a later
 * delivery or follow-up, records it consumed by that record instead of adding
 * its children again, however much later.
 */
async function releaseRetryRequest(issueRef: IssueJobData, request: IssueRetryRequest | null, deps: DispatcherDeps): Promise<void> {
    if (request) await deps.retryRequests?.consume(issueRef, request);
}

/**
 * Settles a request whose run another dispatch, such as one that recovered
 * this job while it was stalled, accepted since this one selected it: the
 * submission's receipt records that run's trigger, as the queue's record
 * names it, not this stale selection's, before the request is recorded
 * consumed; it stays open, with its record, until it is.
 */
async function settleAcceptedRequest(issueRef: IssueJobData, submission: Submission, request: IssueRetryRequest | null, deps: DispatcherDeps): Promise<void> {
    if (submission && request) {
        const accepted = await deps.retryRequests?.accepted(issueRef, request);
        if (accepted) await recordAcceptedRun(submission, request, accepted, deps);
    }
    await releaseRetryRequest(issueRef, request, deps);
}

/**
 * A deferred delivery runs and consumes nothing: its triggers stay unconsumed,
 * so a later delivery dispatches once a held request's outcome is known, or
 * once the history it reads shows the submission's consumed trigger.
 */
function deferredDispatch(issueRef: IssueJobData, submission: Submission, run: Extract<RetryRun, { deferred: unknown }>): JobResult {
    logger.warn({ issue: issueRef.number, retryCommentId: run.deferred?.commentId, receipt: submission?.retry_event_id }, !run.deferred
        ? 'The issue\'s history does not show the trigger the submission\'s dispatch receipt records yet; deferring dispatch'
        : run.unordered
        ? 'Another dispatch accepted a held retry request\'s run through a trigger the issue\'s history does not show yet; deferring dispatch'
        : 'A held retry request may own the trigger but its publication is unreconciled; deferring dispatch');
    return { status: 'skipped', reason: run.deferred ? 'retry_request_unreconciled' : 'trigger_history_unordered', issueNumber: issueRef.number };
}

/**
 * A queued issue-only request runs only on its own trigger, by the rules
 * recovery uses; a delivery whose selection is not it runs nothing. A retry
 * of the dispatch that enqueued its run finds the request carried. Any
 * delivery whose latest trigger a carried request's run consumed, such as a
 * poll after that dispatch is gone, only settles the request: the run was
 * that trigger's, so nothing more runs on it, for the delivery or anyone.
 */
function unownedRequest(issueRef: IssueJobData, submission: Submission, run: RetryRun): JobResult | null {
    const request = 'request' in run ? run.request : null;
    if (request || submission) return null;
    if ('trigger' in run && run.trigger === null) {
        logger.info({ issue: issueRef.number, retryCommentId: issueRef.retryCommentId }, 'A carried retry request\'s run consumed the latest trigger; not dispatching it again');
        return { status: 'skipped', reason: 'retry_request_already_dispatched', issueNumber: issueRef.number };
    }
    if (issueRef.retryCommentId === undefined) return null;
    if (run.carried?.some(held => held.commentId === issueRef.retryCommentId && held.requesterId === issueRef.retryRequesterId)) {
        logger.info({ issue: issueRef.number, retryCommentId: issueRef.retryCommentId }, 'Queued retry request already had its run enqueued; not dispatching it again');
        return { status: 'skipped', reason: 'retry_request_already_dispatched', issueNumber: issueRef.number };
    }
    logger.warn({ issue: issueRef.number, retryCommentId: issueRef.retryCommentId }, 'Queued retry request does not own a published trigger; not dispatching it');
    return { status: 'skipped', reason: 'retry_request_not_owed', issueNumber: issueRef.number };
}

/**
 * The latest trigger the run consumes, which the submission's dispatch receipt records, and the queue's record
 * of a request's run keeps for an issue-only one: a run of a request's own trigger also consumes newer
 * triggers it was dispatched past.
 */
function consumedTrigger(run: RetryRun, trigger: SubmissionRetry | null): string | undefined {
    if ('request' in run && run.request) return run.latestTriggerEventId ?? run.triggerEventId;
    return trigger?.eventId;
}

/**
 * Adds the run's children: a requested retry's with the queue's record of its run, in one transaction; any
 * other's as they are. False when the queue had already accepted the request's run from another dispatch.
 */
async function enqueueChildren(
    issueRef: IssueJobData, { request, receiptEventId, fenced }: { request: IssueRetryRequest | null; receiptEventId: string | undefined; fenced: boolean },
    children: RetryRunChild[], deps: DispatcherDeps,
): Promise<boolean> {
    // Ordered before any child exists; a request already ordered keeps its place.
    await deps.registerRequest?.(issueRef);
    const claims = await claimChildren(issueRef, children, fenced, deps);
    if (request && deps.retryRequests) {
        if (!await deps.retryRequests.enqueue(issueRef, request, children, receiptEventId ?? null)) return false;
        for (const child of children) if (claims.has(child)) await deps.executions?.enqueued(child.opts.jobId);
        return true;
    }
    for (const child of children) {
        if (claims.get(child)?.add === false) {
            logger.info({ issue: issueRef.number, childJobId: child.opts.jobId }, 'This execution is already queued, running or done; keeping it');
            continue;
        }
        await deps.issueQueue.add(child.name, child.data, child.opts);
        if (claims.has(child)) await deps.executions?.enqueued(child.opts.jobId);
    }
    return true;
}

/** An attempt BullMQ retries leaves the submission queued; only the last one fails it. */
function isLastAttempt(job: Job<IssueJobData>): boolean {
    return (job.attemptsMade ?? 0) + 1 >= (job.opts?.attempts ?? 1);
}

/**
 * The issue's labels when this dispatch first ran, saved before any child is added. A retry
 * reuses them: a child it adds late is not made stale by a sibling that already labelled the issue done.
 */
async function firstDispatchLabels(job: Job<IssueJobData>, storedData: IssueJobData, currentIssueData: CurrentIssueData, deps: DispatcherDeps): Promise<string[]> {
    if (Array.isArray(storedData.dispatchIssueLabels)) return storedData.dispatchIssueLabels;
    const dispatchIssueLabels = currentIssueData.data.labels.map(label => label.name);
    await deps.saveDispatchData?.(job, { ...storedData, dispatchIssueLabels });
    return dispatchIssueLabels;
}

/** The orchestrating goal named by the issue body's parent marker, as child job data (#3480). */
function admissionParentLink(issue: CurrentIssueData, target: IssueJobData): Pick<IssueJobData, 'agentAdmissionParent'> {
    const scope = parentScopeFromIssueBody((issue.data as { body?: unknown }).body, target);
    return { agentAdmissionParent: scope };
}

/**
 * No child carries a plugin command until the intent the job names is settled,
 * so a later label event cannot attach the same command to other work. A
 * command ProPR reported as not started is dropped from the job, and from the
 * data it saves for its retries, before any child copies it.
 */
async function settleCarriedCommand(issueRef: IssueJobData, storedData: IssueJobData, deps: DispatcherDeps, log: Logger): Promise<void> {
    if (!issueRef.pluginCommandIntent || !deps.settleIssueCommand) return;
    if (await deps.settleIssueCommand(issueRef) !== 'retired') return;
    log.info({ issue: issueRef.number, command: issueRef.pluginCommand?.command }, 'The plugin command this job carries was reported as not started; dispatching the issue without it');
    for (const data of [issueRef, storedData]) {
        delete data.pluginCommand;
        delete data.pluginCommandIntent;
    }
}

async function handleDispatchFailure(
    error: unknown,
    context: { job: Job<IssueJobData>; issueRef: IssueJobData; submission: Submission; octokit?: Awaited<ReturnType<typeof getAuthenticatedOctokit>>; log: Logger },
    deps: DispatcherDeps,
): Promise<JobResult> {
    const { job, issueRef, submission, octokit, log } = context;
    const { id: jobId } = job;
    if (isSupersededDispatch(error)) {
        log.warn({ jobId, issue: issueRef.number }, 'Another dispatch replaced this one; adding no more children');
        return { status: 'skipped', reason: 'dispatch_superseded', issueNumber: issueRef.number };
    }
    if (error instanceof UnknownAgentAliasError && octokit) {
        log.error({ jobId, issue: issueRef.number, agentAlias: error.alias }, error.message);
        await publishRepeatedNotice(octokit, { owner: issueRef.repoOwner, repo: issueRef.repoName, issueNumber: issueRef.number }, {
            kind: 'agent-configuration', scope: 'dispatch', fingerprint: error.alias, body: error.message,
        }, { log });
        if (submission) await deps.recordDispatchFailure(submission.id, error.message);
        throw new UnrecoverableError(error.message);
    }
    if (submission && isLastAttempt(job)) await deps.recordDispatchFailure(submission.id, (error as Error).message);
    log.error({
        jobId,
        issue: issueRef.number,
        errMessage: (error as Error).message,
        stack: (error as Error).stack
    }, 'Error in matrix dispatcher, job will fail and not dispatch children');
    throw error;
}

export async function handleDispatchWithDeps(job: Job<IssueJobData>, deps: DispatcherDeps): Promise<JobResult> {
    const { id: jobId, name: jobName, data: issueRef } = job;
    const { submission, run, trigger } = await resolveCurrentRun(issueRef, deps);
    if ('deferred' in run) return deferredDispatch(issueRef, submission, run);
    const unowned = unownedRequest(issueRef, submission, run);
    if (unowned) return unowned;
    const retry = submission?.dispatch_complete ? trigger : null;
    if (submission?.dispatch_complete && !retry) return { status: 'skipped', reason: 'submission_already_dispatched', issueNumber: issueRef.number };
    const retryRequest = run.request;
    const storedData = { ...issueRef };
    applyRunRequest(issueRef, submission, retryRequest, retry);
    const correlationId = issueRef.correlationId || generateCorrelationId();
    const correlatedLogger: Logger = logger.withCorrelation(correlationId);
    correlatedLogger.info({ jobId, issueRef: issueRef.number }, 'Running as matrix dispatcher...');

    let octokit: Awaited<ReturnType<typeof getAuthenticatedOctokit>> | undefined;
    let currentIssueData: CurrentIssueData;
    let repoValidation: RepoValidationResult;

    try {
        await settleCarriedCommand(issueRef, storedData, deps, correlatedLogger);
        octokit = await deps.withRetry(
            () => deps.getAuthenticatedOctokit(),
            { ...deps.retryConfigs.githubApi, correlationId },
            'get_authenticated_octokit_dispatcher'
        );

        const issueClient = octokit;
        currentIssueData = await deps.withRetry(
            () => issueClient.request('GET /repos/{owner}/{repo}/issues/{issue_number}', {
                owner: issueRef.repoOwner,
                repo: issueRef.repoName,
                issue_number: issueRef.number,
            }),
            { ...deps.retryConfigs.githubApi, correlationId },
            `get_issue_${issueRef.number}_dispatcher`
        ) as CurrentIssueData;

        repoValidation = await deps.validateRepositoryInfo({ repoOwner: issueRef.repoOwner, repoName: issueRef.repoName, number: issueRef.number }, octokit, correlationId);
        if (!repoValidation.isValid) {
            const errorMessage = repoValidation.error || 'Repository validation failed';
            throw new Error(errorMessage);
        }

        const { basesToProcess, agentModelsToProcess, reasoningLevel } = await resolveDispatchTargets(
            { currentIssueData, repoValidation, issueNumber: issueRef.number, repository: `${issueRef.repoOwner}/${issueRef.repoName}` }, deps, correlatedLogger,
        );

        issueRef.dispatchIssueLabels = await firstDispatchLabels(job, storedData, currentIssueData, deps);
        const children: RetryRunChild[] = [];
        const fenced = hasOwnChildIds(issueRef, deps, { submission, request: retryRequest, retry });
        // Explicit parent link from an orchestrating goal (#3480); never inferred from timing.
        const parentLink = admissionParentLink(currentIssueData, issueRef);
        for (const base of basesToProcess) {
            for (const agentModel of agentModelsToProcess) {
                const newJobData: IssueJobData = {
                    ...issueRef,
                    baseBranch: base.branch,
                    baseLabel: base.label,
                    agentAlias: agentModel.agentAlias,
                    modelName: agentModel.model,
                    modelLabel: agentModel.label,
                    reasoningLevel,
                    isChildJob: true,
                    // A retried dispatch keeps its job ID so re-added children remain siblings.
                    dispatchId: jobId ?? correlationId,
                    issuePayload: currentIssueData.data as unknown as Record<string, unknown>,
                    repoPayload: repoValidation.repoData as unknown as Record<string, unknown>,
                    ...parentLink,
                };

                // One ID per target, so a retry of this dispatch adds the same child again.
                const childJobId = `issue-${issueRef.repoOwner}-${issueRef.repoName}-${issueRef.number}-${agentModel.agentAlias}-${agentModel.model}-${base.branch}${childRunSuffix(retryRequest, retry)}`;
                children.push({ name: jobName, data: newJobData, opts: childOptions(childJobId, { fenced, submission, issueRef }) });
            }
        }

        const receiptEventId = consumedTrigger(run, trigger);
        if (!await enqueueChildren(issueRef, { request: retryRequest, receiptEventId, fenced }, children, deps)) {
            correlatedLogger.info({ jobId, issue: issueRef.number, retryCommentId: retryRequest?.commentId }, 'Retry request\'s run was already accepted; adding nothing');
            await settleAcceptedRequest(issueRef, submission, retryRequest, deps);
            return { status: 'skipped', reason: 'retry_request_already_dispatched', issueNumber: issueRef.number };
        }
        for (const child of children) {
            correlatedLogger.info({
                jobId,
                childJobId: child.opts.jobId,
                issue: issueRef.number,
                base: child.data.baseBranch,
                agent: child.data.agentAlias,
                model: child.data.modelName,
                reasoningLevel
            }, 'Enqueued child job');
        }
        const jobsEnqueued = children.length;

        // Ordered on the history the run was selected on, which shows the receipt it read.
        if (submission) await deps.recordDispatch(submission.id, receiptEventId, receiptFence(submission, deps, { events: run.events }));
        await releaseRetryRequest(issueRef, retryRequest, deps);
        correlatedLogger.info({ jobId, issue: issueRef.number, jobsEnqueued }, 'Matrix dispatcher job complete.');
        return { status: 'dispatched', jobsEnqueued, issueNumber: issueRef.number };

    } catch (error) {
        return handleDispatchFailure(error, { job, issueRef, submission, octokit, log: correlatedLogger }, deps);
    }
}
