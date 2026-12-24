import test from 'node:test';
import assert from 'node:assert/strict';
import type { PluginSettingValues } from '@propr/shared';
import { jiraApiHttp } from '../src/plugins/jiraApiHttp.js';
import type { PluginHttpTransportRequest } from '../src/plugins/pluginHttp.js';

const site = 'https://acme.atlassian.net';
const id = 'f73c924c-b0dd-45df-9186-a2dd7a36684d';
const gateway = 'https://api.atlassian.com/ex/jira/' + id;
function harness(discovery: unknown = { cloudId: id }, providerStatus = 200) {
  const settings = { siteUrl: site, tokenMode: 'scoped' };
  const current: PluginSettingValues = { ...settings };
  const calls: PluginHttpTransportRequest[] = [];
  let reads = 0;
  const route = jiraApiHttp(settings, async () => current);
  const fetch = route('api-token')({
    outboundHosts: ['api.atlassian.com'], credentialUse: 'basic', credential: async () => { reads++; return 'user:fake-secret-value'; },
    lookup: async () => [{ address: '104.192.141.1', family: 4 }],
    transport: async request => {
      calls.push(request);
      const discoveryRequest = request.url.pathname === '/_edge/tenant_info';
      return { status: discoveryRequest ? 200 : providerStatus, headers: {}, body: Buffer.from(JSON.stringify(discoveryRequest ? discovery : {})) };
    },
  });
  return { calls, current, fetch, reads: () => reads };
}

test('scoped reads, comments and transitions use only the correct site’s gateway; no caller headers or body reach discovery', async () => {
  const h = harness();
  const routes = [
    ['GET', 'issue/42?fields=status'], ['GET', 'issue/42/transitions'], ['GET', 'project/PRJ/statuses'],
    ['POST', 'issue/42/comment'], ['POST', 'issue/42/transitions'],
  ] as const;
  for (const [method, suffix] of routes) {
    await h.fetch(site + '/rest/api/3/' + suffix, { method, headers: { 'x-synthetic': 'for-api' }, ...(method === 'POST' && { json: { example: true } }) });
    const last = h.calls.at(-1)!;
    assert.equal(last.url.href, gateway + '/rest/api/3/' + suffix);
    assert.equal(last.headers.authorization, 'Basic ' + Buffer.from('user:fake-secret-value').toString('base64'));
    assert.equal(last.method, method);
    assert.equal(last.headers['x-synthetic'], 'for-api');
  }
  assert.equal(h.calls.length, 1 + routes.length);
  assert.deepEqual([h.calls[0].url.href, h.calls[0].method, h.calls[0].headers, h.calls[0].body], [site + '/_edge/tenant_info', 'GET', { accept: 'application/json' }, undefined]);
});

test('missing/malformed cloud ID or an unsupported operation sends no credential', async () => {
  for (const value of [null, {}, { cloudId: 12 }, { cloudId: 'not-a-uuid' }]) {
    const h = harness(value);
    await assert.rejects(h.fetch(site + '/rest/api/3/issue/42'), /valid cloud ID/);
    assert.equal(h.calls.length, 1); assert.equal(h.reads(), 0);
  }
  const h = harness();
  for (const input of ['https://other.atlassian.net/rest/api/3/issue/42', gateway + '/rest/api/3/issue/42', site + '/rest/api/3/myself']) {
    await assert.rejects(h.fetch(input), /supported Jira operation/);
  }
  await assert.rejects(h.fetch(site + '/rest/api/3/project/search', { method: 'POST' }), /supported Jira operation/);
  assert.equal(h.calls.length, 0); assert.equal(h.reads(), 0);
});

test('provider refusal never falls back; changes of site or token mode stop existing routes', async () => {
  for (const status of [301, 401, 403, 429]) {
    const h = harness({ cloudId: id }, status);
    assert.equal((await h.fetch(site + '/rest/api/3/issue/42')).status, status);
    assert.deepEqual(h.calls.map(r => [r.url.hostname, !!r.headers.authorization]), [['acme.atlassian.net', false], ['api.atlassian.com', true]]);
    for (const changed of [{ siteUrl: site, tokenMode: 'classic' }, { siteUrl: 'https://another.atlassian.net', tokenMode: 'scoped' }]) {
      Object.assign(h.current, changed);
      await assert.rejects(h.fetch(site + '/rest/api/3/issue/42'), /site or token type changed/);
      assert.equal(h.calls.length, 2);
    }
  }
});

test('the gateway is unavailable to anonymous and unrelated connections, to classic tokens, and without the manifest declaration', async () => {
  for (const tokenMode of ['classic', 'scoped']) {
    const settings = { siteUrl: site, tokenMode };
    const create = jiraApiHttp(settings, async () => settings);
    const options = { outboundHosts: ['acme.atlassian.net', 'api.atlassian.com'], credentialUse: 'basic' as const };
    for (const name of [undefined, 'webhook-secret', ...(tokenMode === 'classic' ? ['api-token'] : [])]) {
      await assert.rejects(create(name)(options)(gateway + '/rest/api/3/issue/42'), /outbound hosts/);
    }
    if (tokenMode === 'scoped') assert.throws(() => create('api-token')({ ...options, outboundHosts: ['acme.atlassian.net'] }), /not declared/);
  }
});
