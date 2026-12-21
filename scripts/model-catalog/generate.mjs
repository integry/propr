// Build public, data-only artifacts from an exact commit (never the working tree).
// Run only in the credential-free build job. No network or provider is needed.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';

export const sources = ['modelCatalogFeed', 'modelCatalogLifecycle', 'modelDefinitions']
  .map(name => `packages/shared/src/${name}.ts`);
// The credential-free build and application run the same v1 parser. These
// inputs do not change bytes, so they are not part of the last-change clock.
export const validationSources = ['modelCatalogValidation', 'antigravityCompatibility', 'openCodeCompatibility',
  'piCompatibility', 'claudeCompatibility', 'piModelDiscovery', 'reasoningLevels']
  .map(name => `packages/shared/src/${name}.ts`);
const sha256 = value => createHash('sha256').update(value).digest('hex');
const git = (cwd, ...args) => execFileSync('git', args, {
  cwd, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
});

// Materialize only the three pure, local projection modules. Reading previous
// protected-main commits is necessary to distinguish a changed model from a
// comment, CLI pin, formatting edit, retry or unrelated application commit.
function projectedAt(cwd, revision, validate = false) {
  const available = git(cwd, 'ls-tree', '-r', '--name-only', revision, '--', ...sources).trim().split('\n');
  if (!available.includes(sources[0])) return null; // before the introduction of feed v1
  if (!sources.every(path => available.includes(path))) throw Error('Incomplete v1 catalog sources');
  const dir = mkdtempSync(join(tmpdir(), 'propr-catalog-source-'));
  try {
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
    for (const path of validate ? [...sources, ...validationSources] : sources) {
      const code = git(cwd, 'show', `${revision}:${path}`);
      writeFileSync(join(dir, path.split('/').at(-1).replace(/\.ts$/, '.js')), stripTypeScriptTypes(code));
    }
    const module = pathToFileURL(join(dir, 'modelCatalogFeed.js')).href;
    const parser = pathToFileURL(join(dir, 'modelCatalogValidation.js')).href;
    return execFileSync(process.execPath, ['--permission', `--allow-fs-read=${dir}`, '--input-type=module',
      '-e', `import { bundledModelCatalog, serializeModelCatalog } from ${JSON.stringify(module)};
        ${validate ? `import { parseModelCatalog } from ${JSON.stringify(parser)};` : ''}
        const catalog = bundledModelCatalog();
        ${validate ? 'parseModelCatalog(catalog);' : ''}
        process.stdout.write(serializeModelCatalog(catalog));`], {
      cwd: dir, env: { TZ: 'UTC', NODE_NO_WARNINGS: '1' }, timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8', maxBuffer: 1024 * 1024,
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export function generateCatalog(cwd, out) {
  const commits = git(cwd, 'log', '--first-parent', '--diff-merges=first-parent', '--format=%H', 'HEAD', '--', ...sources)
    .trim().split('\n').filter(Boolean);
  if (!commits.length) throw Error('No catalog commits');
  const bytes = projectedAt(cwd, 'HEAD', true);
  if (!bytes) throw Error('No catalog defined at HEAD');
  const revision = sha256(bytes);
  let changed = commits[0];
  for (const commit of commits.slice(1)) {
    const earlier = projectedAt(cwd, commit);
    if (earlier === null || sha256(earlier) !== revision) break;
    changed = commit;
  }
  // An artificially shallow root cannot establish when that version was introduced.
  if (git(cwd, 'rev-parse', '--is-shallow-repository').trim() === 'true'
    && !git(cwd, 'rev-list', '--parents', '-1', changed).trim().includes(' ')) {
    throw Error('Fetch full Git history to determine the last model change');
  }
  const changedAt = new Date(git(cwd, 'show', '-s', '--format=%cI', changed).trim()).toISOString();
  const manifest = { schemaVersion: 1, revision, changedAt };
  const path = join(out, 'v1');
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, `catalog-${revision}.json`), bytes);
  writeFileSync(join(path, 'manifest.json'), JSON.stringify(manifest) + '\n');
  return manifest;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) throw Error('Usage: node scripts/model-catalog/generate.mjs OUTPUT_DIRECTORY');
  const manifest = generateCatalog(process.cwd(), resolve(process.argv[2]));
  console.log(`Generated ${manifest.revision} (last changed ${manifest.changedAt})`);
}
