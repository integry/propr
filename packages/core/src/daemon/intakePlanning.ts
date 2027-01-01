import { excludeLabelsFor, readTriggerApplicationEvidence } from './triggerApplicationEvidence.js';
import { isAuthorizedIssueTriggerActor } from './issueTriggerAuthorization.js';
import { repositoryNotificationsEnabled } from '../services/taskPlanning/epicQueueBlockedNotify.js';
import { parseContextConfigRecord } from '../services/taskPlanning/planSpendCeiling.js';
import { v5 as uuidv5 } from 'uuid';
import { createHash, randomUUID } from 'node:crypto';
import { isValidGitBranchName } from '@propr/shared';
import { readVerifiedRepositoryDefaultBranch } from '../services/planBaseBranch.js';
import { runWithPlannerAbortContext } from '../claude/docker/dockerAbortController.js';
import type { DetectedIssue } from '../webhook/webhookHandler.js';
import { intakePlannerRepository, detectVerifiedBotUsername } from './configLoader.js';
import type { RepoToMonitor } from '../config/configManager.js';
import { acquireDispatchLock } from '../services/taskSubmissionService.js';
import { db } from '../db/connection.js';
import { getAuthenticatedOctokit, getGitHubInstallationToken } from '../auth/githubAuth.js';
import type { Plan } from '../claude/prompts/plannerPrompts.js';
import { appendRepositoryEvent } from '../services/repositoryEventJournal.js';
import { createNotificationEvent } from '../services/notificationService.js';

const services = { getAuthenticatedOctokit, getGitHubInstallationToken, detectVerifiedBotUsername,
    ensureRepoCloned: async (options: Parameters<typeof import('../git/repoManager.js').ensureRepoCloned>[0]) =>
        (await import('../git/repoManager.js')).ensureRepoCloned(options),
    generatePlan: async (options: Parameters<typeof import('../services/taskPlanningService.js').generatePlan>[0]) =>
        (await import('../services/taskPlanningService.js')).generatePlan(options),
    appendRepositoryEvent, createNotificationEvent };

export async function planIssueIntake(issue: DetectedIssue, triggers: string[], deps = services, isCurrent?: () => Promise<boolean>): Promise<DetectedIssue | null> {
    if (issue.labels.some(label => label.toLowerCase() === 'skip-plan')) return issue;
    const config = await intakePlannerRepository(issue.repoOwner + '/' + issue.repoName);
    if (!config) return issue;
    const release = await acquireDispatchLock(db, 'intake-' + issue.id);
    if (!release) throw new Error('Issue intake planning is already running');
    try {
        return await prepareIntakePlan(issue, triggers, config, deps, isCurrent);
    } finally {
        await release();
    }
}

async function prepareIntakePlan(issue: DetectedIssue, triggers: string[], config: RepoToMonitor, deps: typeof services, verifyDispatch?: () => Promise<boolean>): Promise<DetectedIssue | null> {
    const repository = config.name;
    const repositoryKey = repository.toLowerCase();
    const identity = { repository, issue_number: issue.number };
    const readLinks = (database: typeof db) => database('plan_issues')
        .whereRaw('lower(plan_issues.repository) = ?', [repositoryKey]).where({ issue_number: issue.number })
        .join('task_drafts', 'task_drafts.draft_id', 'plan_issues.draft_id')
        .select('plan_issues.id', 'plan_issues.status', 'plan_issues.task_id', 'plan_issues.pr_number',
            'plan_issues.issue_dispatch_id', 'task_drafts.draft_id', 'task_drafts.context_config');
    const isManual = (link: { context_config: unknown }) => !parseContextConfigRecord(link.context_config).intakeRevision;
    if ((await readLinks(db)).some(isManual)) return issue;
    const octokit = await deps.getAuthenticatedOctokit();
    const params = { owner: issue.repoOwner, repo: issue.repoName, issue_number: issue.number };
    const exclusions = excludeLabelsFor(triggers);
    const trigger = issue.renewedTrigger ?? triggers.find(label => issue.labels.includes(label));
    const isCurrent = verifyDispatch ?? (async () => {
        const { data } = await octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}', params);
        const names = data.labels.map(label => typeof label === 'string' ? label : label.name);
        if (data.state !== 'open' || !trigger || !names.includes(trigger) || exclusions.some(label => names.includes(label))) return false;
        if (!issue.legacyPollEventId) return true;
        const evidence = await readTriggerApplicationEvidence({ owner: params.owner, repo: params.repo, issueNumber: issue.number,
            octokit, targetLabels: [trigger], staleMarkers: exclusions });
        if (!evidence.activeApplicationId && !evidence.staleSinceApplied) throw new Error('Cannot verify the queued polling trigger');
        return evidence.activeApplicationId === issue.legacyPollEventId && !evidence.staleSinceApplied;
    });
    const { data: current } = await octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}', params);
    const labels = current.labels.map(label => typeof label === 'string' ? label : label.name);
    if (current.state !== 'open' || !trigger || !labels.includes(trigger)) return null;
    if (labels.some(label => label?.toLowerCase() === 'skip-plan')) return issue;
    const comments = await octokit.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', { ...params, per_page: 100 });
    const bot = (await deps.detectVerifiedBotUsername()).toLowerCase();
    const isOwn = (login?: string) => login?.toLowerCase() === bot;
    const body = issue.issueBodySnapshot ? issue.issueBodySnapshot.body : current.body;
    const sourceComments = (list: typeof comments) => list.filter(c => c.user?.login && isAuthorizedIssueTriggerActor(c.user.login)
        && !(isOwn(c.user?.login) && c.body?.startsWith('<!-- propr-intake:'))).map(c => c.body);
    const discussion = sourceComments(comments);
    const brief = [issue.title, body, ...(discussion.length ? ['## Issue comments', ...discussion] : [])].filter(Boolean).join('\n\n');
    const baseLabel = labels.find(label => label?.startsWith('base-'));
    const selectedBranch = baseLabel?.slice('base-'.length) || config.baseBranch;
    const baseBranch = selectedBranch && selectedBranch !== 'HEAD' ? selectedBranch : await readVerifiedRepositoryDefaultBranch(octokit, params);
    if (baseBranch.startsWith('-') || !isValidGitBranchName(baseBranch)) throw new Error('Invalid intake base branch');
    const revision = createHash('sha256').update(JSON.stringify([repositoryKey, issue.number, brief, baseBranch])).digest('hex');
    const draftId = uuidv5('propr:issue-intake:' + revision, uuidv5.URL);
    const userId = issue.triggeredBy?.endsWith('[bot]') && current.user?.id
        ? String(current.user.id) : issue.triggeredById || String(current.user?.id ?? 'system');
    if (!await isCurrent()) return null;
    const plan = await generateIntakePlan({ draftId, revision, userId, brief, repository, issue, baseBranch, deps });
    if (plan.length !== 1) throw new Error('Intake planning requires exactly one plan item');
    const item = plan[0];
    const blocked = /^\s*NEEDS_INPUT\b/i.test(item.implementation);
    const specification = [item.title, item.body, item.implementation, item.notes].filter(Boolean).join('\n\n');
    const marker = '<!-- propr-intake:' + revision + ' -->';
    const questions = item.implementation.replace(/^\s*NEEDS_INPUT\s*/i, '').trim();
    if (blocked && !questions) throw new Error('Planner requested clarification without providing questions');
    // Planning can take minutes. Recheck the source and trigger before publishing a decision.
    const { data: latest } = await octokit.request('GET /repos/{owner}/{repo}/issues/{issue_number}', params);
    const latestLabels = latest.labels.map(label => typeof label === 'string' ? label : label.name);
    if (latest.state !== 'open' || !latestLabels.includes(trigger)) return null;
    if (latestLabels.some(label => label?.toLowerCase() === 'skip-plan')) return issue;
    const latestComments = await octokit.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/comments', { ...params, per_page: 100 });
    if (baseLabel !== latestLabels.find(label => label?.startsWith('base-')) || current.title !== latest.title || current.body !== latest.body || JSON.stringify(sourceComments(latestComments)) !== JSON.stringify(discussion)) {
        throw new Error('Issue changed during intake planning');
    }
    if (!await isCurrent()) return null;
    if (!blocked) {
        const linked = await db.transaction(async trx => {
            const links = await readLinks(trx);
            if (links.some(isManual)) return false;
            if (links.some(link => link.draft_id === draftId)) return true;
            await trx('task_drafts').where({ draft_id: draftId }).update({ status: 'executed',
                initial_prompt: brief + '\n\n## Approved implementation specification\n\n' + specification,
                plan_json: JSON.stringify([{ ...item, issue_number: issue.number, issue_url: issue.url }]),
            });
            const previous = links.find(link => link.status === 'pending' && !link.task_id && !link.pr_number && !link.issue_dispatch_id);
            if (previous) {
                const updated = await trx('plan_issues').where({ id: previous.id, draft_id: previous.draft_id, status: 'pending' })
                    .whereNull('task_id').whereNull('pr_number').whereNull('issue_dispatch_id').update({ repository, draft_id: draftId, plan_item_id: item.id });
                if (!updated) throw new Error('Intake plan link changed during planning');
            } else {
                await trx('plan_issues').insert({ ...identity, draft_id: draftId, plan_item_id: item.id }).onConflict(['draft_id','issue_number']).ignore();
            }
            return true;
        });
        if (!linked || !await isCurrent()) return null;
    }
    if (!latestComments.some(c => isOwn(c.user?.login) && c.body?.includes(marker))) {
        await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/comments', { ...params,
            body: marker + '\n' + (blocked ? questions : '<details><summary>Approved implementation plan</summary>\n\n' + specification.slice(0, 64000) + '\n\n</details>') });
    }
    if (blocked) {
        if (!await isCurrent()) return null;
        const key = 'intake-needs-input:' + revision;
        const occurredAt = new Date().toISOString();
        const result = await deps.appendRepositoryEvent(db, { repository, domain: 'plan', type: 'start_refused', entityId: draftId, planId: draftId, issueNumber: issue.number,
            payload: { code: 'NEEDS_INPUT', reason: questions.slice(0, 500), source: 'issue_intake' }, occurredAt, dedupeKey: key });
        if (result.status === 'failed') throw new Error('Could not journal intake questions');
        if (await repositoryNotificationsEnabled(repository)) {
            if (!await isCurrent()) return null;
            await deps.createNotificationEvent({ deduplicationKey: key, kind: 'plan', severity: 'warning', title: 'Issue needs clarification',
                body: questions.slice(0, 500), target: { type: 'plan', repository, draftId }, actions: ['dismiss'], occurredAt }, [userId]);
        }
        if (!await isCurrent()) return null;
        await octokit.request('POST /repos/{owner}/{repo}/issues/{issue_number}/labels', { ...params, labels: [config.needsInputLabel || 'human-intervention-needed'] });
        // Keep a trigger until every processing marker is cleared, so interrupted cleanup can resume.
        const cleanup = [...triggers.map(label => label + '-processing'), ...triggers.filter(label => label !== trigger), trigger];
        for (const name of cleanup.filter(label => latestLabels.includes(label))) {
            if (!await isCurrent()) return null;
            try { await octokit.request('DELETE /repos/{owner}/{repo}/issues/{issue_number}/labels/{name}', { ...params, name }); }
            catch (error) { if ((error as {status?: number}).status !== 404) throw error; }
        }
        return null;
    }
    if (!await isCurrent()) return null;
    return { ...issue, approvedIntakeSpecification: specification };
}

async function generateIntakePlan({ draftId, revision, userId, brief, repository, issue, baseBranch, deps }: {
    draftId: string; revision: string; userId: string; brief: string; repository: string;
    issue: DetectedIssue; baseBranch: string; deps: typeof services;
}): Promise<Plan> {
    await db('task_drafts').insert({ draft_id: draftId, repository, user_id: userId, name: issue.title.slice(0, 255),
        plan_json: null, initial_prompt: brief, status: 'draft',
        context_config: JSON.stringify({ granularity: 'single', intakeRevision: revision, baseBranch }),
    }).onConflict('draft_id').ignore();
    const draft = await db('task_drafts').where({ draft_id: draftId }).first();
    if (['review', 'executed'].includes(draft.status) && draft.plan_json) return JSON.parse(draft.plan_json);
    const runId = randomUUID();
    const claimed = await db('task_drafts').where({ draft_id: draftId }).whereIn('status', ['draft', 'failed', 'generating'])
        .update({ status: 'generating', generation_trace: JSON.stringify({ steps: [], startedAt: new Date().toISOString(), runId }) });
    if (!claimed) throw new Error('Intake planning is in progress');
    try {
        const githubToken = await deps.getGitHubInstallationToken();
        const worktreePath = await deps.ensureRepoCloned({ repoUrl: 'https://github.com/' + repository + '.git', owner: issue.repoOwner,
            repoName: issue.repoName, authToken: githubToken, baseBranch });
        return await runWithPlannerAbortContext(draftId, runId, () => deps.generatePlan({ draftId, worktreePath, githubToken, runId, checkIntakeReadiness: true }));
    } catch (error) {
        await db('task_drafts').where({ draft_id: draftId, status: 'generating' }).update({ status: 'failed' });
        throw error;
    }
}
