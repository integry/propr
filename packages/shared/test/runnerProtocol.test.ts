import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isDigestImageReference } from '../src/runnerProtocol.js';

const DIGEST = `sha256:${'a1'.repeat(32)}`;

test('isDigestImageReference accepts digest references Docker accepts', () => {
  for (const image of [
    `ghcr.io/integry/propr-agent@${DIGEST}`,
    `ghcr.io/acme/propr_agent@${DIGEST}`,
    `ghcr.io/acme/propr__agent@${DIGEST}`,
    `ghcr.io/acme/agent:V1_2@${DIGEST}`,
    `registry.example.com:5000/team/propr-agent:latest@${DIGEST}`,
    `Registry.Example.com/team/agent@${DIGEST}`,
    `localhost:5000/agent@${DIGEST}`,
    `propr-agent@${DIGEST}`,
  ]) {
    assert.equal(isDigestImageReference(image), true, image);
  }
});

test('isDigestImageReference rejects tags and malformed references', () => {
  for (const image of [
    'propr-agent:latest',
    'ghcr.io/acme/propr_agent:V2',
    `ghcr.io/acme/Propr-agent@${DIGEST}`,
    `ghcr.io/acme/_agent@${DIGEST}`,
    `ghcr.io/acme/agent:.v1@${DIGEST}`,
    `ghcr.io/acme/agent@sha256:${'a'.repeat(63)}`,
    `ghcr.io/acme/agent@sha256:${'A'.repeat(64)}`,
    `@${DIGEST}`,
  ]) {
    assert.equal(isDigestImageReference(image), false, image);
  }
});
