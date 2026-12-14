import type { Page } from '@playwright/test';

export const taskId = 'task-responsive-2252';
export const startedAt = Date.parse('2026-09-09T20:00:00.000Z');

export const history = [
  {
    state: 'PENDING',
    timestamp: new Date(startedAt).toISOString(),
    promptPath: '/api/fixtures/task/prompt',
    logsPath: '/api/fixtures/task/logs',
    metadata: { model: 'gpt-5.6-sol' },
  },
  ...Array.from({ length: 32 }, (_, index) => ({
    state: 'CLAUDE_EXECUTION',
    timestamp: new Date(startedAt + (index + 1) * 60_000).toISOString(),
    metadata: {
      model: 'gpt-5.6-sol',
      description: index === 31
        ? 'Timeline final checkpoint'
        : `Implementation checkpoint ${index + 1}`,
    },
  })),
  {
    state: 'COMPLETED',
    timestamp: new Date(startedAt + 34 * 60_000).toISOString(),
    metadata: {
      model: 'gpt-5.6-sol',
      pr: { url: 'https://github.com/integry/propr/pull/2253', number: 2253 },
    },
  },
];

export const todos = Array.from({ length: 24 }, (_, index) => ({
  id: `todo-${index + 1}`,
  content: index === 23 ? 'Final execution rail checkpoint' : `Responsive task step ${index + 1}`,
  status: 'completed',
}));

export const events = Array.from({ length: 28 }, (_, index) => {
  const timestamp = new Date(startedAt + (index + 1) * 45_000).toISOString();
  return [
    {
      id: `thought-${index}`,
      type: 'thought',
      timestamp,
      content: index === 26
        ? `## Summary of Changes\n\nImplementation summary final marker.\n\n${'The implementation summary remains reachable inside its intended pane. '.repeat(40)}`
        : index === 27
          ? 'Implementation log final marker. The narrow workspace still exposes the final implementation reasoning.'
          : `Analysis entry ${index + 1}. ${'Measured responsive behavior remains readable. '.repeat(4)}`,
    },
    {
      id: `tool-use-${index}`,
      toolUseId: `tool-${index}`,
      type: 'tool_use',
      timestamp,
      toolName: 'Bash',
      input: {
        command: `printf 'raw output fixture ${index + 1}' && inspect /workspace/${'deep-directory/'.repeat(5)}file-${index + 1}.tsx`,
        file_path: `/workspace/${'deep-directory/'.repeat(5)}file-${index + 1}.tsx`,
      },
    },
    {
      id: `tool-result-${index}`,
      toolUseId: `tool-${index}`,
      type: 'tool_result',
      timestamp,
      result: index === 27
        ? `Raw output final marker\n${'bounded terminal output\n'.repeat(20)}`
        : `Raw output entry ${index + 1}\n${'terminal fixture line\n'.repeat(8)}`,
    },
  ];
}).flat();

const analysis = JSON.stringify({
  summary_of_changes: [
    '## Responsive workspace summary',
    ...Array.from({ length: 16 }, (_, index) => (
      `Summary paragraph ${index + 1}: ${'The task output remains available without widening the page. '.repeat(3)}`
    )),
  ].join('\n\n'),
  implementation_critique: 'The timeline and output panes need explicit, measurable scroll ownership.',
  implementation_critique_score: 9,
  prompt_improvements: 'Keep desktop actions visible while long sections move within their intended pane.',
  efficiency_notes: 'Use one reachable flow below the wide-pane breakpoint.',
  recommendations: Array.from({ length: 8 }, (_, index) => `Reachability recommendation ${index + 1}`),
  error_analysis: 'No section should be clipped by an ancestor with hidden overflow.',
});

export async function stubTaskDetailsApis(page: Page, selectedIndex = 0, runCount = 50): Promise<void> {
  await page.route('**/api/**', async route => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname === '/api/auth/demo-mode') {
      await route.fulfill({ json: { demoMode: true } });
      return;
    }
    if (pathname === '/api/tasks') {
      await route.fulfill({ json: { tasks: Array.from({ length: runCount }, (_, index) => ({
        id: index === selectedIndex ? taskId : `responsive-run-${index}`,
        repository: 'integry/propr-responsive-workspace-fixture', repositoryOwner: 'integry', repositoryName: 'propr-responsive-workspace-fixture',
        issueNumber: 2252, title: `Followup: Responsive run ${index + 1}`, status: 'completed',
        createdAt: new Date(startedAt + index * 3600000).toISOString(),
      })), total: 1 } });
      return;
    }
    if (pathname === `/api/task/${taskId}/history`) {
      await route.fulfill({
        json: {
          history,
          taskInfo: {
            title: 'Desktop task details with long timeline and raw execution output',
            subtitle: 'Responsive geometry fixture',
            type: 'issue',
            number: 2252,
            issueNumber: 2252,
            repoOwner: 'integry',
            repoName: 'propr-responsive-workspace-fixture',
            modelName: 'gpt-5.6-sol',
          },
          usageMetricRecords: [],
        },
      });
      return;
    }
    if (pathname === `/api/task/${taskId}/analysis`) {
      await route.fulfill({ json: { analysis: { analysis } } });
      return;
    }
    if (pathname === `/api/task/${taskId}/live-details`) {
      await route.fulfill({ json: { events, todos, currentTask: null } });
      return;
    }
    if (pathname === '/api/notifications/unread-count') {
      await route.fulfill({ json: { unreadCount: 0 } });
      return;
    }
    if (pathname === '/api/notifications/preferences') {
      await route.fulfill({ json: { preferences: {}, quietHours: {}, badgeEnabled: false } });
      return;
    }
    // The task's PR is still open, so its follow-ups are offered.
    if (pathname === '/api/pull-requests/2253/scores') {
      await route.fulfill({ json: { repository: 'integry/propr-responsive-workspace-fixture', pr_number: 2253, outcome: null, merged_at: null, closed_at: null, scores: [] } });
      return;
    }
    await route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'Unavailable in TaskDetails browser fixture' }),
    });
  });
}
