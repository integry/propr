import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test, type TestContext } from 'node:test';
import express from 'express';
import knex, { type Knex } from 'knex';
import { parse as parseYaml } from 'yaml';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SKILLS_EXTENSION_ID, SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import { Client as LegacyClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport as LegacyTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { closeConnection } from '@propr/core';
import type { McpPrincipal } from '../mcp/policy.js';
import { buildMcpServer } from '../mcp/server.js';
import { PROPR_SKILL_URI, bundledSkill, bundledSkillCandidates, loadBundledSkill, resolveBundledSkillDirectory } from '../mcp/skills.js';
import { createToolCatalog, type ToolDeps } from '../mcp/tools.js';
import { copyMcpSkill } from '../scripts/copy-mcp-skill.mjs';

after(() => closeConnection());

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
// The one source of truth: the directory `propr skill install` copies.
const cliSkillDirectory = join(repoRoot, 'packages', 'cli', 'skill', 'propr');

/** Every file of a directory, computed independently of the server and the SDK. */
async function expectedFiles(root: string): Promise<Map<string, Buffer>> {
  const files = new Map<string, Buffer>();
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = join(entry.parentPath, entry.name);
    files.set(relative(root, full).split('\\').join('/'), await readFile(full));
  }
  return files;
}

const sha256 = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

async function expectedManifest(root: string) {
  return [...(await expectedFiles(root))]
    .map(([path, bytes]) => ({ uri: `skill://propr/${path}`, digest: sha256(bytes), size: bytes.byteLength }))
    .sort((a, b) => a.uri.localeCompare(b.uri));
}

function frontmatterOf(markdown: string): Record<string, unknown> {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(markdown);
  assert.ok(match, 'SKILL.md starts with YAML frontmatter');
  return parseYaml(match[1]) as Record<string, unknown>;
}

async function accessLog(): Promise<Knex> {
  const db = knex({ client: 'better-sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
  await db.schema.createTable('mcp_access_log', table => {
    table.increments('id');
    for (const name of ['owner_id', 'grant_id', 'client_id', 'client_name', 'membership_source', 'kind', 'name', 'repository',
      'scope', 'outcome', 'error_code', 'operation_id', 'protocol_version', 'request_id']) table.string(name);
    table.boolean('read_only');
    for (const name of ['occurred_at', 'status', 'duration_ms', 'result_bytes']) table.bigInteger(name);
  });
  return db;
}

/** A grant with no scope at all: the skill needs nothing beyond an authenticated connection. */
const principal = {
  user: { id: 'skill-user', username: 'skill-user' },
  scopes: [],
  authorization: { permissions: [] },
  grant: { id: 'skill-grant', clientId: 'skill-client', clientName: 'Skill test', membershipSource: 'local', repositories: [], scopes: [] },
} as unknown as McpPrincipal;

async function serve(t: TestContext, db: Knex): Promise<URL> {
  const deps = { db, policy: { config: { instanceId: 'skill-instance' } }, taskQueue: {}, redisClient: {}, runtimeBuildQueue: {} } as unknown as ToolDeps;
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
  return new URL(`http://127.0.0.1:${(http.address() as AddressInfo).port}/api/mcp`);
}

const rejectsWithInvalidParams = (promise: Promise<unknown>) =>
  assert.rejects(promise, (error: unknown) => (error as { code?: unknown }).code === -32602);

test('a source checkout serves the CLI skill directory itself', () => {
  assert.equal(resolveBundledSkillDirectory(), cliSkillDirectory);
  assert.ok(bundledSkill, 'the bundled skill loaded');
  assert.equal(bundledSkill.directory, cliSkillDirectory);
});

test('the build copies the CLI skill next to the built MCP server, byte for byte, and the built server serves that copy', async t => {
  const dist = await mkdtemp(join(tmpdir(), 'propr-mcp-skill-dist-'));
  t.after(() => rm(dist, { recursive: true, force: true }));
  const target = copyMcpSkill(repoRoot, dist);
  assert.equal(target, join(dist, 'packages', 'api', 'mcp', 'skill', 'propr'));
  assert.deepEqual(await expectedFiles(target), await expectedFiles(cliSkillDirectory));
  // dist/packages/api/mcp/skills.js resolves its own copy first.
  const directory = resolveBundledSkillDirectory(bundledSkillCandidates(join(dist, 'packages', 'api', 'mcp')));
  assert.equal(directory, target);
  assert.deepEqual((await loadBundledSkill(directory!)).entry, bundledSkill!.entry);
});

test('the propr skill is served through the Skills extension, byte-identical to packages/cli/skill/propr', async t => {
  const db = await accessLog();
  t.after(() => db.destroy());
  const url = await serve(t, db);
  const client = new Client({ name: 'skills-test', version: '1' }, { versionNegotiation: { mode: { pin: '2026-07-28' } } });
  await client.connect(new StreamableHTTPClientTransport(url) as never);
  t.after(() => client.close());

  // AC1: the extension is declared, together with resources; no directoryRead without resources/directory/read.
  const capabilities = client.getServerCapabilities() as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  assert.deepEqual(capabilities.extensions?.[SKILLS_EXTENSION_ID], {});
  assert.ok(capabilities.resources, 'resources capability declared');
  assert.match(client.getInstructions() ?? '', new RegExp(PROPR_SKILL_URI.replaceAll('/', '\\/')));
  assert.match(client.getInstructions() ?? '', /propr skill install/);

  const skills = new SkillsClient(client);
  assert.equal(skills.supported, true);
  assert.equal(skills.directoryRead, false);

  // AC2: skills/list and skills/get, against a manifest computed here from the files on disk.
  const manifest = await expectedManifest(cliSkillDirectory);
  assert.ok(manifest.some(file => file.uri === 'skill://propr/agents/openai.yaml'), 'supporting files are in the manifest');
  const skillMarkdown = await readFile(join(cliSkillDirectory, 'SKILL.md'), 'utf8');
  const listing = await skills.list();
  assert.equal(listing.skills.length, 1);
  const [entry] = listing.skills;
  assert.equal(entry.uri, 'skill://propr/SKILL.md');
  assert.deepEqual(entry.frontmatter, frontmatterOf(skillMarkdown));
  assert.ok(Array.isArray(entry.resources));
  assert.deepEqual([...entry.resources].sort((a, b) => a.uri.localeCompare(b.uri)), manifest);
  const fetched = await skills.get(PROPR_SKILL_URI);
  assert.deepEqual(fetched.skill, entry);
  await rejectsWithInvalidParams(skills.get('skill://unknown/SKILL.md'));
  await rejectsWithInvalidParams(skills.get('skill://propr/agents/openai.yaml'));

  // AC4: the frontmatter name is the final segment of the skill path.
  const skillPath = /^skill:\/\/(.+)\/SKILL\.md$/.exec(entry.uri)?.[1];
  assert.equal(entry.frontmatter.name, skillPath?.split('/').at(-1));
  assert.equal(entry.frontmatter.name, 'propr');

  // AC3: every manifest file reads back as the exact bytes on disk.
  const files = await expectedFiles(cliSkillDirectory);
  for (const file of manifest) {
    const read = await client.readResource({ uri: file.uri });
    assert.equal(read.contents.length, 1);
    const [content] = read.contents;
    assert.equal(content.uri, file.uri);
    const bytes = 'text' in content ? Buffer.from(content.text, 'utf8') : Buffer.from(content.blob, 'base64');
    assert.ok(bytes.equals(files.get(file.uri.slice('skill://propr/'.length))!), `${file.uri} is byte-identical`);
    // The SDK host verifies the same file against the entry's digest and size.
    const verified = await skills.read(entry, file.uri);
    assert.equal(verified.verified, true);
    assert.ok(Buffer.from(verified.bytes).equals(bytes));
  }
  await rejectsWithInvalidParams(client.readResource({ uri: 'skill://propr/missing.md' }));
  await rejectsWithInvalidParams(client.readResource({ uri: 'skill://unknown/SKILL.md' }));

  // Reads are recorded like every other resource read, unknown ones as denied.
  const rows = await db('mcp_access_log').where({ kind: 'resource', name: 'skill' }).orderBy('id');
  assert.equal(rows.filter(row => row.outcome === 'success').length, manifest.length * 2);
  assert.deepEqual(rows.filter(row => row.outcome !== 'success').map(row => [row.status, row.error_code]), [[404, 'NOT_FOUND'], [404, 'NOT_FOUND']]);

  // Clients that do not know the extension see the same resources and prompts as before.
  const resources = await client.listResources();
  assert.equal(resources.resources.length, 6);
  assert.ok(resources.resources.every(resource => !resource.uri.startsWith('skill://')));
  assert.equal((await client.listPrompts()).prompts.length, 8);
  assert.deepEqual((await client.listTools()).tools, []);
});

test('a 2025-11-25 client sees the extension declared and reads the skill with plain resources/read', async t => {
  const db = await accessLog();
  t.after(() => db.destroy());
  const url = await serve(t, db);
  const client = new LegacyClient({ name: 'skills-legacy', version: '1' });
  await client.connect(new LegacyTransport(url) as never);
  t.after(() => client.close());
  const capabilities = client.getServerCapabilities() as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  assert.deepEqual(capabilities.extensions?.[SKILLS_EXTENSION_ID], {});
  assert.match(client.getInstructions() ?? '', /skill:\/\/propr\/SKILL\.md/);
  const read = await client.readResource({ uri: PROPR_SKILL_URI });
  assert.equal((read.contents[0] as { text: string }).text, await readFile(join(cliSkillDirectory, 'SKILL.md'), 'utf8'));
  assert.equal((await client.listResources()).resources.length, 6);
  assert.equal((await client.listPrompts()).prompts.length, 8);
});
