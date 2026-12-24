import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatGitHubActor } from '../src/githubActor.js';

test('links GitHub App bots to their app pages and mentions users', () => {
    assert.equal(formatGitHubActor('propr-dev[bot]'), '[propr-dev](https://github.com/apps/propr-dev)');
    assert.equal(formatGitHubActor('github-actions[bot]'), '[github-actions](https://github.com/apps/github-actions)');
    assert.equal(formatGitHubActor('integry'), '@integry');
});

test('synthetic plugin authors are attributed without GitHub mentions', () => {
    assert.equal(formatGitHubActor('plugin:slack'), 'plugin:slack');
});
