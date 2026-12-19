import { randomUUID } from 'node:crypto';
/* eslint-disable max-lines -- one suite covers every automation definition and run route, including their race regressions */
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Request, RequestHandler, Response } from 'express';
import knex, { type Knex } from 'knex';
import {
  closeConnection,
  transitionAgentRun,
  triggerAgentRun,
  type Attachment,
  type MulterFile,
  type StoredAgentRun,
} from '@propr/core';
import { AUTOMATION_DEFINITION_CONTRACT, AUTOMATION_TEMPLATE_CATALOG, validateAutomationEventTriggerScope, type AutomationEventTrigger } from '@propr/shared';
import {
  createAutomationDefinitionRoutes,
  type AutomationDefinitionRouteServices,
} from '../routes/automationDefinitionRoutes.js';

after(closeConnection);

const migrations = fileURLToPath(new URL('../../core/src/db/migrations/', import.meta.url));
const NOW = Date.UTC(2026, 9, 6, 15, 0);

interface RequestOptions {
  params?: Record<string, string>;
  body?: unknown;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  files?: MulterFile[];
  authenticationMethod?: 'session' | 'instance_token' | 'github_bearer';
  authorization?: { role: string; permissions: string[] };
}

function request(userId: string | null, options: RequestOptions = {}): Request {
  const headers = Object.fromEntries(Object.entries(options.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]));
  return {
    user: userId ? { id: userId, username: userId, accessToken: `token-${userId}` } : undefined,
    authenticationMethod: options.authenticationMethod ?? 'session',
    authorization: options.authorization,
    params: options.params ?? {},
    body: options.body ?? {},
    query: options.query ?? {},
    files: options.files,
    get: (name: string) => headers[name.toLowerCase()],
  } as unknown as Request;
}

function response() {
  const state: { status: number; body?: unknown; ended: boolean } = { status: 200, ended: false };
  const res = {
    headersSent: false,
    status(code: number) { state.status = code; return this; },
    json(body: unknown) { state.body = body; state.ended = true; return this; },
    end() { state.ended = true; return this; },
  } as unknown as Response;
  return { res, state };
}

async function call(route: RequestHandler, req: Request) {
  const { res, state } = response();
  await route(req, res, () => undefined);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- assertions read arbitrary JSON bodies
  return state as { status: number; body: any; ended: boolean };
}

describe('automation definition routes', () => {
  let database: Knex;
  let accessible: Set<string>;
  let verified: Array<{ repository: string; token: string }>;
  let stopped: string[];
  let enqueued: string[];
  let runtimeError: string | null;
  let removedFiles: Array<{ definitionId: string; attachments: readonly Attachment[] | 'all' }>;
  let routes: ReturnType<typeof createAutomationDefinitionRoutes>;

  const services = (): AutomationDefinitionRouteServices => ({
    now: () => NOW,
    resolveToken: async req => String(req.user!.accessToken),
    verifyAccess: async (repository, token) => {
      verified.push({ repository, token });
      if (!accessible.has(repository)) throw Object.assign(new Error('Not Found'), { status: 404 });
    },
    validateRuntime: async () => runtimeError,
    trigger: input => triggerAgentRun(input, {
      database, now: () => NOW,
      enqueue: async (_name, data) => { enqueued.push(data.runId); },
      loadRepos: async () => [...accessible].map(name => ({ id: name, name, enabled: true }) as never), loadAgents: async () => [], loadSyntheticAgents: async () => [],
    }),
    stopTask: async taskId => {
      stopped.push(taskId);
      return {} as never;
    },
    processUpload: async (file, definitionId) => ({
      id: `att-${file.originalname}`, originalName: file.originalname,
      storedPath: `storage/agent-definitions/${definitionId}/${file.originalname}`,
      mimeType: 'text/plain', size: file.size, tokenEstimate: 1, type: 'text',
    }),
    removeTemporaryUploads: async () => undefined,
    removeAttachmentFiles: async (definitionId, attachments) => { removedFiles.push({ definitionId, attachments }); },
    gate: () => null,
    evaluateCapacity: async definition => ({ threshold: 90, capacity: { status: 'near_limit', provider: definition.agentAlias ?? 'claude', sessionPercent: 95 } }),
  });

  // Running every migration for each test made this file outlast the per-unit
  // CI timeout. Migrate one template once and give each test a fresh copy.
  let templateDirectory: string;
  let templateFile: string;
  let databaseFile: string;

  before(async () => {
    templateDirectory = mkdtempSync(join(tmpdir(), 'propr-agent-definition-routes-'));
    templateFile = join(templateDirectory, 'template.sqlite');
    const template = knex({ client: 'better-sqlite3', connection: { filename: templateFile }, useNullAsDefault: true });
    try {
      await template.migrate.latest({ directory: migrations });
    } finally {
      await template.destroy();
    }
  });

  after(() => {
    rmSync(templateDirectory, { recursive: true, force: true });
  });

  beforeEach(async () => {
    databaseFile = join(templateDirectory, `${randomUUID()}.sqlite`);
    copyFileSync(templateFile, databaseFile);
    database = knex({ client: 'better-sqlite3', connection: { filename: databaseFile }, useNullAsDefault: true });
    await database.raw('PRAGMA foreign_keys = ON');
    accessible = new Set(['acme/app', 'acme/lib']);
    verified = [];
    stopped = [];
    enqueued = [];
    runtimeError = null;
    removedFiles = [];
    routes = createAutomationDefinitionRoutes({ db: database, services: services() });
  });

  afterEach(async () => {
    await database.destroy();
    rmSync(databaseFile, { force: true });
  });

  async function createDefinition(owner = 'alice', body: Record<string, unknown> = {}) {
    const created = await call(routes.create, request(owner, {
      body: { name: 'Triage', prompt: 'Summarize new issues', repositories: ['acme/app'], ...body },
    }));
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body.definition as { id: string; revision: number; [key: string]: unknown };
  }

  test('extensions round-trip and adding items needs the extension administrator while removing them does not', async () => {
    const { ExtensionLibraryStore } = await import('../../core/src/extensions/extensionProfileStore.js');
    await database('instance_members').insert({ github_user_id: '1', github_username: '1', role: 'admin', source: 'local', created_at: NOW, updated_at: NOW });
    const store = new ExtensionLibraryStore(database, { SYSTEM_TASK_SECRET: 'synthetic-library-test-key' });
    await store.saveLibrary('1', { version: 1, skills: [], servers: ['docs', 'search'].map(name => ({ kind: 'https' as const, name, url: 'https://8.8.8.8/mcp', enabled: true, tools: ['lookup'], capability: 'read' as const, authentication: 'none' as const, autoApply: false })) }, {}, 0);
    const admin = { role: 'admin', permissions: ['instance.manage_settings'] };
    const extensions = { servers: ['docs'], skills: [] };
    // Creating with extensions needs the preflight header and the administrator permission.
    for (const options of [{ authorization: admin }, { headers: { 'X-ProPR-Extensions': '1' } }, { headers: { 'X-ProPR-Extensions': '1' }, authorization: { role: 'member', permissions: [] } }]) {
      const refused = await call(routes.create, request('1', { ...options, body: { name: 'Docs', prompt: 'Check docs', repositories: ['acme/app'], extensions } }));
      assert.equal(refused.status, 403, JSON.stringify(options));
    }
    const missing = await call(routes.create, request('1', { headers: { 'X-ProPR-Extensions': '1' }, authorization: admin, body: { name: 'Docs', prompt: 'Check docs', repositories: ['acme/app'], extensions: { servers: ['missing'], skills: [] } } }));
    assert.equal(missing.status, 400); assert.match(JSON.stringify(missing.body), /missing/);
    const legacy = await call(routes.create, request('1', { body: { name: 'Docs', prompt: 'Check docs', repositories: ['acme/app'], extensionProfile: null } }));
    assert.equal(legacy.status, 400);
    const created = await call(routes.create, request('1', { headers: { 'X-ProPR-Extensions': '1' }, authorization: admin, body: { name: 'Docs', prompt: 'Check docs', repositories: ['acme/app'], extensions } }));
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const definition = (created.body as { definition: { id: string; extensions: unknown } }).definition;
    assert.deepEqual(definition.extensions, extensions);
    assert.deepEqual((await call(routes.get, request('1', { params: { id: definition.id } }))).body.definition.extensions, extensions);
    // Unrelated edits and repeating the same items need no extension authority.
    for (const patch of [{ prompt: 'Updated prompt' }, { prompt: 'Again', extensions: { servers: ['docs'], skills: [] } }]) {
      const result = await call(routes.update, request('1', { params: { id: definition.id }, body: patch }));
      assert.equal(result.status, 200, JSON.stringify(result.body)); assert.deepEqual(result.body.definition.extensions, extensions);
    }
    const added = { servers: ['docs', 'search'], skills: [] };
    assert.equal((await call(routes.update, request('1', { params: { id: definition.id }, body: { extensions: added } }))).status, 403);
    assert.equal((await call(routes.update, request('1', { params: { id: definition.id }, headers: { 'X-ProPR-Extensions': '1' }, body: { extensions: added } }))).status, 403);
    const grown = await call(routes.update, request('1', { params: { id: definition.id }, headers: { 'X-ProPR-Extensions': '1' }, authorization: admin, body: { extensions: added } }));
    assert.equal(grown.status, 200, JSON.stringify(grown.body)); assert.deepEqual(grown.body.definition.extensions, added);
    // A demoted owner can still remove items.
    await database('instance_members').where({ github_user_id: '1' }).update({ role: 'member' });
    assert.equal((await call(routes.update, request('1', { params: { id: definition.id }, headers: { 'X-ProPR-Extensions': '1' }, authorization: admin, body: { extensions: { servers: ['docs', 'search'], skills: [randomUUID()] } } }))).status, 403);
    const reduced = await call(routes.update, request('1', { params: { id: definition.id }, body: { extensions: { servers: ['search'], skills: [] } } }));
    assert.equal(reduced.status, 200); assert.deepEqual(reduced.body.definition.extensions, { servers: ['search'], skills: [] });
    const cleared = await call(routes.update, request('1', { params: { id: definition.id }, body: { extensions: null } }));
    assert.equal(cleared.status, 200); assert.deepEqual(cleared.body.definition.extensions, { servers: [], skills: [] });
  });

  async function extensionLibrary() {
    const { ExtensionLibraryStore } = await import('../../core/src/extensions/extensionProfileStore.js');
    await database('instance_members').insert({ github_user_id: '1', github_username: '1', role: 'admin', source: 'local', created_at: NOW, updated_at: NOW });
    const store = new ExtensionLibraryStore(database, { SYSTEM_TASK_SECRET: 'synthetic-library-test-key' });
    const server = (name: string) => ({ kind: 'https' as const, name, url: 'https://8.8.8.8/mcp', enabled: true, tools: ['lookup'], capability: 'read' as const, authentication: 'none' as const, autoApply: false });
    await store.saveLibrary('1', { version: 1, skills: [], servers: ['docs', 'search'].map(server) }, {}, 0);
    const saveServers = async (names: string[]) => store.saveLibrary('1', { version: 1, skills: [], servers: names.map(server) }, {}, (await store.readLibrary('1')).revision);
    // Removes `docs` from the library, keeping `search`; restoring puts it back.
    return { removeDocs: () => saveServers(['search']), restoreDocs: () => saveServers(['docs', 'search']) };
  }
  const extensionAdmin = { headers: { 'X-ProPR-Extensions': '1' }, authorization: { role: 'admin', permissions: ['instance.manage_settings'] } };

  test('a library removal landing after the extension check refuses the pending automation save instead of leaving a dangling item', async () => {
    const { removeDocs, restoreDocs } = await extensionLibrary();
    const existing = await call(routes.create, request('1', { ...extensionAdmin, body: { name: 'Search', prompt: 'Search', repositories: ['acme/app'], extensions: { servers: ['search'], skills: [] } } }));
    assert.equal(existing.status, 201, JSON.stringify(existing.body));
    // Pause each save at the awaited runtime validation that follows the extension check.
    let paused = deferred(); let resume = deferred();
    routes = createAutomationDefinitionRoutes({ db: database, services: { ...services(), validateRuntime: async () => { paused.release(); await resume.promise; return null; } } });
    const saves = [
      () => call(routes.create, request('1', { ...extensionAdmin, body: { name: 'Docs', prompt: 'Check docs', repositories: ['acme/app'], extensions: { servers: ['docs'], skills: [] } } })),
      () => call(routes.update, request('1', { ...extensionAdmin, params: { id: existing.body.definition.id }, body: { extensions: { servers: ['search', 'docs'], skills: [] } } })),
    ];
    for (const [index, save] of saves.entries()) {
      if (index) { await restoreDocs(); paused = deferred(); resume = deferred(); }
      const pending = save();
      await paused.promise;
      // Nothing references `docs` yet, so the removal itself succeeds.
      await removeDocs();
      resume.release();
      const result = await pending;
      assert.equal(result.status, 400, JSON.stringify(result.body));
      assert.match(JSON.stringify(result.body), /not found: docs/);
    }
    const rows = await database('agent_definitions').select('name', 'extensions');
    assert.deepEqual(rows.map(row => [row.name, JSON.parse(row.extensions)]), [['Search', { servers: ['search'], skills: [] }]]);
  });

  test('a library removal arriving while an automation save holds the library lock sees the new reference and is refused', async () => {
    const { removeDocs } = await extensionLibrary();
    const existing = await call(routes.create, request('1', { ...extensionAdmin, body: { name: 'Search', prompt: 'Search', repositories: ['acme/app'], extensions: { servers: ['search'], skills: [] } } }));
    assert.equal(existing.status, 201, JSON.stringify(existing.body));
    const saves = [
      { save: () => call(routes.create, request('1', { ...extensionAdmin, body: { name: 'Docs', prompt: 'Check docs', repositories: ['acme/app'], extensions: { servers: ['docs'], skills: [] } } })), status: 201 },
      { save: () => call(routes.update, request('1', { ...extensionAdmin, params: { id: existing.body.definition.id }, body: { extensions: { servers: ['search', 'docs'], skills: [] } } })), status: 200 },
    ];
    for (const { save, status } of saves) {
      // Start the removal once the save's transaction has taken the library lock.
      let removal: Promise<unknown> | undefined;
      void afterQuery(sql => /^update [`"]extension_library[`"] set/i.test(sql), async () => { removal = removeDocs().then(() => 'removed', error => error); });
      const result = await save();
      assert.equal(result.status, status, JSON.stringify(result.body));
      assert.ok(removal, 'the save took the library lock before writing the definition');
      const outcome = await removal;
      assert.equal((outcome as { status?: number }).status, 409, String(outcome));
      assert.match((outcome as Error).message, /Automations add these extensions explicitly/);
      // Leave only the `search` automation for the update case.
      await database('agent_definitions').where({ name: 'Docs' }).delete();
    }
    assert.deepEqual(JSON.parse((await database('agent_definitions').first('extensions')).extensions), { servers: ['search', 'docs'], skills: [] });
  });

  test('an addition the request was not authorized for, because the definition changed after it was read, is refused at the write', async () => {
    await extensionLibrary();
    const created = await call(routes.create, request('1', { ...extensionAdmin, body: { name: 'Docs', prompt: 'Check docs', repositories: ['acme/app'], extensions: { servers: ['docs'], skills: [] } } }));
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.definition.id as string;
    // A non-administrator sends back the items they read; the extension check is skipped as nothing is added.
    const paused = deferred(); const resume = deferred();
    routes = createAutomationDefinitionRoutes({ db: database, services: { ...services(), validateRuntime: async () => { paused.release(); await resume.promise; return null; } } });
    const pending = call(routes.update, request('1', { params: { id }, body: { extensions: { servers: ['docs'], skills: [] } } }));
    await paused.promise;
    // Meanwhile `docs` is removed from the automation, so the stale save would add it back.
    await database('agent_definitions').where({ id }).update({ extensions: JSON.stringify({ servers: [], skills: [] }), revision: 5 });
    resume.release();
    const result = await pending;
    assert.equal(result.status, 409, JSON.stringify(result.body));
    assert.deepEqual(JSON.parse((await database('agent_definitions').where({ id }).first('extensions')).extensions), { servers: [], skills: [] });
  });

  /** Run `action` as soon as a matching query has answered, before the waiting caller resumes. */
  function afterQuery(matches: (sql: string) => boolean, action: () => Promise<unknown>): Promise<void> {
    return new Promise((resolve, reject) => {
      const listener = (_response: unknown, query: { sql: string }) => {
        if (!matches(query.sql)) return;
        database.off('query-response', listener);
        action().then(() => resolve(), reject);
      };
      database.on('query-response', listener);
    });
  }

  function deferred() {
    let release!: () => void;
    const promise = new Promise<void>(resolve => { release = resolve; });
    return { promise, release };
  }

  async function storedAttachmentIds(definitionId: string): Promise<string[]> {
    const row = await database('agent_definitions').where({ id: definitionId }).first();
    return (JSON.parse(row.attachments) as Attachment[]).map(attachment => attachment.id);
  }

  async function triggerRun(definitionId: string, key?: string, owner = 'alice') {
    return call(routes.triggerRun, request(owner, {
      params: { id: definitionId },
      headers: key ? { 'Idempotency-Key': key } : {},
    }));
  }

  test('CRUD round-trip for the owner maps the shared input contract onto the store', async () => {
    const definition = await createDefinition('alice', {
      description: 'Daily digest', schedule: '@daily', autonomy: 'preview', capabilities: ['repository_read', 'web'],
      agentId: 'claude', model: 'opus', previousReportCount: 2,
    });
    assert.equal(definition.ownerId, 'alice');
    assert.deepEqual(definition.repositories, ['acme/app']);
    assert.equal(definition.scheduleCron, '@daily');
    assert.equal(definition.scheduleEnabled, true);
    assert.equal(definition.nextRunAt, Date.UTC(2026, 9, 7));
    assert.equal(definition.autonomyMode, 'preview');
    assert.equal(definition.agentAlias, 'claude');
    assert.equal(definition.modelName, 'opus');
    assert.equal(definition.previousReportsLimit, 2);
    assert.equal(definition.includePreviousReports, true);
    assert.deepEqual(verified, [{ repository: 'acme/app', token: 'token-alice' }]);

    const listed = await call(routes.list, request('alice', { query: { limit: '10', offset: '0' } }));
    assert.equal(listed.status, 200);
    assert.equal(listed.body.total, 1);
    assert.equal(listed.body.definitions[0].id, definition.id);

    const read = await call(routes.get, request('alice', { params: { id: definition.id } }));
    assert.equal(read.body.definition.name, 'Triage');

    const updated = await call(routes.update, request('alice', {
      params: { id: definition.id }, body: { name: 'Renamed', schedule: null, expectedRevision: definition.revision },
    }));
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.definition.name, 'Renamed');
    assert.equal(updated.body.definition.scheduleEnabled, false);
    assert.equal(updated.body.definition.nextRunAt, null);
    assert.equal(updated.body.definition.revision, definition.revision + 1);

    const stale = await call(routes.update, request('alice', {
      params: { id: definition.id }, body: { name: 'Stale', expectedRevision: definition.revision },
    }));
    assert.equal(stale.status, 409);

    const removed = await call(routes.remove, request('alice', { params: { id: definition.id } }));
    assert.equal(removed.status, 204);
    assert.deepEqual(removedFiles, [{ definitionId: definition.id, attachments: 'all' }]);
    const gone = await call(routes.get, request('alice', { params: { id: definition.id } }));
    assert.equal(gone.status, 404);
  });

  test('another user gets 404 on every definition and run route', async () => {
    const definition = await createDefinition('alice');
    const triggered = await triggerRun(definition.id, 'k1');
    const runId = triggered.body.run.id as string;
    const params = { id: definition.id, attachmentId: 'att-x', runId };
    const other = (body: unknown = {}) => request('mallory', { params, body });

    for (const route of [routes.get, routes.update, routes.remove, routes.uploadAttachments, routes.deleteAttachment,
      routes.triggerRun, routes.capacity, routes.listRuns, routes.getRun, routes.cancelRun]) {
      const result = await call(route, other({ name: 'Mine now' }));
      assert.equal(result.status, 404, `${route.name}: ${JSON.stringify(result.body)}`);
    }
    const listed = await call(routes.list, request('mallory'));
    assert.equal(listed.body.total, 0);
    assert.equal((await call(routes.get, request('alice', { params }))).body.definition.name, 'Triage');
  });

  test('every route requires authentication', async () => {
    for (const route of Object.values(routes)) {
      const result = await call(route, request(null, { params: { id: 'x', runId: 'y', attachmentId: 'z' } }));
      assert.equal(result.status, 401);
    }
  });

  test('serves the definition contract', async () => {
    const result = await call(routes.contract, request('alice'));
    assert.deepEqual(result.body, AUTOMATION_DEFINITION_CONTRACT);
  });

  test('serves the template catalog without creating anything', async () => {
    const result = await call(routes.templates, request('alice'));
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, AUTOMATION_TEMPLATE_CATALOG);
    assert.equal(result.body.version, 1);
    const triage = result.body.templates.find((template: { id: string }) => template.id === 'daily-issue-triage');
    assert.equal(triage.autonomy, 'dry_run');
    assert.deepEqual(triage.reviewBeforeSaving.map((item: { field: string }) => item.field), ['repositories', 'schedule', 'autonomy']);
    assert.equal((await call(routes.templates, request(null))).status, 401);
    assert.equal((await call(routes.list, request('alice'))).body.total, 0);
  });

  test('rejects invalid input and runtime-invalid definitions with 400', async () => {
    const invalid = await call(routes.create, request('alice', { body: { name: '', prompt: 'x' } }));
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error, 'name is required');

    const tooFrequent = await call(routes.create, request('alice', { body: { name: 'a', prompt: 'b', schedule: '* * * * *' } }));
    assert.equal(tooFrequent.status, 400);

    runtimeError = 'Repositories are not enabled: acme/app';
    const runtime = await call(routes.create, request('alice', { body: { name: 'a', prompt: 'b', repositories: ['acme/app'] } }));
    assert.deepEqual([runtime.status, runtime.body], [400, { error: 'Repositories are not enabled: acme/app', code: 'AGENT_INVALID' }]);
    assert.equal((await database('agent_definitions').count({ count: '*' }).first())?.count, 0);
  });

  test('creating or retargeting an agent over an inaccessible repository returns 404 REPOSITORY_NOT_ACCESSIBLE', async () => {
    const denied = await call(routes.create, request('alice', {
      body: { name: 'Spy', prompt: 'Read it', repositories: ['acme/app', 'secret/repo'] },
    }));
    assert.deepEqual([denied.status, denied.body.code], [404, 'REPOSITORY_NOT_ACCESSIBLE']);
    assert.equal((await database('agent_definitions').count({ count: '*' }).first())?.count, 0);

    const definition = await createDefinition('alice');
    verified = [];
    const unchanged = await call(routes.update, request('alice', { params: { id: definition.id }, body: { repositories: ['ACME/app'] } }));
    assert.equal(unchanged.status, 200);
    assert.deepEqual(verified, [], 'unchanged repositories are not re-verified');

    const retarget = await call(routes.update, request('alice', { params: { id: definition.id }, body: { repositories: ['secret/repo'] } }));
    assert.deepEqual([retarget.status, retarget.body.code], [404, 'REPOSITORY_NOT_ACCESSIBLE']);

    accessible.delete('acme/app');
    const trigger = await triggerRun(definition.id, 'k');
    assert.deepEqual([trigger.status, trigger.body.code], [404, 'REPOSITORY_NOT_ACCESSIBLE']);
    assert.deepEqual(enqueued, []);
  });

  test('the trigger endpoint is idempotent: 202 then 200 with the same run', async () => {
    const definition = await createDefinition('alice');
    const first = await triggerRun(definition.id, 'gh-action-123');
    assert.equal(first.status, 202);
    assert.equal(first.body.created, true);
    assert.equal(first.body.run.state, 'queued');
    assert.equal(first.body.run.trigger, 'manual', 'browser sessions default to manual');

    const replay = await triggerRun(definition.id, 'gh-action-123');
    assert.equal(replay.status, 200);
    assert.equal(replay.body.created, false);
    assert.equal(replay.body.run.id, first.body.run.id);
    assert.deepEqual(enqueued, [first.body.run.id]);
  });

  test('trigger defaults to api for token callers, accepts cli and refuses schedule and mcp', async () => {
    const definition = await createDefinition('alice');
    const api = await call(routes.triggerRun, request('alice', {
      params: { id: definition.id }, authenticationMethod: 'instance_token', body: { source: 'github-action' },
    }));
    assert.equal(api.status, 202);
    assert.equal(api.body.run.trigger, 'api');
    assert.equal(api.body.run.triggerSource, 'github-action');

    const cli = await call(routes.triggerRun, request('alice', { params: { id: definition.id }, body: { trigger: 'cli' } }));
    assert.equal(cli.body.run.trigger, 'cli');

    for (const trigger of ['schedule', 'mcp', 'event', 'bogus']) {
      const refused = await call(routes.triggerRun, request('alice', { params: { id: definition.id }, body: { trigger } }));
      assert.equal(refused.status, 400);
    }
  });

  test('event triggers are opt-in, validated and never reach beyond the definition repositories', async () => {
    const plain = await createDefinition('alice');
    assert.deepEqual(plain.eventTriggers, []);

    const subscribed = await createDefinition('alice', {
      repositories: ['acme/app', 'acme/lib'],
      eventTriggers: [{ event: 'plan.issue_blocked', repositories: ['acme/lib'], reasonKinds: ['agent_blocked'] }],
    });
    assert.deepEqual(subscribed.eventTriggers, [{ event: 'plan.issue_blocked', repositories: ['acme/lib'], reasonKinds: ['agent_blocked'] }]);
    const cursor = await database('agent_definition_event_cursors').where({ definition_id: subscribed.id }).first();
    assert.equal(cursor?.event, 'plan.issue_blocked');

    const invalid: Array<[Record<string, unknown>, RegExp]> = [
      [{ eventTriggers: [{ event: 'plan.issue_done' }] }, /event must be one of: plan.issue_blocked/],
      [{ eventTriggers: [{ event: 'plan.issue_blocked', reasonKinds: ['tired'] }] }, /reasonKinds must be one of/],
      [{ eventTriggers: [{ event: 'plan.issue_blocked' }, { event: 'plan.issue_blocked' }] }, /same event twice/],
      [{ eventTriggers: [{ event: 'plan.issue_blocked', repositories: ['acme/other'] }] }, /must be repositories of the automation: acme\/other/],
      [{ repositories: [], eventTriggers: [{ event: 'plan.issue_blocked' }] }, /must name the repositories/],
    ];
    for (const [body, message] of invalid) {
      const created = await call(routes.create, request('alice', { body: { name: 'Recover', prompt: 'Unblock', repositories: ['acme/app'], ...body } }));
      assert.equal(created.status, 400, JSON.stringify(body));
      assert.match(created.body.error, message);
    }

    // An update cannot drop a repository the trigger is limited to, nor subscribe without repositories.
    const narrowed = await call(routes.update, request('alice', { params: { id: subscribed.id }, body: { repositories: ['acme/app'] } }));
    assert.equal(narrowed.status, 400);
    assert.match(narrowed.body.error, /acme\/lib/);
    const cleared = await call(routes.update, request('alice', { params: { id: plain.id }, body: { repositories: [], eventTriggers: [{ event: 'plan.issue_blocked' }] } }));
    assert.equal(cleared.status, 400);
    const opted = await call(routes.update, request('alice', { params: { id: plain.id }, body: { eventTriggers: [{ event: 'plan.issue_blocked' }] } }));
    assert.equal(opted.status, 200, JSON.stringify(opted.body));
    assert.deepEqual(opted.body.definition.eventTriggers, [{ event: 'plan.issue_blocked', repositories: [], reasonKinds: [] }]);
    assert.deepEqual(AUTOMATION_DEFINITION_CONTRACT.eventTriggers.events, ['plan.issue_blocked']);
    assert.ok((AUTOMATION_DEFINITION_CONTRACT.runTriggers as readonly string[]).includes('event'));
  });

  describe('an update is written only onto the revision its scope checks read', () => {
    const blocked = (repositories?: string[]) => ({ event: 'plan.issue_blocked', ...(repositories ? { repositories } : {}) });

    /** Routes whose runtime check lets `edit` commit first: the await between the route's checks and its write. */
    function racing(edit: () => Promise<{ status: number; body: unknown }>) {
      const edits: Array<{ status: number; body: unknown }> = [];
      const raced = createAutomationDefinitionRoutes({ db: database, services: {
        ...services(),
        validateRuntime: async () => { edits.push(await edit()); return null; },
      } });
      return { raced, edits };
    }

    async function storedScope(id: string) {
      const read = await call(routes.get, request('alice', { params: { id } }));
      const { repositories, eventTriggers } = read.body.definition as { repositories: string[]; eventTriggers: AutomationEventTrigger[] };
      return { repositories, eventTriggers };
    }

    const cases: Array<{ name: string; slow: Record<string, unknown>; concurrent: Record<string, unknown>; expected: { repositories: string[]; filters: string[][] } }> = [
      // Without a fence, the subscription to acme/app would be kept beside repositories that no longer include it.
      { name: 'retargeting the repositories while a subscription is added', slow: { repositories: ['acme/lib'] }, concurrent: { eventTriggers: [blocked(['acme/app'])] }, expected: { repositories: ['acme/app'], filters: [['acme/app']] } },
      { name: 'clearing the repositories while a subscription is added', slow: { repositories: [] }, concurrent: { eventTriggers: [blocked()] }, expected: { repositories: ['acme/app'], filters: [[]] } },
      { name: 'subscribing while the repositories are retargeted', slow: { enabled: true, eventTriggers: [blocked(['acme/app'])] }, concurrent: { repositories: ['acme/lib'] }, expected: { repositories: ['acme/lib'], filters: [] } },
    ];
    for (const { name, slow, concurrent, expected } of cases) {
      test(`${name}: the update that checked the older revision gets a 409`, async () => {
        const definition = await createDefinition('alice');
        const { raced, edits } = racing(() => call(routes.update, request('alice', { params: { id: definition.id }, body: concurrent })));

        const stale = await call(raced.update, request('alice', { params: { id: definition.id }, body: slow }));

        assert.deepEqual(edits.map(edit => edit.status), [200], JSON.stringify(edits));
        assert.equal(stale.status, 409, JSON.stringify(stale.body));
        assert.match(stale.body.error, /reload and retry/);
        const stored = await storedScope(definition.id);
        assert.deepEqual(stored.repositories, expected.repositories);
        assert.deepEqual(stored.eventTriggers.map(trigger => trigger.repositories), expected.filters);
        assert.equal(validateAutomationEventTriggerScope(stored.eventTriggers, stored.repositories), null);
      });
    }

    test('a caller revision other than the one the route checked is refused before any check awaits', async () => {
      const definition = await createDefinition('alice');
      const { raced, edits } = racing(() => call(routes.update, request('alice', { params: { id: definition.id }, body: { eventTriggers: [blocked(['acme/app'])] } })));

      // The concurrent edit would make the stored revision equal this one, so only the route can refuse it.
      const ahead = await call(raced.update, request('alice', {
        params: { id: definition.id }, body: { repositories: ['acme/lib'], expectedRevision: definition.revision + 1 },
      }));

      assert.equal(ahead.status, 409, JSON.stringify(ahead.body));
      assert.deepEqual(edits, []);
      assert.deepEqual(await storedScope(definition.id), { repositories: ['acme/app'], eventTriggers: [] });
    });

    test('an update without an expected revision still succeeds when nothing changed meanwhile', async () => {
      const definition = await createDefinition('alice');
      const updated = await call(routes.update, request('alice', { params: { id: definition.id }, body: { repositories: ['acme/lib'], eventTriggers: [blocked(['acme/lib'])] } }));
      assert.equal(updated.status, 200, JSON.stringify(updated.body));
      assert.equal(updated.body.definition.revision, definition.revision + 1);
    });
  });

  test('the trigger applies the cost gate and records a held run without enqueueing', async () => {
    const gated = createAutomationDefinitionRoutes({ db: database, services: { ...services(),
      gate: ({ trigger }) => trigger === 'manual' ? null : { action: 'skip', reason: 'Weekly subscription usage for claude is at 95% (pause threshold 90%).' } } });
    const definition = await createDefinition('alice');
    const api = await call(gated.triggerRun, request('alice', { params: { id: definition.id }, body: { trigger: 'api' } }));
    assert.equal(api.status, 202);
    assert.equal(api.body.run.state, 'skipped');
    assert.match(api.body.run.skipReason, /^Weekly subscription usage/);
    assert.deepEqual(enqueued, []);

    const manual = await call(gated.triggerRun, request('alice', { params: { id: definition.id }, body: { trigger: 'manual' } }));
    assert.equal(manual.body.run.state, 'queued');
    assert.deepEqual(enqueued, [manual.body.run.id]);

    // The native app authenticates with a token: undeclared it stays a gated api run; its attended Run now declares manual.
    const unattended = await call(gated.triggerRun, request('alice', { params: { id: definition.id }, authenticationMethod: 'instance_token', body: {} }));
    assert.equal(unattended.body.run.trigger, 'api');
    assert.equal(unattended.body.run.state, 'skipped');
    const attended = await call(gated.triggerRun, request('alice', { params: { id: definition.id }, authenticationMethod: 'instance_token', body: { trigger: 'manual' } }));
    assert.equal(attended.body.run.trigger, 'manual');
    assert.equal(attended.body.run.triggerSource, 'user:alice');
    assert.equal(attended.body.run.state, 'queued');
    assert.deepEqual(enqueued, [manual.body.run.id, attended.body.run.id]);
  });

  test('capacity reports the definition agent usage and the pause threshold', async () => {
    const definition = await createDefinition('alice');
    const result = await call(routes.capacity, request('alice', { params: { id: definition.id } }));
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { threshold: 90, capacity: { status: 'near_limit', provider: definition.agentAlias ?? 'claude', sessionPercent: 95 } });
  });

  test('triggering a disabled agent maps the core error to { error, code }', async () => {
    const definition = await createDefinition('alice', { enabled: false });
    const result = await triggerRun(definition.id);
    assert.deepEqual(result.body, { error: 'Automation is disabled', code: 'AGENT_DISABLED' });
    assert.equal(result.status, 409);
  });

  test('deleting a definition with a running run returns 409', async () => {
    const definition = await createDefinition('alice');
    const runId = (await triggerRun(definition.id)).body.run.id as string;
    await transitionAgentRun(runId, ['queued'], 'running', { reportTaskId: 'task-1' }, { database });

    const refused = await call(routes.remove, request('alice', { params: { id: definition.id } }));
    assert.deepEqual([refused.status, refused.body.code], [409, 'AGENT_RUN_ACTIVE']);
    assert.ok(await database('agent_definitions').where({ id: definition.id }).first());
  });

  test('a queued run that starts while the delete is in flight blocks the delete with 409', async () => {
    const definition = await createDefinition('alice');
    const runId = (await triggerRun(definition.id)).body.run.id as string;
    // The worker starts the run right after the route has read the definition.
    const started = afterQuery(sql => /^select .*agent_definitions/i.test(sql),
      () => transitionAgentRun(runId, ['queued'], 'running', { reportTaskId: 'task-1' }, { database }));

    const refused = await call(routes.remove, request('alice', { params: { id: definition.id } }));
    await started;
    assert.deepEqual([refused.status, refused.body.code], [409, 'AGENT_RUN_ACTIVE']);
    assert.equal((await database('agent_runs').where({ id: runId }).first())?.state, 'running');
    assert.deepEqual(removedFiles, []);
  });

  test('a run starting right after the delete consults agent_runs is never orphaned', async () => {
    const definition = await createDefinition('alice');
    const runId = (await triggerRun(definition.id)).body.run.id as string;
    let startedRun: StoredAgentRun | null = null;
    // The worker starts the run right after the route's last statement that reads agent_runs.
    const started = afterQuery(sql => /agent_runs/i.test(sql) && !/^insert/i.test(sql), async () => {
      startedRun = await transitionAgentRun(runId, ['queued'], 'running', { reportTaskId: 'task-1' }, { database });
    });

    const result = await call(routes.remove, request('alice', { params: { id: definition.id } }));
    await started;
    if (result.status === 204) {
      assert.equal(startedRun, null, 'a deleted definition leaves no run for the worker to start');
    } else {
      assert.deepEqual([result.status, result.body.code], [409, 'AGENT_RUN_ACTIVE']);
      assert.equal((await database('agent_runs').where({ id: runId }).first())?.state, 'running');
    }
  });

  test('deleting a definition whose run is only queued succeeds', async () => {
    const definition = await createDefinition('alice');
    await triggerRun(definition.id);
    const removed = await call(routes.remove, request('alice', { params: { id: definition.id } }));
    assert.equal(removed.status, 204);
    assert.equal(await database('agent_definitions').where({ id: definition.id }).first(), undefined);
  });

  test('cancel moves a queued run to cancelled without stopping a task', async () => {
    const definition = await createDefinition('alice');
    const runId = (await triggerRun(definition.id)).body.run.id as string;
    const cancelled = await call(routes.cancelRun, request('alice', { params: { runId } }));
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.run.state, 'cancelled');
    assert.deepEqual(stopped, []);

    const again = await call(routes.cancelRun, request('alice', { params: { runId } }));
    assert.equal(again.status, 409);
  });

  test('cancel on a running run also stops its report task', async () => {
    const definition = await createDefinition('alice');
    const runId = (await triggerRun(definition.id)).body.run.id as string;
    await transitionAgentRun(runId, ['queued'], 'running', { reportTaskId: 'report-task-7' }, { database });
    const cancelled = await call(routes.cancelRun, request('alice', { params: { runId } }));
    assert.equal(cancelled.body.run.state, 'cancelled');
    assert.deepEqual(stopped, ['report-task-7']);
  });

  test('cancel stops the report task of a run that started after the cancel read it as queued', async () => {
    const definition = await createDefinition('alice');
    const runId = (await triggerRun(definition.id)).body.run.id as string;
    const started = afterQuery(sql => /^select .*agent_runs/i.test(sql),
      () => transitionAgentRun(runId, ['queued'], 'running', { reportTaskId: 'report-task-9' }, { database }));

    const cancelled = await call(routes.cancelRun, request('alice', { params: { runId } }));
    await started;
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.equal(cancelled.body.run.state, 'cancelled');
    assert.deepEqual(stopped, ['report-task-9']);
  });

  test('run history omits report bodies; run detail includes the report', async () => {
    const definition = await createDefinition('alice');
    const runId = (await triggerRun(definition.id)).body.run.id as string;
    await transitionAgentRun(runId, ['queued'], 'running', {}, { database });
    await transitionAgentRun(runId, ['running'], 'report_ready', { report: 'All quiet.' }, { database });

    const history = await call(routes.listRuns, request('alice', { params: { id: definition.id } }));
    assert.equal(history.body.total, 1);
    const [summary] = history.body.runs as Array<Partial<StoredAgentRun>>;
    assert.equal(summary.id, runId);
    assert.equal('report' in summary, false);
    assert.equal('definitionSnapshot' in summary, false);

    const detail = await call(routes.getRun, request('alice', { params: { runId } }));
    assert.equal(detail.body.run.report, 'All quiet.');
  });

  test('run history carries a one-line plain-text report preview from the report body', async () => {
    const definition = await createDefinition('alice');
    const reported = (await triggerRun(definition.id)).body.run.id as string;
    await transitionAgentRun(reported, ['queued'], 'running', {}, { database });
    await transitionAgentRun(reported, ['running'], 'report_ready', {
      report: '## Dependency **audit**\n\n- lodash is two majors behind\n- nothing else',
    }, { database });
    const long = (await triggerRun(definition.id, 'long-report')).body.run.id as string;
    await transitionAgentRun(long, ['queued'], 'running', {}, { database });
    await transitionAgentRun(long, ['running'], 'report_ready', { report: `- ${'finding '.repeat(40)}\nsecond line` }, { database });
    const unreported = (await triggerRun(definition.id, 'no-report')).body.run.id as string;

    const history = await call(routes.listRuns, request('alice', { params: { id: definition.id } }));
    const runs = new Map((history.body.runs as Array<Record<string, unknown>>).map(run => [run.id, run]));
    assert.equal(runs.get(reported)?.reportPreview, 'lodash is two majors behind');
    assert.equal('report' in (runs.get(reported) ?? {}), false);
    const truncated = runs.get(long)?.reportPreview as string;
    assert.ok(truncated.length <= 160, truncated);
    assert.ok(truncated.startsWith('finding finding'), truncated);
    assert.ok(truncated.endsWith('…'), truncated);
    assert.equal('reportPreview' in (runs.get(unreported) ?? {}), false);

    const detail = await call(routes.getRun, request('alice', { params: { runId: reported } }));
    assert.equal('reportPreview' in detail.body.run, false);
  });

  test('run payloads carry the unproductive-run flags and the derived no-change reason', async () => {
    const definition = await createDefinition('alice');
    const fresh = (await triggerRun(definition.id)).body.run as Record<string, unknown>;
    assert.equal(fresh.reportNovelty, null);
    assert.equal(fresh.actingMutations, null);
    assert.equal(fresh.noChangeReason, null);
    const runId = fresh.id as string;
    await transitionAgentRun(runId, ['queued'], 'running', {}, { database });
    await transitionAgentRun(runId, ['running'], 'report_ready', { report: 'All quiet.', reportHash: 'a'.repeat(64), reportNovelty: 'unchanged' }, { database });
    await transitionAgentRun(runId, ['report_ready'], 'completed', {}, { database });

    const history = await call(routes.listRuns, request('alice', { params: { id: definition.id } }));
    const [summary] = history.body.runs as Array<Record<string, unknown>>;
    assert.equal(summary.state, 'completed');
    assert.equal(summary.reportHash, 'a'.repeat(64));
    assert.equal(summary.reportNovelty, 'unchanged');
    assert.equal(summary.noChangeReason, 'unchanged_report');
    const detail = await call(routes.getRun, request('alice', { params: { runId } }));
    assert.equal(detail.body.run.noChangeReason, 'unchanged_report');
  });

  test('pauseWhenUnproductive is off by default, settable on create and update, and validated', async () => {
    assert.equal((await createDefinition('alice')).pauseWhenUnproductive, false);
    const opted = await createDefinition('alice', { name: 'Opted in', pauseWhenUnproductive: true });
    assert.equal(opted.pauseWhenUnproductive, true);
    const updated = await call(routes.update, request('alice', { params: { id: opted.id }, body: { pauseWhenUnproductive: false, expectedRevision: opted.revision } }));
    assert.equal(updated.status, 200, JSON.stringify(updated.body));
    assert.equal(updated.body.definition.pauseWhenUnproductive, false);
    const invalid = await call(routes.create, request('alice', { body: { name: 'Bad', prompt: 'p', repositories: ['acme/app'], pauseWhenUnproductive: 'yes' } }));
    assert.equal(invalid.status, 400);
    assert.match(String(invalid.body.error), /pauseWhenUnproductive must be a boolean/);
  });

  test('uploads and removes input files without exposing stored paths', async () => {
    const definition = await createDefinition('alice');
    const file = { originalname: 'notes.md', size: 12, path: '/tmp/upload' } as MulterFile;
    const uploaded = await call(routes.uploadAttachments, request('alice', { params: { id: definition.id }, files: [file] }));
    assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
    assert.equal(uploaded.body.attachments[0].id, 'att-notes.md');
    assert.equal('storedPath' in uploaded.body.attachments[0], false);
    assert.equal(uploaded.body.definition.revision, definition.revision, 'uploads do not bump the revision');
    const stored = await database('agent_definitions').where({ id: definition.id }).first();
    assert.match(stored.attachments, /storage\/agent-definitions\//);

    const tooMany = await call(routes.uploadAttachments, request('alice', {
      params: { id: definition.id }, files: Array.from({ length: 10 }, (_, index) => ({ ...file, originalname: `f${index}.md` })),
    }));
    assert.equal(tooMany.status, 400);
    assert.equal(tooMany.body.error, 'An automation can have at most 10 input files');

    const missing = await call(routes.deleteAttachment, request('alice', { params: { id: definition.id, attachmentId: 'nope' } }));
    assert.equal(missing.status, 404);
    const removed = await call(routes.deleteAttachment, request('alice', { params: { id: definition.id, attachmentId: 'att-notes.md' } }));
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.body.definition.attachments, []);
    assert.equal((removedFiles[0]?.attachments as Attachment[])[0]?.id, 'att-notes.md');
  });

  test('concurrent input file removals keep each other\'s removal', async () => {
    const definition = await createDefinition('alice');
    const files = ['a.md', 'b.md'].map(name => ({ originalname: name, size: 1, path: `/tmp/${name}` }) as MulterFile);
    await call(routes.uploadAttachments, request('alice', { params: { id: definition.id }, files }));

    const results = await Promise.all(['att-a.md', 'att-b.md'].map(attachmentId =>
      call(routes.deleteAttachment, request('alice', { params: { id: definition.id, attachmentId } }))));
    assert.deepEqual(results.map(result => result.status), [200, 200]);
    assert.deepEqual(await storedAttachmentIds(definition.id), []);
    assert.deepEqual(removedFiles.flatMap(entry => (entry.attachments as Attachment[]).map(attachment => attachment.id)).sort(),
      ['att-a.md', 'att-b.md']);
  });

  test('an upload finishing after a concurrent change appends to the current list', async () => {
    const definition = await createDefinition('alice');
    const seed = { originalname: 'old.md', size: 1, path: '/tmp/old' } as MulterFile;
    await call(routes.uploadAttachments, request('alice', { params: { id: definition.id }, files: [seed] }));

    const processing = deferred();
    const slow = createAutomationDefinitionRoutes({ db: database, services: {
      ...services(),
      processUpload: async (file, definitionId) => {
        await processing.promise;
        return services().processUpload!(file, definitionId);
      },
    } });
    const upload = call(slow.uploadAttachments, request('alice', {
      params: { id: definition.id }, files: [{ originalname: 'new.md', size: 1, path: '/tmp/new' } as MulterFile],
    }));
    const removed = await call(routes.deleteAttachment, request('alice', { params: { id: definition.id, attachmentId: 'att-old.md' } }));
    assert.equal(removed.status, 200);
    processing.release();

    assert.equal((await upload).status, 201);
    assert.deepEqual(await storedAttachmentIds(definition.id), ['att-new.md'], 'the removed file is not referenced again');
  });

  test('concurrent uploads are limited against the stored list, and the loser\'s files are removed', async () => {
    const definition = await createDefinition('alice');
    const batch = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, index) => ({ originalname: `${prefix}${index}.md`, size: 1, path: '/tmp/x' }) as MulterFile);
    await call(routes.uploadAttachments, request('alice', { params: { id: definition.id }, files: batch('seed', 8) }));
    removedFiles = [];

    const processing = deferred();
    const bothProcessing = deferred();
    let started = 0;
    const slow = createAutomationDefinitionRoutes({ db: database, services: {
      ...services(),
      processUpload: async (file, definitionId) => {
        if (++started === 2) bothProcessing.release();
        await processing.promise;
        return services().processUpload!(file, definitionId);
      },
    } });
    const uploads = ['x', 'y'].map(prefix =>
      call(slow.uploadAttachments, request('alice', { params: { id: definition.id }, files: batch(prefix, 2) })));
    await bothProcessing.promise;
    processing.release();

    const results = await Promise.all(uploads);
    const statuses = results.map(result => result.status).sort();
    assert.deepEqual(statuses, [201, 400]);
    assert.equal(results.find(result => result.status === 400)?.body.error,
      'An automation can have at most 10 input files');
    assert.equal((await storedAttachmentIds(definition.id)).length, 10);
    assert.equal(removedFiles.length, 1, 'the rejected upload removes the files it processed');
  });

  test('rejects malformed paging', async () => {
    const result = await call(routes.list, request('alice', { query: { limit: '-1' } }));
    assert.equal(result.status, 400);
  });
});

test('canonical REST routes and deprecated aliases share all handlers and upload guards', async () => {
  const { createOperationalRouteEntries, assertNoDuplicateRoutes } = await import('../routeRegistry.js');
  const handler = () => undefined;
  const handlers = new Proxy({}, { get: () => handler });
  const deps = new Proxy({}, { get: () => handlers }) as Parameters<typeof createOperationalRouteEntries>[0];
  const routes = createOperationalRouteEntries(deps);
  assertNoDuplicateRoutes(routes);
  const canonical = routes.filter(([, path]) => /^\/api\/automation-(definitions|runs)(?:\/|$)/.test(path));
  assert.equal(canonical.length, 16);
  // Every canonical route, including the template catalog, has its alias; the
  // literal `templates` alias must precede `/:id` so it is not read as an id.
  const index = (path: string) => routes.findIndex(([verb, route]) => verb === 'get' && route === path);
  assert.ok(index('/api/agent-definitions/templates') >= 0 && index('/api/agent-definitions/templates') < index('/api/agent-definitions/:id'));
  for (const [method, path, ...chain] of canonical) {
    const legacyPath = path.replace('/automation-', '/agent-');
    const legacy = routes.find(([verb, route]) => verb === method && route === legacyPath);
    assert.ok(legacy, `${method} ${legacyPath}`);
    assert.deepEqual(legacy.slice(2), chain, `${method} ${path}`);
  }
});
