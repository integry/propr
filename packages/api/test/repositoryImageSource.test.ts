import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, test } from 'node:test';
import type { AddressInfo } from 'node:net';
import express from 'express';
import knex from 'knex';
import { closeConnection } from '@propr/core';
import { up, down } from '../../core/src/db/migrations/20261225000000_repository_image_source_decisions.js';
import { inspectImageSource, type ImageMonitor } from '../services/repositoryImageSource.js';
import { createRepositoryImageSourceRoutes } from '../routes/repositoryImageSourceRoutes.js';
import { repositoryImageSourceRouteEntries } from '../repositoryImageSourceRouteRegistry.js';
import { registerRouteEntries } from '../routeRegistry.js';

after(closeConnection);
const monitor = { id: 'm1', name: 'lab/demo', baseBranch: 'release/v1', enabled: true };
const commit = 'c'.repeat(40), tree = 'd'.repeat(40), dir = 'e'.repeat(40);
type Client = NonNullable<Parameters<typeof inspectImageSource>[1]>;
type Fixture = Partial<{
  authId: number | null; installId: number; repoId: number; defaultBranch: string; branch: string; changedHead: boolean;
  commit: string; rootMode: string; mode: string; absent: boolean; truncated: boolean; size: number;
  content: Buffer; wrongBlob: boolean; encoded: string; refType: string; duplicate: boolean; prefix: string; nodeId: string;
}>;
function github(o: Fixture = {}) {
  const calls: string[] = [];
  let reads = 0;
  const bytes = o.content ?? Buffer.from('# fixture only\n');
  const oid = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
  const expectedBranch = o.branch ?? monitor.baseBranch;
  function treeResponse(treeSha: string) {
    const parent = treeSha === tree;
    assert.ok(parent || treeSha === dir);
    const entry = parent ? { path: '.propr', sha: dir, type: 'tree', mode: o.rootMode ?? '040000' }
      : { path: 'Dockerfile', sha: oid, type: 'blob', mode: o.mode ?? '100644', size: o.size ?? bytes.length };
    return { data: { sha: treeSha, truncated: o.truncated ?? false, tree: o.absent ? [] : o.duplicate ? [entry, entry] : [entry] } };
  }
  const client = {
    async auth() { return { installationId: o.authId === null ? undefined : o.authId ?? 31 }; },
    async graphql(query: string, p: { id: string; ref: string }) {
      calls.push('graphql'); assert.match(query, /node\(id: \$id\)/);
      assert.equal(p.id, 'node-repo'); assert.equal(p.ref, 'refs/heads/' + expectedBranch);
      return { node: { id: o.nodeId ?? 'node-repo', ref: { prefix: o.prefix ?? 'refs/heads/', name: expectedBranch,
        target: { __typename: o.refType ?? 'Commit', oid: o.changedHead && reads++ ? 'a'.repeat(40) : o.commit ?? commit } } } };
    },
    async request(route: string, p: Record<string, string>) {
      calls.push(route);
      assert.equal(p.owner, 'lab'); assert.equal(p.repo, 'demo');
      if (route.endsWith('/installation')) return { data: { id: o.installId ?? 31 } };
      if (route.endsWith('{repo}')) return { data: { node_id: 'node-repo', id: o.repoId ?? 12, full_name: 'lab/demo', default_branch: o.defaultBranch ?? 'main' } };
      if (route.endsWith('/git/commits/{commit_sha}')) {
        assert.equal(p.commit_sha, o.commit ?? commit);
        return { data: { sha: p.commit_sha, tree: { sha: tree } } };
      }
      if (route.endsWith('/git/trees/{tree_sha}')) return treeResponse(p.tree_sha);
      assert.equal(route, 'GET /repos/{owner}/{repo}/git/blobs/{file_sha}');
      assert.equal(p.file_sha, oid);
      return { data: { sha: oid, size: bytes.length, encoding: 'base64', content: o.encoded ?? (o.wrongBlob ? Buffer.alloc(bytes.length, 32) : bytes).toString('base64') } };
    },
  } as unknown as Client;
  return { client, calls };
}

test('inspection uses exact heads and immutable trees, never returns private file bytes', async () => {
  const a = await inspectImageSource(monitor, github().client);
  assert.equal(a.commit, commit); assert.equal(a.tree, tree);
  assert.equal(a.sourceDigest, createHash('sha256').update('# fixture only\n').digest('hex'));
  assert.equal(a.reviewUrl, 'https://github.com/lab/demo/blob/' + commit + '/.propr/Dockerfile');
  assert.ok(!JSON.stringify(a).includes('# fixture'));
  const b = await inspectImageSource(monitor, github({ commit: 'a'.repeat(40) }).client);
  assert.equal(a.sourceKey, b.sourceKey);
  for (const [m, f] of [
    [{ ...monitor, id: 'm2' }, {}],
    [monitor, { installId: 32, authId: 32 }], [monitor, { repoId: 13 }],
    [monitor, { content: Buffer.from('# fixture only\r\n') }],
    [{ ...monitor, baseBranch: undefined }, { branch: 'main' }],
  ] as [ImageMonitor, Fixture][]) assert.notEqual((await inspectImageSource(m, github(f).client)).sourceKey, a.sourceKey);
});
for (const [reason, fixture] of Object.entries({
  relayMissingIdentity: { authId: null }, wrongInstallation: { installId: 44 }, tag: { refType: 'tag' },
  wrongNode: { nodeId: 'another-node' }, wrongNamespace: { prefix: 'refs/tags/' },
  changedHead: { changedHead: true }, truncated: { truncated: true }, missing: { absent: true }, duplicated: { duplicate: true },
  parentSymlink: { rootMode: '120000' }, fileSymlink: { mode: '120000' }, submodule: { mode: '160000' }, huge: { size: 65537 },
  wrongSize: { size: 2 }, corruptBlob: { wrongBlob: true }, noncanonicalBase64: { encoded: '####' },
  invalidUtf8: { content: Buffer.from([255]) }, nul: { content: Buffer.from([0]) },
})) {
  test('inspection refuses ' + reason, async () => {
    const { client, calls } = github(fixture);
    await assert.rejects(inspectImageSource(monitor, client));
    if (['relayMissingIdentity', 'tag', 'fileSymlink', 'submodule', 'huge'].includes(reason)) {
      assert.ok(!calls.some(call => call.includes('/git/blobs/')));
    }
  });
}

async function setup() {
  const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  await database.schema.createTable('instance_members', t => { t.text('github_user_id').primary(); t.text('role'); t.text('source'); });
  await database('instance_members').insert({ github_user_id: '13', role: 'admin', source: 'local' });
  await database.schema.createTable('system_configs', t => { t.text('key').primary(); t.text('value'); });
  const setMonitors = (items: ImageMonitor[]) => database('system_configs').insert({
    key: 'repos_to_monitor', value: JSON.stringify(items),
  }).onConflict('key').merge();
  await setMonitors([monitor]); await up(database);
  let onInspect = async () => {}; let allowed = true; let f: Fixture = {}; let count = 0;
  const routes = createRepositoryImageSourceRoutes({ database, frontendUrl: 'https://ui.test.invalid',
    verifyRepo: async () => { if (!allowed) throw Error(); return monitor.name; },
    inspect: async m => { count++; const r = await inspectImageSource(m, github(f).client); await onInspect(); return r; },
  });
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => {
    req.authenticationMethod = (req.header('method') ?? 'session') as typeof req.authenticationMethod;
    req.user = { id: req.header('who') ?? '13' } as Express.User;
    req.isAuthenticated = (() => req.header('signed-in') !== 'no') as typeof req.isAuthenticated;
    req.authorization = { role: 'admin', permissions: ['instance.manage_runtime'], source: 'bootstrap' };
    next();
  });
  registerRouteEntries(app, repositoryImageSourceRouteEntries(routes, (_req, _res, next) => next()));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const req = async (suffix = '', body?: unknown, headers: Record<string, string> = {}) => {
    const r = await fetch(origin + '/api/agent-runtime/repository-image-sources/m1' + suffix, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://ui.test.invalid', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, data: await r.json() };
  };
  return { req, database, setMonitors, inspections: () => count, fixture: (v: Fixture) => { f = v; },
    during: (fn: typeof onInspect) => { onInspect = fn; }, repoAccess: (v: boolean) => { allowed = v; },
    close: async () => { await new Promise<void>((ok, fail) => server.close(e => e ? fail(e) : ok())); await down(database); await database.destroy(); } };
}

test('only a durable runtime administrator session with repository access may inspect or approve', async () => {
  const h = await setup();
  try {
    for (const headers of [{ who: '19' }, { method: 'github_bearer' }, { method: 'instance_token' }, { method: 'demo' }, { 'signed-in': 'no' }] as Record<string, string>[]) {
      assert.equal((await h.req('', undefined, headers)).status, 403);
      assert.equal((await h.req('/decision', { action: 'revoke', expectedGeneration: 1 }, headers)).status, 403);
    }
    assert.equal((await h.req('/decision', { action: 'revoke', expectedGeneration: 1 }, { origin: 'https://preview.test.invalid' })).status, 403);
    h.repoAccess(false);
    assert.equal((await h.req()).status, 403); assert.equal(h.inspections(), 0);
    h.repoAccess(true); await h.setMonitors([{ ...monitor, enabled: false }]);
    assert.equal((await h.req()).status, 409);
    await h.setMonitors([monitor, monitor]); assert.equal((await h.req()).status, 409);
    assert.equal(h.inspections(), 0);
  } finally { await h.close(); }
});

test('source decisions fence stale writes and failed discovery; revocation works offline, cannot activate an artifact', async () => {
  const h = await setup();
  try {
    const first = await h.req(); assert.equal(first.status, 200);
    const approve = { action: 'approve', expectedGeneration: 0, sourceKey: first.data.source.sourceKey };
    assert.deepEqual((await Promise.all([h.req('/decision', approve), h.req('/decision', approve)])).map(r => r.status).sort(), [200, 409]);
    assert.equal((await h.req()).data.matchesLastSourceApproval, true);
    assert.equal((await h.req('/decision')).data.authorizesBuildOrLaunch, false);
    assert.equal((await h.req('/decision', { ...approve, action: 'activate', artifact: 'fake' })).status, 400);
    h.fixture({ content: Buffer.from('new recipe') });
    assert.equal((await h.req()).data.matchesLastSourceApproval, false);
    assert.equal((await h.req('/decision', { ...approve, expectedGeneration: 1 })).status, 409);
    await h.setMonitors([]); h.repoAccess(false);
    assert.equal((await h.req('/decision')).data.generation, 1);
    const before = h.inspections();
    assert.equal((await h.req('/decision', { action: 'revoke', expectedGeneration: 1 })).data.generation, 2);
    assert.equal(before, h.inspections());
    await h.setMonitors([monitor]); h.repoAccess(true); h.fixture({});
    assert.equal((await h.req('/decision', approve)).status, 409);
    assert.equal((await h.req()).data.matchesLastSourceApproval, false);
    const rows = await h.database('repository_image_source_decisions').orderBy('generation');
    assert.deepEqual(rows.map(r => [r.actor_id, r.action, r.generation]), [['13', 'approve', 1], ['13', 'revoke', 2]]);
    assert.equal(JSON.parse(rows[0].provenance).commit, commit);
  } finally { await h.close(); }
});

test('demotion and retarget during the GitHub read prevent any decision being stored', async () => {
  const h = await setup();
  try {
    const approve = { action: 'approve', expectedGeneration: 0, sourceKey: (await h.req()).data.source.sourceKey };
    h.during(async () => { await h.setMonitors([{ ...monitor, baseBranch: 'other' }]); });
    assert.equal((await h.req('/decision', approve)).status, 409);
    await h.setMonitors([monitor]);
    h.during(async () => { await h.database('instance_members').where({ github_user_id: '13' }).update({ role: 'member' }); });
    assert.equal((await h.req('/decision', approve)).status, 403);
    assert.deepEqual(await h.database('repository_image_source_decisions'), []);
  } finally { await h.close(); }
});
