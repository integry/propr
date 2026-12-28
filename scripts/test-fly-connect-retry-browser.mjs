/** Offline Chromium regression for the real Fly wizard's callback → clean page → same-origin form. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '@playwright/test';
import { createLaunchStore } from '../src/flyLaunch/launchStore.ts';
import { createSetupAccess, SETUP_CLAIM_COOKIE } from '../src/flyLaunch/setupAccess.ts';
import { createSetupWizard } from '../src/flyLaunch/setupWizard.ts';

const dir = await mkdtemp(join(tmpdir(), 'propr-fly-browser-'));
const origin = 'https://fixture.fly.dev';
const store = createLaunchStore(dir), access = createSetupAccess(store);
const claim = access.claim(access.issueCode());
assert.ok(claim.ok);
const wizard = createSetupWizard({ store, access, publicUrl: origin, hostedGates: { proof: 'enabled', enroll: 'enabled' },
    fetcher: async () => { throw new Error('unexpected service request'); } });
const server = createServer((req, res) => void wizard.handle(req, res).catch(() => res.writeHead(500).end()));
server.listen(0, '127.0.0.1');
await once(server, 'listening');
let browser;
try {
    browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
        args: ['--disable-background-networking', '--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND'] });
    const ctx = await browser.newContext({ serviceWorkers: 'block' });
    await ctx.addCookies([{ name: SETUP_CLAIM_COOKIE, value: claim.token, domain: 'fixture.fly.dev',
        path: '/setup', secure: true, httpOnly: true, sameSite: 'Lax' }]);
    let submitted;
    // Do not resolve or contact either public host. Feed the browser actual
    // wizard headers/HTML from loopback and intercept the final redirect.
    await ctx.route('**/*', async route => {
        const req = route.request(), url = new URL(req.url());
        if (url.origin !== origin) { await route.abort(); return; }
        const headers = await req.allHeaders();
        delete headers.host;
        const response = await fetch('http://127.0.0.1:' + server.address().port + url.pathname + url.search, {
            method: req.method(), body: req.postDataBuffer() || undefined, headers, redirect: 'manual',
        });
        if (req.method() === 'POST' && url.pathname === '/setup/connect/hosted') {
            submitted = { origin: headers.origin, status: response.status, location: response.headers.get('location') };
            // Observe the wizard's real response, then stop before navigating the third-party redirect.
            await response.body?.cancel();
            await route.fulfill({ contentType: 'text/html', body: '<h1>Offline handoff captured</h1>' });
            return;
        }
        await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers),
            body: Buffer.from(await response.arrayBuffer()) });
    });
    const page = await ctx.newPage();
    const bad = await page.goto(origin + '/setup/enroll/callback?state=expired&code=fixture');
    assert.equal(bad.status(), 400);
    assert.equal(await bad.headerValue('referrer-policy'), 'no-referrer');
    assert.equal(await page.locator('form').count(), 0);
    await page.getByRole('link', {name:'Back to setup'}).click();
    assert.equal(page.url(), origin + '/setup');
    await page.getByRole('button', {name:'Enroll this instance with ProPR Connect'}).click();
    await page.getByRole('heading', {name:'Offline handoff captured'}).waitFor();
    assert.equal(submitted.origin, origin);
    assert.equal(submitted.status, 303);
    const handoff = new URL(submitted.location);
    assert.equal(handoff.origin, 'https://connect.propr.dev');
    assert.equal(handoff.pathname, '/instance-enroll');
    console.log('PASS: Chrome retries from a clean setup page with the exact same-origin POST; no external traffic.');
} finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
}
