import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import type { Redis } from 'ioredis';
import type { PluginLinkedFollowupResult, PluginProprOperation } from '@propr/shared';
import { PluginSdkError } from '@propr/shared';
import { readPrOriginRegistry } from '../intake/prOriginRegistry.js';
import { readAgentIntakeSkipBlocker } from '../intake/agentIntakeReadiness.js';
import { generateCorrelationId } from '../utils/logger.js';
import { key } from '../webhook/issueUpdateRecord.js';
import { ISSUE_UPDATE_RETENTION_SECONDS } from '../webhook/issueUpdateHandoff.js';
import type { IssueUpdate } from '../webhook/issueUpdates.js';
import { resolvePluginLinkedWork, sendLinkedFollowup, type LinkedMutation, type WorkDestination, type WorkTarget } from './pluginLinkedWork.js';

export interface LinkedDispatchDeps {
  database: Knex; installation?: { pluginId: string; installedAt: number };
  authorize: (target: WorkTarget, operation: PluginProprOperation) => Promise<void>;
  request: <T>(target: WorkTarget, route: string, params: Record<string, unknown>, operation: PluginProprOperation) => Promise<T>;
  redis?: () => Promise<Redis>;
  assignedOnly?: () => Promise<boolean>;
  hasProcessingLabel?: typeof import('../config/configManager.js').hasValidTriggerLabel;
  postedFollowups?: () => Promise<Pick<typeof import('../webhook/commentEventHandler.js'), 'prepareApiFollowup' | 'dispatchPostedFollowup'>>;
}

const unavailable = (): PluginLinkedFollowupResult => ({ state: 'unavailable' });
const pointers = (target: WorkTarget) => { const [owner, repo] = target.repository.split('/'); return { owner, repo }; };
const getRedis = async () => (await import('../queue/taskQueue.js')).getIssueQueueRedis();
const processingLabel: typeof import('../config/configManager.js').hasValidTriggerLabel = async (labels, options) => (await import('../config/configManager.js')).hasValidTriggerLabel(labels, options);
const assignedOnly = async () => (await import('../config/configManagerAssignment.js')).loadFollowupRequiresAssignment();
const latest = (deps: LinkedDispatchDeps, t: WorkTarget) => deps.authorize(t, 'followUpLinkedWork');

/** If a PR was published while deciding, never append behind its final drain. The caller must not guess another destination. */
const APPEND = `if redis.call('exists', KEYS[2]) == 1 then return 0 end
redis.call('zadd', KEYS[1], 'NX', ARGV[1], ARGV[2]); redis.call('expire', KEYS[1], ARGV[3]); return 1`;

async function recordIssue(deps: LinkedDispatchDeps, mutation: LinkedMutation, redis: Redis): Promise<PluginLinkedFollowupResult> {
  const { target, actor, body, sourceId } = mutation;
  const { owner, repo } = pointers(target);
  const issueKey = key({ repoOwner: owner, repoName: repo, number: target.number });
  const update: IssueUpdate = { kind: 'comment', id: createHash('sha256').update(JSON.stringify([deps.installation, sourceId])).digest('hex'), time: Date.now(), text: body, actor };
  await latest(deps, target);
  const appended = await redis.eval(APPEND, 2, issueKey, issueKey + ':pr', update.time, JSON.stringify(update), ISSUE_UPDATE_RETENTION_SECONDS);
  return appended === 1 ? { state: 'recorded' } : unavailable();
}

interface Pull { number: number; state: string; head: { ref: string; repo?: { full_name?: string } }; base: { ref: string; repo?: { full_name?: string } }; assignees?: unknown[]; labels?: { name: string }[] }
async function safePull(deps: LinkedDispatchDeps, target: WorkTarget, pr: number): Promise<Pull | null> {
  const pull = await deps.request<Pull>(target, 'GET /repos/{owner}/{repo}/pulls/{pull_number}', { ...pointers(target), pull_number: pr }, 'followUpLinkedWork');
  if (pull.number !== pr || pull.state !== 'open' || !pull.head?.ref || pull.head.ref === pull.base?.ref
      || [pull.base?.repo, pull.head.repo].some(repo => repo?.full_name?.toLowerCase() !== target.repository.toLowerCase())) return null;
  if ((await readPrOriginRegistry())?.(pull.base.repo, pr) === 'foreign') return null;
  // A provider identity cannot stand in for a GitHub assignee. Missing assignees are not verified empty.
  if (await (deps.assignedOnly ?? assignedOnly)() && (!Array.isArray(pull.assignees) || pull.assignees.length !== 0)) return null;
  // Plugin prose is not a verified GitHub slash command or trigger keyword.
  if (!await (deps.hasProcessingLabel ?? processingLabel)(pull.labels, { fresh: true })) return null;
  return pull;
}

interface Comment { id: number; created_at: string; updated_at: string }
async function publishPull(deps: LinkedDispatchDeps, mutation: LinkedMutation, pr: number, redis: Redis): Promise<PluginLinkedFollowupResult> {
  const { target, body, actor } = mutation, { owner, repo } = pointers(target);
  const pull = await safePull(deps, target, pr);
  if (!pull) return unavailable();
  const { prepareApiFollowup, dispatchPostedFollowup } = await (deps.postedFollowups?.() ?? import('../webhook/commentEventHandler.js'));
  const context = { owner, repo, prNumber: pr };
  // No provider text in the first line or hidden control markers. Ordinary prose dispatch only.
  const quoted = body.replace(/@/g, '@\u200b').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').split(/\r?\n/).map(line => '> ' + line).join('\n');
  const prose = 'Follow-up from ' + actor + ':\n\n' + quoted;
  const posted = await prepareApiFollowup(redis, context, prose);
  // Re-read after registering the comment, immediately before the public write.
  const current = await safePull(deps, target, pr);
  if (!current || current.head.ref !== pull.head.ref) return unavailable();
  await latest(deps, target);
  const comment = await deps.request<Comment>(target, 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments',
    { owner, repo, issue_number: pr, body: posted }, 'followUpLinkedWork');
  if (!Number.isSafeInteger(comment.id) || comment.id <= 0) return { state: 'unknown' };
  const outcome = await dispatchPostedFollowup({ ...context, branchName: pull.head.ref, userId: actor,
    comment: { id: comment.id, created_at: comment.created_at, updated_at: comment.updated_at, body: prose, user: { login: actor, type: 'Bot' } } }, generateCorrelationId(),
    { redisClient: redis, PR_FOLLOWUP_TRIGGER_KEYWORDS: [], jobId: `pr-plugin-followup-${comment.id}`, requiresProcessingLabel: true, beforeSubmission: async () => {
      const fresh = await safePull(deps, target, pr);
      if (!fresh || fresh.head.ref !== pull.head.ref) throw new Error('The PR is no longer eligible for ordinary follow-up');
      await latest(deps, target);
    } });
  return { state: outcome.state === 'queued' ? 'queued' : 'unknown' };
}

async function publish(deps: LinkedDispatchDeps, mutation: LinkedMutation, dest: WorkDestination): Promise<PluginLinkedFollowupResult> {
  const { target } = mutation, { owner, repo } = pointers(target);
  const redis = await (deps.redis ?? getRedis)();
  if (await readAgentIntakeSkipBlocker(redis)) return unavailable();
  if (target.kind === 'issue') {
    const issue = await deps.request<{ state: string; number: number; pull_request?: unknown }>(target, 'GET /repos/{owner}/{repo}/issues/{issue_number}',
      { owner, repo, issue_number: target.number }, 'followUpLinkedWork');
    if (issue.pull_request || issue.number !== target.number || issue.state !== 'open') return unavailable();
  }
  const guarded = { ...deps, authorize: async (t: WorkTarget, operation: PluginProprOperation) => {
    const { destination } = await resolvePluginLinkedWork(deps.database, target);
    if (!destination || destination.kind !== dest.kind || destination.number !== dest.number || destination.task !== dest.task) {
      throw new PluginSdkError('unavailable', 'The linked work changed before dispatch');
    }
    await deps.authorize(t, operation);
  } };
  return dest.kind === 'issue' ? recordIssue(guarded, mutation, redis) : publishPull(guarded, mutation, dest.number, redis);
}

export function linkedPluginWork(deps: LinkedDispatchDeps) {
  return {
    async getLinkedWork(target: WorkTarget) {
      const result = await resolvePluginLinkedWork(deps.database, target);
      await deps.authorize(target, 'getLinkedWork');
      return { state: result.state };
    },
    async followUpLinkedWork(mutation: LinkedMutation) {
      const installation = deps.installation;
      if (!installation || mutation.actor !== 'plugin:' + installation.pluginId) throw new PluginSdkError('unavailable', 'Missing plugin installation');
      await latest(deps, mutation.target);
      return sendLinkedFollowup({ database: deps.database, installation, authorize: () => latest(deps, mutation.target),
        publish: (m, d) => publish(deps, m, d) }, mutation);
    },
  };
}
