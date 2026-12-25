#!/usr/bin/env node
// Root tsc emits workspace files into dist/packages/<name>, outside the
// workspace whose dependencies were installed by npm. Preserve Node's normal
// workspace resolution (including non-hoisted versions) in in-place images.
// The pruned release image instead uses stage-app-runtime-dependencies.mjs.
import fs from 'node:fs';
import path from 'node:path';

for (const workspace of ['shared', 'local-setup', 'core', 'api']) {
  const source = path.resolve('packages', workspace, 'node_modules');
  const compiled = path.resolve('dist', 'packages', workspace);
  if (!fs.statSync(source, { throwIfNoEntry: false })?.isDirectory() ||
      !fs.statSync(compiled, { throwIfNoEntry: false })?.isDirectory()) continue;

  const destination = path.join(compiled, 'node_modules');
  const relative = path.relative(compiled, source);
  const existing = fs.lstatSync(destination, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink() && fs.readlinkSync(destination) === relative) continue;
  // Never replace another install or dangling link with a different target.
  if (existing) throw new Error(`Unexpected dependency path: ${destination}`);
  fs.symlinkSync(relative, destination, 'dir');
}
