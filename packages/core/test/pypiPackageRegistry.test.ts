import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { extensionLibraryInputSchema, extensionPackageCheckSchema } from '@propr/shared';
import { resolvePypiPackage } from '../src/extensions/pypiPackageRegistry.js';
import { lockPypiPackage } from '../src/extensions/pypiPackageInstall.js';

const project = { ecosystem: 'pypi', package: 'example-server', version: '1.2.3rc1' };
const wheel = 'https://files.pythonhosted.org/packages/aa/bb/example_server-1.2.3rc1-py3-none-any.whl';

test('PyPI checks and library saves accept only exact registry package pins and safe variables', () => {
  const valid = { ...project, kind: 'package', name: 'local-tools', enabled: true, tools: [], capability: 'read' };
  const library = (server: unknown) => ({ version: 1, servers: [server], skills: [] });
  assert.ok(extensionPackageCheckSchema.safeParse(project).success);
  assert.ok(extensionLibraryInputSchema.safeParse(library(valid)).success);
  for (const extra of [{ version: '>=1.2' }, { version: 'latest' }, { version: '1.*' }, { package: 'example-server[extra]' },
    { package: '../example-server' }, { package: 'https://example.test/a.whl' }, { package: 'git+https://example.test/a' }]) {
    assert.equal(extensionPackageCheckSchema.safeParse({ ...project, ...extra }).success, false);
    assert.equal(extensionLibraryInputSchema.safeParse(library({ ...valid, ...extra })).success, false);
  }
  for (const name of ['PYTHONPATH', 'PYTHONHOME', 'PYTHONSTARTUP', 'PIP_CONFIG_FILE', 'UV_INDEX', 'VIRTUAL_ENV']) {
    assert.equal(extensionLibraryInputSchema.safeParse(library({ ...valid, env: [{ name, value: 'value' }] })).success, false);
    assert.equal(extensionLibraryInputSchema.safeParse(library({ ...valid, secretEnv: [name] })).success, false);
  }
});

test('PyPI Check reads version JSON and only wheel metadata bytes; save pins PyPI wheel hashes and rejects inconsistent metadata', async () => {
  const archive = execFileSync('python3', ['-I', '-S', '-c', [
    'from io import BytesIO',
    'from zipfile import ZipFile, ZIP_DEFLATED',
    'import sys',
    'data = BytesIO()',
    'with ZipFile(data, "w", ZIP_DEFLATED) as wheel:',
    '    wheel.writestr("example_server/server.py", "raise RuntimeError()" * 1000)',
    '    wheel.writestr("example_server-1.2.3rc1.dist-info/entry_points.txt", "[console_scripts]\\nexample-server = example_server.server:main\\n")',
    'sys.stdout.buffer.write(data.getvalue())',
  ].join('\n')]);
  const sha256 = createHash('sha256').update(archive).digest('hex');
  const release = {
    info: { name: 'Example_Server', version: project.version },
    urls: [{ url: wheel, size: archive.length, digests: { sha256 }, packagetype: 'bdist_wheel' }],
  };
  let transferred = 0;
  const get = async (url: string, range?: string) => {
    if (!range) {
      assert.equal(url, 'https://pypi.org/pypi/example-server/1.2.3rc1/json');
      return { status: 200, body: Buffer.from(JSON.stringify(release)) };
    }
    assert.equal(url, wheel);
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    const body = archive.subarray(Number(start), Number(end) + 1);
    transferred += body.length;
    return { status: 206, body };
  };
  const checked = await resolvePypiPackage({ ...project, package: 'Example_Server' }, get);
  assert.deepEqual(checked, { ...project, integrity: `sha256-${sha256}`, bin: 'example-server', bins: ['example-server'], wheel: { url: wheel, sha256 } });
  assert.ok(transferred < archive.length);

  const dep = { url: 'https://files.pythonhosted.org/packages/aa/bb/dep-2.0-py3-none-any.whl', sha256: 'a'.repeat(64) };
  const compile = (rootHash: string, depUrl = dep.url) => async (args: string[]) => {
    assert.ok(args.includes('--only-binary'));
    assert.equal(args[args.indexOf('--default-index') + 1], 'https://pypi.org/simple');
    await fs.writeFile(args[args.indexOf('-o') + 1], `
[[packages]]
name = "example-server"
version = "1.2.3rc1"
wheels = [{ url = "${wheel}", hashes = { sha256 = "${rootHash}" } }]

[[packages]]
name = "dep"
version = "2.0"
wheels = [{ url = "${depUrl}", hashes = { sha256 = "${dep.sha256}" } }]
`);
  };
  assert.deepEqual(await lockPypiPackage(checked, {}, compile(sha256)), [
    { name: 'example-server', version: '1.2.3rc1', marker: undefined, wheels: [checked.wheel] },
    { name: 'dep', version: '2.0', marker: undefined, wheels: [dep] },
  ]);
  await assert.rejects(lockPypiPackage(checked, {}, compile('f'.repeat(64))), /inconsistent hashes/);
  await assert.rejects(lockPypiPackage(checked, {}, compile(sha256, 'https://other.example/dep-2.0-py3-none-any.whl')), /invalid wheel lock/);
  await assert.rejects(lockPypiPackage(checked, {}, compile(sha256, dep.url.replace('py3-none-any', 'cp312-cp312-win_amd64'))), /dep has no compatible wheel/);

  const sourceOnlyDependency = async () => {
    throw Object.assign(new Error('uv failed'), { stderr: 'hint: Wheels are required for `dep` because building from source is\n      disabled for all packages' });
  };
  await assert.rejects(lockPypiPackage(checked, {}, sourceOnlyDependency), /dep has no compatible wheel/);

  release.urls[0].packagetype = 'sdist';
  await assert.rejects(resolvePypiPackage(project, get), /example-server==1.2.3rc1 has no compatible wheel/);
});
