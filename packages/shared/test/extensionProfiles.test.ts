import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isValidGitBranchName } from '../src/extensionProfiles.js';

test('branch names apply leading-dot and .lock rules to every path component', () => {
  for (const branch of ['.hidden', 'feature/.hidden', 'a/.b/c', 'main.lock', 'release.lock/stable', 'a/b.lock/c', 'a/b.lock']) {
    assert.equal(isValidGitBranchName(branch), false, branch);
  }
  for (const branch of ['main', 'feature/visible', 'release/v1.2', 'release.locked/stable', 'team/lock', 'feature./x']) {
    assert.equal(isValidGitBranchName(branch), true, branch);
  }
});
