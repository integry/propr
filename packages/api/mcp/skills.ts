import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ResourceNotFoundError, type McpServer } from '@modelcontextprotocol/server';
import { SkillsExtension, skillEntry, type Skill, type SkillReadResult } from '@modelcontextprotocol/server/ext/skills';
import { McpError } from './config.js';
import type { McpPrincipal } from './policy.js';
import type { ToolDeps } from './tools.js';
import { withMcpSurface } from './accessLog.js';

/**
 * The bundled `propr` operator skill, served through the MCP Skills extension
 * (SEP-2640, `io.modelcontextprotocol/skills`). The files are the ones
 * `propr skill install` copies: `packages/cli/skill/propr`, copied next to
 * this module by the API build (see packages/api/scripts/copy-mcp-skill.mjs).
 */
export const PROPR_SKILL_NAME = 'propr';
export const PROPR_SKILL_URI = `skill://${PROPR_SKILL_NAME}/SKILL.md`;

export interface BundledSkill {
  directory: string;
  entry: Skill;
  /** Each manifest URI mapped to the exact bytes on disk. */
  files: ReadonlyMap<string, { bytes: Uint8Array; mimeType?: string }>;
}

/**
 * The built API carries its own copy (`dist/packages/api/mcp/skill/propr`);
 * a source checkout run through tsx reads the CLI's directory directly.
 */
export function bundledSkillCandidates(moduleDir = dirname(fileURLToPath(import.meta.url))): string[] {
  return [join(moduleDir, 'skill', PROPR_SKILL_NAME), resolve(moduleDir, '..', '..', 'cli', 'skill', PROPR_SKILL_NAME)];
}

export function resolveBundledSkillDirectory(candidates = bundledSkillCandidates()): string | null {
  return candidates.find(candidate => existsSync(join(candidate, 'SKILL.md'))) ?? null;
}

/** Every regular file under `root`, keyed by its `/`-separated relative path. Links and special files are refused. */
export function readSkillTree(root: string): Record<string, Uint8Array> {
  const files: Record<string, Uint8Array> = {};
  const visit = (directory: string, prefix: string): void => {
    for (const item of readdirSync(directory).sort()) {
      const relative = prefix ? `${prefix}/${item}` : item;
      const full = join(directory, item);
      const stat = lstatSync(full);
      if (stat.isDirectory()) visit(full, relative);
      else if (stat.isFile()) files[relative] = new Uint8Array(readFileSync(full));
      else throw new Error(`unsupported entry in the bundled skill: ${relative}`);
    }
  };
  visit(root, '');
  return files;
}

const MIME_TYPES: Record<string, string> = { md: 'text/markdown', yaml: 'application/yaml', yml: 'application/yaml', json: 'application/json', txt: 'text/plain' };

function mimeTypeOf(path: string): string | undefined {
  const extension = /\.([^./]+)$/.exec(path)?.[1]?.toLowerCase();
  return extension ? MIME_TYPES[extension] : undefined;
}

/** Load the skill directory and build its entry (frontmatter and digest manifest) with the SDK. */
export async function loadBundledSkill(directory: string): Promise<BundledSkill> {
  const tree = readSkillTree(directory);
  const entry = await skillEntry(PROPR_SKILL_NAME, tree);
  if (entry.uri !== PROPR_SKILL_URI) throw new Error(`bundled skill is served at ${entry.uri}, expected ${PROPR_SKILL_URI}`);
  const files = new Map(Object.entries(tree).map(([path, bytes]) => [`skill://${PROPR_SKILL_NAME}/${path}`, { bytes, mimeType: mimeTypeOf(path) }]));
  return { directory, entry, files };
}

async function loadAtStartup(): Promise<BundledSkill | null> {
  const directory = resolveBundledSkillDirectory();
  if (!directory) {
    console.warn('[mcp] The bundled propr skill is missing; the MCP skills extension is not served.');
    return null;
  }
  try {
    return await loadBundledSkill(directory);
  } catch (error) {
    console.warn('[mcp] The bundled propr skill could not be loaded; the MCP skills extension is not served:', error instanceof Error ? error.message : error);
    return null;
  }
}

/** Loaded once per process: the content never varies by grant or instance. */
export const bundledSkill: BundledSkill | null = await loadAtStartup();

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Text when the bytes round-trip through UTF-8 exactly, so the client's digest of the text matches; otherwise a blob. */
function readResult(file: { bytes: Uint8Array; mimeType?: string }): SkillReadResult {
  const mime = file.mimeType ? { mimeType: file.mimeType } : {};
  try {
    const text = utf8.decode(file.bytes);
    if (Buffer.from(text, 'utf8').equals(file.bytes)) return { text, ...mime };
  } catch {
    // Not UTF-8: sent as a base64 blob.
  }
  return { bytes: file.bytes, ...mime };
}

const SKILL_ACCESS_NAME = 'skill';

/**
 * Serve `skill` on `server` through the SDK's Skills extension: `skills/list`,
 * `skills/get`, the `skill://` resource template for `resources/read`, and the
 * capability declaration. No `listResources`, so `resources/list` is unchanged,
 * and no `readDirectory`, so `directoryRead` is not declared. Every
 * authenticated grant sees it; the content holds no instance data.
 */
export function attachBundledSkill(server: McpServer, skill: BundledSkill, principal: McpPrincipal, deps: Pick<ToolDeps, 'db'>): void {
  const served = (uri: string): boolean => uri === skill.entry.uri;
  new SkillsExtension({
    source: {
      list: async () => ({ skills: [skill.entry] }),
      get: async uri => served(uri) ? skill.entry : undefined,
      read: async uri => {
        try {
          // One access row per read, like every other resource.
          return await withMcpSurface(deps.db, principal, { kind: 'resource', name: SKILL_ACCESS_NAME }, async () => {
            const file = skill.files.get(uri);
            if (!file) throw new McpError('NOT_FOUND', 'Skill file not found.', 404);
            return readResult(file);
          });
        } catch (error) {
          // -32602, as the extension and resources/read require for an unknown URI.
          if (error instanceof McpError && error.code === 'NOT_FOUND') throw new ResourceNotFoundError(uri);
          throw error;
        }
      },
    },
  }).attach(server);
}
