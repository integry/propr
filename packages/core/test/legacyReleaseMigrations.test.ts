import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { LEGACY_RELEASE_VERSIONS, legacyReleaseMigrations } from '../src/db/legacyReleaseMigrations.js';

/**
 * #4118 (F34): a rollback to a release published before releases recorded
 * their own migrations is judged against what that release ships, from this
 * list. It must be exactly what each release tag ships.
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const MIGRATIONS = 'packages/core/src/db/migrations';

function git(...args: string[]): string | null {
    try {
        return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
        return null;
    }
}

test('the list names releases, each with its migrations sorted, and no other version', () => {
    assert.ok(LEGACY_RELEASE_VERSIONS.includes('0.9.4'));
    for (const version of LEGACY_RELEASE_VERSIONS) {
        const shipped = legacyReleaseMigrations(version) as string[];
        assert.deepEqual(shipped, [...shipped].sort(), version);
        assert.equal(new Set(shipped).size, shipped.length, version);
    }
    for (const version of ['0.8.4', '0.10.0', '', 'latest']) assert.equal(legacyReleaseMigrations(version), null, version);
    // A copy: changing it changes nothing a later rollback reads.
    legacyReleaseMigrations('0.9.4')?.pop();
    assert.equal(legacyReleaseMigrations('0.9.4')?.length, 124);
});

test('every migration a listed release ships still ships: none was ever removed', () => {
    const current = new Set(readdirSync(path.join(repoRoot, MIGRATIONS)));
    for (const version of LEGACY_RELEASE_VERSIONS) {
        assert.deepEqual((legacyReleaseMigrations(version) as string[]).filter(name => !current.has(name)), [], version);
    }
});

test('each listed release ships exactly what its release tag has, and every tagged release without its own record is listed', (t) => {
    const tags = (git('tag', '--list', 'v*') ?? '').split('\n').map(tag => tag.trim()).filter(tag => /^v\d+\.\d+\.\d+$/.test(tag));
    if (tags.length === 0) {
        t.skip('no release tags in this checkout');
        return;
    }
    let compared = 0;
    for (const tag of tags) {
        const version = tag.slice(1);
        const snapshotSource = git('show', `${tag}:packages/core/src/db/databaseSnapshot.ts`);
        // A release that records its own migrations on the volume needs no entry.
        if (snapshotSource?.includes('migration-inventories.json')) continue;
        const listing = git('ls-tree', '--name-only', `${tag}:${MIGRATIONS}`);
        if (listing === null) continue;
        assert.deepEqual(legacyReleaseMigrations(version), listing.split('\n').filter(Boolean).sort(), tag);
        compared += 1;
    }
    if (compared === 0) t.skip('no tagged release without its own record in this checkout');
});
