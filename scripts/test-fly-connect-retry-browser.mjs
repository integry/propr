/** Offline Chromium regression for the real Fly wizard's callback → clean page → same-origin form. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '@playwright/test';
import { createLaunchStore } from '../src/flyLaunch/launchStore.ts';
import { createSetupAccess, SETUP_CLAIM_COOKIE } from '../src/flyLaunch/setupAccess.ts';
import { createSetupWizard } from '../src/flyLaunch/setupWizard.ts';

const dir = await mkdtemp(join(tmpdir(), 'propr-fly-browser-'));
const host = 'a'.repeat(63) + '.fly.dev';
const origin = 'https://' + host;
const pairingPath = '/setup/connect/hosted';
const connect = 'https://connect.propr.dev';
const store = createLaunchStore(dir), access = createSetupAccess(store);
const claim = access.claim(access.issueCode());
assert.ok(claim.ok);
let serviceCalls = 0;
const wizard = createSetupWizard({ store, access, publicUrl: origin, hostedGates: { proof: 'enabled', enroll: 'enabled' },
    fetcher: async () => { serviceCalls++; throw new Error('unexpected service request'); } });
let server, browser;
try {
    // Serve HTTPS directly so Chromium follows the real POST/303/GET, including the
    // redirect that Playwright would not route again after a synthetic route.fulfill().
    const key = join(dir, 'fixture.key'), cert = join(dir, 'fixture.crt');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
        '-subj', '/CN=localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    const certificate = await readFile(cert);
    const spki = createPublicKey(certificate).export({ type: 'spki', format: 'der' });
    const fixtureKey = createHash('sha256').update(spki).digest('base64');
    const submissions = [];
    server = createServer({ key: await readFile(key), cert: certificate }, (req, res) => {
        if (req.method === 'POST' && req.url === pairingPath) {
            submissions.push(req.headers.origin);
        }
        void wizard.handle(req, res).catch(() => res.writeHead(500).end());
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
        args: ['--disable-background-networking', '--no-proxy-server', `--ignore-certificate-errors-spki-list=${fixtureKey}`,
            `--host-resolver-rules=MAP ${host} 127.0.0.1:${server.address().port}, MAP * ~NOTFOUND`] });
    const ctx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 320, height: 800 } });
    await ctx.addCookies([{ name: SETUP_CLAIM_COOKIE, value: claim.token, domain: host,
        path: '/setup', secure: true, httpOnly: true, sameSite: 'Lax' }]);
    let handoffRequest;
    await ctx.route('**/*', async route => {
        const req = route.request(), url = new URL(req.url());
        if (url.origin === origin) return route.continue();
        if (url.origin === connect && url.pathname === '/instance-enroll' && req.method() === 'GET') {
            handoffRequest = { url: req.url(), referer: await req.headerValue('referer') };
            return route.fulfill({ contentType: 'text/html', body: '<h1>Offline consent stub</h1>' });
        }
        return route.abort();
    });
    const page = await ctx.newPage();
    const bad = await page.goto(origin + '/setup/enroll/callback?state=expired&code=fixture');
    assert.equal(bad.status(), 400);
    assert.equal(await bad.headerValue('referrer-policy'), 'no-referrer');
    assert.equal(await page.locator('form').count(), 0);
    await page.getByRole('link', {name:'Back to setup'}).click();
    assert.equal(page.url(), origin + '/setup');
    const [redirect] = await Promise.all([
        page.waitForResponse(r => r.url() === origin + pairingPath && r.request().method() === 'POST'),
        page.getByRole('button', { name: 'Enroll this instance with ProPR Connect' }).click(),
    ]);
    const code = page.locator('#hosted-pairing-code');
    await code.waitFor();
    assert.deepEqual(submissions, [origin]);
    assert.equal(redirect.status(), 303);
    assert.equal(await redirect.headerValue('location'), pairingPath);
    assert.equal(page.url(), origin + pairingPath);
    assert.equal(await page.locator('.card strong').first().innerText(), host);
    assert.deepEqual(await page.evaluate(() => [document.documentElement.clientWidth, document.documentElement.scrollWidth]),
        [320, 320], 'long instance name must fit without horizontal scrolling');

    const link = page.getByRole('link', { name: /Open ProPR Connect/ });
    const handoff = new URL(await link.getAttribute('href'));
    assert.equal(handoff.origin, connect);
    assert.equal(handoff.pathname, '/instance-enroll');
    assert.deepEqual([...handoff.searchParams.keys()].sort(), ['code_challenge', 'code_challenge_method', 'origin', 'state']);
    assert.equal(handoff.searchParams.get('origin'), origin);
    assert.equal(handoff.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(handoff.searchParams.get('state'));
    const challenge = handoff.searchParams.get('code_challenge');
    assert.match(challenge, /^[A-Za-z0-9_-]{43}$/);
    const digits = String(createHash('sha256').update(challenge).digest().readUInt32BE(0) % 1_000_000).padStart(6, '0');
    assert.equal(await code.innerText(), digits);
    await page.reload();
    assert.equal(await code.innerText(), digits);
    assert.equal(await link.getAttribute('href'), handoff.href);
    assert.equal(handoffRequest, undefined, 'consent must wait for an explicit click');

    const [popup] = await Promise.all([ctx.waitForEvent('page'), link.click()]);
    await popup.getByRole('heading', { name: 'Offline consent stub' }).waitFor();
    assert.deepEqual(handoffRequest, { url: handoff.href, referer: null });
    assert.equal(await popup.evaluate(() => window.opener === null), true);
    assert.equal(page.url(), origin + pairingPath);
    await ctx.clearCookies();
    assert.equal((await page.reload()).status(), 403);
    assert.equal(await code.count(), 0);
    assert.equal(await link.count(), 0);
    assert.equal(serviceCalls, 0);
    console.log('PASS: Chrome followed the same-origin retry, refreshed the mobile pairing page, and opened isolated consent offline.');
} finally {
    await browser?.close();
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
}
