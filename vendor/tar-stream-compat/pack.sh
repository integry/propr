#!/usr/bin/env bash
set -euo pipefail

# Rebuild from the npm distribution of tar 8.0.5, keeping its code and license.
vendor_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
pack_dir="$(mktemp -d "$vendor_dir/.tar-pack.XXXXXX")"
trap 'rm -rf "$pack_dir"' EXIT

cd "$pack_dir"
npm pack tar@8.0.5 --ignore-scripts
node <<'NODE'
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const integrity = createHash('sha512').update(readFileSync('tar-8.0.5.tgz')).digest('base64');
if (integrity !== 'iYroSHv/iVs5Bfy7uXCZVTye64oecqEETP3jvxksDcJlf8E3hreHYyhT+Qu7b+JgniditLaQbk4ZujNAnPEX9w==') {
    throw new Error('Unexpected upstream tar@8.0.5 integrity');
}
NODE
tar -xzf tar-8.0.5.tgz
cp "$vendor_dir/tar-stream-compat/index.cjs" package/stream-compat.cjs
node <<'NODE'
const { readFileSync, writeFileSync } = require('node:fs');
const path = 'package/package.json';
const manifest = JSON.parse(readFileSync(path, 'utf8'));
// Keep the upstream version for advisory matching and mark the local build.
manifest.version = '8.0.5+propr.1';
manifest.files.push('stream-compat.cjs');
// Repomix imports the named extract export, and node-gyp requires it.
manifest.exports['.'] = './stream-compat.cjs';
manifest.main = './stream-compat.cjs';
delete manifest.module;
delete manifest.types;
delete manifest.scripts;
writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n');
NODE
npm pack ./package --ignore-scripts --pack-destination "$vendor_dir"
