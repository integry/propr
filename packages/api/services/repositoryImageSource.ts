import { createHash } from 'node:crypto';
import { getAuthenticatedOctokit, type RepoToMonitor } from '@propr/core';

const MAX_BYTES = 64 * 1024;
const GIT_SHA = /^[0-9a-f]{40}$/;
const path = '.propr/Dockerfile';

export class ImageSourceError extends Error {
  constructor(public readonly status: number, message: string) { super(message); }
}
function invalid(): never { throw new ImageSourceError(409, 'GitHub could not attest to an exact, bounded regular Dockerfile on the monitored branch.'); }

type Octokit = Awaited<ReturnType<typeof getAuthenticatedOctokit>>;
type GitEntry = { path?: string; type?: string; mode?: string; sha?: string; size?: number };
function integerId(id: unknown): string {
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return invalid();
  return String(id);
}
export interface ImageRepositoryIdentity { repositoryId: string; repositoryNodeId: string }
export function readImageRepositoryIdentity(data: { id: number; node_id: string; full_name: string }, name: string): ImageRepositoryIdentity {
  if (data.full_name.toLowerCase() !== name.toLowerCase() || typeof data.node_id !== 'string' || !data.node_id) return invalid();
  return { repositoryId: integerId(data.id), repositoryNodeId: data.node_id };
}
export function sameImageRepository(a: ImageRepositoryIdentity, b: ImageRepositoryIdentity): boolean {
  return a.repositoryId === b.repositoryId && a.repositoryNodeId === b.repositoryNodeId;
}
function exactEntry(tree: { sha: string; truncated: boolean; tree: GitEntry[] }, sha: string, name: string) {
  if (tree.sha !== sha || tree.truncated !== false) return invalid();
  const matches = tree.tree.filter(e => e.path === name);
  if (!matches.length) throw new ImageSourceError(404, 'No .propr/Dockerfile on the monitored branch.');
  if (matches.length !== 1 || !GIT_SHA.test(matches[0].sha ?? '')) return invalid();
  return matches[0] as GitEntry & { sha: string };
}
function requireRecipeFile(file: GitEntry) {
  if (file.type !== 'blob' || !['100644', '100755'].includes(file.mode ?? '') ||
      !Number.isInteger(file.size) || file.size! < 1 || file.size! > MAX_BYTES) return invalid();
}
function verifyBlob(blob: { sha: string; encoding: string; size: number | null; content: string }, file: GitEntry) {
  if (blob.sha !== file.sha || blob.encoding !== 'base64' || blob.size !== file.size || blob.content.length > 2 * MAX_BYTES) return invalid();
  const encoded = blob.content.replace(/[\r\n]/g, '');
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length !== file.size || bytes.toString('base64') !== encoded ||
      createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex') !== file.sha) return invalid();
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return invalid(); }
  if (text.includes('\0')) return invalid();
  return bytes;
}
export type ImageMonitor = Pick<RepoToMonitor, 'id' | 'name' | 'baseBranch' | 'enabled'>;
export function enabledImageMonitor(rows: readonly ImageMonitor[], id: string): ImageMonitor {
  const matches = rows.filter(r => r.id === id);
  if (matches.length !== 1 || matches[0].enabled !== true) throw new ImageSourceError(409, 'A unique, enabled monitored repository is required.');
  if (!/^[\w.-]+\/[\w.-]+$/.test(matches[0].name) || matches[0].name.split('/').some(s => s === '.' || s === '..')) return invalid();
  return matches[0];
}

/** No contents endpoint, symlink dereference, default/tag fallback, archive, checkout, or running repository code. */
export async function inspectImageSource(monitor: ImageMonitor, userIdentity: ImageRepositoryIdentity, client?: Octokit, capture?: (bytes: Buffer) => void) {
  if (!userIdentity?.repositoryId || !userIdentity.repositoryNodeId) throw new ImageSourceError(403, 'Exact repository read access could not be verified.');
  const api = client ?? await getAuthenticatedOctokit();
  enabledImageMonitor([monitor], monitor.id);
  const [owner, repo] = monitor.name.split('/');
  const args = { owner, repo, request: { signal: AbortSignal.timeout(30_000) } };
  // Native app auth can independently bind the caller's installation to this repository.
  // A relay that cannot attest to that identity is unsupported, not an anonymous/default scope.
  const auth = await api.auth({ type: 'installation' }) as { installationId?: unknown };
  if (typeof auth.installationId !== 'number' || !Number.isSafeInteger(auth.installationId) || auth.installationId <= 0) {
    throw new ImageSourceError(409, 'This GitHub connection does not attest to its installation ID.');
  }
  async function identity() {
    const [metadata, installed] = await Promise.all([
      api.request('GET /repos/{owner}/{repo}', args), api.request('GET /repos/{owner}/{repo}/installation', args),
    ]);
    const metadataIdentity = readImageRepositoryIdentity(metadata.data, monitor.name);
    if (!sameImageRepository(metadataIdentity, userIdentity)) throw new ImageSourceError(403, 'Exact repository read access could not be verified.');
    if (installed.data.id !== auth.installationId || installed.data.suspended_at) return invalid();
    const baseBranch = monitor.baseBranch ?? metadata.data.default_branch;
    if (!baseBranch || baseBranch !== baseBranch.trim() || baseBranch.length > 255 || baseBranch.startsWith('refs/')) return invalid();
    return { ...metadataIdentity, installationId: integerId(installed.data.id), baseBranch };
  }
  const scope = await identity();
  async function head() {
    // Resolve the ref under the immutable GitHub node, not a mutable owner/name.
    // The remaining REST object reads are pinned to the returned immutable commit/tree/blob IDs.
    const { node } = await api.graphql<{ node: null | {
      id: string; ref: null | { name: string; prefix: string; target: { __typename: string; oid?: string } }
    } }>(`query ImageSourceHead($id: ID!, $ref: String!) {
      node(id: $id) { ... on Repository { id ref(qualifiedName: $ref) { prefix name target { __typename oid } } } }
    }`, { id: scope.repositoryNodeId, ref: 'refs/heads/' + scope.baseBranch, request: args.request });
    const ref = node?.ref;
    if (node?.id !== scope.repositoryNodeId || ref?.prefix !== 'refs/heads/' || ref.name !== scope.baseBranch ||
        ref.target.__typename !== 'Commit' || !ref.target.oid || !GIT_SHA.test(ref.target.oid)) return invalid();
    return ref.target.oid;
  }
  const commit = await head();
  const record = (await api.request('GET /repos/{owner}/{repo}/git/commits/{commit_sha}', { ...args, commit_sha: commit })).data;
  if (record.sha !== commit || !GIT_SHA.test(record.tree.sha)) return invalid();
  async function treeEntry(treeSha: string, name: string) {
    return exactEntry((await api.request('GET /repos/{owner}/{repo}/git/trees/{tree_sha}', { ...args, tree_sha: treeSha })).data, treeSha, name);
  }
  const dir = await treeEntry(record.tree.sha, '.propr');
  if (dir.type !== 'tree' || dir.mode !== '040000') return invalid();
  const file = await treeEntry(dir.sha, 'Dockerfile');
  requireRecipeFile(file);
  const blob = (await api.request('GET /repos/{owner}/{repo}/git/blobs/{file_sha}', { ...args, file_sha: file.sha })).data;
  const reviewedBytes = verifyBlob(blob, file);
  const sourceDigest = createHash('sha256').update(reviewedBytes).digest('hex');
  if (JSON.stringify(await identity()) !== JSON.stringify(scope) || await head() !== commit) {
    throw new ImageSourceError(409, 'The monitored branch changed during inspection. Retry.');
  }
  // An unrelated commit on the same branch may preserve exactly the same recipe.
  // No build context, effective base, runner, builder policy or output is approved by this key.
  const sourceKey = createHash('sha256').update(JSON.stringify([
    'propr/image-source-only/v1', monitor.id, scope.repositoryId, scope.repositoryNodeId, scope.installationId, scope.baseBranch, path, sourceDigest,
  ])).digest('hex');
  capture?.(reviewedBytes);
  return { repositoryId: scope.repositoryId, repositoryNodeId: scope.repositoryNodeId, installationId: scope.installationId, baseBranch: scope.baseBranch, monitoredRepositoryId: monitor.id, repository: monitor.name, path, commit,
    tree: record.tree.sha, blob: file.sha, sourceDigest, sourceKey,
    reviewUrl: `https://github.com/${monitor.name}/blob/${commit}/${path}` };
}
