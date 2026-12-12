import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const backendDockerfiles = [
  '../docker/Dockerfile.node',
  '../packages/api/Dockerfile.prod',
  '../docker/Dockerfile.app.prod',
];

test('backend Dockerfiles run the Node 24 Active LTS runtime', () => {
  for (const relativePath of backendDockerfiles) {
    const dockerfileUrl = new URL(relativePath, import.meta.url);
    const dockerfile = readFileSync(dockerfileUrl, 'utf8');
    const nodeStages = [...dockerfile.matchAll(/^FROM node:(\d+)(?:[-@]|\s|$)/gm)];

    assert.ok(nodeStages.length > 0, `${relativePath} must contain a Node base image`);
    for (const stage of nodeStages) {
      assert.equal(stage[1], '24', `${relativePath} must use Node 24 for every stage`);
    }
  }
});

test('standalone API retains working Git HTTPS transport after build-tool cleanup', () => {
  const dockerfile = readFileSync(new URL('../packages/api/Dockerfile.prod', import.meta.url), 'utf8');
  const runtime = dockerfile.split(/^FROM /m).at(-1);
  assert.match(runtime, /^RUN apk add [^\n]*\bgit\b/m);
  assert.match(runtime, /apk del [^\n]*\s*&& git --version[\s\S]*&& test -x "\$\(git --exec-path\)\/git-remote-https"/);
});
