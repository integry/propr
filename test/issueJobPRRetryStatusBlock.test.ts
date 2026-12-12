import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';

/**
 * The API retry is a second way an issue pull request is created. Like normal
 * creation, it must open the pull request with the status block already first
 * in its body, not rely on a later status write to add it.
 */

const BLOCK = '<!-- propr:pr-status -->\n**ProPR** 🔨 Implementing · updated 09:41 UTC\n<!-- /propr:pr-status -->';

let initialBlock: string | null = BLOCK;
const created: Array<Record<string, unknown>> = [];
const blockRequests: string[] = [];
const planLinks: unknown[][] = [];
let duplicate = false;
let linkFails = false;

const octokit = {
    async request(route: string, options: Record<string, unknown>) {
        if (route === 'POST /repos/{owner}/{repo}/pulls') {
            created.push(options);
            if (duplicate) throw Object.assign(new Error('A pull request already exists for this branch'), { status: 422 });
            return { data: { number: 77 } };
        }
        if (route === 'GET /repos/{owner}/{repo}/pulls' && duplicate) {
            assert.equal(options.head, 'integry:issue-12');
            return { data: [{ number: 88 }] };
        }
        throw new Error(`Unexpected route ${route}`);
    },
};

await mock.module('@propr/core', {
    namedExports: {
        getAuthenticatedOctokit: async () => octokit,
        linkPRToPlanIssue: async (...args: unknown[]) => {
            planLinks.push(args);
            if (linkFails) throw new Error('injected projection failure');
        },
        initialPullRequestStatusBlock: async (repository: string) => {
            blockRequests.push(repository);
            return initialBlock;
        },
        initialPullRequestTitle: async (_repository: string, title: string) => `🔨 ${title}`,
    },
});

const { retryPRCreationViaAPI } = await import('../src/jobs/issueJobPRRetry.js');

const logger = { debug() {}, info() {}, warn() {}, error() {} } as never;

function retry(durableDispatchId?: string) {
    return retryPRCreationViaAPI({
        worktreeInfo: { worktreePath: '/tmp/worktree', branchName: 'issue-12' } as never,
        issueRef: { repoOwner: 'integry', repoName: 'propr', number: 12, durableDispatchId } as never,
        repoValidation: { isValid: true, repoData: { defaultBranch: 'main' } } as never,
        correlatedLogger: logger,
    });
}

beforeEach(() => {
    created.length = 0;
    planLinks.length = 0;
    duplicate = false;
    linkFails = false;
    blockRequests.length = 0;
    initialBlock = BLOCK;
});

test('a pull request the API retry creates opens with the status block first in its body', async () => {
    assert.deepEqual(await retry(), { number: 77 });

    assert.equal(created.length, 1);
    assert.deepEqual(blockRequests, ['integry/propr']);
    assert.equal(created[0].body, `${BLOCK}\n\nResolves #12\n\n_PR created via retry mechanism_`);
    assert.equal(created[0].title, '🔨 Fix issue #12');
    assert.deepEqual(planLinks, [['integry/propr', 12, 77]], 'legacy retry unchanged');
});

test('a process that does not maintain the status creates the retry pull request with the body as before', async () => {
    initialBlock = null;
    await retry();

    assert.equal(created[0].body, 'Resolves #12\n\n_PR created via retry mechanism_');
});

test('durable API retry links a new pull request exactly once with its own dispatch scope', async () => {
    assert.deepEqual(await retry('dispatch-original'), { number: 77 });
    assert.deepEqual(planLinks, [['integry/propr', 12, 77, 'dispatch-original']]);
});

test('durable API retry keeps its own scope when it recovers a duplicate pull request', async () => {
    duplicate = true;
    assert.deepEqual(await retry('dispatch-original'), { number: 88 });
    assert.deepEqual(planLinks, [['integry/propr', 12, 88, 'dispatch-original']]);
});

test('losing a scoped link does not hide a recovered pull request from durable settlement', async () => {
    duplicate = true;
    linkFails = true;
    assert.deepEqual(await retry('dispatch-original'), { number: 88 });
    assert.deepEqual(planLinks, [['integry/propr', 12, 88, 'dispatch-original']]);
});
