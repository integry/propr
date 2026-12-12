import { expect, test, type Locator, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { AGENT_TYPES, type AgentExecutionCapabilities, type AgentExecutionRuntimeCapability } from '@propr/shared';
import { user } from './dashboard-sections.fixture';

const goalId = 'goal-fly-1';
const timestamp = '2026-12-11T09:00:00.000Z';

const fly: AgentExecutionRuntimeCapability = {
  runtime: 'fly-machines', bindMounts: false, goals: true, goalSteering: 'boundary', goalAgentTypes: ['claude', 'codex', 'antigravity', 'pi'],
  playgroundWithoutRepository: true, restrictedNetwork: 'refused', runtimePackages: true, mcpPrivateNetwork: false, mcpReachableUrl: true,
  mcpReverseForward: false, reattach: false, workspaceTransports: ['clone', 'none'],
  extensions: { skills: true, remoteMcp: true, packageMcp: true, catalogMcp: false }, agentTypes: AGENT_TYPES, cliVersion: 'image',
};

const capabilities: AgentExecutionCapabilities = {
  defaultRuntime: 'fly-machines', activeRuntimes: ['fly-machines'], runtimes: [fly],
  agents: [{ id: 'agent-claude', alias: 'claude', runtime: 'fly-machines', typeSupported: true }],
  flyBeta: false, flyBetaDismissed: true,
};

/** A Claude Code goal on Fly Machines whose step ended on an `ask_operator` question: paused, the question open. */
const question = {
  id: 'blocker-boundary-1', goalId, repository: 'acme/web', taskId: 'goal-task-1',
  attempt: { generation: 3, claim: 'claim-3', sessionId: '7da76237-6c4a-4c29-8618-1337c1da1fc7', turnId: '7da76237-6c4a-4c29-8618-1337c1da1fc7:2' },
  category: 'question', provider: 'claude',
  summary: 'Should the audit log keep the existing /admin/events endpoint for older clients?',
  questions: [{ id: 'toolu_01', header: null, question: 'Should the audit log keep the existing /admin/events endpoint for older clients?',
    options: ['Keep it, marked deprecated', 'Remove it'], confidential: false }],
  detection: { kind: 'provider_event', source: 'claude_mcp:ask_operator@boundary' },
  firstObservedAt: '2026-12-11T09:14:00.000Z', lastObservedAt: '2026-12-11T09:14:00.000Z', status: 'open',
  actionable: true, responseActions: ['send_input', 'resume', 'cancel'],
  responseHint: 'Send goal input to answer; ProPR delivers it as the reply to this question.',
};

const goal = {
  id: goalId, owner: 'operator', repository: 'acme/web',
  title: 'Add audit logging to the admin API',
  objective: 'Record every admin mutation in an append-only audit log and expose it in the admin console.',
  launchStrategy: 'direct', initialPrompt: '/goal Add audit logging', attachments: [],
  baseBranch: 'main', branchName: 'goal/audit-log',
  agent: { id: 'agent-claude', alias: 'claude', type: 'claude' },
  requestedModel: 'claude-opus-5-5', effectiveModel: 'claude-opus-5-5',
  maxParallelTasks: null, ultrafix: false, desiredState: 'paused', resultState: null,
  failureReason: null, pausePending: false,
  attention: { waitingForOperator: true, reason: 'provider_question', blockers: [question] },
  control: { requestGeneration: 2, acknowledgedGeneration: 2, pending: false },
  taskId: 'goal-task-1', sessionId: question.attempt.sessionId, conversationId: question.attempt.sessionId, finalPr: null,
  checkpoint: null, artifacts: [], inputs: [],
  artifactStats: { issues: 0, openIssues: 0, pullRequests: 0, openPullRequests: 0 },
  liveSummary: { currentTask: 'Waiting for your answer', todos: [], tokenUsage: { input_tokens: 61200, output_tokens: 11800 }, nativeGoal: null },
  taskState: 'processing', createdAt: timestamp, updatedAt: timestamp,
  startedAt: timestamp, pausedAt: '2026-12-11T09:14:05.000Z', completedAt: null,
  elapsedMs: 845_000, activeMs: 840_000, pausedMs: 5_000,
};

async function goalFixture(page: Page) {
  await page.routeWebSocket('**/socket.io/**', socket => socket.close());
  await page.route('**/api/**', route => {
    const pathname = new URL(route.request().url()).pathname;
    const responses: Record<string, unknown> = {
      '/api/auth/demo-mode': { demoMode: false },
      '/api/auth/user': user,
      '/api/agent-runtime-capabilities': capabilities,
      '/api/instance/catalog': { agents: [], repositories: [{ name: 'acme/web', enabled: true }] },
      '/api/goals/capabilities': { agents: [{ agentId: 'agent-claude', agentAlias: 'claude', agentType: 'claude', goalCapable: true,
        lifecycle: { launch: 'native-goal', resume: 'native-goal', runningInput: 'safe-boundary-resume' }, steering: 'boundary', runtime: 'fly-machines',
        controls: { liveInput: false, inputAtBoundary: true, modelAtBoundary: true, pauseAtBoundary: true, operatorQuestions: true },
        models: ['claude-opus-5-5'], defaultModel: 'claude-opus-5-5', objectiveMaxCharacters: null }] },
      '/api/goals': { goals: [goal] },
      [`/api/goals/${goalId}`]: { goal },
      [`/api/goals/${goalId}/previews`]: { previews: [] },
      '/api/task/goal-task-1/live-details': { events: [], todos: [], currentTask: null },
      '/api/tasks': { tasks: [], total: 0 },
      '/api/notifications/unread-count': { unreadCount: 0 },
      '/api/notifications/preferences': { preferences: {}, quietHours: {}, badgeEnabled: false },
    };
    return route.fulfill(pathname in responses ? { json: responses[pathname] } : { status: 503, json: { error: 'Unavailable in the remote goal fixture' } });
  });
}

async function capture(target: Page | Locator, name: string) {
  if (!process.env.PROPR_CAPTURE_PREVIEWS) return;
  const directory = path.resolve('../.propr/previews');
  await mkdir(directory, { recursive: true });
  await target.screenshot({ animations: 'disabled', path: path.join(directory, `${name}.png`) });
}

test('a Claude Code goal on Fly Machines paused on a question shows the question and the boundary note', async ({ page }) => {
  await goalFixture(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`/goals/${goalId}`);
  const panel = page.getByTestId('goal-attention');
  await expect(panel.getByTestId('goal-blocker-summary')).toHaveText(question.summary);
  await expect(panel.getByRole('button', { name: 'Answer' })).toBeVisible();
  await expect(page.getByText(/Goals on Fly Machines run in steps\..*Corrections apply at the next boundary, not live\. A question from the agent ends its step, and your answer resumes it\./)).toBeVisible();
  await capture(page, 'fly-claude-goal-boundary-question');
});
