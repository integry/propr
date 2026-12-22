import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const rootRequire = createRequire(join(root, 'package.json'));
const { list } = rootRequire('tar/core');
const tarball = 'vendor/propr-desktop-plist-compat-1.0.0.tgz';
const consumers = {
  '@electron/osx-sign': ['2.7.0', 'pkg-utils/pkg.js', 'sign.js', 'util-entitlements.js', 'util-provisioning-profiles.js'],
  '@electron/packager': ['20.3.0', 'icon-composer.js', 'mac.js'],
  '@electron/universal': ['3.0.6', 'index.js'],
};
const json = async path => JSON.parse(await readFile(path, 'utf8'));

test('a fresh npm install loads exactly the reviewed facade and the audited registry plist', async () => {
  const { packages } = await json(join(root, 'package-lock.json'));
  // Check real package identities, not just the key npm used for an import alias.
  const real = Object.entries(packages).filter(([key, p]) => (p.name ?? key.split('node_modules/').at(-1)) === 'plist');
  assert.equal(real.length, 1, 'a new parser version or second copy requires review');
  const [, upstream] = real[0];
  assert.equal(upstream.version, '5.2.2');
  assert.equal(upstream.resolved, 'https://registry.npmjs.org/plist/-/plist-5.2.2.tgz');
  assert.equal(upstream.integrity, 'sha512-RbXXDtOw7DlOUi2yDP0b9TBF67AV1LHDp6uR6hCLxJ08WI4TKCt7PqcFNKtOWNG9t3la1CEZ6cn0GMcnYXFBaA==');
  assert.equal(upstream.dev, true);
  assert.deepEqual(Object.entries(packages).filter(([, p]) => p.dependencies?.plist).map(([key]) => key).sort(),
    Object.keys(consumers).map(name => 'node_modules/' + name).sort());

  const files = new Map();
  const archive = await readFile(join(root, tarball));
  await list({ input: gunzipSync(archive), async onEntry(entry) {
    assert.equal(entry.type, 'File');
    assert.ok(!files.has(entry.path), 'duplicate archive entry');
    files.set(entry.path, Buffer.from(await entry.bytes()));
  } });
  assert.deepEqual([...files.keys()].sort(), ['package/index.js', 'package/package.json']);
  const digest = 'sha512-' + createHash('sha512').update(archive).digest('base64');
  for (const [name, [version, ...sites]] of Object.entries(consumers)) {
    const dist = dirname(rootRequire.resolve(name));
    const { name: installed, version: actualVersion } = await json(join(dist, '../package.json'));
    assert.equal(installed, name);
    assert.equal(actualVersion, version, 'revisit this compatibility adapter on Electron upgrades');
    const loader = createRequire(join(dist, 'index.js'));
    const facade = dirname(loader.resolve('plist'));
    const locked = packages[relative(root, facade).split(sep).join('/')];
    assert.equal(locked.name, '@propr/desktop-plist-compat');
    assert.equal(locked.resolved, 'file:' + tarball);
    assert.equal(locked.integrity, digest);
    assert.equal(locked.dev, true);
    for (const [path, bytes] of files) {
      const file = path.slice('package/'.length);
      assert.deepEqual(bytes, await readFile(join(root, 'vendor/desktop-plist-compat', file)));
      assert.deepEqual(bytes, await readFile(join(facade, file)));
    }
    const registryEntry = createRequire(join(facade, 'index.js')).resolve('upstream-plist');
    assert.equal((await json(resolve(dirname(registryEntry), '../package.json'))).name, 'plist');
    const upstreamModule = await import(pathToFileURL(registryEntry));
    const { default: api } = await import(pathToFileURL(loader.resolve('plist')));
    assert.equal(api.parse, upstreamModule.parse);
    assert.equal(api.build, upstreamModule.build);
    // Link all actual modules, including the ones loaded only by macOS packaging.
    for (const file of sites) await import(pathToFileURL(join(dist, file)));
  }
});

test('Electron metadata, ASAR integrity and signing entitlements round-trip unchanged', async () => {
  const { default: plist } = await import('plist');
  const { buildBinary } = await import('upstream-plist');
  const info = {
    CFBundleIdentifier: 'dev.propr.preview', CFBundleShortVersionString: '0.9.4',
    ElectronAsarIntegrity: { 'Resources/app.asar': { algorithm: 'SHA256', hash: 'test-integrity' } },
    Entitlements: { 'com.apple.security.app-sandbox': true, 'com.apple.security.application-groups': ['team.preview'] },
    TeamIdentifier: ['TEAM'], CreationDate: new Date('2026-12-01T10:00:00Z'),
    Payload: new Uint8Array([0, 7, 255]), BuildNumber: 7,
  };
  assert.deepEqual(plist.parse(plist.build(info)), info);
  assert.deepEqual(plist.parse(buildBinary(info)), info);
});
