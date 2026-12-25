import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import { after, test } from 'node:test';
import type { AddressInfo } from 'node:net';
import express from 'express';
import knex from 'knex';
import { closeConnection } from '@propr/core';
import { up, down } from '../../core/src/db/migrations/20261225000000_repository_image_source_decisions.js';
import { up as upArtifact, down as downArtifact } from '../../core/src/db/migrations/20261225010000_repository_image_artifact_decisions.js';
import { canonicalReceipt, readArtifactTrust } from '../services/repositoryImageArtifactReceipt.js';
import type { TrustConfig, Payload } from '../services/repositoryImageArtifactSchemas.js';
import { inspectImageSource, ImageSourceError, type ImageMonitor } from '../services/repositoryImageSource.js';
import { proveImageSourceAccess } from '../services/repositoryImageSourceAccess.js';
import type { Request } from 'express';
import type { Octokit } from '@octokit/core';
import { createRepositoryImageSourceRoutes } from '../routes/repositoryImageSourceRoutes.js';
import { repositoryImageSourceRouteEntries } from '../repositoryImageSourceRouteRegistry.js';
import { registerRouteEntries } from '../routeRegistry.js';

after(closeConnection);
const monitor = { id: 'm1', name: 'lab/demo', baseBranch: 'release/v1', enabled: true };
const commit = 'c'.repeat(40), tree = 'd'.repeat(40), dir = 'e'.repeat(40);
type Client = NonNullable<Parameters<typeof inspectImageSource>[2]>;
const userIdentity = { repositoryId: '12', repositoryNodeId: 'node-repo' };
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
  const a = await inspectImageSource(monitor, userIdentity, github().client);
  assert.equal(a.commit, commit); assert.equal(a.tree, tree);
  assert.equal(a.sourceDigest, createHash('sha256').update('# fixture only\n').digest('hex'));
  assert.equal(a.reviewUrl, 'https://github.com/lab/demo/blob/' + commit + '/.propr/Dockerfile');
  assert.ok(!JSON.stringify(a).includes('# fixture'));
  const b = await inspectImageSource(monitor, userIdentity, github({ commit: 'a'.repeat(40) }).client);
  assert.equal(a.sourceKey, b.sourceKey);
  for (const [m, f] of [
    [{ ...monitor, id: 'm2' }, {}],
    [monitor, { installId: 32, authId: 32 }], [monitor, { repoId: 13 }],
    [monitor, { content: Buffer.from('# fixture only\r\n') }],
    [{ ...monitor, baseBranch: undefined }, { branch: 'main' }],
  ] as [ImageMonitor, Fixture][]) assert.notEqual((await inspectImageSource(m, { ...userIdentity, repositoryId: String(f.repoId ?? 12) }, github(f).client)).sourceKey, a.sourceKey);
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
    await assert.rejects(inspectImageSource(monitor, userIdentity, client));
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
  await setMonitors([monitor]); await up(database); await upArtifact(database);
  let onInspect = async () => {}; let allowed = true; let f: Fixture = {}; let count = 0; let userRepoId = '12'; let userNode = 'node-repo';
  let trust: TrustConfig | undefined;
  const routes = createRepositoryImageSourceRoutes({ database, loadArtifactTrust: () => trust, frontendUrl: 'https://ui.test.invalid',
    proveAccess: async () => { if (!allowed) throw new ImageSourceError(403, "User repo grant revoked"); return { repositoryId: userRepoId, repositoryNodeId: userNode }; },
    inspect: async (m, identity) => { count++; const r = await inspectImageSource(m, identity, github(f).client); await onInspect(); return r; },
  });
  const app = express(); app.use(express.json({ limit: '1mb' }));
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
  return { req, database, setMonitors, trust: (v: TrustConfig | undefined) => { trust = v; }, inspections: () => count, fixture: (v: Fixture) => { f = v; },
    during: (fn: typeof onInspect) => { onInspect = fn; }, repoAccess: (v: boolean) => { allowed = v; }, userIdentity: (id: string, node = "node-repo") => { userRepoId = id; userNode = node; },
    close: async () => { await new Promise<void>((ok, fail) => server.close(e => e ? fail(e) : ok())); await database.destroy(); } };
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

test('installation-token discovery stops before reading any Git object of a replacement repository', async () => {
  const { client, calls } = github({ repoId: 99 });
  await assert.rejects(inspectImageSource(monitor, userIdentity, client), { status: 403 });
  assert.ok(calls.every(r => !r.includes('/git/') && r !== 'graphql'));
});

test('the immutable user OAuth identity must match before and after discovery', async () => {
  const h = await setup();
  try {
    const source = (await h.req()).data.source;
    const approve = { action: 'approve', expectedGeneration: 0, sourceKey: source.sourceKey };
    h.fixture({ repoId: 99 });
    assert.equal((await h.req()).status, 403);
    assert.equal((await h.req('/decision', approve)).status, 403);
    h.fixture({});
    for (const change of [
      () => h.repoAccess(false),
      () => h.userIdentity('99'),
      () => h.userIdentity('12', 'replacement-node'),
    ]) {
      h.during(async () => change());
      for (const body of [undefined, approve]) {
        h.repoAccess(true); h.userIdentity('12');
        const result = await h.req(body ? '/decision' : '', body);
        assert.equal(result.status, 403);
        assert.equal(result.data.source, undefined);
      }
    }
    assert.deepEqual(await h.database('repository_image_source_decisions'), []);
  } finally { await h.close(); }
});

test('empty migrations can roll back; a populated generation ledger cannot be erased by down/up', async () => {
  const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  try {
    await up(database); await down(database);
    assert.equal(await database.schema.hasTable('repository_image_source_decisions'), false);
    await up(database);
    const rows = [{ monitored_id: 'm', generation: 1, action: 'approve', actor_id: '13', provenance: '{}' },
      { monitored_id: 'm', generation: 2, action: 'revoke', actor_id: '13', provenance: null }];
    await database('repository_image_source_decisions').insert(rows);
    await assert.rejects(down(database), /Cannot roll back/);
    const stored = await database('repository_image_source_decisions').select('monitored_id', 'generation', 'action', 'actor_id', 'provenance').orderBy('generation');
    assert.deepEqual(stored, rows);
  } finally { await database.destroy(); }
});

test('user identity proof uses a fresh OAuth-token request and refuses redirected or missing identities', async () => {
  const request = { user: { accessToken: 'synthetic-only' }, authenticationMethod: 'session' } as Request;
  let metadata = { id: 12, node_id: 'node-repo', full_name: 'lab/demo' };
  let reads = 0;
  let revoked = false;
  const client = (token: string) => {
    assert.equal(token, 'synthetic-only');
    return { async request(endpoint: string, args: { owner: string; repo: string }) {
      reads++;
      assert.equal(endpoint, 'GET /repos/{owner}/{repo}');
      assert.equal(args.owner, 'lab'); assert.equal(args.repo, 'demo');
      if (revoked) throw new Error('Revoked synthetic user grant');
      return { data: metadata };
    } } as unknown as Octokit;
  };
  assert.deepEqual(await proveImageSourceAccess(request, monitor.name, client), { repositoryId: '12', repositoryNodeId: 'node-repo' });
  assert.deepEqual(await proveImageSourceAccess(request, monitor.name, client), { repositoryId: '12', repositoryNodeId: 'node-repo' });
  assert.equal(reads, 2);
  metadata = { ...metadata, full_name: 'new-owner/demo' };
  await assert.rejects(proveImageSourceAccess(request, monitor.name, client), { status: 403 });
  metadata = { ...metadata, full_name: 'lab/demo', node_id: '' };
  await assert.rejects(proveImageSourceAccess(request, monitor.name, client), { status: 403 });
  revoked = true;
  await assert.rejects(proveImageSourceAccess(request, monitor.name, client), { status: 403 });
});

const output = '/artifact-decision';
const sha256 = (n: string) => 'sha256:' + n.repeat(64);
function imageObjects(label: string) {
  const bytes = Buffer.from(JSON.stringify({ architecture: 'amd64', os: 'linux', rootfs: { type: 'layers', diff_ids: [] }, config: { Labels: { fixture: label } } }));
  const digest = (b: Buffer) => 'sha256:' + createHash('sha256').update(b).digest('hex');
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config: { mediaType: 'application/vnd.oci.image.config.v1+json', size: bytes.length, digest: digest(bytes) }, layers: [] }));
  return { manifestDigest: digest(manifest), imageId: digest(bytes),
    proof: { manifestBase64: manifest.toString('base64'), configBase64: bytes.toString('base64') } };
}

function controller() {
  const keys = generateKeyPairSync('ed25519');
  const base = imageObjects('effective-base'), output = imageObjects('output');
  const scope = {
    instanceScope: randomUUID(), runner: 'docker' as const, platform: 'linux/amd64' as const,
    baseManifestDigest: base.manifestDigest, baseImageId: base.imageId, builderPolicyDigest: sha256('3'),
  };
  const trust = { ...scope, publicKey: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString() };
  function command(source: Awaited<ReturnType<typeof inspectImageSource>>, overrides: Partial<Payload> = {}) {
    const payload: Payload = {
      version: 1, ...scope, monitoredRepositoryId: source.monitoredRepositoryId, repositoryId: source.repositoryId,
      repositoryNodeId: source.repositoryNodeId, installationId: source.installationId, baseBranch: source.baseBranch,
      sourceGeneration: 1, artifactGenerationFence: 0, sourceKey: source.sourceKey, sourceDigest: source.sourceDigest,
      approvedCommit: source.commit, approvedTree: source.tree, approvedBlob: source.blob,
      context: 'dockerfile-only', contextDigest: source.sourceDigest, artifactManifestDigest: output.manifestDigest, artifactImageId: output.imageId, ...overrides,
    };
    return { action: 'accept', expectedGeneration: payload.artifactGenerationFence, outputManifestDigest: payload.artifactManifestDigest,
      outputImageId: payload.artifactImageId, proof: { base: base.proof, output: output.proof }, receipt: { payload, signature: sign(null, canonicalReceipt(payload), keys.privateKey).toString('base64') } };
  }
  return { trust, command };
}
async function approvedSource(h: Awaited<ReturnType<typeof setup>>) {
  const source = (await h.req()).data.source;
  assert.equal((await h.req('/decision', { action: 'approve', expectedGeneration: 0, sourceKey: source.sourceKey })).status, 200);
  return source as Awaited<ReturnType<typeof inspectImageSource>>;
}

test('operator trust must be configured and pin an Ed25519 public key, immutable base, platform and builder policy', () => {
  const { trust } = controller();
  const read = (config: unknown) => readArtifactTrust({ PROPR_REPOSITORY_IMAGE_ARTIFACT_TRUST: JSON.stringify(config) });
  assert.equal(readArtifactTrust({}), undefined);
  assert.deepEqual(read(trust), trust);
  assert.equal(read({ ...trust, baseImageId: 'image:latest' }), undefined);
  assert.equal(read({ ...trust, runner: 'remote' }), undefined);
  assert.equal(read({ ...trust, publicKey: 'not a key' }), undefined);
  const disposablePrivate = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  for (const invalidKey of [disposablePrivate, disposablePrivate + trust.publicKey, trust.publicKey + disposablePrivate,
    trust.publicKey + trust.publicKey, trust.publicKey + '\n', trust.publicKey.replace(/=\n/, 'A\n')]) {
    assert.equal(read({ ...trust, publicKey: invalidKey }), undefined);
  }
});

test('artifact approval requires exact cryptographic receipt, explicit immutable output and independent admin consent', async () => {
  const h = await setup();
  const c = controller();
  try {
    const source = await approvedSource(h);
    const command = c.command(source);
    assert.equal((await h.req(output, command)).status, 503);
    h.trust(c.trust);
    assert.equal((await h.req(output, controller().command(source))).status, 409);
    assert.equal((await h.req(output, { ...command, outputImageId: sha256('a') })).status, 400);
    assert.equal((await h.req(output, { ...command, proof: { ...command.proof, output: command.proof.base } })).status, 409);
    assert.equal((await h.req(output, { ...command, proof: { ...command.proof, base: { ...command.proof.base, configBase64: command.proof.output.configBase64 } } })).status, 409);
    assert.equal((await h.req(output, { ...command, receipt: { ...command.receipt, payload: { ...command.receipt.payload, artifactImageId: sha256('a') } }, outputImageId: sha256('a') })).status, 409);
    for (const change of [
      { baseImageId: sha256('9') }, { baseManifestDigest: sha256('9') }, { platform: 'linux/arm64' as const },
      { instanceScope: randomUUID() }, { builderPolicyDigest: sha256('9') }, { repositoryId: '22' },
      { repositoryNodeId: 'other' }, { installationId: '55' }, { sourceGeneration: 2 },
      { sourceDigest: 'a'.repeat(64) }, { contextDigest: 'a'.repeat(64) }, { approvedCommit: 'a'.repeat(40) },
      { approvedTree: 'a'.repeat(40) }, { approvedBlob: 'a'.repeat(40) }, { baseBranch: 'other' },
    ]) assert.equal((await h.req(output, c.command(source, change))).status, 409);
    assert.equal((await h.req(output, command, { method: 'github_bearer' })).status, 403);
    assert.equal((await h.req(output, command, { who: '19' })).status, 403);
    assert.equal((await h.req(output, command, { origin: 'https://other.invalid' })).status, 403);
    const results = await Promise.all([h.req(output, command), h.req(output, command)]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    const record = (await h.req(output)).data;
    assert.equal(record.lastDecision, 'accept'); assert.equal(record.authorizesBuildOrLaunch, false);
    assert.equal(record.sourceGeneration, 1);
    const stored = await h.database('repository_image_artifact_decisions').first();
    assert.deepEqual(JSON.parse(stored.receipt), command.receipt);
    assert.match(stored.controller_key_fingerprint, /^[0-9a-f]{64}$/);
    // Revocation is available without GitHub or the controller, and signed receipts cannot be replayed across its generation.
    h.trust(undefined); h.repoAccess(false);
    assert.equal((await h.req(output, { action: 'revoke', expectedGeneration: 1 })).status, 200);
    h.trust(c.trust); h.repoAccess(true);
    assert.equal((await h.req(output, { ...command, expectedGeneration: 2 })).status, 409);
    assert.equal((await h.req(output, c.command(source, { artifactGenerationFence: 2 }))).status, 200);
    assert.deepEqual((await h.database('repository_image_artifact_decisions').orderBy('generation')).map(r => r.action), ['accept', 'revoke', 'accept']);
  } finally { await h.close(); }
});

test('source revocation, source drift, user demotion/access and controller replacement fence output approval', async () => {
  const h = await setup();
  const c = controller();
  try {
    const source = await approvedSource(h); h.trust(c.trust);
    const command = c.command(source);
    h.fixture({ content: Buffer.from('new recipe') });
    assert.equal((await h.req(output, command)).status, 409);
    h.fixture({});
    h.during(async () => { h.trust(controller().trust); });
    assert.equal((await h.req(output, command)).status, 409);
    h.trust(c.trust);
    h.during(async () => { h.repoAccess(false); });
    assert.equal((await h.req(output, command)).status, 403);
    h.repoAccess(true);
    h.during(async () => { await h.database('instance_members').where({ github_user_id: '13' }).update({ role: 'member' }); });
    assert.equal((await h.req(output, command)).status, 403);
    await h.database('instance_members').update({ role: 'admin' });
    h.during(async () => { assert.equal((await h.req('/decision', { action: 'revoke', expectedGeneration: 1 })).status, 200); });
    assert.equal((await h.req(output, command)).status, 409);
    assert.deepEqual(await h.database('repository_image_artifact_decisions'), []);
  } finally { await h.close(); }
});

test('rollback preserves nonempty output approval and revocation history', async () => {
  const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  try {
    await upArtifact(database); await downArtifact(database); await upArtifact(database);
    await database('repository_image_artifact_decisions').insert({ monitored_id: 'm', generation: 1, action: 'revoke', actor_id: '13' });
    await assert.rejects(downArtifact(database), /Cannot roll back/);
    assert.equal((await database('repository_image_artifact_decisions').first()).generation, 1);
  } finally { await database.destroy(); }
});
