import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { closeConnection } from '@propr/core';
import { inspectImageSource } from '../services/repositoryImageSource.js';

after(closeConnection);
test('Git object walk inspects only the recipe on the exact branch, not the simultaneous PR ref', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'propr-source-objects-'));
  const env = { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' };
  const git = (args: string[], input?: string) => execFileSync('git', args, { cwd, env, input, encoding: 'utf8' }).trimEnd();
  try {
    git(['init', '--bare', '--quiet']);
    const recipe = '# only read, never executed\n';
    function revision(text: string) {
      const file = git(['hash-object', '-w', '--stdin'], text);
      const dir = git(['mktree'], '100644 blob ' + file + '\tDockerfile\n');
      const root = git(['mktree'], '040000 tree ' + dir + '\t.propr\n');
      return { file, root, commit: git(['commit-tree', root, '-m', 'fixture']) };
    }
    const base = revision(recipe); const pr = revision('# untrusted PR version\n');
    git(['update-ref', 'refs/heads/main', base.commit]);
    git(['update-ref', 'refs/pull/42/head', pr.commit]);
    const client = {
      async auth() { return { installationId: 7 }; },
      async graphql(_query: string, p: { id: string; ref: string }) {
        assert.equal(p.id, 'repository-node-15'); assert.equal(p.ref, 'refs/heads/main');
        return { node: { id: p.id, ref: { name: 'main', prefix: 'refs/heads/',
          target: { __typename: 'Commit', oid: git(['show-ref', '--hash', '--verify', p.ref]) } } } };
      },
      async request(route: string, p: Record<string, string>) {
        if (route.endsWith('/installation')) return { data: { id: 7 } };
        if (route.endsWith('{repo}')) return { data: { full_name: 'fixture/repo', node_id: 'repository-node-15', id: 15, default_branch: 'main' } };
        if (route.endsWith('/git/commits/{commit_sha}')) return { data: {
          sha: p.commit_sha, tree: { sha: git(['rev-parse', p.commit_sha + '^{tree}']) },
        } };
        if (route.endsWith('/git/trees/{tree_sha}')) {
          const line = git(['ls-tree', '-l', p.tree_sha]).match(/^(\d+) (\w+) ([a-f0-9]+)\s+(\d+|-)\t(.+)$/)!;
          return { data: { sha: p.tree_sha, truncated: false, tree: [{ mode: line[1], type: line[2], sha: line[3], size: Number(line[4]), path: line[5] }] } };
        }
        assert.equal(route, 'GET /repos/{owner}/{repo}/git/blobs/{file_sha}');
        const bytes = execFileSync('git', ['cat-file', 'blob', p.file_sha], { cwd, env });
        return { data: { sha: p.file_sha, encoding: 'base64', size: bytes.length, content: bytes.toString('base64') } };
      },
    } as unknown as NonNullable<Parameters<typeof inspectImageSource>[2]>;
    const source = await inspectImageSource({ id: 'm', name: 'fixture/repo', enabled: true }, { repositoryId: '15', repositoryNodeId: 'repository-node-15' }, client);
    assert.deepEqual([source.commit, source.tree, source.blob], [base.commit, base.root, base.file]);
    assert.notEqual(source.blob, pr.file);
    assert.equal(source.sourceDigest, createHash('sha256').update(recipe).digest('hex'));
  } finally { rmSync(cwd, { force: true, recursive: true }); }
});
