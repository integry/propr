import { INSTANCE_EVENT_STREAM, type PluginEventInput, type RepositoryEvent } from '@propr/shared';
import type { NotificationKind } from '../../_shared/notifications.js';

/**
 * One hand-written journal event per notification kind, as the dispatcher
 * delivers it. Each plugin's `fixtures/messages.json` holds the request body
 * its service receives for these events, with the settings of
 * `CHAT_FIXTURE_SETTINGS`.
 */
export const CHAT_FIXTURE_SETTINGS = { proprUrl: 'https://propr.example.com/' };

const base = (seq: number, overrides: Partial<RepositoryEvent>): RepositoryEvent => ({
  seq, repository: 'acme/api', domain: 'pull_request', type: 'opened', entityId: '12', prNumber: 12, issueNumber: 9, planId: null,
  headSha: '0123456789abcdef0123456789abcdef01234567', payload: {}, occurredAt: '2026-11-16T12:00:00.000Z', ...overrides,
});

/** An instance-level runner event: written to the reserved `_instance/runners` stream, never a repository. */
const runner = (seq: number, type: string, id: string, payload: RepositoryEvent['payload']): RepositoryEvent => base(seq, {
  repository: INSTANCE_EVENT_STREAM, domain: 'runner', type, entityId: id, prNumber: null, issueNumber: null, headSha: null, payload,
});

export const CHAT_FIXTURE_EVENTS: Record<NotificationKind, RepositoryEvent> = {
  'pull_request.opened': base(201, { payload: { draft: false, baseRef: 'main' } }),
  'review.below_threshold': base(202, { type: 'review_scored', payload: { score: 7, goal: 9, goalReached: false, source: 'ultrafix', cycle: 1, reviewerModel: 'pi-anthropic/claude-opus-5-5' } }),
  'review.at_or_above_threshold': base(203, { type: 'review_scored', payload: { score: 10, goal: null, goalReached: null, source: 'review', cycle: null, reviewerModel: 'openai/gpt-5.6-mini' } }),
  'pull_request.ultrafix_ended': base(204, { type: 'ultrafix_ended', payload: { outcome: 'goal_reached', finalScore: 9.2, reason: 'Done', workEpoch: 2 } }),
  'pull_request.merged': base(205, { type: 'merged' }),
  'pull_request.closed': base(206, { type: 'closed', issueNumber: null }),
  'task.failed': base(207, {
    domain: 'task', type: 'failed', entityId: 'task-42', prNumber: null, issueNumber: 9, headSha: null,
    payload: { taskId: 'task-42', kind: 'implementation', issueNumber: 9, prNumber: null, agent: 'claude', model: 'openai/gpt-5.6-mini', attempts: 2, status: 'failed', terminalReason: 'timed_out', durationMs: 1_830_000, pullRequest: null, failureCategory: 'timed_out' },
  }),
  'epic_queue.blocked': base(208, { domain: 'epic_queue', type: 'blocked', entityId: '7', prNumber: null, issueNumber: 30, planId: 'plan-1', headSha: null, payload: { headIssue: 31, blockedReason: 'Waiting for review' } }),
  'epic_queue.completed': base(209, { domain: 'epic_queue', type: 'completed', entityId: '7', prNumber: null, issueNumber: 30, planId: 'plan-1', headSha: null, payload: { fromIssue: 30, cursor: 4 } }),
  'runner.connected': runner(210, 'connected', 'gpu-box', { runner: 'gpu-box', name: 'GPU box', kind: 'docker', usedBy: ['claude-prod', 'codex'] }),
  'runner.disconnected': runner(211, 'disconnected', 'gpu-box', { runner: 'gpu-box', name: 'GPU box', kind: 'docker', usedBy: ['claude-prod', 'codex'] }),
  'runner.at_limit': runner(212, 'at_limit', 'gpu-box', {
    runner: 'gpu-box', kind: 'docker', limit: 4, running: 4, waiting: 3, since: '2026-11-16T11:54:00.000Z', sustainedSeconds: 360, usedBy: ['claude-prod', 'codex'],
  }),
  'runner.provision_failed': runner(213, 'provision_failed', 'cloud-pool', {
    runner: 'cloud-pool', plugin: 'hetzner', provider: 'cx', provisioningId: 'prov-7f3a', attempt: 3, retrying: false, error: 'server_limit_exceeded: the project has reached its server limit',
  }),
};

export const eventInput = (event: RepositoryEvent, attempt = 1): PluginEventInput => ({ kind: 'event', event, deliveryId: `evt-${event.seq}-notify`, attempt });
