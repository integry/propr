import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const root = await mkdtemp(path.join(tmpdir(), 'propr-mcp-observable-'));
process.env.DATA_DIR = root;
process.env.DB_FILENAME = path.join(root, 'propr.sqlite');
process.env.NODE_ENV = 'test';

const core = await import('@propr/core');
const { INSTANCE_PERMISSIONS } = await import('@propr/shared');
const { MCP_SCOPES } = await import('../mcp/config.js');
const { McpOAuthProvider } = await import('../mcp/oauth.js');
const { McpPolicy } = await import('../mcp/policy.js');
const { McpStore } = await import('../mcp/store.js');
const { createToolCatalog, executeTool } = await import('../mcp/tools.js');
const sharp = (await import('sharp')).default;

await core.runMigrations();
await core.saveMonitoredRepos([{
  id: 'observable-repository', name: 'acme/repo', enabled: true, baseBranch: 'main',
  visualPreview: { enabled: true, types: ['image'] },
}], core.db);

after(async () => {
  await core.closeConnection();
  await rm(root, { recursive: true, force: true });
});

const repository = 'acme/repo';
const head = 'a'.repeat(40);
const mergedHead = 'b'.repeat(40);
const mergedAt = '2026-09-29T12:00:00.000Z';
const previewAsset = 'observable-surface-image';
const previewBody = `<!-- propr-visual-preview -->
### Observable result

![Observable result](https://github.com/user-attachments/assets/${previewAsset})`;

function restPull(number: number): Json {
  if (number === 43) return {
    number, title: 'Already merged', body: '', body_html: '', state: 'closed', draft: false, merged: true,
    merged_at: mergedAt, merge_commit_sha: mergedHead, closed_at: mergedAt,
    head: { sha: mergedHead }, base: { ref: 'main' }, html_url: `https://github.com/${repository}/pull/${number}`,
    labels: [],
  };
  return {
    number, title: 'Observable result', body: previewBody, body_html: '', state: 'open', draft: false, merged: false,
    merged_at: null, merge_commit_sha: null, closed_at: null,
    head: { sha: head }, base: { ref: 'main' }, html_url: `https://github.com/${repository}/pull/${number}`,
    labels: [],
  };
}

function graphPull(number: number): Json {
  if (number === 43) return {
    state: 'MERGED', isDraft: false, merged: true, mergedAt, closedAt: mergedAt,
    mergeCommit: { oid: mergedHead }, headRefOid: mergedHead, baseRefName: 'main', mergeStateStatus: 'CLEAN',
    reviewDecision: 'APPROVED', url: `https://github.com/${repository}/pull/${number}`,
    commits: { nodes: [{ commit: { id: 'merged-commit', statusCheckRollup: {
      state: 'SUCCESS', contexts: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
    } } }] },
  };
  return {
    number, url: `https://github.com/${repository}/pull/${number}`, state: 'OPEN', isDraft: false, merged: false,
    headRefOid: head, reviewDecision: 'APPROVED', mergeStateStatus: 'CLEAN',
    labels: { pageInfo: { hasNextPage: false }, nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
    comments: { pageInfo: { hasPreviousPage: false }, nodes: [] },
  };
}

function ultrafixJob(commentId: number, mode: 'review' | 'fix'): string {
  return JSON.stringify({
    commandCommentId: commentId, commandCommentType: 'issue', commandMode: mode,
    ultrafixMeta: { mode: 'ultrafix', workEpoch: 7, goal: 9, maxCycles: 2 },
  });
}

test('observable MCP surface keeps receipts, errors, overview, docs and previews coherent end to end', async () => {
  const db = core.db;
  const config = {
    origin: 'https://instance.example', resource: 'https://instance.example/api/mcp',
    instanceId: 'observable-instance', encryptionKey: randomBytes(32),
  };
  const policy = new McpPolicy(new McpOAuthProvider(new McpStore(db, config.encryptionKey), config), config);
  let graphCalls = 0;
  let issueCreated = false;
  let rejectPublication = false;
  let commentId = 700;

  const github = {
    request: async (route: string, args: Json) => {
      if (route === 'GET /repos/{owner}/{repo}') return { data: { permissions: { push: true, admin: false } } };
      if (route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}') return { data: restPull(Number(args.pull_number)) };
      if (route === 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments') {
        return { data: { id: commentId++, html_url: `https://github.com/${repository}/pull/${args.issue_number}#issuecomment-${commentId - 1}` } };
      }
      if (route === 'POST /repos/{owner}/{repo}/issues') {
        if (rejectPublication) throw Object.assign(new Error('Validation Failed'), {
          name: 'HttpError', status: 422,
          response: { status: 422, headers: {}, data: {
            message: 'Validation Failed for github_pat_observableSurfaceSecret1234567890',
            errors: [{ message: 'Bad label' }],
          } },
        });
        assert.equal(issueCreated, false, 'create_task creates exactly one issue');
        issueCreated = true;
        return { data: { number: 11, html_url: `https://github.com/${repository}/issues/11`, title: args.title } };
      }
      if (route === 'POST /repos/{owner}/{repo}/issues/{issue_number}/labels') return { data: [] };
      if (route === 'GET /repos/{owner}/{repo}/issues') return { data: [] };
      if (route.endsWith('/timeline')) return { data: [] };
      throw new Error(`Unexpected GitHub request: ${route}`);
    },
    graphql: async (_query: string, args: Json) => {
      graphCalls += 1;
      if (Number(args.number) === 43) return { repository: { pullRequest: graphPull(43) } };
      return { repository: { pr_42: graphPull(42) } };
    },
  };

  const principal = {
    user: {
      id: '123', login: 'admin', username: 'admin', displayName: 'Admin', email: null, avatarUrl: null,
      accessToken: 'fixture-access-token',
    },
    authorization: { role: 'admin', source: 'local', permissions: [...INSTANCE_PERMISSIONS] },
    scopes: [...MCP_SCOPES],
    grant: {
      id: 'observable-grant', ownerId: '123', clientId: 'observable-client', clientName: 'Observable regression',
      instanceId: config.instanceId, resource: config.resource, scopes: [...MCP_SCOPES], repositories: [repository],
      createdAt: Date.now(), expiresAt: Date.now() + 60_000, revoked: false, membershipSource: 'local',
    },
    github,
  } as never;
  const sourceImage = await sharp({ create: {
    width: 32, height: 24, channels: 3, background: '#315efb',
  } }).png().toBuffer();
  const deps = {
    db, policy,
    taskQueue: {} as never,
    runtimeBuildQueue: {} as never,
    redisClient: { get: async () => null } as never,
    taskSubmissionServices: {
      authorize: async () => ({ id: 'repo', name: repository, enabled: true, baseBranch: 'main' }),
      routing: async () => ({ agentAlias: 'codex', model: 'gpt-test', routingLabel: 'llm-codex-test' }),
      getOctokit: async () => github,
      processingLabels: async () => ['AI'],
      enqueue: async () => undefined,
    },
    visualPreviews: {
      reader: { enabledRepositories: async () => new Set([repository]) },
      fetch: async () => new Response(sourceImage, { status: 200, headers: { 'Content-Type': 'image/png' } }),
    },
  } as never;
  const catalog = createToolCatalog(deps);
  const operatorSkill = await readFile(new URL('../../cli/skill/propr/SKILL.md', import.meta.url), 'utf8');
  // Inline snake_case identifiers are tool names, except for these public setting
  // keys, option values, and verdict codes, which have their own contracts.
  const nonTools = new Set([
    'generate_and_start', 'ultrafix_validation', 'on_stall', 'ultrafix_stall_limit',
    'findings_disputed', 'not_testable', 'not_reproduced', 'out_of_scope', 'review_failed', 'ultrafix_failed',
    'outcome_uncertain', 'idempotency_conflict',
  ]);
  const documentedTools = new Set(Array.from(operatorSkill.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g), match => match[1])
    .filter(name => !nonTools.has(name)));
  const registeredNames = new Set(catalog.map(tool => tool.name));
  assert.ok(documentedTools.has('record_scope_decision') && documentedTools.has('wait_repository_events'));
  assert.deepEqual([...documentedTools].filter(name => !registeredNames.has(name)), [],
    'operator skill lists only MCP tools registered by the product');

  const named = (name: string) => {
    const found = catalog.find(candidate => candidate.name === name);
    assert.ok(found, `${name} is registered`);
    return found;
  };
  const call = async (name: string, args: Json = {}) => (await executeTool(named(name), args, principal, deps)).data as Json;

  const created = await call('create_task', {
    repository, instruction: 'Document the observable surface.', idempotencyKey: 'observable-create-task',
  });
  assert.equal(created.result.progress.stage, 'queued');
  const submissionId = created.result.submissionId as string;
  const submission = await call('get_task_submission', { repository, submissionId });
  assert.equal(submission.progress.stage, 'queued');

  await db('tasks').insert({ task_id: 'observable-task', repository, task_type: 'issue', pr_number: null });
  await db('task_submissions').where({ id: submissionId }).update({ task_id: 'observable-task', latest_task_id: 'observable-task' });
  await db('task_history').insert({ task_id: 'observable-task', state: 'processing', timestamp: new Date().toISOString() });
  const running = await call('get_operation', { operationId: created.operationId });
  assert.equal(running.lifecycle.state, 'running');
  assert.ok(running.lifecycle.startedAt);

  await db('tasks').where({ task_id: 'observable-task' }).update({ pr_number: 42 });
  await db('task_history').insert({ task_id: 'observable-task', state: 'completed', timestamp: new Date().toISOString() });
  const completed = await call('get_operation', { operationId: created.operationId });
  assert.equal(completed.lifecycle.state, 'completed');
  assert.equal(completed.lifecycle.artifacts.pullRequest.number, 42);
  assert.ok(completed.lifecycle.finishedAt);

  const callsBeforeOverview = graphCalls;
  const overview = await call('get_work_overview', { repository, state: 'all', limit: 20 });
  assert.equal(graphCalls - callsBeforeOverview, 1);
  const overviewItem = overview.items.find((item: Json) => item.task.task_id === 'observable-task');
  assert.equal(overviewItem.pullRequest.number, 42);
  assert.equal(overviewItem.pullRequest.head, head);

  const ultrafix = await call('run_ultrafix', {
    repository, pullRequest: 42, goal: 9, maxCycles: 2, idempotencyKey: 'observable-ultrafix',
  });
  assert.equal(ultrafix.result.resolvedHead, head);
  assert.equal(ultrafix.result.headSource, 'server');
  const ultrafixCommentId = ultrafix.result.commentId as number;
  const taskTime = new Date(Date.now() + 10).toISOString();
  await db('tasks').insert([
    { task_id: 'ultrafix-review-1', repository, issue_number: 42, pr_number: 42, task_type: 'pr-comment',
      initial_job_data: ultrafixJob(ultrafixCommentId, 'review'), created_at: taskTime },
    { task_id: 'ultrafix-fix-1', repository, issue_number: 42, pr_number: 42, task_type: 'pr-comment',
      initial_job_data: ultrafixJob(0, 'fix'), created_at: taskTime },
    { task_id: 'ultrafix-review-2', repository, issue_number: 42, pr_number: 42, task_type: 'pr-comment',
      initial_job_data: ultrafixJob(0, 'review'), created_at: taskTime },
  ]);
  await db('task_history').insert([
    { task_id: 'ultrafix-review-1', state: 'completed', timestamp: taskTime,
      metadata: JSON.stringify({ ultrafixCycle: 1, ultrafixScore: 6 }) },
    { task_id: 'ultrafix-fix-1', state: 'completed', timestamp: taskTime,
      metadata: JSON.stringify({ ultrafixCycle: 1 }) },
    { task_id: 'ultrafix-review-2', state: 'processing', timestamp: taskTime,
      metadata: JSON.stringify({ ultrafixCycle: 2, ultrafixScore: 7 }) },
  ]);
  const cycling = await call('get_operation', { operationId: ultrafix.operationId });
  assert.equal(cycling.lifecycle.state, 'running');
  assert.equal(cycling.lifecycle.progress.cycle, 2);

  await db('task_history').insert({
    task_id: 'ultrafix-review-2', state: 'completed', timestamp: new Date(Date.now() + 20).toISOString(),
    metadata: JSON.stringify({
      ultrafixCycle: 2, ultrafixScore: 7, ultrafixGoal: 9, ultrafixMaxCycles: 2,
      ultrafixOutcome: 'cycles_exhausted',
    }),
  });
  const exhausted = await call('get_operation', { operationId: ultrafix.operationId });
  assert.equal(exhausted.lifecycle.state, 'completed');
  assert.equal(exhausted.lifecycle.progress.outcome, 'cycles_exhausted');
  assert.match(exhausted.lifecycle.summary, /did not reach goal 9/);
  const recentUltrafix = await call('list_operations', { tool: 'run_ultrafix', sinceMinutes: 60 });
  assert.ok(recentUltrafix.operations.some((operation: Json) => operation.operationId === ultrafix.operationId
    && operation.lifecycle.state === 'completed'));

  const merge = await call('merge_pull_request', {
    repository, pullRequest: 43, expectedHead: mergedHead, method: 'squash', idempotencyKey: 'observable-merged-pr',
  });
  assert.equal(merge.lifecycle.state, 'failed');
  assert.equal(merge.result.error.code, 'PULL_REQUEST_ALREADY_MERGED');
  assert.equal(merge.result.error.details.currentState.mergedAt, mergedAt);

  const planId = '26090000-0000-4000-8000-000000000001';
  await db('task_drafts').insert({
    draft_id: planId, user_id: '123', repository, status: 'review',
    plan_json: JSON.stringify([{ title: 'Publish me', body: 'Body', implementation: 'Implementation' }]),
  });
  const plan = await db('task_drafts').where({ draft_id: planId }).first();
  rejectPublication = true;
  const publication = await call('publish_plan', {
    repository, planId, expectedRevision: plan.mcp_revision, idempotencyKey: 'observable-publish-failure',
  });
  assert.equal(publication.lifecycle.state, 'failed');
  assert.equal(publication.result.error.code, 'PUBLISH_FAILED');
  assert.equal(publication.result.error.details.cause.code, 'GITHUB_REJECTED');
  assert.equal((await db('task_drafts').where({ draft_id: planId }).first()).status, 'review');

  for (const failure of [merge.result.error, publication.result.error]) {
    const serialized = JSON.stringify(failure);
    assert.doesNotMatch(serialized, /(?:github_pat_|gh[pousr]_|Bearer\s+|(?:pia|propr)_mcp_)[A-Za-z0-9._~-]+/i);
  }
  assert.doesNotMatch(JSON.stringify(publication), /observableSurfaceSecret/);

  const listedDocs = await call('list_docs', { section: 'mcp', limit: 20 });
  assert.ok(listedDocs.pages.some((page: Json) => page.path === 'mcp/guide'));
  const docs = await call('search_docs', { query: 'ultrafix', limit: 5 });
  assert.ok(docs.results.length > 0);
  assert.ok(docs.results.some((result: Json) => typeof result.path === 'string'));
  const setting = await call('find_setting', { query: 'bot whitelist' });
  assert.equal(setting.matches[0].id, 'trigger.bot_allowlist');

  const previews = await call('list_visual_previews', { repository, pullRequest: 42 });
  assert.equal(previews.previews[0].previewId, `pull:42:${previewAsset}`);
  const previewTool = named('get_visual_preview');
  const preview = await executeTool(previewTool, {
    repository, previewId: `pull:42:${previewAsset}`, maxDimension: 256,
  }, principal, deps);
  assert.equal(preview.content?.[0]?.type, 'image');
  assert.equal((preview.data as Json).mimeType, 'image/webp');

  // The bundled propr skill over the MCP Skills extension: declared, listed and
  // pointed to from the instructions on the same admin grant, and documented
  // with the clients it needs and the local install for every other client.
  const { createMcpHandler } = await import('@modelcontextprotocol/server');
  const { toNodeHandler } = await import('@modelcontextprotocol/node');
  const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');
  const { SKILLS_EXTENSION_ID, SkillsClient } = await import('@modelcontextprotocol/client/ext/skills');
  const { buildMcpServer } = await import('../mcp/server.js');
  const { PROPR_SKILL_URI } = await import('../mcp/skills.js');
  const http = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    const handler = createMcpHandler(() => buildMcpServer(principal, deps, catalog), { legacy: 'stateless' });
    try { await toNodeHandler(handler)(req, res, body); } finally { await handler.close(); }
  });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const client = new Client({ name: 'observable-skills', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`)) as never);
    assert.deepEqual((client.getServerCapabilities() as Json).extensions?.[SKILLS_EXTENSION_ID], {});
    assert.ok(client.getInstructions()?.includes(PROPR_SKILL_URI));
    const listing = await new SkillsClient(client).list();
    assert.deepEqual(listing.skills.map(skill => [skill.uri, skill.frontmatter.name]), [[PROPR_SKILL_URI, 'propr']]);
    assert.ok((await client.listResources()).resources.every(resource => !resource.uri.startsWith('skill://')));
  } finally {
    await client.close();
    http.closeAllConnections();
    await new Promise<void>(resolve => http.close(() => resolve()));
  }

  const guide = await readFile(new URL('../../../docs/mcp.md', import.meta.url), 'utf8');
  const skillsSection = guide.slice(guide.indexOf('## The propr skill over MCP (Skills extension)'));
  assert.ok(skillsSection.length < guide.length, 'docs/mcp.md has a Skills extension section');
  for (const required of ['io.modelcontextprotocol/skills', PROPR_SKILL_URI, 'skills/list', 'skills/get', 'resources/read', '`propr skill install`', 'Which clients load it']) {
    assert.ok(skillsSection.includes(required), `docs/mcp.md Skills section mentions ${required}`);
  }
  const coverage = await readFile(new URL('../../../docs/mcp-coverage.md', import.meta.url), 'utf8');
  for (const required of ['io.modelcontextprotocol/skills', 'propr skill install', 'mcpSkills.test.ts', 'mcpSkillsConformance.test.ts']) {
    assert.ok(coverage.includes(required), `docs/mcp-coverage.md mentions ${required}`);
  }
  const documentedTokens = new Set([...guide.matchAll(/`([a-z_]+)`/g)].map(match => match[1]));
  const nonToolTokens = new Set([
    'accepted', 'active', 'activity', 'all', 'approved', 'artifacts', 'auth', 'authorization', 'blockers',
    'cancelled', 'cause', 'cf_tunnel_id', 'client', 'code', 'completed', 'connection', 'count', 'creation', 'cursor',
    'cycle', 'cycles_exhausted', 'style_findings_only', 'database', 'denied', 'deploy', 'details', 'direct', 'draft', 'error', 'execute',
    'executed', 'executing', 'failed', 'false', 'format', 'generating', 'github', 'goal_reached', 'head', 'instruction',
    'instructions', 'internal', 'iss', 'issue_created', 'issues', 'items', 'kind', 'labels', 'limit', 'manage',
    'mcp_access_log', 'mcp_operations', 'mcp_records', 'merge', 'merged', 'message', 'model', 'models',
    'name', 'node', 'none', 'notifications', 'null', 'number', 'offset', 'orchestrate', 'outcome', 'page', 'path', 'plan', 'plan_issues',
    'posted', 'pr_created', 'precondition', 'private_key_jwt', 'progress', 'prompt', 'propr', 'publish',
    'queue', 'queued', 'read', 'refining', 'repositories', 'repository', 'resource', 'retryable', 'review',
    // The resources capability the Skills extension requires alongside it.
    'resources',
    'role', 'runners', 'running', 'section', 'since', 'stage', 'started', 'state', 'status', 'stopped', 'submitted', 'success', 'true',
    'timing', 'token_endpoint_auth_methods_supported', 'tool', 'transport', 'truncated', 'tunnel_id',
    'ultrafix', 'unknown', 'until', 'validation', 'workflow',
    // Comment attachment fields and selectors returned by get_pull_request_discussion.
    'alt', 'attachments', 'fetchable', 'image', 'index', 'issue', 'type', 'video',
    // Per-model review receipt fields returned by review_pull_request with model.
    'reviews', 'not_posted', 'rejected', 'url',
    // Goal blocker fields and categories returned by get_goal and list_goal_attention.
    'approval', 'attempt', 'category', 'detection', 'id', 'paused', 'paused_awaiting_resume_or_input',
    'provider_approval', 'provider_question', 'question', 'questions', 'reason', 'summary',
    // Conditions, outcomes and event fields returned by wait_goal.
    'checkpoint', 'condition', 'event', 'lifecycle', 'matched', 'terminal', 'timed_out', 'unreachable',
    // The wait_goal blocker condition and the blocker event's statuses.
    'blocked', 'blocker', 'open', 'resolved', 'superseded',
    // Re-anchoring report fields returned by fix_review_findings.
    'applied', 'skipped', 'comparison', 'same_head', 'compared', 'unavailable', 'code_removed',
    // Reasons fix_review_findings gives for an identifier it cannot locate.
    'not_in_review', 'consumed', 'expired',
    // Inputs of record_scope_decision and validate_review_findings, and the verdicts the validation receipt reports.
    'decision', 'findings', 'verdicts', 'evidence', 'confirmed', 'not_reproduced', 'not_testable',
    // Instance settings the omitted ultrafix bounds resolve from.
    'ultrafix_rating_goal', 'ultrafix_max_cycles', 'ultrafix_stall_limit', 'goal', 'maxCycles',
    // The instance default for independent reviewer and fixer models.
    'ultrafix_independent',
    // Ultrafix validation modes, the inputs that choose one and the instance setting they fall back to.
    'off', 'static', 'on_stall', 'ultrafixValidation', 'ultrafix_validation',
    // Input fields and categories accepted by generate_repository_improvements.
    'branch', 'categories', 'architecture', 'documentation', 'performance', 'scalability', 'security', 'testing',
    // Agent run receipt fields, run states, autonomy modes and capabilities of the agent run tools.
    'created', 'deferred', 'awaiting_approval', 'dry_run', 'preview', 'auto', 'note', 'propr_mcp',
    // Coding-agent backend values of proprMcpAgentTypes, not automation tools.
    'claude', 'codex',
    // Inputs, modes and result fields of search_repository_files and read_repository_file.
    'caveat', 'commit', 'content', 'freshness', 'literal', 'matches', 'mode', 'query', 'reasons', 'ref', 'semantic',
    // Prompt names share tool-like spelling but are discovered under prompts/list.
    'check_progress', 'diagnose_failure', 'operator_briefing', 'plan_change', 'prepare_handoff',
    'review_and_improve_pr', 'start_goal',
    // Plan issue fields recording the plan item and its prerequisite issues.
    'plan_item_id', 'depends_on_issues',
    // Statuses of the blocked-by links publish_plan records in dependencyLinks.
    'existing',
    // Epic execution modes and the per-issue schedule states reported in epicQueue.
    'sequential', 'parallel', 'graph', 'schedule', 'waiting', 'ready', 'in_flight', 'done', 'blocked',
    // Blocked reason kinds, event resolutions and action outcomes of the blocked-issue tools.
    'closed_unmerged', 'missing_from_plan', 'dispatch_failed', 'agent_blocked', 'awaiting_human_merge', 'label_handoff',
    'setup_not_ready', 'replaced', 'cleared', 'retried', 'settled', 'progressed', 'already_skipped', 'already_retried',
    // Grouping dimensions and figures of get_cost_breakdown rows.
    'agent', 'day', 'execution_type', 'reasoning_level', 'executions', 'tasks', 'cost_usd', 'totals',
    'compute_runs', 'compute_wall_time_ms', 'compute_queue_ms', 'compute_cpu_seconds', 'compute_cost_usd',
    // Connect registration state on health and status surfaces.
    'connect_mcp', 'registered', 'pending', 'disabled',
    // Stored-configuration check fields and states returned by get_agent_run_admission.
    'admitting', 'mismatch', 'missing',
    // Verdicts, gates, statuses and reason codes returned by get_pull_request_readiness.
    'verdict', 'ready', 'waiting', 'blocked', 'closed', 'gate', 'gates', 'detail', 'pass', 'fail', 'not_applicable', 'checks', 'score',
    'open', 'not_draft', 'mergeable', 'human_review', 'ai_review', 'active_work', 'policy',
    'pull_request_open', 'pull_request_merged', 'pull_request_closed',
    'checks_passing', 'checks_not_passing', 'no_ci', 'waiting_for_ci',
    'merge_conflict', 'branch_behind_base', 'branch_protection_blocked', 'merge_state_unknown',
    'no_changes_requested', 'changes_requested', 'review_required', 'review_state_unavailable',
    'no_review', 'review_stale_head', 'score_below_goal', 'review_scores_unavailable',
    'ultrafix_active', 'ultrafix_pending', 'ultrafix_failed', 'ultrafix_succeeded', 'ultrafix_state_unavailable', 'ultrafix_not_requested',
    'no_active_work', 'propr_work_active', 'active_work_unavailable',
    'armed', 'skipped_protected_path', 'skipped_disabled', 'skipped_empty_diff', 'skipped_policy_invalid', 'skipped_diff_unavailable', 'auto_merge_not_requested', 'auto_merge_request_unavailable', 'pull_request_changed',
    'eligible', 'ineligible', 'transient', 'pr_label', 'linked_issue_label', 'no_auto_merge_label', 'epic_without_label', 'epic_incomplete', 'findings_disputed', 'stalled', 'epic_progress_unavailable',
    'ultrafix_not_succeeded', 'linked_issue_unavailable', 'review_failed', 'review_unavailable', 'ultrafix_failed_review_reached',
    // Outcomes, filters, domains and event types of list_repository_events and wait_repository_events.
    'events', 'timeout', 'domains', 'types', 'domain', 'type', 'payload',
    'pull_request', 'epic_queue', 'plan_issue',
    'opened', 'head_changed', 'review_scored', 'ultrafix_started', 'ultrafix_ended', 'auto_merge_decision',
    'advanced', 'status_changed', 'finalization_failed', 'finalized', 'ready_to_merge', 'needs_attention', 'mark_ready', 'prNumber',
    // Replacement lineage of get_task: the lineage object, causes, decision states and skip reasons.
    'lineage', 'infra_lost', 'provider_transient', 'dispatched', 'exhausted',
    'cap_reached', 'budget_exhausted', 'user_cancelled', 'issue_closed', 'watchdog_stop', 'cost_cap_stop',
    'blocked_stop', 'goal_task', 'unsupported_task', 'replacement_not_started',
    // Tool the worker injects into Claude goal sessions, and the setting that bounds its wait.
    'ask_operator', 'goal_question_max_wait_ms',
    // List-summary fields, paging and the submission/artifact states the list guidance names.
    'pull_request_count', 'pull_requests', 'pull_requests_truncated', 'agent_alias', 'offset', 'limit',
    'state', 'queued', 'merged',
    // Plan prerequisites: the waiting start's origin and the refusal event type.
    'source', 'start_refused',
    // Deferred generation: onPrerequisitesLanded values, the chain's steps and its plan event types.
    'generate', 'generate_and_start', 'generating', 'generated', 'publishing', 'published', 'start_requested', 'done', 'stopped',
    'generation_started', 'generation_failed', 'failed', 'review', 'none', 'step',
  ]);
  // The /scope and /validate commands have their own tools, documented in the guide and coverage map (read above).
  for (const name of ['record_scope_decision', 'validate_review_findings']) {
    const commandTool = catalog.find(candidate => candidate.name === name);
    assert.ok(commandTool, `${name} is missing from the catalog`);
    assert.equal(commandTool.scope, 'execute');
    assert.ok(commandTool.description.length > 200, `${name} needs a description`);
    assert.ok(documentedTokens.has(name), `docs/mcp.md must document ${name}`);
    assert.ok(coverage.includes(`\`${name}\``), `docs/mcp-coverage.md must map ${name}`);
  }
  const adminToolNames = new Set(catalog
    .filter(tool => principal.scopes.includes(tool.scope)
      && (!tool.permission || principal.authorization.permissions.includes(tool.permission)))
    .map(tool => tool.name));
  for (const token of documentedTokens) {
    assert.ok(adminToolNames.has(token) || nonToolTokens.has(token),
      `docs/mcp.md names ${token}, but it is neither an admin-visible tool nor an explicit non-tool token`);
  }
});
