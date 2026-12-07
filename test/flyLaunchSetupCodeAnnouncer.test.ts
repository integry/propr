/**
 * Fly dashboard launch (#4112): the setup code is reprinted every minute
 * until the instance is claimed, so it stays near the end of Fly's Live Logs.
 * Run with: npx tsx --test test/flyLaunchSetupCodeAnnouncer.test.ts
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { createLaunchStore } from '../src/flyLaunch/launchStore.ts';
import { createSetupAccess, formatSetupCode, SETUP_ACCESS_FILE } from '../src/flyLaunch/setupAccess.ts';
import { announceSetupCode, reportClaims, SETUP_CODE_REPRINT_INTERVAL_MS } from '../src/flyLaunch/setupCodeAnnouncer.ts';

const URL = 'https://propr-test.fly.dev';
const CLAIMED = `fly-launch: setup at ${URL}/setup was already claimed by a browser; continue there`;
const dirs: string[] = [];

beforeEach(() => mock.timers.enable({ apis: ['setInterval'] }));
afterEach(() => {
    mock.timers.reset();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshStore() {
    const root = mkdtempSync(join(tmpdir(), 'fly-launch-announce-'));
    dirs.push(root);
    return createLaunchStore(join(root, 'fly-launch'));
}

function banner(code: string): string[] {
    return [
        'fly-launch: ======================================================',
        `fly-launch: ProPR setup code: ${formatSetupCode(code)}`,
        `fly-launch: open ${URL}/setup and enter it to set up this instance.`,
        'fly-launch: ======================================================',
    ];
}

function start(store = freshStore()) {
    const lines: string[] = [];
    let issued: string | null = null;
    const base = createSetupAccess(store);
    const access = { ...base, issueCode: () => (issued = base.issueCode()) };
    const announcer = announceSetupCode({ access, publicUrl: URL, log: line => lines.push(line) });
    return { store, access: base, wizardAccess: reportClaims(base, announcer), announcer, lines, code: issued as string | null };
}

test('the banner is printed at boot and again after each interval with the same code', () => {
    const { lines, code, announcer } = start();
    assert.ok(code);
    assert.deepEqual(lines, banner(code));
    mock.timers.tick(SETUP_CODE_REPRINT_INTERVAL_MS - 1);
    assert.equal(lines.length, 4);
    mock.timers.tick(1);
    assert.deepEqual(lines, [...banner(code), ...banner(code)]);
    mock.timers.tick(SETUP_CODE_REPRINT_INTERVAL_MS);
    assert.deepEqual(lines, [...banner(code), ...banner(code), ...banner(code)]);
    announcer.stop();
});

test('reprinting stops after a successful claim, which is reported once', () => {
    const { lines, code, access } = start();
    assert.ok(code);
    mock.timers.tick(SETUP_CODE_REPRINT_INTERVAL_MS);
    assert.equal(access.claim(code).ok, true);
    mock.timers.tick(SETUP_CODE_REPRINT_INTERVAL_MS);
    assert.deepEqual(lines, [...banner(code), ...banner(code), CLAIMED]);
    mock.timers.tick(SETUP_CODE_REPRINT_INTERVAL_MS * 5);
    assert.deepEqual(lines, [...banner(code), ...banner(code), CLAIMED]);
});

test('a claim between intervals stops reprinting at once and is reported before the wizard finishes', () => {
    const { lines, code, wizardAccess, announcer } = start();
    assert.ok(code);
    const cleared = mock.method(globalThis, 'clearInterval');
    mock.timers.tick(SETUP_CODE_REPRINT_INTERVAL_MS / 2);
    assert.equal(wizardAccess.claim('WRONG-CODE-0000').ok, false);
    assert.deepEqual(lines, banner(code), 'a wrong code changes nothing');
    assert.equal(wizardAccess.claim(code).ok, true);
    assert.deepEqual(lines, [...banner(code), CLAIMED], 'reported right away, not at the next interval');
    assert.equal(cleared.mock.callCount(), 1, 'the reprint timer is cleared');
    // The wizard finishes before the next interval would have fired.
    wizardAccess.close();
    announcer.stop();
    announcer.claimed();
    mock.timers.tick(SETUP_CODE_REPRINT_INTERVAL_MS * 5);
    assert.deepEqual(lines, [...banner(code), CLAIMED]);
    assert.equal(cleared.mock.callCount(), 1);
    cleared.mock.restore();
});

test('a claim through the wizard is reported once even when the interval also sees it', () => {
    const { lines, code, wizardAccess } = start();
    assert.ok(code);
    mock.timers.tick(SETUP_CODE_REPRINT_INTERVAL_MS - 1);
    assert.equal(wizardAccess.claim(code).ok, true);
    assert.equal(wizardAccess.claim(code).ok, false, 'already claimed');
    mock.timers.tick(SETUP_CODE_REPRINT_INTERVAL_MS * 3);
    assert.deepEqual(lines, [...banner(code), CLAIMED]);
});

test('reprinting stops once the wizard closes', () => {
    const { lines, code, announcer } = start();
    assert.ok(code);
    announcer.stop();
    mock.timers.tick(SETUP_CODE_REPRINT_INTERVAL_MS * 5);
    assert.deepEqual(lines, banner(code));
    announcer.stop();
});

test('no code is printed when the instance boots already claimed', () => {
    const store = freshStore();
    const first = createSetupAccess(store);
    assert.equal(first.claim(first.issueCode()!).ok, true);
    const { lines, code } = start(store);
    assert.equal(code, null);
    mock.timers.tick(SETUP_CODE_REPRINT_INTERVAL_MS * 3);
    assert.deepEqual(lines, [CLAIMED]);
    assert.ok(!lines.some(line => line.includes('ProPR setup code')));
});

test('the code is never written to the store; only its hash is persisted', () => {
    const { store, code, announcer } = start();
    assert.ok(code);
    mock.timers.tick(SETUP_CODE_REPRINT_INTERVAL_MS * 3);
    assert.deepEqual(readdirSync(store.dir), [SETUP_ACCESS_FILE]);
    const raw = readFileSync(store.path(SETUP_ACCESS_FILE), 'utf8');
    assert.ok(!raw.includes(code));
    assert.ok(!raw.includes(formatSetupCode(code)));
    assert.deepEqual(Object.keys(JSON.parse(raw)), ['codeHash']);
    announcer.stop();
});

test('a restart issues a new code and the old one no longer claims', () => {
    const store = freshStore();
    const before = start(store);
    before.announcer.stop();
    const after = start(store);
    assert.ok(before.code && after.code);
    assert.notEqual(after.code, before.code);
    assert.equal(after.access.claim(before.code).ok, false);
    mock.timers.tick(SETUP_CODE_REPRINT_INTERVAL_MS);
    assert.deepEqual(after.lines, [...banner(after.code), ...banner(after.code)]);
    after.announcer.stop();
});

test('the reprint timer does not keep the process alive', () => {
    mock.timers.reset();
    const root = mkdtempSync(join(tmpdir(), 'fly-launch-announce-'));
    dirs.push(root);
    const child = spawnSync(process.execPath, ['--import', 'tsx', '-e', `
        import { createLaunchStore } from './src/flyLaunch/launchStore.ts';
        import { createSetupAccess } from './src/flyLaunch/setupAccess.ts';
        import { announceSetupCode } from './src/flyLaunch/setupCodeAnnouncer.ts';
        announceSetupCode({ access: createSetupAccess(createLaunchStore(${JSON.stringify(join(root, 'fly-launch'))})), publicUrl: 'x', log: () => {} });
    `], { encoding: 'utf8', timeout: 20_000 });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
});
