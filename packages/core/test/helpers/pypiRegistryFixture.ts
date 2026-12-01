import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import dns from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import https from 'node:https';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Readable } from 'node:stream';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { stringify } from 'smol-toml';

const scripts = [
  '[console_scripts]',
  'example-server = example_server:main',
  'example-admin = example_server:admin',
].join('\n');
const server = `import json
import sys
from fixture_dep import greeting

def main():
    for line in sys.stdin:
        request = json.loads(line)
        if request["method"] == "initialize":
            result = {"protocolVersion": "2025-03-26", "serverInfo": {"name": "example-server", "version": "1"}, "capabilities": {"tools": {}}}
        elif request["method"] == "tools/list":
            result = {"tools": [{"name": "echo", "inputSchema": {"type": "object"}}]}
        elif request["method"] == "tools/call":
            result = {"content": [{"type": "text", "text": greeting + ":" + sys.argv[0]}]}
        else:
            continue
        print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)

def admin():
    raise RuntimeError("The default script should be selected")
`;

function wheel(name: string, version: string, members: Record<string, string>) {
  const filename = `${name.replaceAll('-', '_')}-${version}-py3-none-any.whl`;
  const archive = execFileSync('python3', ['-I', '-S', '-c', [
    'import json, sys',
    'from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED',
    'with ZipFile(sys.stdout.buffer, "w") as wheel:',
    '    for name, text in json.load(sys.stdin).items():',
    '        wheel.writestr(ZipInfo(name), text, compress_type=ZIP_DEFLATED)',
  ].join('\n')], { input: JSON.stringify(members) });
  const url = `https://files.pythonhosted.org/packages/aa/bb/${filename}`;
  const sha256 = createHash('sha256').update(archive).digest('hex');
  return { name, version, url, sha256, filename, archive };
}

/** Replace PyPI transport and uv only. The store, wheel metadata reader, cache and launch run normally. */
export async function pypiRegistryFixture(t: TestContext, directory: string) {
  await fs.mkdir(directory);
  const project = wheel('example-server', '1.2.3', {
    'example_server.py': server,
    'example_server-1.2.3.dist-info/entry_points.txt': scripts,
  });
  const dependency = wheel('fixture-dep', '2.0', { 'fixture_dep.py': 'greeting = "fixture dependency"\n' });
  const wheels = [project, dependency];
  const lock = stringify({ packages: wheels.map(({ name, version, url, sha256 }) => ({ name, version, wheels: [{ url, hashes: { sha256 } }] })) });
  await Promise.all(wheels.map(({ filename, archive }) => fs.writeFile(path.join(directory, filename), archive)));
  const python = execFileSync('python3', ['-I', '-S', '-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).trim();
  await fs.writeFile(path.join(directory, 'uv'), `#!${process.execPath}
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { parse } = require(${JSON.stringify(createRequire(import.meta.url).resolve('smol-toml'))});
const args = process.argv.slice(2);
const value = flag => args[args.indexOf(flag) + 1];
assert.equal(value('--only-binary'), ':all:');
if (args.includes('compile')) {
  assert.equal(fs.readFileSync(args.at(-1), 'utf8').trim(), '${project.name}==${project.version}');
  assert.equal(value('--default-index'), 'https://pypi.org/simple');
  fs.writeFileSync(value('-o'), ${JSON.stringify(lock)});
} else {
  assert.ok(args.includes('sync') && args.includes('--require-hashes') && args.includes('--no-index'));
  const { packages } = parse(fs.readFileSync(args.at(-1), 'utf8'));
  for (const pkg of packages) {
    const [wheel] = pkg.wheels;
    const file = path.join(__dirname, path.basename(new URL(wheel.url).pathname));
    const actual = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    if (actual !== wheel.hashes.sha256) {
      console.error('Hash mismatch for ' + pkg.name);
      process.exit(1);
    }
    execFileSync(${JSON.stringify(python)}, ['-I', '-S', '-m', 'zipfile', '-e', file, value('--target')]);
  }
}
`, { mode: 0o755 });

  t.mock.method(dns, 'lookup', (host: string) => {
    assert.ok(host === 'pypi.org' || host === 'files.pythonhosted.org');
    return Promise.resolve([{ address: '198.18.0.1', family: 4 }]);
  });
  const requests = t.mock.method(https, 'request', (_url: URL, options: https.RequestOptions, respond: (response: Readable) => void) => {
    const request = new EventEmitter();
    return Object.assign(request, {
      end() {
        const headers = options.headers as Record<string, string>;
        const url = `https://${headers.Host}${options.path}`;
        let body: Buffer;
        if (url === `https://pypi.org/pypi/${project.name}/${project.version}/json`) {
          body = Buffer.from(JSON.stringify({
            info: { name: project.name, version: project.version },
            urls: [{ url: project.url, size: project.archive.length, digests: { sha256: project.sha256 }, packagetype: 'bdist_wheel' }],
          }));
        } else {
          assert.equal(url, project.url);
          const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(headers.Range)!;
          body = project.archive.subarray(Number(start), Number(end) + 1);
        }
        const response = Object.assign(Readable.from([body]), { statusCode: headers.Range ? 206 : 200 });
        respond(response);
        response.once('end', () => request.emit('close'));
      },
    });
  });
  return { integrity: `sha256-${project.sha256}`, dependency, python, requests: requests.mock };
}
