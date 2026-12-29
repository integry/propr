import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { closeConnection, VISUAL_PREVIEW_SLOT } from '@propr/core';
import type { ClaudeCodeResponse, UnprocessedComment } from '@propr/core';
import { formatGitHubActor } from '@propr/shared';
import { buildBlockedCompletionComment, buildCompletionComment } from '../src/jobs/prCompletionComment.js';
import { buildCommitMessage } from '../src/jobs/prCommentJobUtils.js';

after(async () => {
    await closeConnection();
});

test('keeps the visual preview slot in a preview-only follow-up without a commit', async () => {
    const comments: UnprocessedComment[] = [{
        id: 5527365804,
        body: 'Try showing the preview again',
        author: 'integry',
        createdAt: new Date().toISOString(),
    }];
    const localPreviewPath = '/tmp/git-processor/worktrees/integry/propr/pr-2091/.propr/previews/goal-details-delete-desktop.png';
    const localManifestPath = '/tmp/git-processor/worktrees/integry/propr/pr-2091/.propr/previews/manifest.json';
    const summary = [
        'Preview capture succeeded using Chromium.',
        `- [View goal details preview](<${localPreviewPath}>)`,
        `- [Preview manifest](<${localManifestPath}>)`,
        '- UI production build passed.',
    ].join('\n');
    const result: ClaudeCodeResponse = {
        success: true,
        executionTime: 1000,
        output: null,
        logs: '',
        exitCode: 0,
        finalResult: null,
        modifiedFiles: [],
        commitMessage: null,
        summary,
    };

    const comment = await buildCompletionComment(null, comments, {
        changesSummary: summary,
        commitMessage: '',
        llm: 'gpt-5.6-sol',
        authorsText: '@integry',
        visualPreviewSection: VISUAL_PREVIEW_SLOT,
        taskUrl: 'https://propr.example/tasks?task=preview-only',
    }, result);

    assert.match(comment, /Preview capture succeeded using Chromium/);
    assert.match(comment, /UI production build passed/);
    assert.match(comment, /Visual preview results are included below/);
    assert.match(comment, new RegExp(VISUAL_PREVIEW_SLOT));
    assert.doesNotMatch(comment, /\.propr\/previews\//);
    assert.ok(comment.split('\n')[0].includes('href="https://propr.example/tasks?task=preview-only"'));
    assert.equal(comment.split('https://propr.example/tasks?task=preview-only').length - 1, 1);
    assert.match(comment, /alt="View task"/);
    assert.ok(comment.indexOf('<picture>') < comment.indexOf('<!-- propr:work-evidence'));
});

test('omits agent-side commit housekeeping from a committed follow-up report', async () => {
    const comments: UnprocessedComment[] = [{
        id: 5700144815,
        body: '/fix',
        author: 'integry',
        createdAt: new Date().toISOString(),
    }, {
        id: 5700144816,
        body: '/fix',
        author: 'propr-dev[bot]',
        createdAt: new Date().toISOString(),
    }];
    const authorsText = comments.map(comment => formatGitHubActor(comment.author)).join(', ');
    const summary = [
        'Implemented F2–F5 only.',
        'Updated [example](/home/node/workspace/src/example.ts#L5-L8) and checked [logs](/tmp/run.log).',
        '',
        'Validation: 61 focused tests passed.',
        '[View Task Execution](https://propr.example/tasks/related) has background.',
        'No commits or preview files created.',
    ].join('\n');
    const result: ClaudeCodeResponse = {
        success: true,
        executionTime: 1000,
        output: null,
        logs: '',
        exitCode: 0,
        finalResult: null,
        modifiedFiles: ['src/example.ts'],
        commitMessage: null,
        summary,
    };

    const commitMessage = buildCommitMessage({
        changesSummary: summary,
        unprocessedComments: comments,
        pullRequestNumber: 2435,
        claudeResult: result,
        llm: 'gpt-6-astra',
        authorsText,
    });
    const comment = await buildCompletionComment({ commitHash: '8ce976cca544' }, comments, {
        changesSummary: summary,
        commitMessage,
        llm: 'gpt-6-astra',
        authorsText,
        undoContext: { repoOwner: 'contributor', repoName: 'fork', prNumber: 2435, branchName: 'fix/ci', instructionCommentId: 5700144815 },
        workspaceLinks: { repoOwner: 'contributor', repoName: 'fork', headSha: '8ce976cca544' },
        taskUrl: 'https://propr.example/tasks?task=committed',
    }, result);

    assert.match(comment, /Applied the requested follow-up changes.*8ce976c/);
    assert.ok(comment.includes('- Comment 1 by @integry (ID: 5700144815✓)'));
    assert.ok(comment.includes('- Comment 2 by [propr-dev](https://github.com/apps/propr-dev) (ID: 5700144816✓)'));
    assert.ok(comment.includes('* **Requested By:** @integry, [propr-dev](https://github.com/apps/propr-dev)'));
    assert.match(comment, /Implemented F2–F5 only/);
    assert.ok(comment.includes('[example](https://github.com/contributor/fork/blob/8ce976cca544/src/example.ts#L5-L8) and checked `logs`.'));
    assert.match(comment, /61 focused tests passed/);
    assert.ok(comment.includes('[View Task Execution](https://propr.example/tasks/related) has background.'));
    assert.match(comment, /\[Undo Changes\]\(https?:\/\/[^)]+\/revert\?[^)]+commit=8ce976cca544/);
    assert.doesNotMatch(commitMessage, /No commits|uncommitted/i);
    assert.doesNotMatch(comment, /No commits|uncommitted/i);
    assert.ok(comment.split('\n')[0].includes('href="https://propr.example/tasks?task=committed"'));
    assert.equal(comment.split('https://propr.example/tasks?task=committed').length - 1, 1);
    assert.match(comment, /alt="View task"/);
    assert.ok(comment.indexOf('<picture>') < comment.indexOf('<!-- propr:work-evidence'));
});

test('names the findings and the suggestions a fix run addressed', async () => {
    const comments: UnprocessedComment[] = [{
        id: 5700144816,
        body: '/fix F20 S3 S5',
        author: 'integry',
        createdAt: new Date().toISOString(),
    }];
    const result: ClaudeCodeResponse = {
        success: true,
        executionTime: 1000,
        output: null,
        logs: '',
        exitCode: 0,
        finalResult: null,
        modifiedFiles: ['src/config.ts'],
        commitMessage: null,
        summary: 'Rejected stale revisions and extracted the retry helper.',
    };

    const comment = await buildCompletionComment({ commitHash: 'abcdef1234567890' }, comments, {
        changesSummary: result.summary!,
        commitMessage: 'fix: reject stale revisions',
        llm: 'claude-opus-5',
        authorsText: '@integry',
        consumedReviewCommentIds: [960],
        addressedFeedback: { findingIds: ['F20'], suggestionIds: ['S3', 'S5'] },
    }, result);

    // Blocking and optional work stay visually separate in the receipt.
    assert.match(comment, /> Addressed finding F20 · suggestions S3, S5/);
});

test('omits the addressed line when a run addressed no review record', async () => {
    const comments: UnprocessedComment[] = [{
        id: 5700144817,
        body: 'Please tidy the helper',
        author: 'integry',
        createdAt: new Date().toISOString(),
    }];
    const result: ClaudeCodeResponse = {
        success: true,
        executionTime: 1000,
        output: null,
        logs: '',
        exitCode: 0,
        finalResult: null,
        modifiedFiles: ['src/config.ts'],
        commitMessage: null,
        summary: 'Tidied the helper.',
    };

    const comment = await buildCompletionComment({ commitHash: 'abcdef1234567890' }, comments, {
        changesSummary: result.summary!,
        commitMessage: 'chore: tidy the helper',
        llm: 'claude-opus-5',
        authorsText: '@integry',
        addressedFeedback: { findingIds: [], suggestionIds: [] },
    }, result);

    assert.doesNotMatch(comment, /> Addressed/);
});

test('repository validation survives conversation-summary selection and no-change completion comments', async () => {
    const { generateCompletionComment } = await import('@propr/core');
    const result: ClaudeCodeResponse = {
        success: true, executionTime: 1000, output: null, logs: '', modifiedFiles: [], commitMessage: null,
        summary: 'Implemented the change.',
        conversationLog: [{ type: 'assistant', message: { content: [{ type: 'text', text: '## Summary of Changes\n\nA preferred conversation summary.' }] } }] as ClaudeCodeResponse['conversationLog'],
        repositoryValidation: '### Repository validation\n\n- npm test: Passed\n- npm run lint: Failed (exit 1)',
    };
    const context = { changesSummary: 'Implemented the change.', commitMessage: 'Fix behavior', llm: 'test', authorsText: '@example' };
    const committed = await buildCompletionComment({ commitHash: 'abcdef1234567', filesChanged: 1, message: 'Fix behavior' } as never, [], context, result);
    const unchanged = await buildCompletionComment(null, [], context, result);
    const issue = await generateCompletionComment(result, { number: 2660, repoOwner: 'example', repoName: 'workflow' });
    assert.match(committed, /preferred conversation summary/);
    for (const comment of [committed, unchanged, issue]) {
        assert.match(comment, /npm test: Passed/);
        assert.match(comment, /npm run lint: Failed \(exit 1\)/);
    }
});

test('blocked follow-ups keep the action above the explanation and omit unsafe task destinations', async () => {
    const run: ClaudeCodeResponse = { success: true, executionTime: 1000, output: null, logs: '', modifiedFiles: [], commitMessage: null };
    const blocked = { explanation: 'Missing required artifact.', uncommittedFiles: [] };
    const context = { llm: 'test', authorsText: '@example' };
    const safe = 'https://propr.example/tasks/blocked';
    const render = (taskUrl?: string) => buildBlockedCompletionComment([], blocked, { ...context, taskUrl }, run);
    const body = await render(safe);
    assert.ok(body.split('\n')[0].includes(`href="${safe}"`));
    assert.equal(body.split(safe).length - 1, 1);
    assert.ok(body.includes('## What Blocked the Run'));
    assert.equal(await render('https://propr.example/tasks/new'), await render());
});
