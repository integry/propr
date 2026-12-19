import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';

const workflow = parse(readFileSync('.github/workflows/docker-images.yml', 'utf8'));
const job = workflow.jobs['publish-cli-prerelease'];
const step = name => job.steps.find(candidate => candidate.name === name);

test('a CLI prerelease dispatch skips every release job: they all hang off validate-release', () => {
  assert.equal(workflow.jobs['validate-release'].if, '${{ !inputs.cli_prerelease }}');
  const reaches = (name, seen = new Set()) => {
    const needs = [workflow.jobs[name].needs ?? []].flat();
    return needs.includes('validate-release') || needs.some(other => !seen.has(other) && (seen.add(other), reaches(other, seen)));
  };
  for (const name of Object.keys(workflow.jobs)) {
    if (name === 'validate-release' || name === 'publish-cli-prerelease') continue;
    assert.ok(reaches(name), `${name} depends on validate-release`);
    assert.doesNotMatch(String(workflow.jobs[name].if ?? ''), /always\(\)/, `${name} does not run when validate-release is skipped`);
  }
});

test('the prerelease job runs only on a prerelease dispatch, publishes with provenance under its dist-tag, and checks both first', () => {
  assert.equal(job.if, "${{ github.event_name == 'workflow_dispatch' && inputs.cli_prerelease }}");
  assert.deepEqual(job.permissions, { contents: 'read', 'id-token': 'write' });
  assert.match(step('Publish the prerelease to npm').run, /npm publish "\$TARBALL" --access public --tag "\$DIST_TAG" --provenance/);
  assert.equal(job.steps[0].name, 'Check the prerelease version and dist-tag');
  const check = (VERSION, DIST_TAG) => spawnSync('bash', ['-e', '-c', job.steps[0].run], { env: { ...process.env, VERSION, DIST_TAG } }).status;
  assert.equal(check('0.9.5-runners.1', 'next'), 0);
  assert.notEqual(check('0.9.5', 'next'), 0, 'a release version is refused');
  assert.notEqual(check('0.9.5-runners.1', 'latest'), 0, 'the latest dist-tag is refused');
  assert.notEqual(check('0.9.5-x; rm -rf /', 'next'), 0);
});
