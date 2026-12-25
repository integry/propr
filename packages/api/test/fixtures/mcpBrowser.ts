import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import type express from 'express';
import { chromium, type BrowserContext, type Page } from 'playwright';

export async function listenHttpsFixture(t: TestContext, app: ReturnType<typeof express>, tls: { key: Buffer; cert: Buffer }) {
  const server = createServer(tls, app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  return `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

export async function restrictFixtureRequests(context: BrowserContext, origins: string[]) {
  await context.route('**/*', route => origins.includes(new URL(route.request().url()).origin)
    ? route.continue() : route.abort('blockedbyclient'));
}

export async function waitForCallback(page: Page, callback: string, timeout?: number) {
  // Playwright routing does not intercept every request in a redirect chain.
  // Require the real registered callback document, not a synthetic route or
  // a Chromium error page that happens to have the expected URL.
  const expected = new URL(callback);
  await page.waitForURL(url => url.origin === expected.origin && url.pathname === expected.pathname,
    { waitUntil: 'domcontentloaded', timeout });
  await page.getByRole('heading', { name: 'OAuth test callback', exact: true }).waitFor({ state: 'visible', timeout });
  return new URL(page.url()).searchParams;
}

export async function launchConsentBrowser() {
  // Like the Dot consent fixture, CI must use the installed Playwright
  // revision rather than silently substitute a different system browser.
  const executablePath = process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true' ? undefined
    : process.env.CHROMIUM_PATH || (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
  if (executablePath) assert.ok(existsSync(executablePath), 'Chromium executable not found: check CHROMIUM_PATH');
  return chromium.launch({ executablePath, args: ['--no-sandbox'] });
}
