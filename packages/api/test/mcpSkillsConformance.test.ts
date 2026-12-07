import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import express from 'express';
import knex from 'knex';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { closeConnection } from '@propr/core';
import type { McpPrincipal } from '../mcp/policy.js';
import { buildMcpServer } from '../mcp/server.js';
import { createToolCatalog, type ToolDeps } from '../mcp/tools.js';

// The official MCP conformance scenarios for the Skills extension (SEP-2640),
// from the pinned @modelcontextprotocol/conformance dev dependency, run
// against the real server on a loopback port. Nothing is fetched at test time:
// the scenarios discover the served skill dynamically and talk only to it.

after(() => closeConnection());

const cli = fileURLToPath(new URL('../../../node_modules/@modelcontextprotocol/conformance/dist/index.js', import.meta.url));

/** Every server-side scenario of the extension in the pinned package. */
const SCENARIOS = ['sep-2640-skills-enumeration', 'sep-2640-skills-manifest', 'sep-2640-skills-directory'];

function run(args: string[]): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, output }));
  });
}

test('the official SEP-2640 server conformance scenarios pass against the MCP endpoint', async t => {
  const listed = await run(['list']);
  assert.equal(listed.code, 0, listed.output);
  for (const scenario of SCENARIOS) assert.match(listed.output, new RegExp(`\\b${scenario}\\b`), `${scenario} is in the pinned conformance package`);
  // A new server scenario in a later package version has to be added above.
  const known = [...listed.output.matchAll(/\bsep-2640-skills-[a-z-]+/g)].map(match => match[0]);
  assert.deepEqual([...new Set(known)].sort(), [...SCENARIOS].sort());

  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  t.after(() => db.destroy());
  const deps = { db, policy: { config: { instanceId: 'conformance-instance' } } } as unknown as ToolDeps;
  const principal = {
    user: { id: 'conformance-user', username: 'conformance-user' }, scopes: [], authorization: { permissions: [] },
    grant: { id: 'conformance-grant', clientId: 'conformance', clientName: 'Conformance', membershipSource: 'local', repositories: [], scopes: [] },
  } as unknown as McpPrincipal;
  const catalog = createToolCatalog(deps);
  const app = express();
  app.use(express.json());
  app.all('/api/mcp', async (req, res) => {
    const handler = createMcpHandler(() => buildMcpServer(principal, deps, catalog), { legacy: 'stateless' });
    try { await toNodeHandler(handler)(req, res, req.body); } finally { await handler.close(); }
  });
  const http = createServer(app);
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    http.closeAllConnections();
    await new Promise<void>(resolve => http.close(() => resolve()));
  });
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/api/mcp`;

  for (const scenario of SCENARIOS) {
    const result = await run(['server', '--url', url, '--scenario', scenario, '--timeout', '20000']);
    assert.equal(result.code, 0, `${scenario}:\n${result.output}`);
    assert.match(result.output, /Passed: \d+\/\d+, 0 failed/, `${scenario}:\n${result.output}`);
    assert.doesNotMatch(result.output, /\bFAILURE\b/, `${scenario}:\n${result.output}`);
  }
});
