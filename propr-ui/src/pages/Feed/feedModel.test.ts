import { describe, expect, it } from 'vitest';
import { notificationSchema } from '@propr/shared';
import type { TaskGroup } from '../../components/TaskList/types';
import { attentionKeys, attentionRequest, currentTaskAttention, UNVERIFIED } from './feedAttention';
import { feedDayLabel, groupFeedEvents, matchesFeedGroup } from './feedModel';

const event = (id: string, time: string, taskId: string, repository = 'demo/project', prNumber?: number, readAt: string | null = null) => notificationSchema.parse({
  id, deduplicationKey: id, title: id, body: 'Synthetic task', kind: 'task', severity: 'error', target: { type: 'task', taskId, repository, ...(prNumber ? { prNumber } : { issueNumber: 7 }) }, occurredAt: time, createdAt: time,
  readAt, dismissedAt: null, actions: ['dismiss'],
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

  it('uses the current task group, suppresses old failures after success or merge, and keeps read attention', () => {
    const [feed] = groupFeedEvents([event('retry', latest, 'old', 'demo/project', 7, latest)]);
    const request = attentionRequest(feed)!;
    const group: TaskGroup = { key: 'demo/project:7', repoOwner: 'demo', repoName: 'project', tasks: [
      { id: 'new', repository: 'demo/project', prNumber: 7, status: 'failed', createdAt: latest },
      { id: 'old', repository: 'demo/project', prNumber: 7, status: 'failed', createdAt: older },
    ] };
    const active = currentTaskAttention(request, group);
    expect(active).toMatchObject({ attention: true, taskId: 'new' });
    expect(attentionKeys([feed], new Map([[feed.key, active]])).has(feed.key)).toBe(true);
    expect(feed.unread).toBe(0);
    group.tasks[0].status = 'completed';
    expect(currentTaskAttention(request, group).attention).toBe(false);
    group.tasks[0].reviewOutcome = 'findings';
    expect(currentTaskAttention(request, group).attention).toBe(true);
    group.tasks[0].prState = 'merged';
    expect(currentTaskAttention(request, group).attention).toBe(false);
    group.tasks[0].repository = 'demo/other';
    expect(currentTaskAttention(request, group)).toBe(UNVERIFIED);
  });

  it('does not infer attention from unavailable subjects and uses local day labels', () => {
    const [feed] = groupFeedEvents([event('retry', latest, 'old')]);
    expect(currentTaskAttention(attentionRequest(feed)!, null)).toBe(UNVERIFIED);
    const now = new Date(2026, 11, 25, 12);
    expect(feedDayLabel(new Date(2026, 11, 25, 6).toISOString(), now)).toBe('Today');
    expect(feedDayLabel(new Date(2026, 11, 24, 6).toISOString(), now)).toBe('Yesterday');
  });
});
