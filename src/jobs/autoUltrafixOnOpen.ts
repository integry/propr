import { restoredUltrafixRoles } from '@propr/shared';
import { extractLlmFromLabels, getConfigStrict, getAuthenticatedOctokit, isAutoUltrafixOnOpenEnabledForRepository, isEpicBranch, hasValidTriggerLabel,
    loadPrReviewModel, loadUltrafixReviewPanelSize, loadUltrafixMaxCycles, loadUltrafixPauseSeconds, loadUltrafixRatingGoal, loadUltrafixValidation,
    withUltrafixLabelTransition, readPrOriginRegistry, autoUltrafixOpenIdentity, sameAutoUltrafixOpenIdentity, isAutoUltrafixActorAuthorized,
    findPlanIssueByRepoAndPR, getIssueQueue, type AutoUltrafixOpenReceipt } from '@propr/core';
import { createDefaultState, getUltrafixAutomaticWorkEpoch } from './ultrafixOrchestrationService.js';
import { enqueueNextStep } from './ultrafixLoopContinuationHelpers.js';
import { getUltrafixStepJobId, matchesAutoOpenStep } from './ultrafixStepIdentity.js';
import type { AutoOpenJob } from './autoUltrafixInitialAdmission.js';
import type { UltrafixContinuationParams } from './ultrafixLoopContinuation.js';
import { advanceAutoStartup, discardSupersededAutoStartup, readAutoStartup, reserveAutoUltrafixStartup, type AutoStartupSnapshot } from './autoUltrafixStartupStore.js';
import { LIVE_QUEUE_JOB_STATES, recordUltrafixStepEnqueue } from './ultrafixStepEnqueueMarker.js';
import type { UltrafixPrRef } from './ultrafixResumeIndex.js';
import { signalPullRequestStatus } from './pullRequestStatusSignal.js';
import { ultrafixStartedEvent, ultrafixEndedEvent, writeUltrafixJournalEvent } from './ultrafixJournal.js';

export type AutoOpenParams = Pick<UltrafixContinuationParams, 'owner' | 'repo' | 'pullRequestNumber' | 'redisClient' | 'correlatedLogger' | 'correlationId'> & { receipt: AutoUltrafixOpenReceipt };
type Runtime = Pick<AutoOpenParams, 'redisClient' | 'correlatedLogger'>;
type GitHub = Awaited<ReturnType<typeof getAuthenticatedOctokit>>;
const STARTUP_RECONCILIATION_MS = 2 * 60 * 1000;

function target({ owner, repo, pr }: UltrafixPrRef) { return { owner, repo, pull_number: pr }; }
function hasLabel(labels: { name: string }[], label: string) { return labels.some(item => item.name.toLowerCase() === label); }

async function ownsStartup(receipt: AutoUltrafixOpenReceipt, repository: unknown, pr: number): Promise<boolean> {
    const lookup = await readPrOriginRegistry();
    const origin = lookup?.(repository, pr) ?? 'unknown';
    // Unknown never authorizes a webhook or a configured but unavailable registry.
    return origin === 'self' || (origin !== 'foreign' && receipt.source === 'publication' && !process.env.PROPR_PR_ORIGIN_REGISTRY_FILE);
}

async function webhookStillAuthorized(receipt: AutoUltrafixOpenReceipt, body: string | null, labels: { name: string }[]): Promise<boolean> {
    if (receipt.source !== 'webhook') return true;
    if (body?.includes('<!-- propr-issue-publication:') || !isAutoUltrafixActorAuthorized(receipt.actor)) return false;
    if (receipt.triggerLabel && (!labels.some(label => label.name === receipt.triggerLabel)
        || !await hasValidTriggerLabel([{ name: receipt.triggerLabel }], { fresh: true }))) return false;
    return hasValidTriggerLabel(labels, { fresh: true });
}

/** Re-resolve authenticated GitHub coordinates and current policy on every admission boundary. */
async function eligible(identity: UltrafixPrRef, receipt: AutoUltrafixOpenReceipt, octokit: GitHub, expectedLabel: boolean) {
    const { owner, repo, pr } = identity;
    const { data } = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', target(identity));
    const live = autoUltrafixOpenIdentity(data);
    if (!live || !sameAutoUltrafixOpenIdentity(receipt, live) || live.repository !== `${owner}/${repo}` || live.pr !== pr
        || data.state !== 'open' || data.draft || data.auto_merge || isEpicBranch(data.head.ref) || hasLabel(data.labels, 'no-auto-ultrafix')
        || hasLabel(data.labels, 'ultrafix') !== expectedLabel) return null;
    if (!await ownsStartup(receipt, data.base.repo, pr) || !await webhookStillAuthorized(receipt, data.body, data.labels)) return null;
    // Plan-controlled PRs and explicit /ultrafix retain their existing policy.
    if (await findPlanIssueByRepoAndPR(live.repository, pr, { throwOnError: true, caseInsensitiveRepository: true })) return null;
    if (!await isAutoUltrafixOnOpenEnabledForRepository(owner, repo)) return null;
    return data;
}

async function buildInitialState(identity: UltrafixPrRef, params: AutoOpenParams, workEpoch: number, data: NonNullable<Awaited<ReturnType<typeof eligible>>>) {
    const [goal, maxCycles, pauseSeconds, reviewModel, validation, reviewPanelSize] = await Promise.all([
        loadUltrafixRatingGoal(), loadUltrafixMaxCycles(), loadUltrafixPauseSeconds(), loadPrReviewModel(), loadUltrafixValidation(), loadUltrafixReviewPanelSize(),
    ]);
    let roles: Pick<NonNullable<UltrafixContinuationParams['ultrafixMeta']>, 'reviewModel' | 'fixModel' | 'pins' | 'independent'> = { reviewModel };
    if (await getConfigStrict('ultrafix_independent', false)) {
        const { resolveLoopPins } = await import('./ultrafixPins.js');
        const prModel = extractLlmFromLabels(data.labels, process.env.MODEL_LABEL_PATTERN ?? '^llm-(.+)$', identity.pr, params.correlatedLogger);
        const pins = await resolveLoopPins(reviewModel || prModel || 'default', prModel, params.correlatedLogger);
        roles = { independent: true, pins, reviewModel: pins.reviewer.agentAlias + ':' + pins.reviewer.model, fixModel: pins.fixer.agentAlias + ':' + pins.fixer.model };
    }
    const state = createDefaultState({ ...identity, goal, maxCycles, pauseSeconds, ...roles, validation, reviewPanelSize, workEpoch });
    state.lastAction = 'review';
    state.lastActionTimestamp = new Date().toISOString();
    return state;
}

async function failStartup(runtime: Runtime, snapshot: AutoStartupSnapshot, assertHeld: AssertHeld, reason: string): Promise<boolean> {
    await assertHeld();
    const failed = await advanceAutoStartup(runtime.redisClient, snapshot, 'failed', `${reason}; automatic startup stopped. Use /ultrafix to retry.`);
    if (!failed) return false;
    const { owner, repo, pr } = failed.state;
    signalPullRequestStatus(`${owner}/${repo}`, pr);
    await writeUltrafixJournalEvent(ultrafixEndedEvent(snapshot.state, { outcome: 'failed', finalScore: null, reason: failed.state.completionReason })).catch(() => undefined);
    runtime.correlatedLogger.warn({ owner, repo, pr, reason }, 'Automatic Ultrafix startup failed; manual review required');
    const { receipt, phase } = snapshot.state.autoOpenStartup;
    const hint = 'Automatic Ultrafix startup failed. Use `/ultrafix` to retry.';
    try {
        const octokit = await getAuthenticatedOctokit();
        const { data } = await octokit.request('GET /repos/{owner}/{repo}/pulls/{pull_number}', target(failed.state));
        // A moved head still needs a check on the original SHA. A reused slug
        // must never receive mutations intended for the previous repository.
        if (data.id !== receipt.prId || data.base.repo.id !== receipt.repositoryId) return true;
        const attempt = async (send: () => Promise<unknown>) => {
            try {
                await assertHeld();
                if (await getUltrafixAutomaticWorkEpoch(runtime.redisClient, owner, repo, pr) !== failed.state.workEpoch) return;
                await send();
            } catch (err) {
                runtime.correlatedLogger.warn({ err, owner, repo, pr }, 'Automatic Ultrafix rollback action failed');
            }
        };
        if (['label-confirmed', 'enqueue-uncertain', 'admitted'].includes(phase) && hasLabel(data.labels, 'ultrafix')) {
            await attempt(() => octokit.request('DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels/{name}', {
                owner, repo, issue_number: pr, name: 'ultrafix',
            }));
        }
        await attempt(() => octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', {
            owner, repo, issue_number: pr, body: hint,
        }));
        await attempt(() => octokit.request('POST /repos/{owner}/{repo}/check-runs', {
            owner, repo, name: 'ProPR review', head_sha: receipt.head, status: 'completed', conclusion: 'failure',
            output: { title: 'Ultrafix startup failed', summary: hint },
        }));
    } catch (err) {
        runtime.correlatedLogger.warn({ err, owner, repo, pr }, 'Could not verify automatic Ultrafix rollback target');
    }
    return true;
}

async function currentSnapshot(runtime: Runtime, identity: UltrafixPrRef, snapshot: AutoStartupSnapshot): Promise<boolean> {
    return (await readAutoStartup(runtime.redisClient, identity))?.raw === snapshot.raw
        && await getUltrafixAutomaticWorkEpoch(runtime.redisClient, identity.owner, identity.repo, identity.pr) === snapshot.state.workEpoch;
}

export async function autoUltrafixOnOpen(params: AutoOpenParams): Promise<void> {
    const { owner, repo, pullRequestNumber: pr, redisClient, receipt } = params;
    const identity = { owner, repo, pr };
    if (!receipt || !await isAutoUltrafixOnOpenEnabledForRepository(owner, repo)) return;
    await withUltrafixLabelTransition(redisClient, identity, async assertHeld => {
        const workEpoch = await getUltrafixAutomaticWorkEpoch(redisClient, owner, repo, pr) + 1;
        const octokit = await getAuthenticatedOctokit();
        const data = await eligible(identity, receipt, octokit, false);
        if (!data) return;
        const state = await buildInitialState(identity, params, workEpoch, data);
        // Model resolution may take time. Re-read all admission facts under the lease.
        if (!await eligible(identity, receipt, octokit, false)) return;
        await assertHeld();
        const autoOpenStartup = { receipt, jobId: getUltrafixStepJobId(owner, repo, pr, { action: 'review', workEpoch, stepNumber: 1 }),
            phase: 'reserved' as const, deadline: Date.now() + STARTUP_RECONCILIATION_MS };
        if (!await reserveAutoUltrafixStartup(redisClient, { ...state, autoOpenStartup })) return;
        const reserved = await readAutoStartup(redisClient, identity);
        if (reserved?.state.workEpoch !== workEpoch || reserved.state.autoOpenStartup.phase !== 'reserved') return;
        if (await currentSnapshot(params, identity, reserved)) await startReserved(params, reserved, octokit, assertHeld);
    });
}

type AssertHeld = () => Promise<void>;

/** A reserved receipt has not attempted its label mutation yet. Persist intent
 * first, so a process lost after a successful POST cannot replay that write. */
async function startReserved(runtime: Runtime, reserved: AutoStartupSnapshot, octokit: GitHub, assertHeld: AssertHeld): Promise<void> {
    const { state } = reserved;
    const { owner, repo, pr, autoOpenStartup: { receipt } } = state;
    const identity = { owner, repo, pr };
    signalPullRequestStatus(`${owner}/${repo}`, pr);
    await writeUltrafixJournalEvent(ultrafixStartedEvent(state)).catch(() => undefined);
    const label = await advanceAutoStartup(runtime.redisClient, reserved, 'label-uncertain');
    if (!label) return;
    try {
        if (!await eligible(identity, receipt, octokit, false)) { await failStartup(runtime, label, assertHeld, 'Admission policy changed before label mutation'); return; }
        await assertHeld();
        if (!await currentSnapshot(runtime, identity, label)) return;
        await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/labels', { owner, repo, issue_number: pr, labels: ['ultrafix'] });
    } catch (error) {
        runtime.correlatedLogger.warn({ err: error, ...identity }, 'Automatic Ultrafix label acknowledgment uncertain');
        return;
    }
    const confirmed = await advanceAutoStartup(runtime.redisClient, label, 'label-confirmed');
    if (confirmed) await enqueueConfirmed(runtime, confirmed, octokit, assertHeld);
}

/** A confirmed label receipt has not yet attempted its initial job insertion. */
async function enqueueConfirmed(runtime: Runtime, confirmed: AutoStartupSnapshot, octokit: GitHub, assertHeld: AssertHeld): Promise<void> {
    const { state } = confirmed;
    const { owner, repo, pr, autoOpenStartup: startup } = state;
    const identity = { owner, repo, pr };
    const { redisClient } = runtime;
    if (!await eligible(identity, startup.receipt, octokit, true)) { await failStartup(runtime, confirmed, assertHeld, 'Admission policy changed before enqueue'); return; }
    await assertHeld();
    const pending = await advanceAutoStartup(redisClient, confirmed, 'enqueue-uncertain');
    if (!pending) return;
    try {
        await assertHeld();
        if (!await currentSnapshot(runtime, identity, pending)) return;
        const added = await enqueueNextStep({ ...runtime, owner, repo, pullRequestNumber: pr, correlationId: startup.jobId,
            completedAction: 'review', ultrafixMeta: { mode: 'ultrafix', instructions: '', reviewModel: state.reviewModel, ...restoredUltrafixRoles(state),
                validation: state.validationMode, goal: state.goal, maxCycles: state.maxCycles, pauseSeconds: state.pauseSeconds,
                reviewPanelSize: state.reviewPanelSize, workEpoch: state.workEpoch, autoOpenReceiptId: startup.jobId }, beforeInitialAutoOpenAdd: async () => {
            if (!await eligible(identity, startup.receipt, octokit, true)) {
                await failStartup(runtime, pending, assertHeld, 'Admission policy changed before queue insertion');
                throw new Error('Automatic startup admission revoked');
            }
            await assertHeld();
            if (!await currentSnapshot(runtime, identity, pending)) throw new Error('Automatic startup superseded before queue insertion');
        } }, 'review', 0, 1);
        // BullMQ may acknowledge a duplicate without inserting our payload.
        if (added && await hasExactLiveInitialJob(identity, pending)) {
            await assertHeld();
            await advanceAutoStartup(redisClient, pending, 'admitted');
        }
    } catch (error) {
        runtime.correlatedLogger.warn({ err: error, ...identity }, 'Automatic Ultrafix enqueue acknowledgment uncertain');
    }
}

async function hasExactLiveInitialJob(identity: UltrafixPrRef, snapshot: AutoStartupSnapshot): Promise<boolean> {
    const startup = snapshot.state.autoOpenStartup;
    const queue = await getIssueQueue();
    const job = await queue.getJob(startup.jobId);
    const data = job?.data;
    if (!job || job.name !== 'processPullRequestComment' || !data || !('ultrafixMeta' in data)) return false;
    if (data.ultrafixMeta?.autoOpenReceiptId !== startup.jobId || data.ultrafixMeta.autoOpenStepId !== startup.jobId || data.ultrafixMeta.workEpoch !== snapshot.state.workEpoch
        || data.repoOwner !== identity.owner || data.repoName !== identity.repo || data.pullRequestNumber !== identity.pr || data.commandMode !== 'review') return false;
    return (['paused', ...LIVE_QUEUE_JOB_STATES] as readonly string[]).includes(await job.getState());
}

/** A startup may have died between any persisted phase and its remote ACK.
 * Do not replay a label mutation or add an absent/terminal queue job. */
export async function reconcileAutoUltrafixStartup(identity: UltrafixPrRef, runtime: Runtime): Promise<boolean> {
    const { redisClient } = runtime;
    const initial = await readAutoStartup(redisClient, identity);
    if (!initial || ['admitted', 'failed'].includes(initial.state.autoOpenStartup.phase)) return false;
    await withUltrafixLabelTransition(redisClient, identity, async assertHeld => {
        const snapshot = await readAutoStartup(redisClient, identity);
        if (!snapshot || ['admitted', 'failed'].includes(snapshot.state.autoOpenStartup.phase)) return;
        if (!await currentSnapshot(runtime, identity, snapshot)) { await discardSupersededAutoStartup(redisClient, snapshot); return; }
        const startup = snapshot.state.autoOpenStartup;
        if (Date.now() >= startup.deadline) { await failStartup(runtime, snapshot, assertHeld, 'Startup acknowledgment could not be verified'); return; }
        if (startup.phase === 'reserved' || startup.phase === 'label-confirmed') {
            const octokit = await getAuthenticatedOctokit();
            if (startup.phase === 'reserved') await startReserved(runtime, snapshot, octokit, assertHeld);
            else await enqueueConfirmed(runtime, snapshot, octokit, assertHeld);
            return;
        }
        if (startup.phase === 'enqueue-uncertain' && await hasExactLiveInitialJob(identity, snapshot)) {
            const octokit = await getAuthenticatedOctokit();
            if (!await eligible(identity, startup.receipt, octokit, true)) { await failStartup(runtime, snapshot, assertHeld, 'Recovered startup no longer authorized'); return; }
            await assertHeld();
            if (!await currentSnapshot(runtime, identity, snapshot)) return;
            await recordUltrafixStepEnqueue(redisClient, identity, { jobId: startup.jobId, workEpoch: snapshot.state.workEpoch, delayMs: 0 });
            if (!await hasExactLiveInitialJob(identity, snapshot)) return;
            await assertHeld();
            await advanceAutoStartup(redisClient, snapshot, 'admitted');
        }
    });
    return true;
}

export async function authorizeOwnedInitialAutoUltrafixJob(job: AutoOpenJob, runtime: Runtime, reviewedHead?: string): Promise<boolean> {
    if (!job.data.ultrafixMeta) return true;
    const identity = { owner: job.data.repoOwner, repo: job.data.repoName, pr: job.data.pullRequestNumber };
    const { ultrafixMeta: meta, commandMode } = job.data;
    const first = await readAutoStartup(runtime.redisClient, identity);
    if (!first) return !meta.autoOpenReceiptId && !meta.autoOpenStepId;
    if (!first.state.active || !matchesAutoOpenStep(first.state, commandMode, meta)) return false;
    // Once the first review was consumed, a replacement carrying its logical
    // review:1 ID cannot masquerade as a continuation, even with a new job.id.
    if (first.state.reviewCount > 0) return first.state.autoOpenStartup.phase === 'admitted' && currentSnapshot(runtime, identity, first);
    await reconcileAutoUltrafixStartup(identity, runtime);
    return withUltrafixLabelTransition(runtime.redisClient, identity, async assertHeld => {
        const snapshot = await readAutoStartup(runtime.redisClient, identity);
        if (!snapshot || !snapshot.state.active || snapshot.state.autoOpenStartup.phase !== 'admitted'
            || !matchesAutoOpenStep(snapshot.state, commandMode, meta)) return false;
        const octokit = await getAuthenticatedOctokit();
        if ((reviewedHead !== undefined && reviewedHead !== snapshot.state.autoOpenStartup.receipt.head)
            || !await eligible(identity, snapshot.state.autoOpenStartup.receipt, octokit, true)) {
            await failStartup(runtime, snapshot, assertHeld, 'Initial review no longer authorized'); return false;
        }
        await assertHeld();
        return currentSnapshot(runtime, identity, snapshot);
    });
}
