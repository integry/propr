import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { Client as LegacyClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport as LegacyTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import knex, { type Knex } from 'knex';
import { closeConnection } from '@propr/core';
import { up as initial } from '../../core/src/db/migrations/20251216000000_initial_sqlite_schema.js';
import { up as planIssues } from '../../core/src/db/migrations/20260120000000_add_plan_issues.js';
import { up as planIssueTasks } from '../../core/src/db/migrations/20260121000000_add_task_id_to_plan_issues.js';
import { up as taskPullRequests } from '../../core/src/db/migrations/20260216000000_add_pr_number_to_tasks.js';
import { up as pullRequestState } from '../../core/src/db/migrations/20260829010000_add_notification_pull_request_state.js';
import { up as mcpMigration } from '../../core/src/db/migrations/20260910220000_add_mcp.js';
import { up as lifecycleMigration } from '../../core/src/db/migrations/20261001000000_add_mcp_operation_lifecycle.js';
import { up as taskSubmissions } from '../../core/src/db/migrations/20260922000000_add_task_submissions.js';
import { up as submissionIdentity } from '../../core/src/db/migrations/20260922010000_preserve_task_submission_identity.js';
import { up as taskFinalResult } from '../../core/src/db/migrations/20260925000000_add_final_result_to_tasks.js';
import { up as taskReplacementLineage } from '../../core/src/db/migrations/20261006000000_add_task_replacement_lineage.js';
import { up as planRevisions } from '../../core/src/db/migrations/20260928000000_add_task_draft_plan_revisions.js';
import { up as planRevisionCauses } from '../../core/src/db/migrations/20261002000000_add_plan_revision_causes.js';
import { up as epicExecutionQueues } from '../../core/src/db/migrations/20261003000000_add_epic_execution_queues.js';
import { up as epicQueueFinalization } from '../../core/src/db/migrations/20261003010000_add_epic_queue_finalization.js';
import { up as epicQueueUseEpic } from '../../core/src/db/migrations/20261003020000_add_epic_queue_use_epic.js';
import { up as epicQueueParallel } from '../../core/src/db/migrations/20261003030000_add_epic_queue_parallel.js';
import { up as planIssueDependencies } from '../../core/src/db/migrations/20261112120000_add_plan_issue_dependencies.js';
import { up as epicQueueIssueStates } from '../../core/src/db/migrations/20261112130000_add_epic_queue_issue_states.js';
import { up as epicQueueBlockedEvents } from '../../core/src/db/migrations/20261113000000_add_epic_queue_blocked_events.js';
import { up as draftPaused } from '../../core/src/db/migrations/20260320000000_add_paused_to_task_drafts.js';
import { up as draftPauseReason } from '../../core/src/db/migrations/20261205010000_add_task_draft_pause_reason.js';
import { up as draftLanded } from '../../core/src/db/migrations/20261206020000_add_task_draft_landed.js';
import { up as draftDependencies } from '../../core/src/db/migrations/20261207000000_add_task_draft_dependencies.js';
import { up as draftStartAdmission } from '../../core/src/db/migrations/20261207010000_add_plan_start_admission_and_refusals.js';
import { up as runGitHubTokenScopes } from '../../core/src/db/migrations/20261211000003_add_run_github_token_scopes.js';
import { recordGitHubTokenScope } from '../../core/src/auth/githubTokenScopeStore.js';
import { McpStore } from '../mcp/store.js';
import { McpOAuthProvider } from '../mcp/oauth.js';
import { McpError } from '../mcp/config.js';
import { McpPolicy, type McpPrincipal } from '../mcp/policy.js';
import { buildMcpServer } from '../mcp/server.js';
import { createToolCatalog, executeTool, type ToolDeps } from '../mcp/tools.js';
import { withLiveOutputReads } from './liveOutputRedisFake.js';

after(async () => closeConnection());

test('both official SDK protocol eras execute real draft/revision/publication/task transitions over the same HTTP endpoint', async () => {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  await initial(db); await planIssues(db); await planIssueTasks(db); await taskPullRequests(db); await pullRequestState(db);
  await mcpMigration(db);
  await lifecycleMigration(db); await taskSubmissions(db); await submissionIdentity(db); await taskFinalResult(db);
  await taskReplacementLineage(db);
  await planRevisions(db); await planRevisionCauses(db);
  await epicExecutionQueues(db); await epicQueueFinalization(db); await epicQueueUseEpic(db); await epicQueueParallel(db);
  await planIssueDependencies(db); await epicQueueIssueStates(db); await epicQueueBlockedEvents(db);
  await draftPaused(db); await draftPauseReason(db); await draftLanded(db); await draftDependencies(db); await draftStartAdmission(db);
  await runGitHubTokenScopes(db);
  await db.schema.createTable('goals', table => {
    table.string('goal_id'); table.string('owner_id'); table.string('repository'); table.string('current_task_id');
    table.string('launch_strategy'); table.string('session_id'); table.timestamp('started_at'); table.timestamp('updated_at');
  });
  const config = { origin: 'https://instance.example', resource: 'https://instance.example/api/mcp', instanceId: 'test-instance', encryptionKey: randomBytes(32) };
  const oauth = new McpOAuthProvider(new McpStore(db, config.encryptionKey), config);
  const policy = new McpPolicy(oauth, config);
  let authorized = true;
  policy.repository = async (_principal, repository) => { if (!authorized || repository !== 'acme/repo') throw new McpError('REPOSITORY_FORBIDDEN', 'Denied', 403); };
  const requestedRepos: unknown[] = [];
  const githubIssues: Array<Record<string, unknown>> = [];
  const principal: McpPrincipal = { user: { id: '123', login: 'tester', username: 'tester', displayName: 'Test', email: null, avatarUrl: null, accessToken: 'fixture-github-credential' }, authorization: { role: 'member', permissions: [], source: 'local' },
    grant: { id: 'grant-1', ownerId: '123', clientId: 'client-1', clientName: 'Test', instanceId: config.instanceId, resource: config.resource, scopes: ['read', 'plan', 'publish', 'execute'], repositories: ['acme/repo'], createdAt: Date.now(), expiresAt: Date.now() + 60000, revoked: false, membershipSource: 'local' }, scopes: ['read', 'plan', 'publish', 'execute'],
    github: { request: async (route: string, payload: Record<string, unknown>) => {
      requestedRepos.push(payload.repo);
      if (route.startsWith('GET ') && route.endsWith('/blocked_by')) return { data: [] };
      if (route.endsWith('/issues/{issue_number}')) return { data: { id: 2377 } };
      if (route.endsWith('/blocked_by') && payload.issue_id === 2377) return { data: {} };
      assert.equal(route, 'POST /repos/{owner}/{repo}/issues');
      githubIssues.push(payload); return { data: { number: githubIssues.length, title: payload.title, html_url: `https://github.com/acme/repo/issues/${githubIssues.length}` } };
    } } as never };
  const deps: ToolDeps = { db, policy, taskQueue: {} as never, redisClient: withLiveOutputReads({ get: async () => null }) as never, runtimeBuildQueue: {} as never };
  const catalog = createToolCatalog(deps);
  const app = express(); app.use(express.json());
  const wire: Array<{ method: string; version?: string }> = [];
  app.all('/api/mcp', async (req, res) => {
    if (req.headers.authorization !== 'Bearer fixture-mcp-access') { res.status(401).end(); return; }
    wire.push({ method: req.body?.method, version: req.get('mcp-protocol-version') });
    res.set('Cache-Control', 'no-store');
    const handler = createMcpHandler(() => buildMcpServer(principal, deps, catalog), { legacy: 'stateless' });
    try { await toNodeHandler(handler)(req, res, req.body); } finally { await handler.close(); }
  });
  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/mcp`);
  try {
    for (const modern of [true, false]) {
      const client = modern ? new Client({ name: 'test-modern', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } }) : new LegacyClient({ name: 'test-legacy', version: '1' });
      const transport = modern ? new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: 'Bearer fixture-mcp-access' } } }) : new LegacyTransport(url, { requestInit: { headers: { Authorization: 'Bearer fixture-mcp-access' } } });
      await client.connect(transport as never);
      try {
        const inventory = await client.listTools();
        for (const name of ['create_plan', 'update_plan']) {
          const schema = inventory.tools.find(tool => tool.name === name)?.inputSchema.properties?.plan as { anyOf: Array<{ maxItems: number; items: { additionalProperties: boolean; properties: Record<string, unknown> } }> };
          assert.deepEqual(schema.anyOf.map(branch => branch.maxItems), [50, 29]);
          assert.ok(schema.anyOf.every(branch => branch.items.additionalProperties === false && Object.hasOwn(branch.items.properties, 'issueType')));
          assert.ok(!Object.hasOwn(schema.anyOf[0].items.properties, 'blockedByIssues'));
          assert.ok(Object.hasOwn(schema.anyOf[1].items.properties, 'blockedByIssues'));
        }
        assert.ok(inventory.tools.some(tool => tool.name === 'get_agent_activity'));
        assert.ok(!inventory.tools.some(tool => tool.name === 'merge_pull_request'));
        const resources = await client.listResources(); assert.equal(resources.resources.length, 6);
        const promptList = await client.listPrompts(); assert.equal(promptList.prompts.length, 8);
        const prompt = await client.getPrompt({ name: 'plan_change', arguments: { request: 'Improve reliability' } }); assert.equal(prompt.messages.length, 1);
        assert.equal((await db('task_drafts').count('* as count').first())!.count, modern ? 0 : 1);
        const call = async (name: string, args: Record<string, unknown>) => {
          const result = await client.callTool({ name, arguments: args });
          assert.notEqual(result.isError, true, JSON.stringify(result));
          return result.structuredContent as { data: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
        };
        const args = { repository: 'acme/repo', name: `Reliability ${modern}`, prompt: 'Improve reliability', idempotencyKey: `create-plan-${modern}`, plan: [{ title: 'Handle failures', body: 'Persist results', implementation: 'Use the existing state machine', issueType: 'Feature', blockedByIssues: ['#2377', 'other/private#42'] }] };
        const create = await call('create_plan', args);
        assert.equal(create.data.state, 'completed');
        const id = create.data.result.planId;
        const duplicate = await call('create_plan', args); assert.equal(duplicate.data.operationId, create.data.operationId);
        assert.equal(create.data.result.status, 'review');
        const get = await call('get_plan', { repository: 'acme/repo', planId: id }); assert.equal(get.data.status, 'review');
        // Exercise both wire protocols at the new input boundaries, with no external issue operations.
        const typedBoundary = Array.from({ length: 50 }, (_, index) => ({ id: `item-${index}`, title: `Item ${index}`, body: 'Example', implementation: 'Example', issueType: 'Feature' }));
        const boundary = await call('create_plan', { repository: 'acme/repo', name: 'Input boundaries', prompt: 'Example', idempotencyKey: `boundary-plan-${modern}`, plan: typedBoundary });
        const boundaryId = boundary.data.result.planId;
        assert.deepEqual(JSON.parse((await db('task_drafts').where({ draft_id: boundaryId }).first()).plan_json), typedBoundary);
        const richBoundary = typedBoundary.slice(0, 29).map((item, index) => index === 0 ? { ...item, blockedByIssues: ['other/repo#42'] } : item);
        const updatedBoundary = await call('update_plan', { repository: 'acme/repo', planId: boundaryId, expectedRevision: 0, idempotencyKey: `rich-boundary-${modern}`, plan: richBoundary });
        assert.equal(updatedBoundary.data.result.revision, 1);
        const rejectedBoundary = await client.callTool({ name: 'update_plan', arguments: { repository: 'acme/repo', planId: boundaryId, expectedRevision: 1, idempotencyKey: `rejected-boundary-${modern}`, plan: [...richBoundary, typedBoundary[29]] } });
        assert.equal(rejectedBoundary.isError, true);
        assert.match(JSON.stringify(rejectedBoundary.content), /Input validation error/);
        const boundaryRow = await db('task_drafts').where({ draft_id: boundaryId }).first();
        assert.equal(boundaryRow.mcp_revision, 1);
        assert.deepEqual(JSON.parse(boundaryRow.plan_json), richBoundary);
        await db('task_drafts').where({ draft_id: boundaryId }).delete();
        // A prompt-only draft stays 'draft' until update_plan gives it a plan.
        const bare = await call('create_plan', { repository: 'acme/repo', name: `Prompt only ${modern}`, prompt: 'Improve reliability', idempotencyKey: `create-bare-plan-${modern}` });
        assert.equal(bare.data.result.status, 'draft');
        const bareId = bare.data.result.planId;
        await call('update_plan', { repository: 'acme/repo', planId: bareId, expectedRevision: 0, name: 'Still prompt only', idempotencyKey: `rename-bare-plan-${modern}` });
        assert.equal((await db('task_drafts').where({ draft_id: bareId }).first()).status, 'draft');
        await call('update_plan', { repository: 'acme/repo', planId: bareId, expectedRevision: 1, plan: args.plan, idempotencyKey: `fill-bare-plan-${modern}` });
        assert.equal((await db('task_drafts').where({ draft_id: bareId }).first()).status, 'review');
        // Only 'draft' is promoted: a plan update keeps every other editable status.
        for (const preserved of ['review', 'approved', 'failed']) {
          await db('task_drafts').where({ draft_id: bareId }).update({ status: preserved });
          const revision = Number((await db('task_drafts').where({ draft_id: bareId }).first()).mcp_revision);
          const kept = await call('update_plan', { repository: 'acme/repo', planId: bareId, expectedRevision: revision, plan: [{ ...args.plan[0], title: `Keep ${preserved}` }], idempotencyKey: `keep-${preserved}-plan-${modern}` });
          assert.equal(kept.data.result.revision, revision + 1);
          const row = await db('task_drafts').where({ draft_id: bareId }).first();
          assert.equal(row.status, preserved); assert.equal(JSON.parse(row.plan_json)[0].title, `Keep ${preserved}`);
        }
        await db('task_drafts').where({ draft_id: bareId }).delete();
        assert.equal(get.data.epicQueue, null);
        const updated = await call('update_plan', { repository: 'acme/repo', planId: id, expectedRevision: 0, name: 'Reviewed reliability', idempotencyKey: `update-plan-${modern}` });
        assert.equal(updated.data.result.revision, 1);
        const stale = await call('update_plan', { repository: 'acme/repo', planId: id, expectedRevision: 0, name: 'Stale overwrite', idempotencyKey: `stale-plan-${modern}` });
        assert.equal(stale.data.state, 'failed'); assert.equal(stale.data.result.error.code, 'STALE_REVISION');
        const [stored] = JSON.parse((await db('task_drafts').where({ draft_id: id }).first()).plan_json);
        assert.equal(stored.issueType, 'Feature');
        assert.deepEqual(stored.blockedByIssues, ['#2377', 'other/private#42']);
        const published = await call('publish_plan', { repository: 'acme/repo', planId: id, expectedRevision: 1, idempotencyKey: `publish-plan-${modern}` });
        assert.equal(published.data.state, 'completed');
        assert.equal(githubIssues.at(-1)?.type, 'Feature');
        assert.deepEqual(published.data.result.dependencyLinks.links.map((link: { status: string }) => link.status), ['created', 'failed']);
        assert.ok(!requestedRepos.includes('private'));
        assert.equal((await db('task_drafts').where({ draft_id: id }).first()).status, 'executed');
        assert.equal((await db('plan_issues').where({ draft_id: id }).count('* as count').first())!.count, 1);
        const resource = await client.readResource({ uri: `propr://instances/test-instance/plans/${id}` }); assert.equal(resource.contents.length, 1);
        await db('tasks').insert({ task_id: `task-${modern}`, repository: 'acme/repo', task_type: 'issue', issue_number: 1 });
        await db('task_history').insert({ task_id: `task-${modern}`, state: 'processing' });
        const submissionId = modern ? '00000000-0000-4000-8000-000000000001' : '00000000-0000-4000-8000-000000000002';
        const submissionIssue = modern ? 1 : 2;
        await db('task_submissions').insert({ id: submissionId, user_id: '123', submission_key: `submission-${modern}`,
          payload_hash: `hash-${modern}`, repository: 'acme/repo', payload: '{}', state: 'queued', issue_number: submissionIssue,
          issue_url: `https://github.com/acme/repo/issues/${submissionIssue}`, task_id: `task-${modern}`, latest_task_id: `task-${modern}`,
          dispatch_complete: true });
        const submissionResource = await client.readResource({ uri: `propr://instances/test-instance/submissions/${submissionId}` });
        const submissionData = JSON.parse((submissionResource.contents[0] as { text: string }).text).data;
        assert.equal(submissionData.progress.stage, 'running');
        assert.equal(submissionData.progress.task.id, `task-${modern}`);
        let task = await call('get_task', { repository: 'acme/repo', taskId: `task-${modern}` }); assert.equal(task.data.latestEvent.state, 'processing');
        assert.deepEqual(task.data.githubGrants, { entries: [], hasMore: false });
        const visibleRepo = { id: 1, fullName: 'acme/repo' };
        await recordGitHubTokenScope({
          kind: 'agent', authMode: 'relay', permissions: { contents: 'read' }, repositorySelection: 'selected',
          repositories: [visibleRepo, { id: 2, fullName: 'private/other' }], droppedOptionalPermissions: [], expiresAt: null,
        }, { repository: 'acme/repo', taskId: `task-${modern}` }, db);
        await db('task_history').insert({ task_id: `task-${modern}`, state: 'completed' });
        task = await call('get_task', { repository: 'acme/repo', taskId: `task-${modern}` }); assert.equal(task.data.latestEvent.state, 'completed');
        assert.equal(task.data.githubGrants.entries.length, 1);
        assert.deepEqual(task.data.githubGrants.entries[0].repositories, [visibleRepo]);
        assert.equal(task.data.githubGrants.entries[0].omittedRepositories, 1);
        assert.doesNotMatch(JSON.stringify(task.data), /private\/other/);
        const activity = await call('get_agent_activity', { repository: 'acme/repo', taskId: `task-${modern}` });
        assert.deepEqual(activity.data.activity, []);
        assert.equal(activity.data.target.taskId, `task-${modern}`);
        authorized = false;
        const denied = await client.callTool({ name: 'get_plan', arguments: { repository: 'acme/repo', planId: id } }); assert.equal(denied.isError, true);
        authorized = true;
        const crossUser = { ...principal, user: { ...principal.user, id: '999' } };
        await assert.rejects(executeTool(catalog.find(tool => tool.name === 'get_plan')!, { repository: 'acme/repo', planId: id }, crossUser, deps), /Target not found/);
      } finally { await client.close(); }
    }
    assert.ok(wire.some(item => item.method === 'server/discover' && item.version === '2026-07-28'));
    assert.ok(wire.some(item => item.method === 'initialize'));
    assert.ok(wire.some(item => item.method === 'tools/call' && item.version === '2025-11-25'));
    assert.equal(githubIssues.length, 2);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await db.destroy(); }
});

test('MCP task, goal and plan lists paginate in deterministic newest-first order', async t => {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => db.destroy());
  await db.migrate.latest({ directory: fileURLToPath(new URL('../../core/src/db/migrations/', import.meta.url)) });

  const repository = 'acme/repo';
  const newest = '2026-09-01 12:00:00';
  const middle = '2026-08-01 12:00:00';
  const oldest = '2026-06-01 12:00:00';
  await db('tasks').insert([
    { task_id: '1024', repository, task_type: 'issue', created_at: oldest },
    { task_id: '10149', repository, task_type: 'pr_comment', pr_number: 288, created_at: middle },
    { task_id: '10150', repository, task_type: 'review', pr_number: 188, created_at: newest },
    { task_id: '10151', repository, issue_number: 88, task_type: 'issue', model_name: 'gpt-5.6', pr_number: 188,
      initial_job_data: JSON.stringify({ title: 'Make task lists self-explanatory', subtitle: 'Expose bounded lifecycle context', agentAlias: 'codex' }), created_at: newest },
  ]);
  await db('task_history').insert({ task_id: '10151', state: 'processing', timestamp: '2026-09-01 12:00:02' });
  await db('task_history').insert({ task_id: '10151', state: 'claude_execution', timestamp: '2026-09-01 12:00:03' });
  await db('task_history').insert([
    ...['1024', '10149', '10150'].map(task_id => ({ task_id, state: 'completed', timestamp: newest })),
    { task_id: '10151', state: 'failed', timestamp: '2026-09-01 12:00:12', reason: 'Fixture agent stopped',
      metadata: JSON.stringify({ error: { message: 'Agent exited before completing the requested edits' } }) },
  ]);
  await db('goals').insert([
    { goal_id: 'goal-z-old', owner_id: '123', repository, current_task_id: 'goal-task-old', created_at: oldest, updated_at: oldest },
    { goal_id: 'goal-a-middle', owner_id: '123', repository, current_task_id: 'goal-task-middle', created_at: middle, updated_at: middle },
    { goal_id: 'goal-a-new', owner_id: '123', repository, current_task_id: 'goal-task-new-a', final_pr_number: 189,
      artifact_refs: JSON.stringify([{ type: 'pull_request', number: 189 }]), created_at: newest, updated_at: newest },
    { goal_id: 'goal-b-new', owner_id: '123', repository, title: 'Enrich MCP list results', objective: 'Make every MCP list result understandable without another fetch.',
      desired_state: 'running', result_state: 'completed', current_task_id: 'goal-task-new-b', agent_alias: 'codex', requested_model: 'gpt-5.6',
      effective_model: 'gpt-5.6-codex', final_pr_number: 288, artifact_refs: JSON.stringify([{ type: 'pull_request', number: 288, state: 'closed' }]),
      created_at: newest, updated_at: '2026-09-01 12:00:20', started_at: '2026-09-01 12:00:01', completed_at: '2026-09-01 12:00:20' },
  ].map(row => ({
    desired_state: 'running', owner_login: 'tester', objective: 'Fixture objective', launch_strategy: 'direct', initial_prompt: 'Fixture prompt',
    agent_id: 'codex', agent_alias: 'codex', agent_type: 'codex', requested_model: 'gpt-5.6', ...row,
  })));
  await db('task_drafts').insert([
    { draft_id: 'plan-z-old', user_id: '123', repository, created_at: oldest, updated_at: oldest },
    { draft_id: 'plan-a-middle', user_id: '123', repository, created_at: middle, updated_at: middle },
    { draft_id: 'plan-a-new', user_id: '123', repository, status: 'failed',
      generation_trace: JSON.stringify({}), refinement_result: JSON.stringify({ error: 'Refinement failed' }),
      created_at: newest, updated_at: newest },
    { draft_id: 'plan-b-new', user_id: '123', repository, name: 'MCP list summaries', initial_prompt: 'Add compact summaries to list tools.',
      context_config: JSON.stringify({ generationModel: 'codex:gpt-5.6' }), status: 'merged', mcp_revision: 3, paused: false,
      created_at: newest, updated_at: '2026-09-01 12:00:30' },
  ].map(row => ({ mcp_revision: 0, paused: false, ...row })));
  await db('plan_issues').insert({ draft_id: 'plan-b-new', repository, issue_number: 88, task_id: '10151', pr_number: 188, status: 'closed', agent_alias: 'codex', model_name: 'gpt-5.6' });
  await db('plan_issues').insert([
    { draft_id: 'plan-a-middle', repository, issue_number: 90, task_id: '1024', pr_number: 999, status: 'merged', agent_alias: 'z-old', model_name: 'z-old' },
    { draft_id: 'plan-a-middle', repository, issue_number: 91, task_id: '1024', pr_number: 288, status: 'closed', agent_alias: 'a-latest', model_name: 'a-latest' },
    { draft_id: 'plan-a-middle', repository, issue_number: 92, pr_number: 289, status: 'under_review' },
  ]);
  await db('notification_pull_request_state').insert([
    { repository, pr_number: 288, merged_at: '2026-09-01T12:00:21.000Z' },
    { repository, pr_number: 289, merged_at: '2026-09-01T12:00:21.000Z' },
    { repository: 'other/repo', pr_number: 188, merged_at: '2026-09-01T12:00:21.000Z' },
  ]);
  await db('repo_todo_categories').insert({ category_id: 'category-1', user_id: '123', repository, name: 'API', order_index: 0 });
  await db('repo_todos').insert({ todo_id: 'todo-1', user_id: '123', repository, category_id: 'category-1', content: 'Keep list payloads compact',
    order_index: 0, is_completed: false, linked_draft_id: 'plan-b-new', created_at: newest, updated_at: newest });

  const deps: ToolDeps = { db, policy: {} as McpPolicy, taskQueue: {} as never, redisClient: {} as never, runtimeBuildQueue: {} as never };
  const catalog = createToolCatalog(deps);
  const principal = { user: { id: '123' } } as McpPrincipal;
  const page = async (name: string, offset: number) => {
    const tool = catalog.find(candidate => candidate.name === name)!;
    const result = await tool.run({ principal, args: { repository, offset, limit: 2 } });
    assert.equal(result.status, 200);
    return result.data as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  };

  const queries: Array<{ sql: string; bindings: readonly Knex.RawBinding[] }> = [];
  const captureQuery = (query: { sql: string; bindings: readonly Knex.RawBinding[] }) => queries.push(query);
  db.on('query', captureQuery);
  const taskPageOne = await page('list_tasks', 0);
  db.off('query', captureQuery);
  const taskQuery = queries.find(query => query.sql.includes('latest_history'))!;
  const queryPlan = await db.raw(`EXPLAIN QUERY PLAN ${taskQuery.sql}`, taskQuery.bindings);
  const accessPlan = queryPlan.map((row: { detail: string }) => row.detail).join('\n');
  assert.doesNotMatch(accessPlan, /SCAN task_history|MATERIALIZE latest_history/);
  // SQLite may choose a single-column or composite index, with or without covering it.
  // Require task-ID lookups without tying the regression to a particular query planner.
  assert.match(accessPlan, /SEARCH task_history USING (?:COVERING )?INDEX \S+ \(task_id=\?\)/);
  assert.match(accessPlan, /SEARCH plan_issues USING (?:COVERING )?INDEX \S+ \(task_id=\?\)/);
  const taskPageTwo = await page('list_tasks', taskPageOne.nextOffset);
  assert.deepEqual(taskPageOne.tasks.map((task: { task_id: string }) => task.task_id), ['10151', '10150']);
  assert.deepEqual(taskPageTwo.tasks.map((task: { task_id: string }) => task.task_id), ['10149', '1024']);
  assert.equal(taskPageOne.tasks[1].pr_number, 188);
  assert.equal(taskPageOne.tasks[1].pr_state, null);
  assert.equal(taskPageTwo.tasks[0].pr_state, 'merged');
  assert.equal(taskPageTwo.tasks[1].pr_number, 288);
  assert.equal(taskPageTwo.tasks[1].agent_alias, 'a-latest');
  assert.equal(taskPageTwo.tasks[1].model_name, 'a-latest');
  await db('notification_pull_request_state').where({ repository, pr_number: 288 }).delete();
  assert.equal((await page('list_tasks', 2)).tasks[1].pr_state, 'closed');
  await db('notification_pull_request_state').insert({ repository, pr_number: 288, merged_at: '2026-09-01T12:00:21.000Z' });
  await db('tasks').where({ task_id: '1024' }).update({ pr_number: 188 });
  const mismatchedTask = (await page('list_tasks', 2)).tasks[1];
  assert.equal(mismatchedTask.pr_number, 188);
  assert.equal(mismatchedTask.pr_state, null);
  await db('notification_pull_request_state').insert({ repository, pr_number: 188, merged_at: '2026-09-01T12:00:21.000Z' });
  assert.equal((await page('list_tasks', 2)).tasks[1].pr_state, 'merged');
  await db('notification_pull_request_state').where({ repository, pr_number: 188 }).delete();
  assert.deepEqual(taskPageOne.tasks[0], {
    task_id: '10151', repository, issue_number: 88, task_type: 'issue', title: 'Make task lists self-explanatory',
    summary: 'Expose bounded lifecycle context', state: 'failed', agent_alias: 'codex', model_name: 'gpt-5.6',
    pr_number: 188, pr_state: 'closed', created_at: newest, updated_at: '2026-09-01 12:00:12',
    started_at: '2026-09-01 12:00:02', completed_at: '2026-09-01 12:00:12', elapsed_ms: 10_000,
    failure_reason: 'Agent exited before completing the requested edits',
  });

  const goalPageOne = await page('list_goals', 0);
  const goalPageTwo = await page('list_goals', goalPageOne.nextOffset);
  assert.deepEqual(goalPageOne.goals.map((goal: { goal_id: string }) => goal.goal_id), ['goal-b-new', 'goal-a-new']);
  assert.deepEqual(goalPageTwo.goals.map((goal: { goal_id: string }) => goal.goal_id), ['goal-a-middle', 'goal-z-old']);
  assert.equal(goalPageOne.goals[0].summary, 'Make every MCP list result understandable without another fetch.');
  assert.equal(goalPageOne.goals[0].agent_alias, 'codex');
  assert.equal(goalPageOne.goals[0].model_name, 'gpt-5.6-codex');
  assert.equal(goalPageOne.goals[0].pr_state, 'merged');
  assert.equal(goalPageOne.goals[1].pr_number, 189);
  assert.equal(goalPageOne.goals[1].pr_state, null);
  assert.equal(goalPageOne.goals[0].elapsed_ms, 19_000);

  const planPageOne = await page('list_plans', 0);
  const planPageTwo = await page('list_plans', planPageOne.nextOffset);
  assert.deepEqual(planPageOne.plans.map((plan: { draft_id: string }) => plan.draft_id), ['plan-b-new', 'plan-a-new']);
  assert.deepEqual(planPageTwo.plans.map((plan: { draft_id: string }) => plan.draft_id), ['plan-a-middle', 'plan-z-old']);
  assert.deepEqual(planPageOne.plans[0].issue_counts, { total: 1, pending: 0, active: 0, merged: 0, closed: 1 });
  assert.deepEqual(planPageOne.plans[0].agent_models, [{ agent_alias: 'codex', model_name: 'gpt-5.6' }]);
  assert.deepEqual(planPageOne.plans[0].pull_requests, [{ number: 188, state: 'closed' }]);

  assert.equal(planPageOne.plans[0].generation_model, 'codex:gpt-5.6');
  assert.equal(planPageOne.plans[1].failure_reason, 'Refinement failed');
  for (const plan of planPageOne.plans) {
    assert.equal(plan.completed_at, null);
    assert.equal(plan.elapsed_ms, null);
  }
  const renameResult = await catalog.find(tool => tool.name === 'update_plan')!.run({
    principal, args: { repository, planId: 'plan-a-new', expectedRevision: 0, name: 'Renamed failed plan' },
  });
  assert.equal(renameResult.status, 200);
  const renamedPlan = (await page('list_plans', 0)).plans.find((plan: { draft_id: string }) => plan.draft_id === 'plan-a-new');
  assert.equal(renamedPlan.title, 'Renamed failed plan');
  assert.equal(renamedPlan.status, 'failed');
  assert.notEqual(renamedPlan.updated_at, planPageOne.plans[1].updated_at);
  assert.equal(renamedPlan.completed_at, null);
  assert.equal(renamedPlan.elapsed_ms, null);
  assert.deepEqual(planPageTwo.plans[0].pull_requests, [
    { number: 999, state: 'merged' }, { number: 288, state: 'merged' }, { number: 289, state: 'merged' },
  ]);

  const todos = await page('list_todos', 0);
  assert.deepEqual(todos.items[0], {
    todo_id: 'todo-1', repository, title: 'Keep list payloads compact', summary: null,
    is_completed: false, category: { id: 'category-1', name: 'API' },
    linked_plan: { id: 'plan-b-new', title: 'MCP list summaries', status: 'merged' },
    linked_issue: null,
    order_index: 0, created_at: newest, updated_at: newest,
  });

});

test('list_plans filters plan status inside the query and paginates the filtered set', async t => {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => db.destroy());
  await db.migrate.latest({ directory: fileURLToPath(new URL('../../core/src/db/migrations/', import.meta.url)) });

  const repository = 'acme/repo';
  // Distinct creation timestamps keep newest-first page boundaries deterministic.
  const fixtures = [
    { draft_id: 'plan-review-newest', status: 'review', created_at: '2026-09-01 12:00:05' },
    { draft_id: 'plan-merged', status: 'merged', created_at: '2026-09-01 12:00:04' },
    { draft_id: 'plan-review-middle', status: 'review', created_at: '2026-09-01 12:00:03' },
    { draft_id: 'plan-executing', status: 'executing', created_at: '2026-09-01 12:00:02' },
    { draft_id: 'plan-review-oldest', status: 'review', created_at: '2026-09-01 12:00:01' },
    { draft_id: 'plan-failed', status: 'failed', created_at: '2026-09-01 12:00:00' },
  ];
  await db('task_drafts').insert(fixtures.map(fixture => ({ user_id: '123', repository, mcp_revision: 0, updated_at: fixture.created_at, ...fixture })));
  // Another owner's matching plan must never appear in a filtered page.
  await db('task_drafts').insert({ draft_id: 'plan-other-owner', user_id: '999', repository, status: 'review',
    mcp_revision: 0, created_at: '2026-09-01 12:00:06', updated_at: '2026-09-01 12:00:06' });

  const deps: ToolDeps = { db, policy: {} as McpPolicy, taskQueue: {} as never, redisClient: {} as never, runtimeBuildQueue: {} as never };
  const tool = createToolCatalog(deps).find(candidate => candidate.name === 'list_plans')!;
  const principal = { user: { id: '123' } } as McpPrincipal;
  const list = async (args: Record<string, unknown>) => {
    const result = await tool.run({ principal, args: tool.schema.parse({ repository, ...args }) });
    assert.equal(result.status, 200);
    const data = result.data as { plans: Array<{ draft_id: string; status: string }>; nextOffset: number | null };
    return { ids: data.plans.map(plan => plan.draft_id), statuses: data.plans.map(plan => plan.status), nextOffset: data.nextOffset };
  };

  // The default stays every plan, so existing callers see the pre-filter page.
  const unfiltered = await list({ limit: 100 });
  assert.deepEqual(unfiltered.ids, fixtures.map(fixture => fixture.draft_id));
  assert.equal(unfiltered.nextOffset, null);
  assert.deepEqual((await list({ limit: 100, status: 'all' })).ids, unfiltered.ids);

  const review = await list({ status: 'review', limit: 100 });
  assert.deepEqual(review.ids, ['plan-review-newest', 'plan-review-middle', 'plan-review-oldest']);
  assert.deepEqual(review.statuses, ['review', 'review', 'review']);
  assert.equal(review.nextOffset, null);

  // Paging walks the filtered rows: page one must not spend its limit on merged
  // or executing plans that the filter already excluded.
  const firstPage = await list({ status: 'review', limit: 2 });
  assert.deepEqual(firstPage.ids, ['plan-review-newest', 'plan-review-middle']);
  assert.equal(firstPage.nextOffset, 2);
  const secondPage = await list({ status: 'review', offset: firstPage.nextOffset!, limit: 2 });
  assert.deepEqual(secondPage.ids, ['plan-review-oldest']);
  assert.equal(secondPage.nextOffset, null);

  // active is everything that has not merged or failed, including a plan whose
  // status column was never written.
  await db('task_drafts').insert({ draft_id: 'plan-null-status', user_id: '123', repository, status: null,
    mcp_revision: 0, created_at: '2026-08-01 12:00:00', updated_at: '2026-08-01 12:00:00' });
  assert.deepEqual((await list({ status: 'active', limit: 100 })).ids,
    ['plan-review-newest', 'plan-review-middle', 'plan-executing', 'plan-review-oldest', 'plan-null-status']);
  assert.deepEqual((await list({ status: 'merged', limit: 100 })).ids, ['plan-merged']);
  assert.deepEqual((await list({ status: 'failed', limit: 100 })).ids, ['plan-failed']);
  assert.deepEqual((await list({ status: 'pr_created', limit: 100 })).ids, []);
  assert.equal(tool.schema.safeParse({ repository, status: 'in_review' }).success, false);
  assert.equal(tool.schema.parse({ repository }).status, 'all');
});
