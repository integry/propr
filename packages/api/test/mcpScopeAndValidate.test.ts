/**
 * `record_scope_decision` and `validate_review_findings`: the MCP tools for the
 * `/scope` and `/validate` pull request commands. Only the GitHub boundary and
 * Redis are fixtures; the catalog, schemas, receipts, tracking and the core
 * `/scope` intake are the real code.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { McpPrincipal } from '../mcp/policy.js';
import type { McpTool, ToolDeps } from '../mcp/tools.js';
import { fixtureReviewBody, leaseRedis, type Args } from './fixtures/mcpPullRequestWrites.js';

const REPOSITORY = 'acme/repo';
const PR = 42;
const HEAD = 'a'.repeat(40);
const BOT = 'propr-dev[bot]';
const USER = 'fixture-user';

interface StoredComment { id: number; body: string; createdAt: string; author: string }

test('the /scope and /validate MCP tools post the hand-typed commands and follow them to their outcome', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'mcp-scope-validate-'));
  process.env.DATA_DIR = root; process.env.DB_FILENAME = path.join(root, 'core.sqlite'); process.env.NODE_ENV = 'test';
  const core = await import('@propr/core');
  const { McpStore } = await import('../mcp/store.js');
  const { McpOAuthProvider } = await import('../mcp/oauth.js');
  const { McpPolicy } = await import('../mcp/policy.js');
  const { createToolCatalog, executeTool } = await import('../mcp/tools.js');
  const { handleScopeCommand } = await import('../../core/src/webhook/scopeCommand.js');
  const { buildCommandMeta, parseSlashCommand } = await import('../../core/src/webhook/slashCommandParser.js');
  const { collectFollowupRequestEvidence, formatAuthorizedFollowupRequests } = await import('../../../src/jobs/reviewFollowupRequests.js');
  const { buildValidationCommentBody } = await import('../../../src/jobs/reviewFindingValidationComment.js');

  let head = HEAD;
  let nextId = 1000;
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const comments: StoredComment[] = [
    { id: 501, body: fixtureReviewBody(HEAD), createdAt: minutesAgo(30), author: BOT },
    { id: 502, body: 'Looks close; one question about the lease.', createdAt: minutesAgo(20), author: USER },
  ];
  const restComment = (comment: StoredComment) => ({
    id: comment.id, body: comment.body, created_at: comment.createdAt, user: { login: comment.author },
    html_url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-${comment.id}`,
    issue_url: `https://api.github.com/repos/${REPOSITORY}/issues/${PR}`,
  });
  /** Posts a comment as `author`, the way GitHub stores it. */
  const post = (body: string, author: string) => {
    const comment = { id: nextId++, body, createdAt: new Date(Date.now() + nextId).toISOString(), author };
    comments.push(comment);
    return { data: { ...restComment(comment) } };
  };
  const posted: string[] = [];
  const listedPages: number[] = [];
  const github = {
    graphql: async () => { throw new Error('No GraphQL expected'); },
    request: async (route: string, args: Args) => {
      if (route === 'GET /repos/{owner}/{repo}/pulls/{pull_number}') {
        return { data: { number: PR, title: 'Improve reliability', state: 'open', draft: false, merged: false, head: { sha: head }, base: { ref: 'main' }, labels: [], html_url: `https://github.com/${REPOSITORY}/pull/${PR}` } };
      }
      if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}/comments') {
        const perPage = Number(args.per_page ?? 30);
        const page = Number(args.page ?? 1);
        // GitHub's `since` keeps comments updated at or after it; these fixtures are never edited after creation.
        const since = args.since ? Date.parse(String(args.since)) : -Infinity;
        listedPages.push(page);
        return { data: comments.filter(comment => Date.parse(comment.createdAt) >= since).slice((page - 1) * perPage, page * perPage).map(restComment) };
      }
      if (route === 'GET /repos/{owner}/{repo}/issues/comments/{comment_id}') {
        const found = comments.find(comment => comment.id === Number(args.comment_id));
        if (!found) throw Object.assign(new Error('Not Found'), { status: 404 });
        return { data: restComment(found) };
      }
      if (route === 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments') {
        posted.push(String(args.body));
        return post(String(args.body), USER);
      }
      throw new Error(`Unexpected GitHub fixture request: ${route}`);
    },
  };
  // ProPR's own GitHub identity, as the core /scope intake uses it.
  const proprGithub = {
    request: async (route: string, args: Record<string, unknown>) => {
      if (route === 'POST /repos/{owner}/{repo}/issues/{issue_number}/comments') return post(String(args.body), BOT);
      if (route === 'GET /repos/{owner}/{repo}/issues/{issue_number}/comments') return github.request(route, args as Args);
      throw new Error(`Unexpected intake request: ${route}`);
    },
  };
  const refused = new Set<string>();
  const lease = leaseRedis();
  const redis = { ...lease, get: async (key: string) => (refused.has(key) ? String(Date.now()) : null) };

  try {
    await core.runMigrations();
    const config = { origin: 'https://instance.example', resource: 'https://instance.example/api/mcp', instanceId: 'fixture-instance', encryptionKey: randomBytes(32) };
    const policy = new McpPolicy(new McpOAuthProvider(new McpStore(core.db, config.encryptionKey), config), config);
    policy.repository = async () => {};
    const deps = { db: core.db, policy, taskQueue: {}, runtimeBuildQueue: {}, redisClient: redis } as unknown as ToolDeps;
    const catalog = createToolCatalog(deps);
    const tool = (name: string): McpTool => {
      const found = catalog.find(candidate => candidate.name === name);
      assert.ok(found, `${name} is missing from the catalog`);
      return found;
    };
    const principalWith = (scopes: string[]) => ({
      user: { id: '123', username: USER, login: USER }, authorization: { role: 'admin', source: 'local', permissions: [] }, scopes, github,
      grant: { id: 'scope-grant', ownerId: '123', clientId: 'fixture', clientName: 'Fixture', instanceId: config.instanceId, resource: config.resource,
        scopes, repositories: [REPOSITORY], createdAt: Date.now(), expiresAt: Date.now() + 3_600_000, revoked: false, membershipSource: 'local' },
    }) as unknown as McpPrincipal;
    const principal = principalWith(['read', 'execute', 'review']);
    let sequence = 0;
    const call = async (name: string, args: Args, actor: McpPrincipal = principal) => (await executeTool(tool(name), args, actor, deps)).data as Args;
    const mutate = async (name: string, args: Args, actor: McpPrincipal = principal) => call(name, { ...args, idempotencyKey: `scope-validate-${name}-${sequence++}` }, actor);
    const pull = { repository: REPOSITORY, pullRequest: PR };
    /** Hand a posted /scope comment to the existing intake, exactly as the webhook handler does. */
    const intake = async (comment: StoredComment) => {
      const meta = buildCommandMeta(parseSlashCommand(comment.body)!);
      assert.equal(meta.mode, 'scope');
      const store = new Map<string, string>();
      const redisClient = {
        get: async (key: string) => store.get(key) ?? null,
        set: async (key: string, value: string, ...rest: unknown[]) => {
          if (rest.includes('NX') && store.has(key)) return null;
          store.set(key, value);
          return 'OK';
        },
      };
      return handleScopeCommand(
        { owner: 'acme', repo: 'repo', prNumber: PR, comment: { id: comment.id, body: comment.body }, commentAuthor: comment.author, text: meta.mode === 'scope' ? meta.text : '', edited: false },
        { redisClient: redisClient as never, correlatedLogger: { info: () => {}, warn: () => {} }, github: proprGithub },
      );
    };

    await t.test('record_scope_decision refuses an empty decision, a moved head and a missing scope before posting', async () => {
      const before = posted.length;
      const empty = await mutate('record_scope_decision', { ...pull, decision: '  \n\t ' });
      assert.equal(empty.state, 'failed');
      assert.equal(empty.result.error.code, 'INVALID_INPUT');
      const stale = await mutate('record_scope_decision', { ...pull, decision: 'Keep the retry cap here.', expectedHead: 'f'.repeat(40) });
      assert.equal(stale.result.error.code, 'STALE_HEAD');
      assert.equal(stale.result.error.stage, 'precondition');
      assert.deepEqual(stale.result.error.details, { expectedHead: 'f'.repeat(40), currentHead: HEAD });
      for (const scopes of [['read', 'execute'], ['read', 'review']]) {
        const denied = await mutate('record_scope_decision', { ...pull, decision: 'Keep the retry cap here.' }, principalWith(scopes)).catch((error: { code?: string }) => ({ thrown: error.code }));
        assert.equal(denied.thrown ?? denied.result?.error?.code, 'INSUFFICIENT_SCOPE', `scopes ${scopes.join(', ')}`);
      }
      assert.equal(posted.length, before, 'a refused scope decision must post nothing');
    });

    const decision = 'The retry cap moves to a separate PR.\nKeep   the backoff change in this one.';
    let scopeCommentId = 0;
    await t.test('record_scope_decision posts one /scope comment and a repeat posts nothing new', async () => {
      const before = posted.length;
      const args = { ...pull, decision: `\n${decision}\n`, idempotencyKey: 'scope-decision-once' };
      const receipt = await call('record_scope_decision', args);
      assert.equal(receipt.state, 'posted');
      assert.equal(receipt.lifecycle.state, 'accepted');
      assert.equal(receipt.result.resolvedHead, HEAD);
      assert.equal(receipt.result.headSource, 'server');
      assert.equal(receipt.result.decision, decision);
      assert.ok(receipt.result.url.endsWith(`#issuecomment-${receipt.result.commentId}`));
      assert.equal(posted.length, before + 1);
      // The command a person would type, with the decision verbatim below it and nothing else.
      assert.equal(posted.at(-1), `/scope\n${decision}`);
      scopeCommentId = receipt.result.commentId;

      const again = await call('record_scope_decision', args);
      assert.equal(again.operationId, receipt.operationId);
      assert.equal(again.result.commentId, scopeCommentId);
      assert.equal(posted.length, before + 1, 'the same idempotencyKey must not post a second /scope');

      const pending = await call('get_operation', { operationId: receipt.operationId });
      assert.equal(pending.lifecycle.state, 'accepted');
      assert.match(pending.lifecycle.summary, /waiting for ProPR to acknowledge/);

      const pinned = await mutate('record_scope_decision', { ...pull, decision: 'Pinned decision.', expectedHead: HEAD });
      assert.equal(pinned.result.headSource, 'caller');
      assert.equal(pinned.result.resolvedHead, HEAD);
    });

    await t.test('the existing intake acknowledges it and the receipt completes', async () => {
      const comment = comments.find(item => item.id === scopeCommentId)!;
      assert.deepEqual(await intake(comment), { state: 'handled' });
      const operations = await call('list_operations', { tool: 'record_scope_decision' });
      const operationId = operations.operations.find((item: Args) => item.result?.commentId === scopeCommentId).operationId;
      const done = await call('get_operation', { operationId });
      assert.equal(done.state, 'completed');
      assert.equal(done.lifecycle.state, 'completed');
      assert.match(done.lifecycle.summary, /Scope decision was recorded/);
      assert.equal(done.targetState.bound, true);
      assert.equal(done.targetState.acknowledgementCommentId, comments.at(-1)!.id);
    });

    await t.test('a decision recorded through MCP reaches the review prompt exactly as a hand-typed one does', async () => {
      const mcpComment = comments.find(item => item.id === scopeCommentId)!;
      const prompt = (list: StoredComment[]) => formatAuthorizedFollowupRequests(collectFollowupRequestEvidence(
        list.map(item => ({ id: item.id, user: { login: item.author }, body: item.body, created_at: item.createdAt })), BOT).requests);
      const viaMcp = prompt(comments);
      assert.match(viaMcp, /\*\*Scope decision\*\* \(comment \d+, .*requested by @fixture-user\)\nThe retry cap moves to a separate PR\.\nKeep {3}the backoff change in this one\.\n/);

      // The same decision typed by hand, on the command line, through the same intake.
      const saved = comments.splice(0, comments.length, ...comments.filter(item => item.id !== mcpComment.id && !item.body.includes(`comment-id=${mcpComment.id} `)));
      try {
        const hand = { ...mcpComment, body: `/scope ${decision.split('\n')[0]}\n${decision.split('\n')[1]}` };
        comments.push(hand);
        await intake(hand);
        assert.equal(prompt(comments), viaMcp);
      } finally {
        comments.splice(0, comments.length, ...saved);
      }
    });

    await t.test('get_pull_request_discussion marks acknowledged scope decisions and not unbound ones', async () => {
      const unacknowledged = (await mutate('record_scope_decision', { ...pull, decision: 'Never acknowledged.' })).result.commentId;
      const read = async () => (await call('get_pull_request_discussion', { ...pull, limit: 20 })).comments as Args[];
      const first = await read();
      const byId = (list: Args[], id: number) => list.find(item => item.id === id)!;
      assert.equal(byId(first, scopeCommentId).scopeDecision, true);
      assert.equal(byId(first, unacknowledged).scopeDecision, false);
      assert.equal('scopeDecision' in byId(first, 502), false, 'ordinary comments are not marked');
      assert.equal('scopeDecision' in byId(first, 501), false, 'reviews are not marked');
      // The acknowledgement can be on another page than the decision.
      const single = await call('get_pull_request_discussion', { ...pull, commentId: scopeCommentId });
      assert.equal(single.comments[0].scopeDecision, true);

      // An edit unbinds the decision: reviews stop reading it, and so does the marking.
      const comment = comments.find(item => item.id === scopeCommentId)!;
      const original = comment.body;
      comment.body = `${original} Also drop the thumbnails.`;
      try {
        assert.equal(byId(await read(), scopeCommentId).scopeDecision, false);
      } finally {
        comment.body = original;
      }
    });

    await t.test('a /scope the intake refused fails its receipt with the refusal reason', async () => {
      const receipt = await mutate('record_scope_decision', { ...pull, decision: 'Drop the migration.' });
      refused.add(core.refusedCommentKey({ owner: 'acme', repo: 'repo', prNumber: PR, commentId: receipt.result.commentId }));
      const failed = await call('get_operation', { operationId: receipt.operationId });
      assert.equal(failed.state, 'failed');
      assert.equal(failed.lifecycle.state, 'failed');
      assert.equal(failed.lifecycle.failure.code, 'SCOPE_DECISION_REFUSED');
      assert.match(failed.lifecycle.failure.message, /not assigned/);
    });

    await t.test('validate_review_findings rejects unknown ids, suggestions alone, a moved head and a missing scope before posting', async () => {
      const before = posted.length;
      const unknown = await mutate('validate_review_findings', { ...pull, findings: ['F20', 'F99', 'S77'] });
      assert.equal(unknown.result.error.code, 'FINDINGS_UNAVAILABLE');
      assert.deepEqual(unknown.result.error.details.unavailable, [
        { id: 'F99', kind: 'finding', reason: 'not_in_review' }, { id: 'S77', kind: 'suggestion', reason: 'not_in_review' },
      ]);
      assert.deepEqual(unknown.result.error.details.offeredFindingIds, ['F20', 'F21']);
      lease.consume('501:F:F21');
      const consumed = await mutate('validate_review_findings', { ...pull, findings: ['F21'] });
      assert.deepEqual(consumed.result.error.details.unavailable, [{ id: 'F21', kind: 'finding', reason: 'consumed' }]);
      const suggestionsOnly = await mutate('validate_review_findings', { ...pull, findings: ['S30'] });
      assert.equal(suggestionsOnly.result.error.code, 'INVALID_INPUT');
      const stale = await mutate('validate_review_findings', { ...pull, findings: ['F20'], expectedHead: 'f'.repeat(40) });
      assert.equal(stale.result.error.code, 'STALE_HEAD');
      assert.equal(stale.result.error.stage, 'precondition');
      // Execute and review scope, like record_scope_decision: either one alone is refused.
      for (const scopes of [['read', 'review'], ['read', 'execute']]) {
        const denied = await mutate('validate_review_findings', { ...pull, findings: ['F20'] }, principalWith(scopes)).catch((error: { code?: string }) => ({ thrown: error.code }));
        assert.equal(denied.thrown ?? denied.result?.error?.code, 'INSUFFICIENT_SCOPE', `scopes ${scopes.join(', ')}`);
      }
      await assert.rejects(call('validate_review_findings', { ...pull, findings: ['X1'], idempotencyKey: 'validate-bad-shape' }));
      assert.equal(posted.length, before, 'a refused validation must post nothing');
    });

    await t.test('validate_review_findings posts one /validate and its receipt ends with per-finding verdicts', async () => {
      const before = posted.length;
      const args = { ...pull, findings: ['f20', 'S30'], idempotencyKey: 'validate-findings-once' };
      const receipt = await call('validate_review_findings', args);
      assert.equal(receipt.state, 'posted');
      assert.deepEqual(receipt.result.findingIds, ['F20']);
      assert.deepEqual(receipt.result.ignoredSuggestionIds, ['S30']);
      assert.equal(receipt.result.resolvedHead, HEAD);
      assert.equal(receipt.result.headSource, 'server');
      assert.match(posted.at(-1)!, /^\/validate F20 S30\n\n<!-- propr-mcp:[^;]+; head:a{40} -->$/);
      assert.equal((await call('validate_review_findings', args)).result.commentId, receipt.result.commentId);
      assert.equal(posted.length, before + 1, 'the same idempotencyKey must not post a second /validate');

      // The worker's /validate intake picks the comment up as a validate task.
      const commentId = receipt.result.commentId;
      await core.db('tasks').insert({ task_id: 'validate-task', repository: REPOSITORY, issue_number: PR, pr_number: PR, task_type: 'pr_comment',
        initial_job_data: JSON.stringify({ commandCommentId: commentId, commandCommentType: 'issue', commandMode: 'validate' }), created_at: new Date().toISOString() });
      await core.db('task_history').insert({ task_id: 'validate-task', state: 'processing', timestamp: new Date().toISOString(), reason: 'Validating review findings', metadata: JSON.stringify({ commandMode: 'validate' }) });
      const running = await call('get_operation', { operationId: receipt.operationId });
      assert.equal(running.state, 'running');
      assert.equal(running.result.validation, undefined);

      const body = buildValidationCommentBody({
        authorsText: '@fixture-user', headSha: HEAD, findingIds: ['F20'], declined: [],
        verdicts: [{ findingId: 'F20', commentId: 501, verdict: 'confirmed', evidence: 'npm test -- lease.test.ts fails: the stale snapshot overwrote the update.' }],
        ignoredSuggestionIds: ['S30'], taskUrl: 'https://instance.example/tasks/validate-task',
        footer: { help: '', attribution: '', evidence: `<!-- propr:work-evidence phase=completed trigger-comment-ids=${commentId} -->` },
      });
      await core.db('task_history').insert({ task_id: 'validate-task', state: 'completed', timestamp: new Date().toISOString(), reason: 'Finding validation completed', metadata: JSON.stringify({
        commandMode: 'validate', validation: { findingIds: ['F20'], verdicts: [{ findingId: 'F20', commentId: 501, verdict: 'confirmed' }] },
        notificationRecap: 'Validated 1 finding: 1 confirmed', githubComment: { url: `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-9999`, body },
      }) });
      const done = await call('get_operation', { operationId: receipt.operationId });
      assert.equal(done.state, 'completed');
      assert.equal(done.lifecycle.state, 'completed');
      assert.deepEqual(done.result.validation.verdicts, [{
        findingId: 'F20', reviewCommentId: 501, verdict: 'confirmed', evidence: 'npm test -- lease.test.ts fails: the stale snapshot overwrote the update.',
      }]);
      assert.equal(done.result.validation.commentUrl, `https://github.com/${REPOSITORY}/pull/${PR}#issuecomment-9999`);

      const defaults = await mutate('validate_review_findings', { ...pull, expectedHead: HEAD });
      assert.equal(defaults.result.selection, 'default');
      assert.equal(defaults.result.findingIds, null);
      assert.equal(defaults.result.headSource, 'caller');
      assert.match(posted.at(-1)!, /^\/validate\n\n<!-- propr-mcp:/);
    });

    await t.test('comment_on_pull_request names the dedicated tool for /scope and /validate', async () => {
      const before = posted.length;
      for (const [message, expected] of [['/scope Drop the migration.', 'record_scope_decision'], ['/validate F20', 'validate_review_findings'], ['Note first.\n/scope Later line.', 'record_scope_decision']] as const) {
        const refusedComment = await mutate('comment_on_pull_request', { ...pull, message });
        assert.equal(refusedComment.result.error.code, 'USE_EXPLICIT_TOOL');
        assert.ok(refusedComment.result.error.message.includes(expected), refusedComment.result.error.message);
        assert.equal(refusedComment.result.error.details.tool, expected);
      }
      assert.equal(posted.length, before);
    });

    await t.test('a conversation longer than one scan still reaches the review, the decision and its acknowledgement', async () => {
      // 2,000 older comments push everything this test needs past the first 20 pages of 100.
      const filler = Array.from({ length: 2000 }, (_, index) => ({ id: 100_000 + index, body: `Older note ${index}.`, createdAt: minutesAgo(10 * 24 * 60 - index / 100), author: USER }));
      const saved = [...comments];
      comments.unshift(...filler);
      try {
        // The review offering F20 lies beyond the cutoff: naming it is accepted, not FINDINGS_UNAVAILABLE.
        const validate = await mutate('validate_review_findings', { ...pull, findings: ['F20'] });
        assert.equal(validate.state, 'posted', JSON.stringify(validate.result?.error));
        assert.deepEqual(validate.result.findingIds, ['F20']);

        const receipt = await mutate('record_scope_decision', { ...pull, decision: 'Keep the long thread tidy.' });
        const comment = comments.find(item => item.id === receipt.result.commentId)!;
        assert.deepEqual(await intake(comment), { state: 'handled' });
        listedPages.length = 0;
        const done = await call('get_operation', { operationId: receipt.operationId });
        assert.equal(done.state, 'completed');
        assert.equal(done.targetState.bound, true);
        assert.ok(listedPages.length > 0 && Math.max(...listedPages) === 1, 'the acknowledgement is found without rereading the older history');
        const single = await call('get_pull_request_discussion', { ...pull, commentId: comment.id });
        assert.equal(single.comments[0].scopeDecision, true);

        // A /scope comment followed by more comments than one scan reads, with no acknowledgement among them:
        // the scan cannot rule one out further on, so the marker is unknown rather than false.
        const early = { id: 99_999, body: '/scope An early decision.', createdAt: minutesAgo(11 * 24 * 60), author: USER };
        comments.unshift(early);
        const first = await call('get_pull_request_discussion', { ...pull, limit: 1 });
        assert.equal(first.comments[0].id, early.id);
        assert.equal(first.comments[0].scopeDecision, null);
      } finally {
        comments.splice(0, comments.length, ...saved);
      }
    });

    head = 'b'.repeat(40);
    await t.test('a head that moved after it was read is reported as STALE_HEAD for both tools', async () => {
      assert.equal((await mutate('record_scope_decision', { ...pull, decision: 'Late decision.', expectedHead: HEAD })).result.error.code, 'STALE_HEAD');
      assert.equal((await mutate('validate_review_findings', { ...pull, expectedHead: HEAD })).result.error.code, 'STALE_HEAD');
    });
  } finally {
    await core.closeConnection();
    await rm(root, { recursive: true, force: true });
  }
});
