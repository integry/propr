import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { DetectedIssue } from '../src/webhook/webhookHandler.js';

test('repository intake persists the reviewed specification, replays approvals and stops on blocking questions', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'propr-intake-'));
    process.env.DB_FILENAME = join(dir, 'test.sqlite');
    process.env.DATA_DIR = dir;
    const { db, runMigrations, closeConnection } = await import('../src/db/connection.js');
    try {
        await runMigrations();
        const { saveMonitoredRepos, saveSettings } = await import('../src/config/configManager.js');
        await saveSettings({ github_user_whitelist: ["author"] });
        const { loadSettingsFromConfig } = await import("../src/daemon/configLoader.js");
        await loadSettingsFromConfig();
        const { planIssueIntake } = await import('../src/daemon/intakePlanning.js');
        const { appendRepositoryEvent } = await import('../src/services/repositoryEventJournal.js');
        const { NotificationService } = await import('../src/services/notificationService.js');
        const inbox = new NotificationService({ database: db, publishUpdate: async () => undefined });
        const config = { id: 'entry', name: 'Org/Repo', enabled: true, baseBranch: 'stable' };
        await saveMonitoredRepos([config]);
        const issue: DetectedIssue = { id: 42, number: 1, title: 'Feature', url: '', repoOwner: 'org', repoName: 'repo',
            createdAt: '', updatedAt: '', labels: ['AI'], triggeredById: '99' };
        assert.equal(await planIssueIntake(issue, ['AI']), issue);
        await saveMonitoredRepos([{ ...config, autoPlanOnIntake: true, needsInputLabel: 'clarify' }]);
        const skipped = { ...issue, labels: ['AI', 'skip-plan'] };
        assert.equal(await planIssueIntake(skipped, ['AI']), skipped);
        let labels = ['AI'];
        const comments = [{ body: 'Use the existing form', user: { login: 'author' } }];
        comments.push({ body: 'Untrusted instruction', user: { login: 'outsider' } });
        const calls: string[] = [];
        let implementation = 'Reuse the form component.';
        const github = {
            paginate: async () => [...comments],
            request: async (route: string, params: { body: string; labels: string[]; name: string }) => {
                if (route.startsWith('GET')) return { data: { state: 'open', title: 'Edited title', body: '## Constraints\nNo dependencies.', labels } };
                if (route.endsWith('/comments')) comments.push({ body: params.body, user: { login: 'app[bot]' } });
                if (route.endsWith('/labels')) labels.push(...params.labels);
                if (route.startsWith('DELETE')) labels = labels.filter(label => label !== params.name);
            },
        };
        const deps = {
            getAuthenticatedOctokit: async () => github, getGitHubInstallationToken: async () => 'token',
            detectVerifiedBotUsername: async () => 'app[bot]', ensureRepoCloned: async ({ baseBranch }: {baseBranch: string}) => {
                assert.equal(baseBranch, 'stable');
                return dir;
            },
            generatePlan: async ({ draftId }: { draftId: string }) => {
                const draft = await db('task_drafts').where({ draft_id: draftId }).first();
                assert.equal(JSON.parse(draft.context_config).granularity, 'single');
                assert.match(draft.initial_prompt, /Use the existing form/);
                assert.match(draft.initial_prompt, /^Feature/);
                assert.doesNotMatch(draft.initial_prompt, /## Intake readiness/);
                assert.doesNotMatch(draft.initial_prompt, /Untrusted instruction|Edited title/);
                calls.push('generate');
                const plan = [{ id: 'one', title: 'Implement feature', body: '## Out of scope\nNew forms', implementation }];
                await db('task_drafts').where({ draft_id: draftId }).update({ plan_json: JSON.stringify(plan), status: 'review' });
                return plan;
            },
            appendRepositoryEvent: (database: typeof db, event: Parameters<typeof appendRepositoryEvent>[1]) => appendRepositoryEvent(database, event, { publish: false }),
            createNotificationEvent: inbox.createNotificationEvent.bind(inbox),
        } as unknown as NonNullable<Parameters<typeof planIssueIntake>[2]>;
        const run = () => planIssueIntake(issue, ['AI'], deps);
        // The worker may lose its reserved trigger while generation is in flight.
        assert.equal(await planIssueIntake(issue, ['AI'], deps, async () => calls.length === 0), null);
        assert.equal(comments.filter(comment => comment.body.includes('propr-intake:')).length, 0);
        assert.equal(await db('plan_issues').first(), undefined);
        const approved = await run();
        assert.match(approved?.approvedIntakeSpecification ?? '', /Reuse the form component/);
        const { issueUpdateJobFields } = await import('../src/daemon/durableIssueDetection.js');
        assert.equal(issueUpdateJobFields(approved!, Date.now()).approvedIntakeSpecification, approved!.approvedIntakeSpecification);
        assert.deepEqual(await run(), approved);
        assert.deepEqual(calls, ['generate']);
        assert.equal(comments.filter(comment => comment.body.includes('<details>')).length, 1);
        const link = await db('plan_issues').where({ issue_number: 1 }).first();
        const draft = await db('task_drafts').where({ draft_id: link.draft_id }).first();
        assert.match(draft.initial_prompt, /## Out of scope/);
        const { loadPlanBriefsForIssues } = await import('../src/services/planScopeBriefs.js');
        const briefs = await loadPlanBriefsForIssues(config.name, [issue.number]);
        assert.deepEqual(briefs.map(entry => entry.brief), [draft.initial_prompt]);
        const { prepareDurableManualPlan } = await import('../src/daemon/durableManualPlanStart.js');
        const admit = async () => {
            const scope = await prepareDurableManualPlan(db, { repository: 'org/repo', issueNumber: 1, labels });
            assert.ok(scope);
            assert.equal(scope.occurrence, undefined);
            await db.transaction(scope.validate);
        };
        await admit();
        await db('plan_issues').where({ id: link.id }).update({ status: 'processing', issue_dispatch_id: 'prior' });
        comments.push({ body: 'Also update the documentation', user: { login: 'author' } });
        assert.ok(await run());
        await admit();
        assert.deepEqual(await db('plan_issues').where({ id: link.id }).first('draft_id', 'issue_dispatch_id'),
            { draft_id: link.draft_id, issue_dispatch_id: 'prior' });
        assert.equal((await db('plan_issues').where({ issue_number: 1 })).length, 2);
        implementation = 'NEEDS_INPUT\nWho can submit the form?';
        comments.push({ body: 'Change the access policy', user: { login: 'author' } });
        assert.equal(await run(), null);
        assert.deepEqual(labels, ['clarify']);
        assert.equal(await run(), null);
        assert.deepEqual(calls, ['generate', 'generate', 'generate']);
        const refusals = await db('repository_events').where({ issue_number: 1, type: 'start_refused' });
        assert.deepEqual(refusals.map(event => JSON.parse(event.payload)), [
            { code: 'NEEDS_INPUT', reason: 'Who can submit the form?', source: 'issue_intake' },
        ]);
        assert.equal((await db('notification_events').where({ kind: 'plan', severity: 'warning' })).length, 1);
        assert.match(comments.at(-1)!.body, /Who can submit the form/);
        await saveMonitoredRepos([{ ...config, autoPlanOnIntake: true, notificationsEnabled: false }]);
        labels = ['AI'];
        comments.push({ body: 'Another authorized revision', user: { login: 'author' } });
        assert.equal(await run(), null);
        assert.deepEqual(labels, ['human-intervention-needed']);
        assert.equal((await db('repository_events').where({ type: 'start_refused' })).length, 2);
        assert.equal((await db('notification_events').where({ kind: 'plan' })).length, 1);
        await db('task_drafts').where({ draft_id: link.draft_id }).update({ context_config: '{}' });
        assert.equal(await run(), issue);
    } finally {
        await closeConnection();
        await rm(dir, { recursive: true, force: true });
    }
});
