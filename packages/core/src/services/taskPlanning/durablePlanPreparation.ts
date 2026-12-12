import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { db } from '../../db/connection.js';
import { getAuthenticatedOctokit } from '../../auth/githubAuth.js';
import type { DispatchOwnership } from '../../queue/issueDispatchLedger.js';
import type { IssueJobData } from '../../queue/taskQueue.types.js';
import logger from '../../utils/logger.js';
import { ensureEpicPR, isEpicBranch } from '../epicPRService.js';
import { activeDispatchPlan } from '../issueDispatchProjection.js';
import { ensurePlanBaseBranch } from '../planBaseBranch.js';
import { ensureEpicTrackingIssue } from './epicTrackingIssue.js';
import { parseContextConfigRecord } from './planSpendCeiling.js';

type Octokit = Awaited<ReturnType<typeof getAuthenticatedOctokit>>;
export interface DurablePlanPreparation {
    baseBranch: string;
    epic?: { draftId: string; firstIssueNumber: number; planName: string; label: string };
}

/** A read-only preparation receipt. Children of the same draft use the same
 * canonical ref, even when parallel admissions or recovery race. */
export function prepareDurablePlan(baseBranch: string, epic?: {
    draftId: string; firstIssueNumber: number; planName: string; existingLabel?: unknown;
}): DurablePlanPreparation {
    if (!epic) return { baseBranch };
    const { draftId, firstIssueNumber, planName, existingLabel } = epic;
    const digest = createHash('sha256').update(draftId).digest('hex');
    const label = typeof existingLabel === 'string' && existingLabel
        ? existingLabel : `base-${firstIssueNumber}-epic-propr-${digest.slice(0, 24)}-${digest.slice(24, 27)}`;
    if (!label.startsWith('base-') || label === 'base-') throw new Error('Invalid stored epic base selector');
    return { baseBranch, epic: { draftId, firstIssueNumber, planName, label } };
}

async function assertPlanClaim(database: Knex, data: IssueJobData, owner: DispatchOwnership) {
    const plan = await activeDispatchPlan(database, owner.identity.dispatch_id, `${data.repoOwner}/${data.repoName}`, data.number);
    const claimed = await plan?.rows.whereExists(database('issue_dispatch_jobs').select('id').where({
        id: owner.jobId, dispatch_id: owner.identity.dispatch_id, claim_token: owner.token, kind: 'parent', state: 'running',
    }).whereNotNull('effects_started_at')).first('draft_id');
    if (!claimed || (data.durablePlanPreparation?.epic && claimed.draft_id !== data.durablePlanPreparation.epic.draftId)) {
        throw new Error('Durable plan setup lost its exact parent claim');
    }
}

async function readEpicContext(database: Knex, epic: NonNullable<DurablePlanPreparation['epic']>) {
    const draft = await database('task_drafts').where({ draft_id: epic.draftId }).first('context_config');
    if (!draft) throw new Error('Durable plan setup has no draft');
    const context = parseContextConfigRecord(draft.context_config);
    if (context.epicLabel && context.epicLabel !== epic.label) throw new Error('Stored epic branch changed after plan admission');
    return context;
}

/** Only an admitted parent can alter GitHub or the draft. The immutable
 * routing payload already contains the target label; network recovery never
 * generates a new name or re-reads configuration to choose another branch. */
export async function publishDurablePlanPreparation(data: IssueJobData, owner: DispatchOwnership, {
    database = db, getOctokit = getAuthenticatedOctokit,
}: { database?: Knex; getOctokit?: () => Promise<Pick<Octokit, 'request'>> } = {}): Promise<void> {
    const prep = data.durablePlanPreparation;
    if (!prep) return;
    const { repoOwner, repoName } = data;
    const { epic, baseBranch } = prep;
    await assertPlanClaim(database, data, owner);
    const github = await getOctokit();
    const request = (async (...args: Parameters<Octokit['request']>) => {
        await assertPlanClaim(database, data, owner);
        if (epic) await readEpicContext(database, epic);
        return github.request(...args);
    }) as Octokit['request'];
    const log = logger.withCorrelation(data.correlationId ?? owner.identity.dispatch_id);
    await ensurePlanBaseBranch({ request }, { owner: repoOwner, repo: repoName, baseBranch, log });
    if (!epic) return;
    if (!(await readEpicContext(database, epic)).epicLabel) {
        const branchName = epic.label.slice(5);
        if (!isEpicBranch(branchName)) throw new Error('Invalid durable epic branch name');
        const issues = await database('plan_issues').where({ draft_id: epic.draftId }).whereNot('status', 'closed').count({ count: '*' }).first();
        const result = await ensureEpicPR({
            owner: repoOwner, repoName, planName: epic.planName, firstIssueId: epic.firstIssueNumber,
            baseBranch, branchName, issueCount: Number(issues?.count ?? 0), octokit: { request }, correlationId: owner.identity.dispatch_id,
        });
        if (!result.success || result.labelName !== epic.label) throw new Error(result.error ?? 'Epic PR setup returned a different branch');
        await database.transaction(async trx => {
            await assertPlanClaim(trx, data, owner);
            const context = await readEpicContext(trx, epic);
            await trx('task_drafts').where({ draft_id: epic.draftId }).update({
                context_config: JSON.stringify({ ...context, epicLabel: epic.label, ...(result.prNumber ? { epicPrNumber: result.prNumber } : {}) }),
                updated_at: trx.fn.now(),
            });
        });
    }
    await assertPlanClaim(database, data, owner);
    await ensureEpicTrackingIssue({ draftId: epic.draftId, owner: repoOwner, repo: repoName }, { database, request, log });
    await assertPlanClaim(database, data, owner);
    await readEpicContext(database, epic);
}
