import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasIdentityCredentialMount } from '../packages/core/src/services/agentTankBundledMounts.js';

test('shipped same-path provider and managed credential binds prove the effective staged file mount', () => {
  const bind = (source: string, destination = source) => ({ Type: 'bind', Source: source, Destination: destination });
  const root = '/home/staging/.propr/agent-credentials';
  const standard = [bind('/home/staging/.codex'), bind(root), bind('/home/staging/.local/share/opencode')];
  assert.equal(hasIdentityCredentialMount('/home/staging/.codex/auth.json', standard), true);
  assert.equal(hasIdentityCredentialMount(root + '/work/.claude/.credentials.json', standard), true);
  assert.equal(hasIdentityCredentialMount('/home/staging/.local/share/opencode/auth.json', standard), true);
  assert.equal(hasIdentityCredentialMount('/home/staging/.codex-copy/auth.json', standard), false);
  assert.equal(hasIdentityCredentialMount('/home/staging/.codex/auth.json', [bind('/srv/other', '/home/staging/.codex')]), false);
  assert.equal(hasIdentityCredentialMount(root + '/work/.claude/.credentials.json',
    [...standard, bind('/srv/different-login', root + '/work')]), false);
  assert.equal(hasIdentityCredentialMount(root + '/work/.claude/.credentials.json',
    [...standard, { Type: 'volume', Destination: root + '/work/.claude' }]), false);
});
