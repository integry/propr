import { randomUUID } from 'node:crypto';
import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import knex from 'knex';
import https from 'node:https';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { createApiRequestRateLimiter } from '../requestRateLimits.js';
import { ExtensionLibraryStore } from '../../core/src/extensions/extensionProfileStore.js';
import { ExtensionDialAgent } from '../../core/src/extensions/happyEyeballs.js';
import { up } from '../../core/src/db/migrations/20261013210000_extension_profiles.js';

type ProbeResponse = Readable & { statusCode: number; headers: Record<string, string> };
type ProbeOptions = { headers: Record<string, string | undefined>; agent: unknown; servername?: string };

const repositoryChecks: string[] = [];
const gitRequests: Array<{ route: string; params: Record<string, string | number> }> = [];
let beforeGitReply = async () => {};
const sha = 'a'.repeat(40);
let currentBranchSha = sha;
let currentSkillMarkdown = '---\nname: pinned-test\ndescription: Pinned skill fixture\n---\nReview documentation.';
await mock.module('../githubMetadataAuth.js', { namedExports: {
  resolveGitHubMetadataToken: async () => 'synthetic',
  verifyGitHubRepositoryAccess: async (repository: string) => { repositoryChecks.push(repository); },
} });
const { closeConnection } = await import('@propr/core');
await mock.module('@octokit/core', { namedExports: { Octokit: class {
  async request(route: string, params: Record<string, string | number>) {
    gitRequests.push({ route, params }); await beforeGitReply();
    if (route.endsWith('/git/commits/{commit_sha}')) return { data: { sha: params.commit_sha, tree: { sha: 'c'.repeat(40) } } };
    if (route.endsWith('/git/trees/{tree_sha}')) return { data: { truncated: false, tree: [{ path: 'skills/test/SKILL.md', type: 'blob', mode: '100644', sha: 'd'.repeat(40), size: 100 }] } };
    if (route.endsWith('/git/blobs/{file_sha}')) return { data: { encoding: 'base64', content: Buffer.from(currentSkillMarkdown).toString('base64') } };
    return { data: route.endsWith('/branches') ? [{ name: 'main' }] : route.endsWith('/tags') ? [{ name: 'v1' }] : { sha: currentBranchSha } };
  }
} } });
const { createExtensionLibraryRoutes } = await import('../routes/extensionProfileRoutes.js');
const { requestExtensionMcp } = await import('../../core/src/extensions/endpointPolicy.js');
after(closeConnection);

test('admin discovery is secret-free and bounded; Git refs resolve separately from immutable import', async t => {
  const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  await database.schema.createTable('config', c => { c.string('key').primary(); c.text('value'); });
  await database.schema.createTable('instance_members', c => { c.string('github_user_id'); c.string('role'); });
  await database.schema.createTable('agent_definitions', c => c.string('id').primary());
  await database('instance_members').insert({ github_user_id: '1', role: 'admin' }); await up(database);
  const store = new ExtensionLibraryStore(database, { SYSTEM_TASK_SECRET: 'synthetic-test-custody-root' }); const routes = createExtensionLibraryRoutes(store);
  const app = express();
  // Match production: bound requests before parsing and authorization.
  app.use(createApiRequestRateLimiter({ PROPR_API_RATE_LIMIT_MAX: '15' }));
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.get('x-test-actor')) req.user = { id: req.get('x-test-actor')! } as typeof req.user;
    req.authorization = { role: 'admin', permissions: ['instance.manage_settings'], source: 'local' }; next();
  });
  app.post('/tools', routes.discoverTools); app.post('/source', routes.githubSource); app.post('/import', routes.importGithub);
  const server = app.listen(0, '127.0.0.1'); await new Promise<void>(r => server.once('listening', r));
  t.after(async () => { await new Promise<void>(r => server.close(() => r())); await database.destroy(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { 'x-test-actor': '1', 'content-type': 'application/json', 'x-propr-extensions': '1' };
  const post = (path: string, body: unknown, h = headers) => fetch(base + path, { method: 'POST', headers: h, body: JSON.stringify(body) });
  for (const route of ['/tools', '/source']) {
    assert.equal((await post(route, {}, { ...headers, 'x-test-actor': '' })).status, 401);
    assert.equal((await post(route, {}, { ...headers, 'x-propr-extensions': '' })).status, 403);
  }
  let tools: unknown[] = [{ name: 'lookup', description: 'PRIVATE_DESCRIPTION', inputSchema: { secret: 'PRIVATE_SCHEMA' } }, { name: 'bad name' }, { name: 'lookup' }, { name: 123 }, { name: 'update-docs' }];
  let calls = 0; let beforeProbeReply = async () => {};
  t.mock.method(https, 'request', (url: URL, options: ProbeOptions, callback: (response: ProbeResponse) => void) => {
    assert.equal(url.href, 'https://8.8.8.8/mcp');
    assert.equal(options.headers.Host, '8.8.8.8');
    calls++; assert.equal(options.headers.Authorization, undefined);
    // Discovery opens a session as the gateway does: initialize, the initialized notification, then tools/list in it.
    const request = Object.assign(new EventEmitter(), { end: async (payload: string) => {
      const rpc = JSON.parse(payload);
      if (rpc.method === 'notifications/initialized') { const accepted = Object.assign(Readable.from([]), { statusCode: 202, headers: {} }); callback(accepted); accepted.on('end', () => request.emit('close')); accepted.resume(); return; }
      const result = rpc.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: {} } : { tools };
      if (rpc.method !== 'initialize') { assert.deepEqual(rpc, {jsonrpc:'2.0',id:2,method:'tools/list'}); await beforeProbeReply(); }
      const response = Object.assign(Readable.from([Buffer.from(JSON.stringify({jsonrpc:'2.0',id:rpc.id,result}))]), {statusCode:200,headers:{'content-type':'application/json'}});
      callback(response); response.on('end', () => request.emit('close'));
    }, destroy: () => request.emit('close') }); return request;
  });
  const discovered = await post('/tools', {url:'https://8.8.8.8/mcp'});
  assert.equal(discovered.status, 200); assert.deepEqual(await discovered.json(), {tools:['lookup','update-docs'], session:'stateless'});
  assert.equal((await post('/tools', {url:'https://8.8.8.8/mcp', token:'unaccepted'})).status,400);
  assert.equal((await post('/tools', {url:'https://127.0.0.1/mcp'})).status,502); assert.equal(calls,3);
  tools = Array.from({length:65}, () => ({name:'lookup'})); assert.equal((await post('/tools', {url:'https://8.8.8.8/mcp'})).status,502);
  tools = [{name:'lookup'}];
  beforeProbeReply = async () => { await database('instance_members').update({role:'member'}); };
  assert.equal((await post('/tools', {url:'https://8.8.8.8/mcp'})).status,403);
  await database('instance_members').update({role:'admin'});
  const refs = await post('/source', {repository:'team/repo'});
  assert.deepEqual(await refs.json(), {refs:[{name:'main',ref:'refs/heads/main',kind:'branch'},{name:'v1',ref:'refs/tags/v1',kind:'tag'}]});
  for (const ref of ['refs/heads/main','refs/tags/v1']) {
    const result = await post('/source', {repository:'team/repo',ref}); assert.deepEqual(await result.json(), {commit:sha});
    assert.equal(gitRequests.at(-1)!.params.ref, ref);
  }
  assert.deepEqual(repositoryChecks, ['team/repo','team/repo','team/repo']);
  const before = gitRequests.length;
  assert.equal((await post('/import', {repository:'team/repo',commit:'main',directory:'skills/test'})).status,400); assert.equal(gitRequests.length,before);
  const pinnedImport = await post('/import', { repository: 'team/repo', commit: sha, directory: 'skills/test' });
  assert.equal(pinnedImport.status, 200);
  assert.deepEqual((await pinnedImport.json()).bundle.source, { kind: 'github', repository: 'team/repo', commit: sha, directory: 'skills/test' });
  assert.equal(gitRequests.find(r => r.route.endsWith('/git/commits/{commit_sha}'))!.params.commit_sha, sha);
  beforeGitReply = async () => { await database('instance_members').update({role:'member'}); };
  assert.equal((await post('/source', {repository:'team/repo',ref:'refs/heads/main'})).status,403);
  const requestsBeforeLimit = { git: gitRequests.length, mcp: calls };
  for (const route of ['/tools', '/source', '/import']) {
    assert.equal((await post(route, {})).status, 429);
  }
  assert.equal(gitRequests.length, requestsBeforeLimit.git);
  assert.equal(calls, requestsBeforeLimit.mcp);
});

test('MCP transport dials vetted addresses while retaining endpoint Host, TLS identity and path', async t => {
  let addresses = [{ address: '8.8.8.8', family: 4 }];
  let calls = 0;
  let expectedHost = 'tools.example.com';
  t.mock.method(dns, 'lookup', async () => addresses);
  t.mock.method(https, 'request', (url: URL, options: ProbeOptions, callback: (response: ProbeResponse) => void) => {
    calls++;
    assert.equal(url.hostname, addresses[0].family === 6 ? `[${addresses[0].address}]` : addresses[0].address);
    assert.equal(url.pathname, '/mcp%2Ftools');
    assert.equal(options.headers.Host, expectedHost);
    assert.equal(options.servername, expectedHost);
    // A one-request agent that dials only the vetted addresses (Happy Eyeballs across them), never a pooled global one.
    assert.ok(options.agent instanceof ExtensionDialAgent);
    const request = Object.assign(new EventEmitter(), { end: () => {
      const response = Object.assign(Readable.from([Buffer.from('{}')]), { statusCode: 200, headers: { 'content-type': 'application/json' } });
      callback(response); response.on('end', () => request.emit('close'));
    }, destroy: () => request.emit('close') });
    return request;
  });
  const endpoint = 'https://tools.example.com/mcp%2Ftools';
  assert.deepEqual(await requestExtensionMcp(endpoint, {}), {});
  addresses = [{ address: '2606:4700:4700::1111', family: 6 }];
  assert.deepEqual(await requestExtensionMcp(endpoint, {}), {});
  addresses = [{ address: '127.0.0.1', family: 4 }];
  await assert.rejects(requestExtensionMcp(endpoint, {}), /public/);
  addresses = [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }];
  await assert.rejects(requestExtensionMcp(endpoint, {}), /public/);
  assert.equal(calls, 2);
  expectedHost = 'catalog.internal';
  addresses = [{ address: '10.0.0.1', family: 4 }];
  assert.deepEqual(await requestExtensionMcp('https://catalog.internal/mcp%2Ftools', {}, undefined, { internalAddresses: ['10.0.0.1'] }), {});
  addresses = [{ address: '10.0.0.2', family: 4 }];
  await assert.rejects(requestExtensionMcp('https://catalog.internal/mcp%2Ftools', {}, undefined, { internalAddresses: ['10.0.0.1'] }), /authorized/);
  assert.equal(calls, 3);
});

test('opt-in branch-tracked GitHub skills sync to resolved commits and fail closed on invalid bundles', async t => {
  beforeGitReply = async () => {};
  currentBranchSha = sha;
  currentSkillMarkdown = '---\nname: pinned-test\ndescription: Pinned skill fixture\n---\nReview documentation.';
  const { up: upLibrary } = await import('../../core/src/db/migrations/20261113000000_extension_library.js');
  const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  await database.schema.createTable('config', c => { c.string('key').primary(); c.text('value'); });
  await database.schema.createTable('instance_members', c => { c.string('github_user_id'); c.string('role'); });
  await database.schema.createTable('agent_definitions', c => { c.string('id').primary(); c.string('name'); c.integer('revision'); c.bigInteger('updated_at'); });
  await database('instance_members').insert({ github_user_id: '1', role: 'admin' });
  await up(database);
  await upLibrary(database);
  const store = new ExtensionLibraryStore(database, { SYSTEM_TASK_SECRET: 'synthetic-test-custody-root' });
  const routes = createExtensionLibraryRoutes(store);
  const app = express();
  app.use(createApiRequestRateLimiter({ PROPR_API_RATE_LIMIT_MAX: '100' }));
  app.use(express.json());
  app.use((req, _res, next) => {
    if (!req.get('x-test-anonymous')) req.user = { id: '1' } as typeof req.user;
    req.authorization = { role: req.get('x-test-member') ? 'member' : 'admin', permissions: ['instance.manage_settings'], source: 'local' };
    next();
  });
  app.post('/import', routes.importGithub);
  app.post('/sync', routes.syncGithub);
  app.post('/source-update', routes.updateGithubSource);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(r => server.once('listening', r));
  t.after(async () => {
    currentBranchSha = sha;
    currentSkillMarkdown = '---\nname: pinned-test\ndescription: Pinned skill fixture\n---\nReview documentation.';
    beforeGitReply = async () => {};
    await new Promise<void>(r => server.close(() => r()));
    await database.destroy();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const headers = { 'content-type': 'application/json', 'x-propr-extensions': '1' };
  const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });

  // Invalid trackingBranch values are rejected before touching GitHub.
  for (const bad of ['', 'refs/heads/main', 'main..dev', 'bad branch', 'main.lock', 'feature/.hidden', 'release.lock/stable', 'team/release.lock/stable']) {
    assert.equal((await post('/import', { repository: 'team/repo', commit: sha, directory: 'skills/test', trackingBranch: bad })).status, 400);
  }

  // Non-tracked pinned skills cannot be synced.
  const pinnedRes = await post('/import', { repository: 'team/repo', commit: sha, directory: 'skills/test' });
  assert.equal(pinnedRes.status, 200);
  const pinnedBundle = (await pinnedRes.json()).bundle;
  assert.equal(pinnedBundle.source.trackingBranch, undefined);
  assert.equal((await post('/sync', { bundleId: pinnedBundle.id })).status, 400);

  // Opt-in branch-tracked skill preserves exact commit + trackingBranch and saves into the library.
  currentBranchSha = sha;
  const trackedRes = await post('/import', { repository: 'team/repo', commit: sha, directory: 'skills/test', trackingBranch: 'main' });
  assert.equal(trackedRes.status, 200);
  const trackedBundle = (await trackedRes.json()).bundle;
  assert.deepEqual(trackedBundle.source, { kind: 'github', repository: 'team/repo', commit: sha, directory: 'skills/test', trackingBranch: 'main' });

  const libBefore = await store.saveLibrary('1', {
    version: 1,
    servers: [],
    skills: [{ bundleId: trackedBundle.id, enabled: true, repositories: ['team/app'], agents: ['claude'], autoApply: true }],
  }, {}, (await store.readLibrary('1')).revision);

  // Sync when branch HEAD has not moved -> up_to_date no-op.
  const sameRes = await post('/sync', { bundleId: trackedBundle.id });
  assert.equal(sameRes.status, 200);
  const sameBody = await sameRes.json();
  assert.equal(sameBody.status, 'up_to_date');
  assert.equal(sameBody.commit, sha);
  assert.equal((await store.readLibrary('1')).revision, libBefore.revision);

  // Advance branch HEAD to a new valid commit -> updated bundle & atomic library revision swap.
  const nextSha = 'b'.repeat(40);
  currentBranchSha = nextSha;
  currentSkillMarkdown = '---\nname: pinned-test\ndescription: Updated skill fixture v2\n---\nUpdated review documentation.';
  const updatedRes = await post('/sync', { bundleId: trackedBundle.id });
  assert.equal(updatedRes.status, 200);
  const updatedBody = await updatedRes.json();
  assert.equal(updatedBody.status, 'updated');
  assert.equal(updatedBody.previousCommit, sha);
  assert.equal(updatedBody.commit, nextSha);
  assert.deepEqual(updatedBody.bundle.source, { kind: 'github', repository: 'team/repo', commit: nextSha, directory: 'skills/test', trackingBranch: 'main' });
  assert.notEqual(updatedBody.bundle.id, trackedBundle.id);
  const libAfter = await store.readLibrary('1');
  assert.equal(libAfter.revision, libBefore.revision + 1);
  assert.deepEqual(libAfter.skills, [{ bundleId: updatedBody.bundle.id, enabled: true, repositories: ['team/app'], agents: ['claude'], autoApply: true }]);

  // Explicit consumers follow the sync, including runs created with the replaced id and repeated syncs.
  const other = randomUUID();
  await store.saveLibrary('1', { version: 1, servers: [], skills: [{ ...libAfter.skills[0], autoApply: false }] }, {}, libAfter.revision);
  await database('agent_definitions').insert([
    { id: 'explicit', name: 'Explicit', revision: 3, updated_at: 1, extensions: JSON.stringify({ servers: ['docs'], skills: [other, updatedBody.bundle.id] }) },
    { id: 'unrelated', name: 'Unrelated', revision: 3, updated_at: 1, extensions: JSON.stringify({ servers: [], skills: [other] }) },
    { id: 'corrupt', name: 'Corrupt', revision: 3, updated_at: 1, extensions: 'not json' },
  ]);
  const explicitLaunch = async (skill: string) => {
    const { set } = await store.resolveLaunch({ agentAlias: 'claude', runtime: 'claude', repositories: ['team/app'], allowWrite: false, additional: { servers: [], skills: [skill] } });
    return { skills: set.skills.map(s => s.bundleId), skipped: set.skipped };
  };
  const ids = [trackedBundle.id, updatedBody.bundle.id];
  for (const [index, commit] of ['c'.repeat(40), '1'.repeat(40)].entries()) {
    currentBranchSha = commit;
    const res = await post('/sync', { bundleId: ids.at(-1) });
    assert.equal(res.status, 200);
    ids.push((await res.json()).bundle.id);
    const rows = Object.fromEntries((await database('agent_definitions')).map(r => [r.id, r]));
    assert.deepEqual(JSON.parse(rows.explicit.extensions), { servers: ['docs'], skills: [other, ids.at(-1)] });
    assert.equal(rows.explicit.revision, 4 + index, 'a stale editor is refused');
    assert.deepEqual([rows.unrelated.revision, rows.corrupt.revision, rows.corrupt.extensions], [3, 3, 'not json']);
    for (const id of ids) assert.deepEqual(await explicitLaunch(id), { skills: [ids.at(-1)], skipped: [] });
  }
  // Stale or unsaved bundles are conflicts, not successful syncs, whether or not the branch moved.
  const bundleCount = async () => (await store.listSkillBundles('1')).length;
  const assertConflict = async (bundleId: string) => {
    const before = { library: await store.readLibrary('1'), bundles: await bundleCount() };
    const res = await post('/sync', { bundleId });
    assert.equal(res.status, 409);
    assert.match((await res.json()).error, /refresh/);
    assert.deepEqual({ library: await store.readLibrary('1'), bundles: await bundleCount() }, before);
  };
  await assertConflict(trackedBundle.id);
  currentBranchSha = sha;
  await assertConflict(trackedBundle.id);
  const unsaved = (await (await post('/import', { repository: 'team/repo', commit: sha, directory: 'skills/test', trackingBranch: 'main' })).json()).bundle;
  await assertConflict(unsaved.id);

  // Competing syncs of the same bundle: the loser conflicts whether it lost while fetching or just before its swap.
  for (const [index, window] of (['resolve', 'fetch', 'swap'] as const).entries()) {
    const original = ids.at(-1)!;
    const winner = String(index + 2).repeat(40);
    const compete = async () => {
      beforeGitReply = async () => {};
      currentBranchSha = winner;
      const res = await post('/sync', { bundleId: original });
      assert.equal(res.status, 200);
      ids.push((await res.json()).bundle.id);
    };
    // Losing on the commit request resolves the branch to the original's own commit (up_to_date path).
    currentBranchSha = window === 'resolve' ? ((await store.getSkillBundle('1', original))!.source as { commit: string }).commit : 'f'.repeat(40);
    const loserCommit = currentBranchSha;
    const bundlesBefore = await bundleCount();
    const replaceSource = store.replaceGithubSkillSource.bind(store);
    if (window === 'swap') {
      store.replaceGithubSkillSource = async (...args) => { store.replaceGithubSkillSource = replaceSource; await compete(); return replaceSource(...args); };
    } else {
      beforeGitReply = async () => {
        if (gitRequests.at(-1)!.route.endsWith(window === 'resolve' ? '/commits/{ref}' : '/git/blobs/{file_sha}')) {
          await compete();
          currentBranchSha = loserCommit;
        }
      };
    }
    const loser = await post('/sync', { bundleId: original });
    assert.equal(loser.status, 409, window);
    assert.equal(await bundleCount(), bundlesBefore + 1, 'only the winning replacement is selectable');
    const active = await store.readLibrary('1');
    assert.deepEqual(active.skills.map(s => s.bundleId), [ids.at(-1)]);
    assert.equal(((await store.getSkillBundle('1', ids.at(-1)!))!.source as { commit: string }).commit, winner);
    assert.deepEqual(JSON.parse((await database('agent_definitions').where({ id: 'explicit' }).first()).extensions).skills, [other, ids.at(-1)]);
    assert.deepEqual(await explicitLaunch(original), { skills: [ids.at(-1)], skipped: [] });
  }
  // A replacement that cannot be written leaves the automations as they were.
  await assert.rejects(store.replaceSkillBundle('1', ids.at(-1)!, randomUUID()), /unavailable/);
  const rejecting = new ExtensionLibraryStore(database, {});
  Object.assign(rejecting, { writeRevision: async () => { throw new Error('revision write failed'); } });
  await assert.rejects(rejecting.replaceSkillBundle('1', ids.at(-1)!, pinnedBundle.id), /revision write failed/);
  assert.deepEqual(JSON.parse((await database('agent_definitions').where({ id: 'explicit' }).first()).extensions).skills, [other, ids.at(-1)]);
  const synced = await store.readLibrary('1');
  await assert.rejects(store.saveLibrary('1', { version: 1, servers: [], skills: [] }, {}, synced.revision), /"Explicit"/);

  // Fail closed: if a newer commit has invalid SKILL.md, sync fails with 400 and preserves the previous known-good bundle.
  currentBranchSha = 'e'.repeat(40);
  currentSkillMarkdown = 'not valid frontmatter';
  const badSync = await post('/sync', { bundleId: ids.at(-1) });
  assert.equal(badSync.status, 400);
  const libUnchanged = await store.readLibrary('1');
  assert.equal(libUnchanged.revision, synced.revision);
  assert.equal(libUnchanged.skills[0].bundleId, ids.at(-1));
  currentSkillMarkdown = '---\nname: pinned-test\ndescription: Valid fixture\n---\nReview.';
  let activeId = ids.at(-1)!;
  const update = async (source: { trackingBranch?: string; commit?: string }, commit: string) => {
    const res = await post('/source-update', { bundleId: activeId, ...source });
    assert.equal(res.status, 200);
    const result = await res.json();
    assert.deepEqual(result.bundle.source, { kind: 'github', repository: 'team/repo', directory: 'skills/test', ...source, commit });
    activeId = result.bundle.id;
    assert.deepEqual(result.library.skills, [{ ...synced.skills[0], bundleId: activeId }]);
    assert.deepEqual(JSON.parse((await database('agent_definitions').where({ id: 'explicit' }).first()).extensions).skills, [other, activeId]);
  };
  await update({}, '4'.repeat(40));
  await update({ commit: sha }, sha);
  await update({ trackingBranch: 'main' }, currentBranchSha);
  await update({ trackingBranch: 'release/v2' }, currentBranchSha);
  assert.equal((await post('/source-update', { bundleId: activeId, commit: 'short' })).status, 400);
  assert.equal((await post('/source-update', { bundleId: activeId, trackingBranch: 'bad..ref' })).status, 400);
  assert.equal((await post('/source-update', { bundleId: trackedBundle.id })).status, 409);
  const limits = { repositories: ['team/other'], agents: [], autoApply: false };
  const revision = (await store.readLibrary('1')).revision;
  const beforeStale = await bundleCount();
  assert.equal((await post('/source-update', { bundleId: activeId, expectedRevision: revision - 1, limits })).status, 409);
  assert.equal(await bundleCount(), beforeStale);
  assert.equal((await store.readLibrary('1')).revision, revision);
  const edited = await post('/source-update', { bundleId: activeId, expectedRevision: revision, limits });
  assert.equal(edited.status, 200);
  const { bundle: locked, library: saved } = await edited.json();
  assert.equal(saved.revision, revision + 1);
  assert.deepEqual(saved.skills, [{ ...synced.skills[0], ...limits, bundleId: locked.id }]);
  assert.deepEqual(JSON.parse((await database('agent_definitions').where({ id: 'explicit' }).first()).extensions).skills, [other, locked.id]);
  for (const [header, status] of [['x-test-anonymous', 401], ['x-test-member', 403], ['x-propr-extensions', 403]] as const) {
    const res = await fetch(base + '/source-update', { method: 'POST', headers: { ...headers, [header]: 'invalid' }, body: '{}' });
    assert.equal(res.status, status);
  }

});
