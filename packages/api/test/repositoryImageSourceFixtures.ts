import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import express from 'express';
import knex from 'knex';
import { up } from '../../core/src/db/migrations/20261225000000_repository_image_source_decisions.js';
import { up as upArtifact } from '../../core/src/db/migrations/20261225010000_repository_image_artifact_decisions.js';
import { up as upBuild } from '../../core/src/db/migrations/20261225020000_repository_image_build_requests.js';
import { inspectImageSource, ImageSourceError, type ImageMonitor } from '../services/repositoryImageSource.js';
import { canonicalReceipt } from '../services/repositoryImageArtifactReceipt.js';
import type { TrustConfig, Payload } from '../services/repositoryImageArtifactSchemas.js';
import { canonicalControllerCommand } from '../services/repositoryImageBuildQueue.js';
import { CONTROLLER_PATH, type ControllerEnvelope } from '../services/repositoryImageBuildSchemas.js';
import { createRepositoryImageControllerHandler } from '../routes/repositoryImageControllerRoutes.js';
import { createRepositoryImageSourceRoutes } from '../routes/repositoryImageSourceRoutes.js';
import { repositoryImageSourceRouteEntries } from '../repositoryImageSourceRouteRegistry.js';
import { registerRouteEntries } from '../routeRegistry.js';
import { createOperatorRequestRateLimiter } from '../requestRateLimits.js';

export const monitor = { id: 'm1', name: 'lab/demo', baseBranch: 'release/v1', enabled: true };
export const commit = 'c'.repeat(40), tree = 'd'.repeat(40), dir = 'e'.repeat(40);
type Client = NonNullable<Parameters<typeof inspectImageSource>[2]>;
export const userIdentity = { repositoryId: '12', repositoryNodeId: 'node-repo' };
export type Fixture = Partial<{
  authId: number | null; installId: number; repoId: number; defaultBranch: string; branch: string; changedHead: boolean;
  commit: string; rootMode: string; mode: string; absent: boolean; truncated: boolean; size: number;
  content: Buffer; wrongBlob: boolean; encoded: string; refType: string; duplicate: boolean; prefix: string; nodeId: string;
}>;
export function github(o: Fixture = {}) {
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

export async function setup(controllerLimit = 1000) {
  const database = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  await database.schema.createTable('instance_members', t => { t.text('github_user_id').primary(); t.text('role'); t.text('source'); });
  await database('instance_members').insert({ github_user_id: '13', role: 'admin', source: 'local' });
  await database.schema.createTable('system_configs', t => { t.text('key').primary(); t.text('value'); });
  const setMonitors = (items: ImageMonitor[]) => database('system_configs').insert({
    key: 'repos_to_monitor', value: JSON.stringify(items),
  }).onConflict('key').merge();
  await setMonitors([monitor]); await up(database); await upArtifact(database); await upBuild(database);
  let onInspect = async () => {}; let allowed = true; let f: Fixture = {}; let count = 0; let userRepoId = '12'; let userNode = 'node-repo';
  let trust: TrustConfig | undefined; let now = Date.now(); let demo = false; let onControllerProof = async () => {};
  const routes = createRepositoryImageSourceRoutes({ database, loadArtifactTrust: () => trust, buildNow: () => now, frontendUrl: 'https://ui.test.invalid',
    proveAccess: async () => { if (!allowed) throw new ImageSourceError(403, "User repo grant revoked"); return { repositoryId: userRepoId, repositoryNodeId: userNode }; },
    inspect: async (m, identity, _client, capture) => { count++; const r = await inspectImageSource(m, identity, github(f).client, capture); await onInspect(); return r; },
  });
  const app = express(); app.use(express.json({ limit: '1mb' }));
  app.post(CONTROLLER_PATH, createOperatorRequestRateLimiter({ PROPR_OPERATOR_RATE_LIMIT_MAX: String(controllerLimit) }),
    createRepositoryImageControllerHandler({ database, loadTrust: () => trust, demo: () => demo, now: () => now,
      proveSource: async (actorId, m, approved) => {
        assert.equal(actorId, '13');
        if (!allowed) throw new ImageSourceError(403, 'fixture revoked');
        const live = await inspectImageSource(m, { repositoryId: userRepoId, repositoryNodeId: userNode }, github(f).client);
        await onControllerProof();
        if (!allowed || live.sourceKey !== approved.sourceKey || live.sourceDigest !== approved.sourceDigest) throw new Error('fixture stale');
      },
    }));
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
  async function sendController(body: unknown, path = CONTROLLER_PATH) {
    const response = await fetch(origin + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const text = await response.text();
    let data: unknown;
    try { data = JSON.parse(text); } catch { data = undefined; }
    return { status: response.status, data: data as { build?: { buildId: string; leaseId: string; recipeBase64: string }; state?: string } };
  }
  return { req, sendController, controllerProof: (cb: typeof onControllerProof) => { onControllerProof = cb; }, clock: () => now, advance: (ms: number) => { now += ms; }, demo: (value: boolean) => { demo = value; }, database, setMonitors, trust: (v: TrustConfig | undefined) => { trust = v; }, inspections: () => count, fixture: (v: Fixture) => { f = v; },
    during: (fn: typeof onInspect) => { onInspect = fn; }, repoAccess: (v: boolean) => { allowed = v; }, userIdentity: (id: string, node = "node-repo") => { userRepoId = id; userNode = node; },
    close: async () => { await new Promise<void>((ok, fail) => server.close(e => e ? fail(e) : ok())); await database.destroy(); } };
}

export const output = '/artifact-decision';
export const sha256 = (n: string) => 'sha256:' + n.repeat(64);
export function imageObjects(label: string) {
  const bytes = Buffer.from(JSON.stringify({ architecture: 'amd64', os: 'linux', rootfs: { type: 'layers', diff_ids: [] }, config: { Labels: { fixture: label } } }));
  const digest = (b: Buffer) => 'sha256:' + createHash('sha256').update(b).digest('hex');
  const manifest = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config: { mediaType: 'application/vnd.oci.image.config.v1+json', size: bytes.length, digest: digest(bytes) }, layers: [] }));
  return { manifestDigest: digest(manifest), imageId: digest(bytes),
    proof: { manifestBase64: manifest.toString('base64'), configBase64: bytes.toString('base64') } };
}

export function controller() {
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
  function envelope(command: ControllerEnvelope['command'], sentAtMs: number, overrides: Partial<Omit<ControllerEnvelope,'signature'>> = {}) {
    const input = { instanceScope: scope.instanceScope, nonce: randomUUID(), sentAtMs, command, ...overrides };
    return { ...input, signature: sign(null, canonicalControllerCommand(input), keys.privateKey).toString('base64') };
  }
  return { trust, command, envelope };
}
export async function approvedSource(h: Awaited<ReturnType<typeof setup>>) {
  const source = (await h.req()).data.source;
  assert.equal((await h.req('/decision', { action: 'approve', expectedGeneration: 0, sourceKey: source.sourceKey })).status, 200);
  return source as Awaited<ReturnType<typeof inspectImageSource>>;
}
