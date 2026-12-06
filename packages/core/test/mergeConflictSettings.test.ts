import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
    DEFAULT_AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS,
    parseAutoResolveMergeConflictsMaxAttempts,
    parseBooleanSetting,
    resolveAutoResolveMergeConflicts,
    resolveAutoResolveMergeConflictsMaxAttempts,
    resolveRepositoryAutoResolveMergeConflictsOverride,
} from '../src/config/mergeConflictSettingsResolution.js';

const repo = (name: string, autoResolveMergeConflicts?: boolean | null) => ({ name, autoResolveMergeConflicts });

test('parses stored booleans, strings and JSON-encoded strings; rejects everything else', () => {
    assert.equal(parseBooleanSetting(true), true);
    assert.equal(parseBooleanSetting(false), false);
    assert.equal(parseBooleanSetting('true'), true);
    assert.equal(parseBooleanSetting('false'), false, 'the string "false" must not read as enabled');
    assert.equal(parseBooleanSetting('"false"'), false);
    assert.equal(parseBooleanSetting(' TRUE '), true);
    assert.equal(parseBooleanSetting(null), null);
    assert.equal(parseBooleanSetting(undefined), null);
    assert.equal(parseBooleanSetting(1), null);
    assert.equal(parseBooleanSetting('yes'), null);
});

test('a repository true overrides an instance false', () => {
    assert.deepEqual(
        resolveAutoResolveMergeConflicts({ repos: [repo('o/r', true)], repository: 'o/r', instanceDefault: false }),
        { enabled: true, source: 'repository', repositoryOverride: true, instanceDefault: false }
    );
});

test('a repository false overrides an instance true', () => {
    assert.deepEqual(
        resolveAutoResolveMergeConflicts({ repos: [repo('o/r', false)], repository: 'o/r', instanceDefault: true }),
        { enabled: false, source: 'repository', repositoryOverride: false, instanceDefault: true }
    );
});

test('an unset, null or legacy repository entry inherits the instance value', () => {
    for (const instanceDefault of [true, false]) {
        for (const entry of [repo('o/r'), repo('o/r', null), { name: 'o/r' }]) {
            assert.deepEqual(
                resolveAutoResolveMergeConflicts({ repos: [entry], repository: 'o/r', instanceDefault }),
                { enabled: instanceDefault, source: 'instance', repositoryOverride: null, instanceDefault }
            );
        }
    }
    assert.equal(resolveAutoResolveMergeConflicts({ repos: [], repository: 'o/r', instanceDefault: undefined }).enabled, false);
    assert.equal(resolveAutoResolveMergeConflicts({ repos: [], repository: 'o/r', instanceDefault: 'false' }).enabled, false);
});

test('repository names match case-insensitively and the override is shared across branch entries', () => {
    const repos = [repo('other/repo', false), repo('Owner/Repo'), repo('owner/repo', true)];
    assert.equal(resolveRepositoryAutoResolveMergeConflictsOverride(repos, 'OWNER/REPO'), true);
    assert.equal(resolveRepositoryAutoResolveMergeConflictsOverride(repos, 'owner/unknown'), null);
});

test('parses auto_resolve_merge_conflicts_max_attempts within 1..50 and falls back to default 3', () => {
    assert.equal(DEFAULT_AUTO_RESOLVE_MERGE_CONFLICTS_MAX_ATTEMPTS, 3);
    assert.equal(parseAutoResolveMergeConflictsMaxAttempts(1), 1);
    assert.equal(parseAutoResolveMergeConflictsMaxAttempts(6), 6);
    assert.equal(parseAutoResolveMergeConflictsMaxAttempts(50), 50);
    assert.equal(parseAutoResolveMergeConflictsMaxAttempts('6'), 6);
    assert.equal(parseAutoResolveMergeConflictsMaxAttempts('"12"'), 12);
    assert.equal(parseAutoResolveMergeConflictsMaxAttempts(' 10 '), 10);

    for (const invalid of [0, -1, 51, 2.5, Number.NaN, true, false, null, undefined, '', '0', '51', 'six', '3.5']) {
        assert.equal(parseAutoResolveMergeConflictsMaxAttempts(invalid), null, `expected invalid for ${String(invalid)}`);
        assert.equal(resolveAutoResolveMergeConflictsMaxAttempts(invalid), 3);
    }

    assert.equal(resolveAutoResolveMergeConflictsMaxAttempts(6), 6);
    assert.equal(resolveAutoResolveMergeConflictsMaxAttempts('8'), 8);
});
