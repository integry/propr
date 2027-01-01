/**
 * Hosted Lite: ProPR hosting issues the setup code and the Machine gets only
 * its SHA-256 (PROPR_FLY_SETUP_CODE_SHA256). No code is generated or printed,
 * and the claim works as with a printed code.
 * Run with: npx tsx --test test/flyLaunchIssuedSetupCode.test.ts
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { createLaunchStore } from '../src/flyLaunch/launchStore.ts';
import { createSetupAccess, formatSetupCode, issuedSetupCodeDigest, SETUP_ACCESS_FILE } from '../src/flyLaunch/setupAccess.ts';
import { announceIssuedSetupCode, claimedSetupMessage, issuedSetupMessage, reportClaims } from '../src/flyLaunch/setupCodeAnnouncer.ts';
import { claimedElsewherePage, claimPage } from '../src/flyLaunch/setupPages.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function freshStore() {
    const root = mkdtempSync(join(tmpdir(), 'fly-launch-issued-'));
    dirs.push(root);
    return createLaunchStore(join(root, 'fly-launch'));
}

const CODE = 'K7QX2MZ9PA4T';
const DIGEST = createHash('sha256').update(CODE).digest('hex');

test('the issued digest is read from the environment and a malformed one stops the boot', () => {
    assert.equal(issuedSetupCodeDigest({}), undefined);
    assert.equal(issuedSetupCodeDigest({ PROPR_FLY_SETUP_CODE_SHA256: DIGEST }), DIGEST);
    assert.equal(issuedSetupCodeDigest({ PROPR_FLY_SETUP_CODE_SHA256: ` ${DIGEST}\n` }), DIGEST);
    for (const bad of ['', '  ', '\t\r\n', DIGEST.toUpperCase(), DIGEST.slice(1), `${DIGEST}0`, CODE]) {
        assert.throws(() => issuedSetupCodeDigest({ PROPR_FLY_SETUP_CODE_SHA256: bad }), /64 lowercase hex/);
        assert.throws(() => createSetupAccess(freshStore(), { issuedCodeSha256: bad }), /64 lowercase hex/);
    }
});

test('the issued code claims the instance once; no code is generated', () => {
    const store = freshStore();
    const access = createSetupAccess(store, { issuedCodeSha256: DIGEST });
    assert.throws(() => access.issueCode(), /issued by ProPR hosting/);
    assert.equal(access.armIssuedCode(), true);
    assert.deepEqual(store.readJson(SETUP_ACCESS_FILE), { codeHash: DIGEST });
    assert.deepEqual(access.claim('AAAA-AAAA-AAAA'), { ok: false, reason: 'invalid_code' });
    const claim = access.claim(formatSetupCode(CODE).toLowerCase());
    assert.equal(claim.ok, true);
    assert.ok(claim.ok && access.isClaimant(claim.token));
    assert.ok(!readFileSync(store.path(SETUP_ACCESS_FILE), 'utf8').includes(DIGEST));
    // The claim survives a restart: the digest is not armed again and the code stays spent.
    const restarted = createSetupAccess(store, { issuedCodeSha256: DIGEST });
    assert.equal(restarted.armIssuedCode(), false);
    assert.deepEqual(restarted.claim(CODE), { ok: false, reason: 'already_claimed' });
});

test('the same code keeps working across boots until it is claimed', () => {
    const store = freshStore();
    assert.equal(createSetupAccess(store, { issuedCodeSha256: DIGEST }).armIssuedCode(), true);
    const access = createSetupAccess(store, { issuedCodeSha256: DIGEST });
    assert.equal(access.armIssuedCode(), true);
    assert.equal(access.claim(CODE).ok, true);
});

test('without a digest, arming is refused', () => {
    assert.throws(() => createSetupAccess(freshStore()).armIssuedCode(), /no issued setup code digest/);
});

test('the announcer never logs the code and reports a claim once', () => {
    const logs: string[] = [];
    const access = createSetupAccess(freshStore(), { issuedCodeSha256: DIGEST });
    const announcer = announceIssuedSetupCode({ access, publicUrl: 'https://propr-lite-abc.fly.dev', log: line => logs.push(line) });
    assert.deepEqual(logs, [issuedSetupMessage('https://propr-lite-abc.fly.dev')]);
    const reporting = reportClaims(access, announcer);
    assert.equal(reporting.claim(CODE).ok, true);
    announcer.claimed();
    announcer.stop();
    assert.deepEqual(logs.slice(1), [claimedSetupMessage('https://propr-lite-abc.fly.dev')]);
    assert.ok(logs.every(line => !line.includes(CODE) && !line.includes(formatSetupCode(CODE)) && !line.includes(DIGEST)));

    const again: string[] = [];
    announceIssuedSetupCode({ access, publicUrl: 'https://propr-lite-abc.fly.dev', log: line => again.push(line) });
    assert.deepEqual(again, [claimedSetupMessage('https://propr-lite-abc.fly.dev')]);
});

test('the wizard pages point to the ProPR account, not the logs', () => {
    const instance = { host: 'propr-lite-abc.fly.dev', app: 'propr-lite-abc', issuedSetupCode: true };
    const claim = claimPage(instance);
    assert.match(claim, /setup code shown in your ProPR account/);
    assert.doesNotMatch(claim, /Machine's logs|Live Logs|fly logs/);
    const elsewhere = claimedElsewherePage(instance);
    assert.doesNotMatch(elsewhere, /fly ssh|from the logs/);
    // The printed-code pages are unchanged.
    assert.match(claimPage({ host: 'x.fly.dev', app: 'x' }), /from this Machine's logs/);
    assert.match(claimedElsewherePage({ host: 'x.fly.dev' }), /fly ssh console/);
});
