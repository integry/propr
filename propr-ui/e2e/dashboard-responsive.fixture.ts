import type { InstanceCatalogResponse } from '@propr/shared';
import type { Page } from '@playwright/test';

/** Stubbed HTTP for the dashboard responsive layout suite. */
export const now = Date.parse('2026-09-23T12:00:00Z');
export const minutesAgo = (minutes: number) => new Date(now - minutes * 60_000).toISOString();

/** Widths the dashboard has to survive: two phones, a small laptop, a desktop. */
export const NARROW_WIDTHS = [320, 390] as const;
export const WIDE_WIDTHS = [1024, 1440] as const;

/**
 * A title that needs two lines at 320px and a progress line that needs more
 * than one. Together they are the wrap rule: the title wraps rather than being
 * cut off, and the secondary line is the one that gives way.
 */
export const LONG_TITLE = 'Keep the retry budget from leaking into post-processing';
export const LONG_PROGRESS_LINE =
  'Editing propr-ui/src/components/Dashboard/HappeningNowSection.tsx and re-running the dashboard section suite';
/**
 * What a phone shows: the directories collapsed and the sentence stopped at
 * its first clause. Clamping the full line cut it at `and re…`, which reads as
 * a string sliced by accident rather than as a line shortened on purpose.
 */
export const SHORT_PROGRESS_LINE = 'Editing …/HappeningNowSection.tsx';

export const running = [
  { id: 'task:run-1', taskId: 'run-1', repository: 'example/workspace', issueNumber: 2480, prNumber: null, taskType: null, title: LONG_TITLE, state: 'claude_execution', phase: 'Implementing', progressLine: LONG_PROGRESS_LINE, activity: 'Editing HappeningNowSection.tsx', step: { current: 2, total: 6 }, lastActivityAt: minutesAgo(18), createdAt: minutesAgo(26), updatedAt: minutesAgo(1) },
  { id: 'task:run-2', taskId: 'run-2', repository: 'example/design-system', issueNumber: 118, prNumber: 119, taskType: 'pr-comment', title: 'Fix PR #119: Align the score badge with the completed feed', state: 'post_processing', phase: 'Finishing up', progressLine: 'Pushing branch', createdAt: minutesAgo(9), updatedAt: minutesAgo(2) },
];

export const attention = [
  { id: 'plan-issue:31', category: 'decision', kind: 'plan_review', taskId: null, repository: 'example/docs', issueNumber: 58, prNumber: 59, taskType: null, title: null, state: 'under_review', detail: 'Pull request is awaiting review', since: minutesAgo(20) },
  { id: 'task:blocked-1', category: 'blocked', kind: 'task_failed', taskId: 'blocked-1', repository: 'example/workspace', issueNumber: 2470, prNumber: null, taskType: 'issue', title: 'Retry budget never applies to post-processing', state: 'failed', detail: 'Lint failed', since: minutesAgo(190) },
];

/** The first completion is a scored review; the second deliberately carries no score. */
export const outcomes = [
  { id: 'task:done-1:completed', taskId: 'done-1', repository: 'example/workspace', issueNumber: 2466, prNumber: 2467, taskType: 'pr-comment', title: 'Review PR #2467: Show corrective operator messages in the goal timeline', detail: '1 issue found: Missing timeline test', score: 9, occurredAt: minutesAgo(46) },
  { id: 'task:done-2:completed', taskId: 'done-2', repository: 'example/design-system', issueNumber: 115, prNumber: null, taskType: 'issue', title: 'Tighten the reference chip contrast', detail: null, score: null, occurredAt: minutesAgo(88) },
];

export const SCORED_OUTCOMES = outcomes.filter(outcome => outcome.score !== null).length;

/**
 * A plain member on purpose: the admin-only banners (onboarding, missing
 * default model, Agent Tank detection) would otherwise push the dashboard down
 * the page and change the DOM order the layout tests read.
 */
export const user = {
  id: 'responsive-user', login: 'operator', username: 'operator', displayName: 'Dana Okonkwo',
  email: null, avatarUrl: null, role: 'member', permissions: [], authorizationSource: 'local',
};

export const dashboardResponses = (attentionItems: typeof attention): Record<string, unknown> => ({
  '/api/dashboard/narrative/status': { enabled: true }, '/api/dashboard/narrative': { repository: 'all', enabled: true, summary: `“${LONG_TITLE}” is editing HappeningNowSection.tsx at step 2 of 6 for example/workspace issue #2480. “Tighten the reference chip contrast” was recently completed.` },
  '/api/dashboard/summary': { repository: 'all', needsAttention: attentionItems.length,
    running: running.length, queued: 1, completedRecently: 2, recentWindowHours: 24 },
  '/api/dashboard/attention': {
    repository: 'all', items: attentionItems,
    counts: { blocked: attentionItems.filter(item => item.category === 'blocked').length,
      decisions: attentionItems.filter(item => item.category === 'decision').length,
      total: attentionItems.length },
  },
  '/api/dashboard/active': {
    repository: 'all', running, queued: [],
    queue: { queuedCount: 1, reason: 'All agents are busy' },
    counts: { running: running.length, queued: 1 },
  },
  '/api/dashboard/outcomes': { repository: 'all', limit: 50, items: outcomes },
  '/api/stats/dashboard': {
    period: '7d', repository: 'all', tasks: 40, completed: 34, failed: 5, successRate: 87.2, recordedSpend: 12.42,
    dailyTasks: [5, 7, 3, 6, 4, 8, 7].map((count, index) => ({ date: `2026-09-${17 + index}`, count })),
    previous: { tasks: 33, completed: 29, successRate: 81.2, recordedSpend: 9.8 },
  },
});

export async function fixture(page: Page, attentionItems: typeof attention = attention): Promise<void> {
  await page.clock.install({ time: now });
  // No live socket: the layout rules are about rendered geometry, not updates.
  await page.routeWebSocket('**/socket.io/**', socket => socket.close());
  await page.route('**/api/**', route => {
    const pathname = new URL(route.request().url()).pathname;
    const responses: Record<string, unknown> = {
      '/api/auth/demo-mode': { demoMode: true },
      '/api/auth/user': user,
      '/api/config/agent-tank/usage': { enabled: false, agents: {} },
      '/api/tasks': { tasks: [], total: 0 },
      '/api/instance/catalog': {
        // The fixture represents an established, configured workspace.
        agents: [{ id: 'fixture', alias: 'fixture', kind: 'direct', type: 'codex', enabled: true,
          supportedModels: ['gpt-6-astra'], defaultModel: 'gpt-6-astra' }],
        repositories: ['example/workspace', 'example/design-system', 'example/docs']
          .map(name => ({ name, enabled: true, baseBranch: 'main' })),
      } satisfies InstanceCatalogResponse,
      '/api/queue/stats': { active: 2, waiting: 1, completed: 34, failed: 3 },
      '/api/stats/generating-plans': { count: 0 },
      '/api/notifications/unread-count': { unreadCount: 0 },
      '/api/notifications/preferences': { preferences: {}, quietHours: {}, badgeEnabled: false },
      '/api/status': { status: 'ok' },
      ...dashboardResponses(attentionItems),
    };
    return pathname in responses
      ? route.fulfill({ json: responses[pathname] })
      : route.fulfill({ status: 503, json: { error: 'Unavailable in the dashboard responsive fixture' } });
  });
}
