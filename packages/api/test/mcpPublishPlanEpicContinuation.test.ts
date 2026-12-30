import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { closeConnection, closeEventPublisher } from '@propr/core';
import { McpError } from '../mcp/config.js';
import type { McpPrincipal } from '../mcp/policy.js';
import { repository, userId, tasks, setup, tools } from './mcpPublishPlan.fixture.js';

after(async () => {
  await closeConnection();
  // Graph queue creation journals a repository event; close its best-effort Redis publisher.
  await closeEventPublisher();
});

test('generic draft edit rejects server-owned Epic continuation and receipt fields before any issues exist', async t => {
  const { assertDraftPublicationEditable } = await import('@propr/core');
  const id = '10000000-0000-4000-8000-000000000001';
  const db = await setup(t, id, tasks.slice(0, 1));
  for (const field of ['pendingPublicationEpic', 'pendingEpicSetup', 'epicTrackingIssue', 'epicTrackingIssueClaim', 'epicTrackingIssueCreation', 'epicTrackingIssueSubIssues', 'epicTrackingIssueSubIssuesUnavailable', 'epicTrackingIssueBodyIssues']) {
    await assert.rejects(db.transaction(tx => assertDraftPublicationEditable(tx, id, userId, {
      contextConfig: { [field]: 'fixture-only' },
    })), (error: unknown) => (error as { code?: string }).code === 'PUBLICATION_FIELDS_READ_ONLY');
  }
  assert.equal((await db('plan_issues').where({ draft_id: id })).length, 0);
});

test('retired Epic POST callback cannot write a receipt or children into the revised plan', async t => {
  const { reviseDraftPublication } = await import('@propr/core');
  const id = '10000000-0000-4000-8000-000000000001';
  const db = await setup(t, id, tasks.slice(0, 2));
  await db('system_configs').insert({ key: 'epic_tracking_issue_enabled', value: 'true' }).onConflict('key').merge();
  await db('task_drafts').where({ draft_id: id }).update({ context_config: JSON.stringify({ useEpic: true }) });
  let child = 0, attachments = 0;
  let entered!: () => void, release!: () => void;
  const atEpic = new Promise<void>(r => { entered = r; });
  const held = new Promise<void>(r => { release = r; });
  const request = (async (route: string, args: Record<string, unknown>) => {
    if (route === 'POST /repos/{owner}/{repo}/issues') {
      let number: number;
      if (args.type === 'Epic') { entered(); await held; number = 90; } else number = ++child;
      return { data: { number, title: args.title, html_url: 'https://github.com/acme/repo/issues/' + number } };
    }
    if (route.endsWith('/sub_issues')) attachments++;
    return { data: { id: Number(args.issue_number) + 100 } };
  }) as McpPrincipal['github']['request'];
  const draft = await db('task_drafts').where({ draft_id: id }).first();
  const running = tools(db, request).callPublish(id, draft.mcp_revision, 'held-epic');
  const rejected = assert.rejects(running, (error: unknown) => (error as { code?: string }).code === 'PUBLICATION_CLAIM_LOST');
  await Promise.race([atEpic, running.then(() => { throw Error('did not enter held Epic call'); })]);
  try {
    const pending = await db('task_drafts').where({ draft_id: id }).first();
    assert.equal(pending.status, 'executed');
    assert.equal(typeof JSON.parse(pending.context_config).pendingPublicationEpic, 'string');
    await reviseDraftPublication(db, id, userId);
    const revised = await db('task_drafts').where({ draft_id: id }).first();
    assert.equal(revised.status, 'review');
    const revisedContext = JSON.parse(revised.context_config);
    assert.equal(revisedContext.useEpic, true);
    assert.equal(revisedContext.pendingPublicationEpic, undefined);
    assert.equal(revisedContext.epicTrackingIssue, undefined);
    assert.equal(revisedContext.epicTrackingIssueRetired.length, 1);
  } finally { release(); }
  await rejected;
  const after = await db('task_drafts').where({ draft_id: id }).first();
  assert.equal(after.status, 'review');
  assert.deepEqual(JSON.parse(after.context_config), { useEpic: true, epicTrackingIssueRetired: [{ number: 90 }] });
  const { isEpicTrackingIssue } = await import('@propr/core');
  assert.equal(await isEpicTrackingIssue(repository, 90, { database: db, request: async () => { throw Error('retired number needs no lookup'); } }), true);
  assert.equal((await db('plan_issues').where({ draft_id: id })).length, 0);
  assert.equal(attachments, 0);
});

for (const status of [403, 404]) test(`native subissue ${status} settles only after successful tracking-body fallback, without duplicate children`, async t => {
  const id = '10000000-0000-4000-8000-000000000001';
  const db = await setup(t, id, tasks.slice(0, 2));
  await db('system_configs').insert({ key: 'epic_tracking_issue_enabled', value: 'true' }).onConflict('key').merge();
  await db('task_drafts').where({ draft_id: id }).update({ context_config: JSON.stringify({ useEpic: true, epicTrackingIssue: 90 }) });
  let child = 0, native = 0, bodyWrites = 0;
  const request = (async (route: string, args: Record<string, unknown>) => {
    if (route === 'POST /repos/{owner}/{repo}/issues') return { data: { number: ++child, title: args.title, html_url: 'https://github.com/acme/repo/issues/' + child } };
    if (route.endsWith('/sub_issues')) { native++; throw Object.assign(new Error('Native sub-issues unavailable'), { status }); }
    if (route.startsWith('PATCH ')) { if (++bodyWrites === 1) throw Object.assign(new Error('Body write unavailable'), { status: 502 }); assert.match(String(args.body), /#1\n- \[ \] #2/); }
    return { data: { id: Number(args.issue_number) + 100 } };
  }) as McpPrincipal['github']['request'];
  const draft = await db('task_drafts').where({ draft_id: id }).first();
  const publisher = tools(db, request);
  await publisher.callPublish(id, draft.mcp_revision, 'native-unavailable');
  const first = await db('task_drafts').where({ draft_id: id }).first();
  assert.equal(typeof JSON.parse(first.context_config).pendingPublicationEpic, 'string');
  await publisher.callPublish(id, first.mcp_revision, 'native-unavailable-resume', true);
  const second = await db('task_drafts').where({ draft_id: id }).first();
  assert.equal(JSON.parse(second.context_config).pendingPublicationEpic, undefined);
  assert.equal(JSON.parse(second.context_config).epicTrackingIssueSubIssuesUnavailable, true);
  assert.equal(child, 2);
  assert.equal(native, 1);
  assert.equal(bodyWrites, 2);
});

test('epic continuation refuses a forged or mismatched per-item receipt without GitHub calls', async t => {
  const id = '10000000-0000-4000-8000-000000000001';
  const db = await setup(t, id, [{ ...tasks[0], id: 'a', issue_number: 1, issue_url: 'https://github.com/acme/repo/issues/1' }]);
  await db('task_drafts').where({ draft_id: id }).update({ status: 'executed', context_config: JSON.stringify({ useEpic: true, pendingPublicationEpic: 'fixture' }) });
  await db('plan_issues').insert({ draft_id: id, repository, issue_number: 1, plan_item_id: 'wrong-item' });
  let contacts = 0;
  const draft = await db('task_drafts').where({ draft_id: id }).first();
  const publisher = tools(db, (async () => { contacts++; throw Error('unexpected'); }) as McpPrincipal['github']['request']);
  await assert.rejects(publisher.callPublish(id, draft.mcp_revision, 'mismatched-receipt', true), (error: unknown) => (error as { code?: string }).code === 'PRECONDITION_FAILED');
  assert.equal(contacts, 0);
});

test('denied external prerequisite remains authoritative local graph requirement even without native link', async t => {
  const { readBackPlanDependencyLinks, orderGraphExecution, createEpicExecutionQueue, recheckExternalBlockers, getEpicExecutionQueue } = await import('@propr/core');
  const { parseStoredExternalIssueRefs } = await import('@propr/shared');
  const id = '10000000-0000-4000-8000-000000000001';
  const db = await setup(t, id, [{ ...tasks[0], blockedByIssues: ['other/fixture#12'] }]);
  let foreignReads = 0;
  const request = (async (route: string, args: Record<string, unknown>) => {
    if (args.owner === 'other') foreignReads++;
    if (route === 'POST /repos/{owner}/{repo}/issues') return { data: { number: 11, title: args.title, html_url: 'https://github.com/acme/repo/issues/11', id: 10011 } };
    if (route.endsWith('/blocked_by')) return { data: [] };
    throw Error('unexpected fixture request');
  }) as McpPrincipal['github']['request'];
  const publisher = tools(db, request, async (_p, target) => {
    if (target !== repository) throw new McpError('REPOSITORY_FORBIDDEN', 'Fixture target not in grant', 403);
  });
  const draft = await db('task_drafts').where({ draft_id: id }).first();
  await publisher.callPublish(id, draft.mcp_revision, 'denied-external');
  const saved = await db('task_drafts').where({ draft_id: id }).first();
  const row = await db('plan_issues').where({ draft_id: id }).first();
  assert.equal(JSON.parse(saved.context_config).dependencyLinks.links[0].status, 'failed');
  assert.deepEqual(parseStoredExternalIssueRefs(row.depends_on_issues), [{ repository: 'other/fixture', number: 12 }]);
  assert.equal(foreignReads, 0, 'denied repo never read through broader credentials');
  const { planGraphInput } = await import('../mcp/tools.js');
  await assert.rejects(planGraphInput(db, { planId: id, issues: [11], epicExecution: 'parallel' } as never), /external prerequisites/);
  const denied = async () => { throw Object.assign(new Error('denied'), { status: 403 }); };
  const result = await readBackPlanDependencyLinks(id, { database: db, issues: [11], enabled: true, request: denied });
  assert.equal(result.status, 'not_authoritative');
  assert.deepEqual(result.externalBlockers?.get(11), [{ repository: 'other/fixture', number: 12, id: null, declared: true }]);
  const disabled = await readBackPlanDependencyLinks(id, { database: db, issues: [11], enabled: false, request: denied });
  assert.deepEqual(disabled.externalBlockers?.get(11), result.externalBlockers?.get(11));
  const graph = orderGraphExecution({ issues: [11], dependsOn: new Map(), mergedOutside: new Set(), externalBlockers: result.externalBlockers });
  assert.equal(graph.order, null);
  const queue = await createEpicExecutionQueue({ draftId: id, repository, issues: [11], mode: 'graph', externalBlockers: result.externalBlockers }, { database: db });
  assert.deepEqual(await recheckExternalBlockers(queue, { database: db, request: denied }), []);
  assert.deepEqual(await recheckExternalBlockers(queue, { database: db }), [], 'unknown foreign ref must not use installation credentials');
  const awaitingBlocker = (await getEpicExecutionQueue(id, { database: db }))!;
  assert.equal(awaitingBlocker.items[0].externalBlockers.length, 1);
  const { refreshGraphDependencyLinks } = await import('@propr/core');
  // Actual explicit resume/retry recheck works even with native read-back disabled/not authoritative.
  const open = async () => ({ data: { id: 20012, state: 'open' } });
  assert.deepEqual((await refreshGraphDependencyLinks(id, { database: db, enabled: false, request: open }))?.changed, [11]);
  const verified = (await getEpicExecutionQueue(id, { database: db }))!;
  assert.equal(verified.items[0].externalBlockers[0].id, 20012);
  await refreshGraphDependencyLinks(id, { database: db, enabled: false });
  assert.equal((await getEpicExecutionQueue(id, { database: db }))!.items[0].externalBlockers[0].id, 20012, 'background refresh preserves verified identity');
  assert.deepEqual((await refreshGraphDependencyLinks(id, { database: db, enabled: true, request: denied }))?.changed, [11]);
  assert.equal((await getEpicExecutionQueue(id, { database: db }))!.items[0].externalBlockers[0].id, null, 'current caller denial is held');
  const closed = async () => ({ data: { id: 20012, state: 'closed' } });
  assert.deepEqual((await refreshGraphDependencyLinks(id, { database: db, enabled: true, request: closed }))?.changed, [11]);
  assert.deepEqual((await getEpicExecutionQueue(id, { database: db }))!.items[0].externalBlockers, []);
  await refreshGraphDependencyLinks(id, { database: db, enabled: false });
  assert.deepEqual((await getEpicExecutionQueue(id, { database: db }))!.items[0].externalBlockers, [], 'background refresh preserves confirmed closure');
});


test('retired unresolved Epic identity is recognized at intake without adopting into the current plan', async t => {
  const { isEpicTrackingIssue, preserveRetiredEpicTracking, assertDraftPublicationEditable } = await import('@propr/core');
  const id = '10000000-0000-4000-8000-000000000001';
  const db = await setup(t, id, tasks.slice(0, 1));
  const retired = [{ since: Date.now(), marker: 'retired-generation' }];
  await db('task_drafts').where({ draft_id: id }).update({ context_config: JSON.stringify({ useEpic: true, epicTrackingIssueRetired: retired }) });
  assert.deepEqual(preserveRetiredEpicTracking({ epicTrackingIssueRetired: retired }, { useEpic: false }), { useEpic: false, epicTrackingIssueRetired: retired });
  await assert.rejects(db.transaction(tx => assertDraftPublicationEditable(tx, id, userId, {
    contextConfig: { epicTrackingIssueRetired: [{ number: 123 }] },
  })), (error: unknown) => (error as { code?: string }).code === 'PUBLICATION_FIELDS_READ_ONLY');
  assert.equal(await isEpicTrackingIssue(repository, 90, { database: db, request: async () => ({ data: {
    body: `<!-- propr:epic-tracking-issue ${id} -->\n<!-- propr:epic-tracking-attempt retired-generation -->`, created_at: new Date().toISOString(),
  } }) }), true);
  const context = JSON.parse((await db('task_drafts').where({ draft_id: id }).first()).context_config);
  assert.deepEqual(context, { useEpic: true, epicTrackingIssueRetired: [{ number: 90 }] });
});
