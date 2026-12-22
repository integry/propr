// Shared by main's full-diff gate, source projection and the pre-promotion
// freshness check. Unlike GitHub's native paths filter, git sees all files.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Wire limits mirrored in the shared application parser and covered by tests.
export const modelFeedPrefix = 'models/v1';
export const manifestByteLimit = 4096;
export const historyLimit = 32;
const shared = names => names.map(name => `packages/shared/src/${name}.ts`);
export const sources = shared(['modelCatalogFeed', 'modelCatalogLifecycle', 'modelDefinitions']);
// Policy/validation changes are rechecked but don't change model timestamps.
export const validationSources = shared(['modelCatalogValidation']);
export const inputs = [...sources, ...validationSources, 'scripts/model-catalog', '.github/workflows/model-catalog.yml'];

// Use revision plumbing, not log: --diff-merges=first-parent can add patch
// text to "git log --format=%H" when a workflow builds a synthetic PR merge.
export function firstParentCommits(git, ref, paths, limit) {
  const max = limit === undefined ? [] : [`--max-count=${limit}`];
  const commits = git('rev-list', '--first-parent', ...max, ref, '--', ...paths).trim().split('\n').filter(Boolean);
  if (commits.some(commit => !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(commit))) {
    throw Error('Invalid object ID in catalog history');
  }
  return commits;
}

export function buildRequired({ cwd, event, before, head }) {
  if (event !== 'push') return true; // manual dispatch and path-filtered PR checks
  if (!/^[a-f0-9]{40}$/.test(head ?? '')) throw Error('Invalid run commit');
  if (!/^[a-f0-9]{40}$/.test(before ?? '') || /^0+$/.test(before)) return true;
  const git = (...args) => spawnSync('git', args, { cwd, stdio: 'ignore' }).status;
  // A replaced or newly created main might not contain the previous object.
  // Never suppress a possible change on an incomplete comparison.
  if (git('cat-file','-e',before+'^{commit}') !== 0) return true;
  const status = git('diff','--no-ext-diff','--no-renames','--quiet',before,head,'--',...inputs);
  if (status !== 0 && status !== 1) throw Error('Could not compare catalog inputs');
  return status === 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { GITHUB_EVENT_NAME: event, CATALOG_BEFORE: before, GITHUB_SHA: head } = process.env;
  console.log(buildRequired({ cwd: process.cwd(), event, before, head }));
}
