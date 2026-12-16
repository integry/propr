import type { Request, RequestHandler } from 'express';
import { Octokit } from '@octokit/core';
import { db } from '@propr/core';
import { EXTENSION_LIBRARY_CONTRACT, EXTENSION_LIMITS, extensionPackageCheckSchema, extensionLibrarySkillSchema, isValidGitBranchName, type ExtensionSkillBundle } from '@propr/shared';
import { ExtensionError, ExtensionLibraryStore, type ExtensionLibraryItemRef } from '../../core/src/extensions/extensionProfileStore.js';
import { ExtensionError as BaseExtensionError } from '../../core/src/extensions/extensionErrors.js';
import { extensionLibraryUsage } from '../../core/src/extensions/extensionLibraryUsage.js';
import { extensionGatewayCall } from '../../core/src/extensions/mcpGateway.js';
import { probeExtensionMcp } from '../../core/src/extensions/mcpUpstreamSessions.js';
import { testExtensionConnections } from '../../core/src/extensions/extensionConnectionTest.js';
import { readSkillArchive, skillPath, type SkillFile } from '../../core/src/extensions/skillBundles.js';
import { resolveGitHubMetadataToken, verifyGitHubRepositoryAccess } from '../githubMetadataAuth.js';
import { isDemoViewer } from '../demoMode.js';
import { refuseDemoViewer } from '../permissionGuards.js';
import { resolvePypiPackage } from '../../core/src/extensions/pypiPackageRegistry.js';
import { resolveNpmPackage } from '../../core/src/extensions/packageRegistry.js';
import { createExtensionOAuthRoutes, extensionOAuthInstanceInfo } from './extensionOAuthRoutes.js';

async function fetchGithubSkillFiles(github: Octokit, { owner, repo, commit, directory }: { owner: string; repo: string; commit: string; directory: string }): Promise<SkillFile[]> {
  const pinned = (await github.request('GET /repos/{owner}/{repo}/git/commits/{commit_sha}', { owner, repo, commit_sha: commit })).data;
  if (pinned.sha !== commit) throw new ExtensionError(400, 'Git source must resolve to the exact commit');
  const tree = (await github.request('GET /repos/{owner}/{repo}/git/trees/{tree_sha}', { owner, repo, tree_sha: pinned.tree.sha, recursive: '1' })).data;
  if (tree.truncated || tree.tree.length > 10_000) throw new ExtensionError(400, 'Repository tree is too large');
  const entries = tree.tree.filter(e => e.path?.startsWith(directory + '/') && e.type !== 'tree');
  if (!entries.length || entries.length > EXTENSION_LIMITS.files || entries.some(e => e.type !== 'blob' || !['100644', '100755'].includes(e.mode ?? '') || !e.sha || (e.size ?? EXTENSION_LIMITS.bytes + 1) > EXTENSION_LIMITS.bytes) || entries.reduce((n, e) => n + (e.size ?? 0), 0) > EXTENSION_LIMITS.bytes) throw new ExtensionError(400, 'Repository skill bundle is invalid or oversized');
  const files: SkillFile[] = [];
  for (const entry of entries) {
    const blob = (await github.request('GET /repos/{owner}/{repo}/git/blobs/{file_sha}', { owner, repo, file_sha: entry.sha! })).data;
    if (blob.encoding !== 'base64') throw new ExtensionError(400, 'Invalid Git skill blob');
    files.push({ path: entry.path!.slice(directory.length + 1), content: blob.content.replace(/\s/g, '') });
  }
  return files;
}

export function createExtensionLibraryRoutes(store = new ExtensionLibraryStore(db)) {
  const handle = (run: (req: Request, actor: string) => Promise<unknown>): RequestHandler => async (req, res, next) => {
    // The library holds sealed per-installation secrets; the demo explains instead of reading them.
    if (isDemoViewer(req.authorization)) return refuseDemoViewer(req, res, next);
    try {
      if (!req.user?.id) throw new ExtensionError(401, 'Authentication required');
      if (req.authorization?.role !== 'admin' || !req.authorization.permissions.includes('instance.manage_settings')) throw new ExtensionError(403, 'Instance settings administration is required');
      await store.authorize(req.user.id);
      if (req.method !== 'GET' && (req.get('X-ProPR-Extensions') !== '1' || !req.is('application/json'))) throw new ExtensionError(403, 'Extensions require the preflight-protected JSON contract');
      res.set('Cache-Control', 'no-store').json(await run(req, req.user.id));
    } catch (error) {
      if (!(error instanceof BaseExtensionError)) {
        res.status(400).json({ error: 'Extension operation unavailable or invalid' });
        return;
      }
      const reason = error instanceof ExtensionError ? error.reason : undefined;
      res.status(error.status).json({ error: error.message, ...(reason ? { reason } : {}) });
    }
  };
  const exact = (req: Request, keys: string[]) => {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body) || Object.keys(req.body).some(k => !keys.includes(k))) throw new ExtensionError(400, 'Invalid extension request');
  };
  const itemRef = (value: unknown): ExtensionLibraryItemRef => {
    const ref = value as Record<string, unknown> | null;
    if (ref?.kind === 'server' && typeof ref.name === 'string' && Object.keys(ref).length === 2) return { kind: 'server', name: ref.name };
    if (ref?.kind === 'skill' && typeof ref.bundleId === 'string' && Object.keys(ref).length === 2) return { kind: 'skill', bundleId: ref.bundleId };
    throw new ExtensionError(400, 'Invalid extension item');
  };
  const skillLimitsSchema = extensionLibrarySkillSchema.pick({ repositories: true, agents: true, autoApply: true }).optional();
  function readGithubSourceChange(req: Request, sync: boolean) {
    exact(req, sync ? ['bundleId'] : ['bundleId', 'commit', 'trackingBranch', 'limits', 'expectedRevision']);
    const { commit, trackingBranch: branch, expectedRevision } = req.body;
    if (commit !== undefined && (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit))) throw new ExtensionError(400, 'An exact commit is required');
    if (branch !== undefined && (typeof branch !== 'string' || !isValidGitBranchName(branch))) throw new ExtensionError(400, 'Invalid Git tracking branch name');
    if (expectedRevision !== undefined && (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0)) throw new ExtensionError(400, 'Invalid expected revision');
    const limits = skillLimitsSchema.safeParse(req.body.limits);
    if (!limits.success || (limits.data && ['repositories', 'agents', 'autoApply'].some(key => !Object.hasOwn(req.body.limits, key)))) throw new ExtensionError(400, 'Invalid skill limits');
    const { bundleId } = req.body;
    if (typeof bundleId !== 'string' || !bundleId.length || bundleId.length > 128) throw new ExtensionError(400, 'A valid skill bundleId is required');
    return { commit, branch, expectedRevision, limits: limits.data, bundleId };
  }
  const changeGithubSource = (operation: 'sync' | 'update') => handle(async (req, actor) => {
    const sync = operation === 'sync';
    const { commit, branch, expectedRevision, limits, bundleId } = readGithubSourceChange(req, sync);
    const existing = await store.getSkillBundle(actor, bundleId);
    if (!existing) throw new ExtensionError(404, 'Skill bundle unavailable');
    if (existing.source.kind !== 'github') throw new ExtensionError(400, 'A GitHub skill is required');
    if (sync && !existing.source.trackingBranch) {
      throw new ExtensionError(400, 'Only GitHub skills with opt-in branch tracking can be synced');
    }
    const { repository, commit: previousCommit, directory } = existing.source;
    const trackingBranch = sync ? existing.source.trackingBranch : branch;
    if (!sync) await store.assertSkillActive(actor, existing.id);
    const token = await resolveGitHubMetadataToken(req); await verifyGitHubRepositoryAccess(repository, token);
    const [owner, repo] = repository.split('/'); const github = new Octokit({ auth: token, request: { timeout: EXTENSION_LIMITS.timeoutMs } });
    const resolvedCommit = trackingBranch ? (await github.request('GET /repos/{owner}/{repo}/commits/{ref}', { owner, repo, ref: `refs/heads/${trackingBranch}` })).data.sha : commit ?? previousCommit;
    if (trackingBranch && commit !== undefined && resolvedCommit !== commit) throw new ExtensionError(409, 'Branch tip changed. Refresh and retry.');
    if (!/^[0-9a-f]{40}$/.test(resolvedCommit)) throw new ExtensionError(502, 'Git source commit unavailable');
    if (sync && resolvedCommit === previousCommit) {
      // The branch can be back at this commit after the library moved to another bundle.
      await store.assertSkillActive(actor, existing.id);
      return { status: 'up_to_date' as const, commit: resolvedCommit, bundle: existing };
    }
    const files = await fetchGithubSkillFiles(github, { owner, repo, commit: resolvedCommit, directory });
    // Avoid storing a bundle for a sync already known to be stale; the swap rechecks under the library lock.
    await store.assertSkillActive(actor, existing.id);
    const nextBundle = await store.importSkill(actor, files, { kind: 'github', repository, commit: resolvedCommit, directory, ...(trackingBranch ? { trackingBranch } : {}) });
    const library = await store.replaceSkillBundle(actor, existing.id, nextBundle.id, { limits, expectedRevision });
    return { status: 'updated' as const, previousCommit, commit: resolvedCommit, bundle: nextBundle, library };
  });
  return {
    ...createExtensionOAuthRoutes(store, handle, store.environment),
    // The library, the skill bundles it can reference and the operator catalog in one read.
    // Usage names the automations that add items and the profiles migrated items came from.
    list: handle(async (_req, actor) => {
      const library = await store.readLibrary(actor);
      // OAuth connection state is credential state outside the revision: state, who connected and when, granted scopes. Never tokens.
      return { contract: EXTENSION_LIBRARY_CONTRACT, instanceId: await store.instanceId(), library, bundles: await store.listSkillBundles(actor), catalog: await store.catalog.publicEntries(), usage: await extensionLibraryUsage(store, library), oauth: await extensionOAuthInstanceInfo(store, library, store.environment) };
    }),
    // `acknowledgements` names the package servers whose secret variables the administrator confirmed are readable in the task container.
    save: handle(async (req, actor) => { exact(req, ['input', 'secrets', 'expectedRevision', 'acknowledgements']); return { library: await store.saveLibrary(actor, req.body.input, req.body.secrets, req.body.expectedRevision, req.body.acknowledgements) }; }),
    setEnabled: handle(async (req, actor) => { exact(req, ['item', 'enabled']); return { library: await store.setItemEnabled(actor, itemRef(req.body.item), req.body.enabled) }; }),
    replaceSecret: handle(async (req, actor) => { exact(req, ['name', 'secret', 'expectedRevision']); return { library: await store.replaceSecret(actor, req.body.name, req.body.secret, req.body.expectedRevision) }; }),
    history: handle(async (_req, actor) => ({ revisions: await store.history(actor) })),
    // Test connections; an unavailable server carries a short, secret-free `reason`.
    validate: handle(async (req, actor) => {
      exact(req, []);
      const results = await testExtensionConnections(store, actor);
      await store.authorize(actor); return { results };
    }),
    discoverTools: handle(async (req, actor) => {
      exact(req, ['url']);
      if (typeof req.body.url !== 'string') throw new ExtensionError(400, 'HTTPS endpoint required');
      // Discovery never reads saved credentials or accepts a customer token.
      let response: unknown;
      // The same handshake as the gateway, so stateful servers list their tools inside a session that is then ended.
      let session: 'stateful' | 'stateless' | null = null;
      try { const probe = await probeExtensionMcp(req.body.url, undefined, { listTools: true }); response = probe.tools; session = probe.session; }
      catch { throw new ExtensionError(502, 'MCP tool discovery unavailable'); }
      const rpc = response as { jsonrpc?: unknown; id?: unknown; error?: unknown; result?: { tools?: unknown } } | null;
      const tools = rpc?.result?.tools;
      if (rpc?.jsonrpc !== '2.0' || rpc.id !== 2 || rpc.error || !Array.isArray(tools) || tools.length > EXTENSION_LIMITS.tools) throw new ExtensionError(502, 'MCP tool discovery unavailable');
      const names = tools.flatMap(tool => tool && typeof tool === 'object' && typeof tool.name === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(tool.name) ? [tool.name] : []);
      await store.authorize(actor);
      return { tools: [...new Set(names)], session };
    }),
    /** "Check" for a package server: registry metadata only. No package is installed or run. */
    resolvePackage: handle(async (req, actor) => {
      exact(req, ['ecosystem', 'package', 'version', 'bin']);
      const input = extensionPackageCheckSchema.safeParse(req.body);
      if (!input.success) {
        const field = input.error.issues[0]?.path[0];
        throw new ExtensionError(400, field === 'version' ? 'Enter an exact version such as 1.2.3; ranges and tags are not accepted'
          : field === 'package' ? 'Enter a valid package name' : 'Invalid package check request');
      }
      const resolved = input.data.ecosystem === 'pypi' ? await resolvePypiPackage(input.data) : await resolveNpmPackage(input.data, store.environment);
      await store.authorize(actor);
      return { package: { ecosystem: resolved.ecosystem, package: resolved.package, version: resolved.version, integrity: resolved.integrity, bin: resolved.bin, bins: resolved.bins } };
    }),
    githubSource: handle(async (req, actor) => {
      exact(req, ['repository', 'ref']);
      const { repository, ref } = req.body;
      if (typeof repository !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || (ref !== undefined && (typeof ref !== 'string' || !ref.length || ref.length > 256 || Array.from(ref).some(character => character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127)))) throw new ExtensionError(400, 'An authorized repository and branch or tag are required');
      const token = await resolveGitHubMetadataToken(req); await verifyGitHubRepositoryAccess(repository, token);
      const [owner, repo] = repository.split('/'); const github = new Octokit({ auth: token, request: { timeout: EXTENSION_LIMITS.timeoutMs } });
      if (ref !== undefined) {
        const commit = (await github.request('GET /repos/{owner}/{repo}/commits/{ref}', { owner, repo, ref })).data.sha;
        if (!/^[0-9a-f]{40}$/.test(commit)) throw new ExtensionError(502, 'Git source commit unavailable');
        await store.authorize(actor); return { commit };
      }
      const branches = (await github.request('GET /repos/{owner}/{repo}/branches', { owner, repo, per_page: 100 })).data;
      const tags = (await github.request('GET /repos/{owner}/{repo}/tags', { owner, repo, per_page: 100 })).data;
      await store.authorize(actor);
      return { refs: [...branches.map(b => ({ name: b.name, ref: `refs/heads/${b.name}`, kind: 'branch' })), ...tags.map(t => ({ name: t.name, ref: `refs/tags/${t.name}`, kind: 'tag' }))] };
    }),
    importArchive: handle(async (req, actor) => {
      exact(req, ['archive', 'filename']);
      if (typeof req.body.archive !== 'string' || req.body.archive.length > Math.ceil(EXTENSION_LIMITS.archiveBytes / 3) * 4 || typeof req.body.filename !== 'string' || !/^[A-Za-z0-9_.-]{1,100}$/.test(req.body.filename)) throw new ExtensionError(400, 'Invalid skill archive');
      return { bundle: await store.importSkill(actor, readSkillArchive(Buffer.from(req.body.archive, 'base64')), { kind: 'archive', filename: req.body.filename }) };
    }),
    importGithub: handle(async (req, actor) => {
      exact(req, ['repository', 'commit', 'directory', 'trackingBranch']);
      const { repository, commit, directory, trackingBranch } = req.body;
      if (typeof repository !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit) || typeof directory !== 'string') throw new ExtensionError(400, 'An authorized repository, exact commit and relative directory are required');
      if (trackingBranch !== undefined && (typeof trackingBranch !== 'string' || !isValidGitBranchName(trackingBranch))) {
        throw new ExtensionError(400, 'Invalid Git tracking branch name');
      }
      skillPath(directory);
      const token = await resolveGitHubMetadataToken(req); await verifyGitHubRepositoryAccess(repository, token);
      const [owner, repo] = repository.split('/'); const github = new Octokit({ auth: token, request: { timeout: EXTENSION_LIMITS.timeoutMs } });
      const files = await fetchGithubSkillFiles(github, { owner, repo, commit, directory });
      const source: ExtensionSkillBundle['source'] = {
        kind: 'github', repository, commit, directory,
        ...(trackingBranch !== undefined ? { trackingBranch } : {}),
      };
      return { bundle: await store.importSkill(actor, files, source) };
    }),
    syncGithub: changeGithubSource('sync'),
    updateGithubSource: changeGithubSource('update'),
    gateway: (async (req, res) => {
      try {
        const token = req.get('Authorization')?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
        if (!token) throw new ExtensionError(401, 'Extension grant required');
        const result = await extensionGatewayCall(store, token, String(req.params.serverName), req.body);
        if (result === null) { res.status(202).end(); return; }
        res.set('Cache-Control', 'no-store').json(result);
      } catch (error) { res.status(error instanceof ExtensionError ? error.status : 502).json({ error: 'Extension MCP unavailable' }); }
    }) as RequestHandler,
  };
}
