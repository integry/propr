#!/usr/bin/env bash
set -euo pipefail

# Rebuild from the npm distribution of tar 8.2.3, keeping its code and license.
vendor_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
pack_dir="$(mktemp -d "$vendor_dir/.tar-pack.XXXXXX")"
trap 'rm -rf "$pack_dir"' EXIT

cd "$pack_dir"
npm pack tar@8.2.3 --ignore-scripts
node <<'NODE'
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const integrity = createHash('sha512').update(readFileSync('tar-8.2.3.tgz')).digest('base64');
if (integrity !== 'we+Kl9CewW7UKfWyucbG0RaTM19pAroyV7nb1+/nW39rv04rj3Re08IAdsSACxGDbQLWbwTDuToWT0nWVJHBeQ==') {
    throw new Error('Unexpected upstream tar@8.2.3 integrity');
}
NODE
tar -xzf tar-8.2.3.tgz
cp "$vendor_dir/tar-stream-compat/index.cjs" package/stream-compat.cjs
node <<'NODE'
const { readFileSync, writeFileSync } = require('node:fs');
const path = 'package/package.json';
const manifest = JSON.parse(readFileSync(path, 'utf8'));
// Keep the upstream version for advisory matching and mark the local build.
manifest.version = '8.2.3+propr.1';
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
