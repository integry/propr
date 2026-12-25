import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  requiredNestedPackages,
  stageAppRuntimeDependencies,
} from '../scripts/stage-app-runtime-dependencies.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..');
const dockerfile = fs.readFileSync(path.join(repoRoot, 'docker/Dockerfile.app.prod'), 'utf8');
const repoLock = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'));

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

function writePackage(dir, name, main = 'index.js', source = `module.exports = ${JSON.stringify(name)};\n`) {
  writeJson(path.join(dir, 'package.json'), { name, version: '1.0.0', main });
  fs.writeFileSync(path.join(dir, main), source);
}

function fixtureLock() {
  return {
    packages: {
      '': { name: 'root' },
      'node_modules/hoisted': { version: '1.0.0' },
      'packages/core/node_modules/sharp': { version: '0.35.5' },
      'packages/core/node_modules/@img/sharp-linuxmusl-x64': { version: '0.35.5', optional: true },
      'packages/core/node_modules/@img/sharp-darwin-arm64': { version: '0.35.5', optional: true },
      'packages/core/node_modules/sharp/node_modules/inner': { version: '1.0.0' },
      'packages/core/node_modules/linter': { version: '1.0.0', dev: true },
      'packages/api/node_modules/sharp': { version: '0.35.5' },
    },
  };
}

// A pruned builder tree: core and api keep nested sharp, shared has no
// node_modules directory at all, and only core/api are in the root build.
function makeBuilderTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-runtime-deps-'));
  writePackage(path.join(root, 'node_modules/hoisted'), 'hoisted');
  for (const workspace of ['core', 'api']) {
    const nested = path.join(root, 'packages', workspace, 'node_modules');
    writePackage(path.join(nested, 'sharp'), 'sharp', 'index.js', `module.exports = require('hoisted') + ':${workspace}';\n`);
    fs.mkdirSync(path.join(root, 'dist/packages', workspace, 'src'), { recursive: true });
  }
  const coreNested = path.join(root, 'packages/core/node_modules');
  writePackage(path.join(coreNested, '@img/sharp-linuxmusl-x64'), '@img/sharp-linuxmusl-x64');
  writePackage(path.join(coreNested, 'sharp/node_modules/inner'), 'inner');
  fs.mkdirSync(path.join(coreNested, '.bin'));
  fs.symlinkSync('../sharp/index.js', path.join(coreNested, '.bin/sharp'));
  fs.mkdirSync(path.join(root, 'packages/shared/dist'), { recursive: true });
  fs.mkdirSync(path.join(root, 'dist/packages/shared/src'), { recursive: true });
  return root;
}

test('stages nested workspace production dependencies for both runtime build locations', (t) => {
  const root = makeBuilderTree();
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-runtime-out-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  });

  const staged = stageAppRuntimeDependencies({ root, out, workspaces: ['shared', 'core', 'api'], lock: fixtureLock() });

  assert.deepEqual(staged, [
    { workspace: 'shared', packages: [] },
    { workspace: 'core', packages: ['@img/sharp-linuxmusl-x64', 'sharp'] },
    { workspace: 'api', packages: ['sharp'] },
  ]);
  assert.ok(fs.existsSync(path.join(out, 'packages/core/node_modules/sharp/node_modules/inner/package.json')));
  assert.ok(fs.existsSync(path.join(out, 'packages/core/node_modules/@img/sharp-linuxmusl-x64/package.json')));
  assert.equal(fs.readlinkSync(path.join(out, 'packages/core/node_modules/.bin/sharp')), '../sharp/index.js');
  assert.ok(!fs.existsSync(path.join(out, 'packages/shared')), 'workspace without nested deps contributes nothing');
  assert.ok(!fs.existsSync(path.join(out, 'dist/packages/shared')));

  for (const workspace of ['core', 'api']) {
    const link = path.join(out, 'dist/packages', workspace, 'node_modules');
    assert.ok(fs.lstatSync(link).isSymbolicLink(), `${workspace} root build links to the workspace tree`);
    assert.equal(fs.readlinkSync(link), path.join('..', '..', '..', 'packages', workspace, 'node_modules'));
  }

  // Assemble the runtime layout the way the Dockerfile does (root node_modules,
  // then the staged overlay) and resolve sharp from every importer location.
  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-runtime-app-'));
  t.after(() => fs.rmSync(app, { recursive: true, force: true }));
  fs.cpSync(path.join(root, 'node_modules'), path.join(app, 'node_modules'), { recursive: true });
  fs.cpSync(out, app, { recursive: true, verbatimSymlinks: true });
  for (const [importer, expected] of [
    ['packages/core/dist/services/attachmentService.js', 'hoisted:core'],
    ['dist/packages/core/src/services/attachmentService.js', 'hoisted:core'],
    ['dist/packages/api/mcp/toolsPreviews.js', 'hoisted:api'],
  ]) {
    assert.equal(createRequire(path.join(app, importer))('sharp'), expected, importer);
  }
});

test('fails when a required nested production dependency is missing', (t) => {
  const root = makeBuilderTree();
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'propr-runtime-out-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
  });

  fs.rmSync(path.join(root, 'packages/api/node_modules'), { recursive: true });
  assert.throws(
    () => stageAppRuntimeDependencies({ root, out, workspaces: ['api'], lock: fixtureLock() }),
    /packages\/api\/node_modules is missing but package-lock\.json requires: sharp/
  );

  fs.mkdirSync(path.join(root, 'packages/api/node_modules'));
  assert.throws(
    () => stageAppRuntimeDependencies({ root, out, workspaces: ['api'], lock: fixtureLock() }),
    /missing production packages: sharp/
  );
});

test('refuses to stage development or unlocked nested packages', (t) => {
  const root = makeBuilderTree();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  writePackage(path.join(root, 'packages/core/node_modules/linter'), 'linter');
  assert.throws(
    () => stageAppRuntimeDependencies({ root, out: path.join(root, 'out-dev'), workspaces: ['core'], lock: fixtureLock() }),
    /linter is a development dependency/
  );

  fs.rmSync(path.join(root, 'packages/core/node_modules/linter'), { recursive: true });
  writePackage(path.join(root, 'packages/core/node_modules/stray'), 'stray');
  assert.throws(
    () => stageAppRuntimeDependencies({ root, out: path.join(root, 'out-stray'), workspaces: ['core'], lock: fixtureLock() }),
    /stray is not in package-lock\.json/
  );
});

test('app image stages nested dependencies for every shipped workspace', () => {
  const shipped = [...dockerfile.matchAll(/^COPY --from=builder \/build\/packages\/([^/]+)\/package\.json /gm)].map((m) => m[1]);
  assert.deepEqual(shipped.sort(), ['api', 'core', 'local-setup', 'shared']);

  const stageCommand = dockerfile.match(
    /^RUN node scripts\/stage-app-runtime-dependencies\.mjs --root \/build --out \/runtime-deps \\\n\s+([^\n]+)$/m
  );
  assert.ok(stageCommand, 'builder must stage nested workspace dependencies');
  assert.deepEqual(stageCommand[1].trim().split(/\s+/).sort(), shipped.sort());

  const prune = dockerfile.indexOf('RUN npm prune --omit=dev');
  assert.ok(prune > 0 && prune < stageCommand.index, 'staging must run on the pruned tree');

  const runtime = dockerfile.slice(dockerfile.indexOf('AS runtime'));
  const rootDist = runtime.indexOf('COPY --from=builder /build/dist ./dist');
  const overlay = runtime.indexOf('COPY --from=builder /runtime-deps/ ./');
  assert.ok(overlay > rootDist && rootDist > 0, 'nested dependency overlay must be copied after dist');
  assert.doesNotMatch(runtime, /COPY --from=builder \/build\/packages\/[^/]+\/node_modules/);
  assert.doesNotMatch(runtime, /COPY --from=builder \/build\/packages\/[^/]+ \.\/packages\/[^/]+\s*$/m);

  const dockerignore = fs.readFileSync(path.join(repoRoot, '.dockerignore'), 'utf8');
  assert.match(dockerignore, /^\*\*\/node_modules$/m, 'host workspace node_modules must not enter the build');
});

test('app image ships the official plugin registry package, built, without sources or nested dependencies', () => {
  const builderStage = dockerfile.slice(0, dockerfile.indexOf('AS runtime'));
  const runtime = dockerfile.slice(dockerfile.indexOf('AS runtime'));
  // Installed as a workspace (so node_modules/@propr/plugins links to it), copied and built after shared.
  assert.ok(builderStage.indexOf('COPY packages/plugins/package*.json ./packages/plugins/') < builderStage.indexOf('RUN npm ci'));
  assert.match(builderStage, /^COPY packages\/plugins \.\/packages\/plugins$/m);
  assert.match(builderStage, /cd packages\/shared && npm run build \\\n\s+&& cd \.\.\/plugins && npm run build/);
  // The runtime copy is staged after the prune, without node_modules or sources; handlers.ts files stay (they mark a plugin with handlers).
  const staging = builderStage.indexOf('RUN mkdir -p /runtime-plugins');
  assert.ok(staging > builderStage.indexOf('RUN npm prune --omit=dev'));
  assert.match(builderStage, /rm -rf \/runtime-plugins\/node_modules \/runtime-plugins\/src \/runtime-plugins\/test /);
  assert.doesNotMatch(builderStage.slice(staging, builderStage.indexOf('\n\n', staging)), /\.ts\b/, 'no .ts file (handlers.ts marks a plugin with handlers) is removed');
  assert.match(runtime, /^COPY --from=builder \/runtime-plugins\/ \.\/packages\/plugins\/$/m);
  // Its staging carries no nested dependencies, so it must not have any.
  const nested = Object.entries(repoLock.packages).filter(([key, meta]) => key.startsWith('packages/plugins/node_modules/') && !meta.dev);
  assert.deepEqual(nested.map(([key]) => key), [], 'packages/plugins has nested production dependencies: stage them with the other workspaces');
  assert.ok(repoLock.packages['node_modules/@propr/plugins']?.link, '@propr/plugins is a linked workspace');
});

test('current lockfile nested production dependencies are all staged by the app image', () => {
  const staged = dockerfile
    .match(/--out \/runtime-deps \\\n\s+([^\n]+)$/m)[1]
    .trim()
    .split(/\s+/);
  const nestedWorkspaces = new Set(
    Object.entries(repoLock.packages)
      .filter(([key, meta]) => /^packages\/[^/]+\/node_modules\//.test(key) && !meta.dev)
      .map(([key]) => key.split('/')[1])
  );
  for (const workspace of nestedWorkspaces) {
    if (!fs.existsSync(path.join(repoRoot, 'packages', workspace, 'package.json'))) continue;
    if (!dockerfile.includes(`/build/packages/${workspace}/package.json`)) continue;
    assert.ok(staged.includes(workspace), `packages/${workspace} has nested production dependencies and ships in the app image`);
  }
});

// Unlike the pruned release image, these images install directly into the
// final app tree. Root tsc's parallel dist tree must find the same nested
// (rather than an incompatible hoisted) dependency as workspace code.
test('in-place Docker builds link nested dependencies into root build after npm install and compilation', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const root = makeBuilderTree();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = path.join(repoRoot, 'scripts/link-root-build-workspace-dependencies.mjs');
  // A conflicting hoisted jose stands in for the actual lockfile's older
  // version. Multer and sharp are only installed inside the workspace.
  writePackage(path.join(root, 'node_modules/jose'), 'jose', 'index.js', 'module.exports = "old-root";');
  writePackage(path.join(root, 'packages/api/node_modules/jose'), 'jose', 'index.js', 'module.exports = "api-version";');
  writePackage(path.join(root, 'packages/api/node_modules/multer'), 'multer');
  const apiImporter = path.join(root, 'dist/packages/api/routes/plannerRoutes.mjs');
  fs.mkdirSync(path.dirname(apiImporter), { recursive: true });
  fs.writeFileSync(apiImporter, `
    import assert from 'node:assert/strict';
    import multer from 'multer';
    import jose from 'jose';
    import sharp from 'sharp';
    assert.equal(multer, 'multer');
    assert.equal(jose, 'api-version');
    assert.equal(sharp, 'hoisted:api');
  `);
  const coreImporter = path.join(root, 'dist/packages/core/src/services/attachmentService.js');
  const apiRequire = createRequire(apiImporter);
  const coreRequire = createRequire(coreImporter);
  assert.throws(() => apiRequire('multer'), { code: 'MODULE_NOT_FOUND' });
  assert.equal(apiRequire('jose'), 'old-root');
  assert.throws(() => coreRequire('sharp'), { code: 'MODULE_NOT_FOUND' });
  assert.throws(() => execFileSync(process.execPath, [apiImporter], { cwd: root, stdio: 'pipe' }), /ERR_MODULE_NOT_FOUND/);
  execFileSync(process.execPath, [script], { cwd: root });
  for (const workspace of ['core', 'api']) {
    const link = path.join(root, 'dist/packages', workspace, 'node_modules');
    assert.equal(fs.readlinkSync(link), path.join('..', '..', '..', 'packages', workspace, 'node_modules'));
  }
  assert.ok(!fs.existsSync(path.join(root, 'dist/packages/shared/node_modules')));
  assert.ok(!fs.existsSync(path.join(root, 'dist/packages/local-setup')));
  // Start a fresh process, as the real compiled services do, to avoid Node's
  // pre-link module resolution cache from the negative control above.
  execFileSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const {createRequire} = require('node:module');
    const api = createRequire(${JSON.stringify(apiImporter)});
    const core = createRequire(${JSON.stringify(coreImporter)});
    assert.equal(api('multer'), 'multer');
    assert.equal(api('jose'), 'api-version');
    assert.equal(api('sharp'), 'hoisted:api');
    assert.equal(core('sharp'), 'hoisted:core');
  `], { cwd: root });
  execFileSync(process.execPath, [apiImporter], { cwd: root });
  // Re-running the build is harmless; a foreign destination is not removed.
  execFileSync(process.execPath, [script], { cwd: root });
  const destination = path.join(root, 'dist/packages/api/node_modules');
  fs.unlinkSync(destination);
  fs.mkdirSync(destination);
  assert.throws(() => execFileSync(process.execPath, [script], { cwd: root, stdio: 'pipe' }), /Unexpected dependency path/);
  assert.ok(fs.lstatSync(destination).isDirectory());
});

test('source and standalone API Dockerfiles invoke the linker at the final dependency layout', () => {
  const source = fs.readFileSync(path.join(repoRoot, 'docker/Dockerfile.node'), 'utf8');
  assert.match(source, /RUN npm run build \\\n\s*&& node scripts\/link-root-build-workspace-dependencies\.mjs/);
  const api = fs.readFileSync(path.join(repoRoot, 'packages/api/Dockerfile.prod'), 'utf8');
  const runtime = api.split(/^FROM /m).at(-1);
  assert.match(runtime, /^COPY scripts\/link-root-build-workspace-dependencies\.mjs scripts\/check-root-build-workspace-dependencies\.mjs \.\/scripts\/$/m);
  for (const dockerfile of [source, runtime]) {
    assert.match(dockerfile, /&& node scripts\/link-root-build-workspace-dependencies\.mjs \\\n\s*&& node scripts\/check-root-build-workspace-dependencies\.mjs/);
  }
  assert.match(runtime, /&& npm ci --production \\\n\s*&& node scripts\/link-root-build-workspace-dependencies\.mjs/);
});
