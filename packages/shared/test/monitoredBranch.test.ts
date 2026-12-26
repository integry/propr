import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchesMonitoredBranch, selectMonitoredBranch, trimGitBranchInput } from '../src/monitoredBranch.js';

test('monitored branch selection does not conflate legal Unicode whitespace with ASCII padding', () => {
  const entries = [{ name: 'owner/repo', baseBranch: 'main' }, { name: 'owner/repo', baseBranch: 'main\u00a0' }, { name: 'owner/repo', baseBranch: '\u00a0' }, { name: 'owner/repo' }];
  for (const entry of entries.slice(0, 3)) {
    assert.equal(selectMonitoredBranch(entries, 'OWNER/REPO', entry.baseBranch), entry);
  }
  assert.equal(matchesMonitoredBranch(entries[0], 'owner/repo', ' main '), true);
  assert.equal(matchesMonitoredBranch(entries[0], 'owner/repo', 'main\u00a0'), false);
  assert.equal(selectMonitoredBranch(entries, 'owner/repo', ':default'), entries[3]);
  assert.throws(() => selectMonitoredBranch(entries, 'owner/repo', '   '), /must not be empty/);
});


test('branch input removes only ASCII edge padding in a single bounded scan', () => {
  const padding = ' \t\n\v\f\r'.repeat(64);
  assert.equal(trimGitBranchInput(''), '');
  assert.equal(trimGitBranchInput(padding), '');
  for (const branch of ['main', 'main\u00a0', '\u00a0', '\u2028inside', 'main\ufeff']) {
    assert.equal(trimGitBranchInput(branch), branch);
    assert.equal(trimGitBranchInput(`${padding}${branch}${padding}`), branch);
  }
  assert.equal(trimGitBranchInput(' main \u00a0 '), 'main \u00a0', 'interior ASCII space remains for ref validation');
  assert.equal(trimGitBranchInput(' main\tbranch '), 'main\tbranch');
});
