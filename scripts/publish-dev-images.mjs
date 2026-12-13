#!/usr/bin/env node
// Only the app's moving tag advertises a snapshot. All four immutable tags
// must exist before promotion; clients pin the corresponding dev-<sha> set.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEV_REPOSITORIES, devImageTags, devTag } from './dev-app-image.mjs';

const TITLES = { app: 'ProPR App', ui: 'ProPR Web UI', docs: 'ProPR Docs', agent: 'ProPR Agent Runtime' };

const docker = (...args) => execFileSync('docker', args, {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024,
}).trim();

function remoteDigest(run, ref) {
  let digest;
  try {
    digest = run('buildx', 'imagetools', 'inspect', ref, '--format', '{{.Manifest.Digest}}');
  } catch (error) {
    // Match a registry response for this ref, never a missing cli, login
    // failure or timeout. An uncertain result must not overwrite an image.
    const message = String(error.stderr ?? '');
    if (!/denied|unauthori[sz]ed|insufficient_scope|forbidden|authorization/i.test(message)
      && (/manifest unknown/i.test(message) || message.includes(`${ref}: not found`))) return null;
    throw error;
  }
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`Invalid registry digest for ${ref}`);
  return digest;
}

function checkImage(run, ref, sha, name) {
  const image = JSON.parse(run('image', 'inspect', '--format', '{{json .}}', ref));
  const labels = image.Config?.Labels ?? {};
  if (image.Os !== 'linux' || image.Architecture !== 'amd64'
    || labels['org.opencontainers.image.source'] !== 'https://github.com/integry/propr'
    || labels['org.opencontainers.image.title'] !== TITLES[name]
    || labels['org.opencontainers.image.revision'] !== sha
    || labels['dev.propr.channel'] !== 'dev'
    || (name === 'agent' && labels['dev.propr.agent-bundle'] !== 'true')) {
    throw new Error(`Not the expected linux/amd64 dev ${name} image of ${sha}: ${ref}`);
  }
}

// On a retry, build timestamps can differ. The first artifact is authoritative;
// verify it by digest instead of retagging or overwriting it with the rebuild.
export function stageDevImage(sha, name, run = docker) {
  const [target] = devImageTags(sha, name);
  const local = `propr/${name}:${sha}`;
  checkImage(run, local, sha, name);
  const existing = remoteDigest(run, target);
  if (!existing) {
    run('tag', local, target);
    run('push', target);
  }
  const digest = remoteDigest(run, target);
  if (!digest || (existing && digest !== existing)) throw new Error(`Could not verify ${target}`);
  // Bind the receipt to the registry artifact actually inspected, including
  // on a first push. The local builder already has the layers in that case.
  const pinned = `docker.io/propr/${name}@${digest}`;
  run('pull', '--platform', 'linux/amd64', pinned);
  checkImage(run, pinned, sha, name);
  return digest;
}

export function promoteDevImages(sha, receipts, run = docker) {
  const snapshot = DEV_REPOSITORIES.map(name => {
    const [immutable, moving] = devImageTags(sha, name);
    const digest = remoteDigest(run, immutable);
    if (!digest) throw new Error(`Missing ${immutable}; will not promote a partial build`);
    const receipt = receipts[name];
    if (receipt?.name !== name || receipt.sha !== sha || receipt.digest !== digest) {
      throw new Error(`The staged digest of ${immutable} is missing or changed; refusing promotion`);
    }
    return { name, moving, digest };
  });
  for (const { name, moving, digest } of snapshot) {
    if (remoteDigest(run, moving) === digest) continue;
    // Copy the manifest, not just its native platform, so the digest used by
    // Fly and Docker clients to identify the moving tag stays identical.
    run('buildx', 'imagetools', 'create', '--prefer-index=false', '--tag', moving, `docker.io/propr/${name}@${digest}`);
    if (remoteDigest(run, moving) !== digest) throw new Error(`Could not verify ${moving}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, sha, names] = process.argv.slice(2);
  devTag(sha);
  if (!process.env.RUNNER_TEMP) throw new Error('RUNNER_TEMP is required for dev image receipts');
  const dir = resolve(process.env.RUNNER_TEMP, 'propr-dev-digests');
  const file = name => resolve(dir, `${name}.json`);
  if (command === 'stage' && names) {
    mkdirSync(dir, { recursive: true });
    for (const name of names.split(',')) {
      console.log(`Staging ${name} at ${devTag(sha)}`);
      const digest = stageDevImage(sha, name);
      writeFileSync(file(name), JSON.stringify({ name, sha, digest }));
    }
  } else if (command === 'promote') {
    const receipts = Object.fromEntries(DEV_REPOSITORIES.map(name => [name, JSON.parse(readFileSync(file(name), 'utf8'))]));
    promoteDevImages(sha, receipts);
  } else {
    throw new Error('Expected stage <sha> <images> or promote <sha>');
  }
}
