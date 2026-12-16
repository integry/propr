import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { UnrecoverableError } from 'bullmq';
import pino from 'pino';
import { ReviewModelResolutionError, UnknownAgentAliasError, closeConnection } from '@propr/core';
import { handleDispatchFailure } from '../src/jobs/issueDispatchFailure.js';

after(closeConnection);

test('a failed GitHub notice does not retry an invalid issue dispatch', async (t) => {
    type Context = Parameters<typeof handleDispatchFailure>[1];
    type Deps = Parameters<typeof handleDispatchFailure>[2];
    for (const error of [new UnknownAgentAliasError('missing-agent'), new ReviewModelResolutionError(['missing-model'])]) {
        const post = t.mock.fn(async () => { throw new Error('simulated GitHub notice outage'); });
        const octokit = {
            request: async (route: string) => {
                if (route.startsWith('GET ')) return { data: [] };
                assert.match(route, /^POST /);
                return post();
            },
        } as unknown as Context['octokit'];
        const recordDispatchFailure = t.mock.fn(async (_id: string, _message: string) => {});
        const context = {
            job: { id: 'dispatch', attemptsMade: 0, opts: { attempts: 3 } } as Context['job'],
            issueRef: { repoOwner: 'test-owner', repoName: 'test-repo', number: 7 } as Context['issueRef'],
            submission: { id: 'submission' } as Context['submission'],
            octokit,
            log: pino({ level: 'silent' }),
        };
        await assert.rejects(handleDispatchFailure(error, context, { recordDispatchFailure } as Deps), (terminal) => {
            assert.ok(terminal instanceof UnrecoverableError);
            assert.match(terminal.message, /No agent with alias|ProPR did not start work/);
            assert.deepEqual(recordDispatchFailure.mock.calls.map(call => call.arguments), [['submission', terminal.message]]);
            return true;
        });
        assert.equal(post.mock.callCount(), 1);
    }
});
