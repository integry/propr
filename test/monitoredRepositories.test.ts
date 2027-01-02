import assert from 'node:assert/strict';
import { after, test } from 'node:test';

process.env.PROPR_DEMO_MODE = 'true';

const {
    getCancelCiDuringFollowupWorkflowsForRepository,
    isAutoCiFollowupEnabledForRepository,
    isAutoUltrafixOnOpenEnabledForRepository,
    isMonitoredRepository,
} = await import('../packages/core/src/daemon/configLoader.js');
const { closeConnection } = await import('../packages/core/src/db/connection.js');

after(async () => {
    await closeConnection();
});

test('repository matching is case-insensitive and empty configuration fails closed', () => {
    assert.equal(isMonitoredRepository('Owner/Repo', ['owner/repo']), true);
    assert.equal(isMonitoredRepository('owner/other', ['owner/repo']), false);
    assert.equal(isMonitoredRepository('owner/repo', []), false);
});

test('automatic CI follow-up aggregates duplicate branch configurations independent of order', async () => {
    const disabledBranch = {
        id: 'repo-main',
        name: 'owner/repo',
        enabled: true,
        baseBranch: 'main',
        autoFollowupOnFailedCi: false,
    };
    const enabledBranch = {
        id: 'repo-release',
        name: 'OWNER/REPO',
        enabled: true,
        baseBranch: 'release',
        autoFollowupOnFailedCi: true,
    };

    assert.equal(await isAutoCiFollowupEnabledForRepository(
        'owner',
        'repo',
        async () => [disabledBranch, enabledBranch],
    ), true);
    assert.equal(await isAutoCiFollowupEnabledForRepository(
        'owner',
        'repo',
        async () => [enabledBranch, disabledBranch],
    ), true);
});

test('the selected follow-up CI cancellation workflows are read across the branch entries of a repository', async () => {
    const withoutSelection = { id: 'repo-main', name: 'owner/repo', enabled: true, baseBranch: 'main' };
    const withSelection = {
        id: 'repo-release',
        name: 'OWNER/REPO',
        enabled: true,
        baseBranch: 'release',
        cancelCiDuringFollowup: true,
        cancelCiDuringFollowupWorkflows: [' pr-build-check.yml ', 'PR-BUILD-CHECK.YML', 'Full Test Suite', ''],
    };
    const otherRepository = { id: 'other', name: 'owner/other', enabled: true, cancelCiDuringFollowupWorkflows: ['deploy.yml'] };

    assert.deepEqual(
        await getCancelCiDuringFollowupWorkflowsForRepository('owner', 'repo', async () => [withoutSelection, withSelection, otherRepository] as never),
        ['pr-build-check.yml', 'Full Test Suite'],
    );
    // A repository that selected nothing selects nothing, which cancels nothing.
    assert.deepEqual(
        await getCancelCiDuringFollowupWorkflowsForRepository('owner', 'repo', async () => [withoutSelection] as never),
        [],
    );
    // An unreadable configuration is not an empty selection: it must be reported
    // as unreadable so the caller skips cancellation instead of falling back.
    assert.equal(
        await getCancelCiDuringFollowupWorkflowsForRepository('owner', 'repo', async () => { throw new Error('database is down'); }),
        null,
    );
});


test('automatic Ultrafix opt-in must be read fresh and belong to an enabled monitored entry', async () => {
    const base = { name: 'acme/repo', id: 'one', enabled: true };
    assert.equal(await isAutoUltrafixOnOpenEnabledForRepository('Acme', 'Repo', async options => {
        assert.deepEqual(options, { fresh: true });
        return [{ ...base, autoUltrafixOnOpen: true }];
    }), true);
    assert.equal(await isAutoUltrafixOnOpenEnabledForRepository('acme', 'repo', async () => [{ ...base, enabled: false, autoUltrafixOnOpen: true }, { ...base, id: 'two' }]), false);
    assert.equal(await isAutoUltrafixOnOpenEnabledForRepository('acme', 'repo', async () => [base]), false);
    assert.equal(await isAutoUltrafixOnOpenEnabledForRepository('acme', 'repo', async () => { throw new Error('unreadable persisted configuration'); }), false);
});
