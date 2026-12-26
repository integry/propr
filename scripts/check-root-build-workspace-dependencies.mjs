#!/usr/bin/env node
// Check the actual compiled entrypoints, not merely whether packages happen
// to be installed somewhere in the image. Catch both missing dependencies
// and incompatible hoisted copies before building a broken runtime image.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

for (const [workspace, importer, dependency] of [
  ['api', 'routes/plannerRoutes.js', 'multer'],
  ['api', 'mcp/connect.js', 'jose'],
  ['api', 'mcp/toolsPreviews.js', 'sharp'],
  ['core', 'src/services/attachmentService.js', 'sharp'],
]) {
  const compiled = path.resolve('dist', 'packages', workspace, importer);
  assert.ok(fs.statSync(compiled).isFile(), `Missing compiled importer: ${compiled}`);
  const actual = createRequire(compiled).resolve(dependency);
  const expected = createRequire(path.resolve('packages', workspace, 'package.json')).resolve(dependency);
  assert.equal(actual, expected, `${compiled} must resolve the workspace's ${dependency}`);
  const module = await import(pathToFileURL(actual).href);
  if (dependency === 'sharp') {
    const { data, info } = await module.default({
      create: { width: 2, height: 2, channels: 3, background: '#336699' },
    }).raw().toBuffer({ resolveWithObject: true });
    assert.equal(info.width, 2);
    assert.equal(data[0], 0x33);
    assert.equal(data[2], 0x99);
  } else {
    assert.equal(typeof (dependency === 'jose' ? module.SignJWT : module.default), 'function');
  }
  console.log(`${compiled} resolves ${dependency}: ${actual}`);
}
