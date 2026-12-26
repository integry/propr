import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import type { Octokit } from '@octokit/core';
import { closeConnection } from '@propr/core';
import { proveQueuedImageSource } from '../services/repositoryImageBuildSourceProof.js';
import { inspectImageSource } from '../services/repositoryImageSource.js';
import { github, monitor, userIdentity } from './repositoryImageSourceFixtures.js';

after(closeConnection);
test('fresh queued proof uses the original user OAuth grant and immutable repository identity before and after the install-token read', async () => {
  const approved = await inspectImageSource(monitor, userIdentity, github().client);
  for (const mode of ['valid','missing','wrong-user','not-whitelisted','wrong-repo','second-revoked','branch-drift','second-replacement'] as const) {
    let calls = 0, installs = 0;
    const run = proveQueuedImageSource('13', monitor, approved, {
      resolveGrant: async id => {
        assert.equal(id, '13'); calls++;
        return mode === 'missing' || (mode === 'second-revoked' && calls === 2) ? { status: 'reauth_required' } : { status: 'active', accessToken: 'synthetic-only' };
      },
      createClient: token => {
        assert.equal(token, 'synthetic-only');
        return { async request(endpoint: string) {
          if (endpoint === 'GET /user') return { data: { id: mode === 'wrong-user' ? 99 : 13, login: 'fixture' } };
          assert.equal(endpoint, 'GET /repos/{owner}/{repo}');
          return { data: { id: mode === 'wrong-repo' || (mode === 'second-replacement' && calls === 2) ? 99 : 12, node_id: 'node-repo', full_name: 'lab/demo' } };
        } } as unknown as Octokit;
      },
      isAllowed: () => mode !== 'not-whitelisted',
      inspect: async (m, identity) => {
        installs++;
        assert.deepEqual(identity, userIdentity);
        return inspectImageSource(m, identity, github(mode === 'branch-drift' ? { content: Buffer.from('new recipe') } : {}).client);
      },
    });
    if (mode === 'valid') {
      await run; assert.equal(calls, 2); assert.equal(installs, 1);
    } else {
      await assert.rejects(run, { status: 409, message: 'The queued repository source can no longer be authorized.' });
      if (['missing','wrong-user','not-whitelisted','wrong-repo'].includes(mode)) assert.equal(installs, 0);
    }
  }
});
