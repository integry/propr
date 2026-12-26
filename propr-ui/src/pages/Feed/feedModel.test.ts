import { describe, expect, it } from 'vitest';
import { notificationSchema } from '@propr/shared';
import type { FeedTaskState } from './feedAttention';
import { attentionKeys, attentionRequest, currentPlanAttention, currentTaskAttention, UNVERIFIED } from './feedAttention';
import { feedDayLabel, feedRepositoryOptions, groupFeedEvents, matchesFeedGroup } from './feedModel';

const event = (id: string, time: string, taskId: string, repository = 'demo/project', prNumber?: number) => notificationSchema.parse({
  id, deduplicationKey: id, title: id, body: 'Synthetic task', kind: 'task', severity: 'error', target: { type: 'task', taskId, repository, ...(prNumber ? { prNumber } : { issueNumber: 7 }) }, occurredAt: time, createdAt: time,
  readAt: null, dismissedAt: null, actions: ['dismiss'],
});
const latest = '2026-12-25T10:00:00.000Z';
const older = '2026-12-24T10:00:00.000Z';

describe('Feed subjects and current decisions', () => {
  it('groups known exact task aliases, not matching numbers or neighboring repositories', () => {
    const groups = groupFeedEvents([
      event('failure', older, 'task-a'), event('retry', latest, 'task-a', 'demo/project', 7),
      event('issue-only', older, 'task-b'), event('other-repo', latest, 'task-a', 'demo/other', 7),
    ]);
    expect(groups).toHaveLength(3);
    const pr = groups.find(group => group.repository === 'demo/project' && group.entity === 'pr')!;
    expect(pr.events.map(item => item.id)).toEqual(['retry', 'failure']);
    expect(pr.unread).toBe(2);
    expect(matchesFeedGroup(pr, 'demo/project', 'task', 'unread', new Set())).toBe(true);
    expect(matchesFeedGroup(pr, 'demo/other', 'all', 'all', new Set())).toBe(false);
  });

  it('combines case variants of one repository without combining different owners', () => {
    const groups = groupFeedEvents([
      event('pr', latest, 'same-task', 'Acme/Widget', 12),
      event('issue', older, 'same-task', 'acme/widget'),
      event('neighbor', older, 'same-task', 'Other/Widget', 12),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0]).toMatchObject({ repository: 'Acme/Widget', entity: 'pr', reference: 12, unread: 2 });
    expect(groups[0].events.map(item => item.id)).toEqual(['pr', 'issue']);
    expect(matchesFeedGroup(groups[0], 'acme/widget', 'all', 'all', new Set())).toBe(true);
    expect(matchesFeedGroup(groups[1], 'acme/widget', 'all', 'all', new Set())).toBe(false);
  });

  it('keeps stable filter keys with the latest display spelling and verifies only the matching plan', () => {
    const plan = notificationSchema.parse({ ...event('plan', latest, 'unused'), kind: 'plan',
      target: { type: 'plan', repository: 'Acme/Widget', draftId: 'draft-1' }, actions: ['refine'] });
    const groups = groupFeedEvents([plan, event('old', older, 'task-a', 'acme/widget')]);
    expect(feedRepositoryOptions(groups)).toEqual([{ value: 'acme/widget', label: 'Acme/Widget' }]);
    const request = attentionRequest(groups[0])!;
    const draft = { draft_id: 'draft-1', repository: 'ACME/widget', initial_prompt: '', status: 'review' as const, attachments: [], created_at: latest };
    expect(currentPlanAttention(request, draft)).toMatchObject({ attention: true });
    expect(currentPlanAttention(request, { ...draft, repository: 'Other/Widget' })).toBe(UNVERIFIED);
  });

  it('groups an earlier issue attempt only when its explicit same-repository issue link resolves uniquely', () => {
    const fail = event('previous-attempt', older, 'old');
    const linked = notificationSchema.parse({ ...event('linked-pr', latest, 'new', 'demo/project', 9), target: { type: 'task', repository: 'demo/project', taskId: 'new', issueNumber: 7, prNumber: 9 } });
    expect(groupFeedEvents([fail, linked])).toHaveLength(1);
    const another = notificationSchema.parse({ ...event('other-pr', latest, 'another', 'demo/project', 10), target: { type: 'task', repository: 'demo/project', taskId: 'another', issueNumber: 7, prNumber: 10 } });
    expect(groupFeedEvents([fail, linked, another])).toHaveLength(3);
  });

  it('uses the current task group, suppresses old failures after success or merge, and keeps read attention', () => {
    const [feed] = groupFeedEvents([notificationSchema.parse({ ...event('retry', latest, 'old', 'demo/project', 7), readAt: latest })]);
    const request = attentionRequest(feed)!;
    const group: FeedTaskState = { anchorId: 'old', headId: 'new', repository: 'demo/project', prNumber: 7, issueNumber: 7, status: 'failed', merged: false, planIssueStatus: null, reviewOutcome: null };
    const active = currentTaskAttention(request, group);
    expect(active).toMatchObject({ attention: true, taskId: 'new' });
    expect(attentionKeys([feed], new Map([[feed.key, active]])).has(feed.key)).toBe(true);
    expect(feed.unread).toBe(0);
    group.status = 'completed';
    expect(currentTaskAttention(request, group).attention).toBe(false);
    group.reviewOutcome = 'findings';
    expect(currentTaskAttention(request, group).attention).toBe(true);
    group.planIssueStatus = 'closed';
    expect(currentTaskAttention(request, group).attention).toBe(true);
    group.merged = true;
    expect(currentTaskAttention(request, group).attention).toBe(false);
    group.repository = 'demo/other';
    expect(currentTaskAttention(request, group)).toBe(UNVERIFIED);
  });

  it('uses the local calendar for older headings and only includes the year across years', () => {
    const now = new Date(2026, 0, 5, 0, 5);
    const sameYear = new Date(2026, 0, 2, 23, 55);
    const priorYear = new Date(2025, 11, 31, 23, 55);
    const options = { weekday: 'short', day: 'numeric', month: 'short' } as const;
    expect(feedDayLabel(sameYear.toISOString(), now)).toBe(new Intl.DateTimeFormat(undefined, options).format(sameYear));
    expect(feedDayLabel(priorYear.toISOString(), now)).toBe(new Intl.DateTimeFormat(undefined, { ...options, year: 'numeric' }).format(priorYear));
  });

  it('does not infer attention from unavailable subjects and uses local day labels', () => {
    const [feed] = groupFeedEvents([event('retry', latest, 'old')]);
    expect(currentTaskAttention(attentionRequest(feed)!, null)).toBe(UNVERIFIED);
    const now = new Date(2026, 11, 25, 12);
    expect(feedDayLabel(new Date(2026, 11, 25, 6).toISOString(), now)).toBe('Today');
    expect(feedDayLabel(new Date(2026, 11, 24, 6).toISOString(), now)).toBe('Yesterday');
  });
});
