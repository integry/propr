#!/usr/bin/env node
// Copy the bundled `propr` skill (packages/cli/skill/propr, the files
// `propr skill install` installs) next to the built MCP server module, so the
// built API serves it through the MCP Skills extension without a second
// checked-in copy. Run after `tsc` by the root and API builds.
//
// Usage: node packages/api/scripts/copy-mcp-skill.mjs [repo-root] [dist-dir]
import { cpSync, existsSync, lstatSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** Refuse links and special files: the copy must be the exact regular files of the skill. */
function assertRegularTree(directory) {
  for (const name of readdirSync(directory)) {
    const full = path.join(directory, name);
    const stat = lstatSync(full);
    if (stat.isDirectory()) assertRegularTree(full);
    else if (!stat.isFile()) throw new Error(`unsupported entry in the bundled skill: ${full}`);
  }
}

export function copyMcpSkill(repoRoot = defaultRoot, distDir = path.join(repoRoot, 'dist')) {
  const source = path.join(repoRoot, 'packages', 'cli', 'skill', 'propr');
  const target = path.join(distDir, 'packages', 'api', 'mcp', 'skill', 'propr');
  if (!existsSync(path.join(source, 'SKILL.md'))) throw new Error(`bundled skill is missing: ${source}`);
  assertRegularTree(source);
  rmSync(target, { recursive: true, force: true });
  cpSync(source, target, { recursive: true });
  return target;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [repoRoot, distDir] = process.argv.slice(2);
  const target = copyMcpSkill(repoRoot ? path.resolve(repoRoot) : undefined, distDir ? path.resolve(distDir) : undefined);
  console.log(`Copied the propr skill to ${path.relative(process.cwd(), target) || target}`);
}
