// Build public, data-only artifacts from an exact commit (never the working tree).
// Run only in the credential-free build job. No network or provider is needed.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';

import { firstParentCommits, historyLimit, manifestByteLimit, modelFeedPrefix, sources, validationSources } from './paths.mjs';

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
      const code = git(cwd, 'cat-file', 'blob', `${revision}:${path}`);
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
  const commits = firstParentCommits((...args) => git(cwd, ...args), 'HEAD', sources);
  if (!commits.length) throw Error('No catalog commits');
  const bytes = projectedAt(cwd, 'HEAD', true);
  if (!bytes) throw Error('No catalog defined at HEAD');
  const revision = sha256(bytes);
  let changed = commits[0];
  const previousRevisions = [];
  const seen = new Set([revision]);
  for (const commit of commits.slice(1)) {
    const earlier = projectedAt(cwd, commit);
    if (earlier === null) break;
    const digest = sha256(earlier);
    if (digest === revision && previousRevisions.length === 0) changed = commit;
    if (seen.has(digest)) continue;
    seen.add(digest);
    previousRevisions.push(digest);
    if (previousRevisions.length === historyLimit) break;
  }
  // An artificially shallow root cannot establish when that version was introduced.
  if (git(cwd, 'rev-parse', '--is-shallow-repository').trim() === 'true'
    && !git(cwd, 'rev-list', '--parents', '-1', changed).trim().includes(' ')) {
    throw Error('Fetch full Git history to determine the last model change');
  }
  const changedAt = new Date(git(cwd, 'show', '--no-patch', '--no-show-signature', '--no-notes', '--no-decorate', '--format=%cI', changed).trim()).toISOString();
  const manifest = { schemaVersion: 1, revision, changedAt, previousRevisions };
  const manifestBytes = JSON.stringify(manifest) + '\n';
  if (Buffer.byteLength(manifestBytes) > manifestByteLimit) throw Error('Oversized catalog manifest');
  const path = join(out, modelFeedPrefix);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, `catalog-${revision}.json`), bytes);
  writeFileSync(join(path, 'manifest.json'), manifestBytes);
  return manifest;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 3) throw Error('Usage: node scripts/model-catalog/generate.mjs OUTPUT_DIRECTORY');
  const manifest = generateCatalog(process.cwd(), resolve(process.argv[2]));
  console.log(`Generated ${manifest.revision} (last changed ${manifest.changedAt})`);
}
