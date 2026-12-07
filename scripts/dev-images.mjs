#!/usr/bin/env node
// Nightly development images (#4119), used by .github/workflows/dev-images.yml.
//
//   node scripts/dev-images.mjs gate --head-sha <sha> --output "$GITHUB_OUTPUT"
//       Publish only when main moved since the last dev build and CI on the
//       commit is green. Reads the last dev build from Docker Hub (the
//       `dev-<sha>` tag the moving `dev` tag points at) and CI from the GitHub
//       checks and statuses of the commit and of the pull request it merged.
//   node scripts/dev-images.mjs verify-local --sha <sha>
//       The locally built propr/app and propr/agent full-SHA images are
//       linux/amd64, labelled for the commit, and the app records the dev
//       channel, commit and build date (PROPR_BUILD_*) for /health and the UI.
//   node scripts/dev-images.mjs tags --sha <sha> [--namespace propr]
//       The tags to push, in order: every immutable dev-<sha> tag first, then
//       the moving dev tags, agent before app, so the updater never sees a
//       `dev` app whose agent image is missing.
//   node scripts/dev-images.mjs prune --repository app [--keep 7] [--dry-run]
//       Delete all but the newest `keep` dev-<sha> tags (DOCKERHUB_USERNAME
//       and DOCKERHUB_TOKEN). The tag `dev` points at is always kept.

import { appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateLocalAgentImageInspection, validateLocalDockerImageInspection } from './preview-runtime-images.mjs';

export const DEV_TAG_RETENTION = 7;
export const DEV_MOVING_TAG = 'dev';
export const DEV_IMAGES = ['agent', 'app'];
const FULL_SHA = /^[0-9a-f]{40}$/;
const DEV_TAG = /^dev-([0-9a-f]{40})$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const FAILED_CONCLUSIONS = new Set(['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure', 'stale']);

const requireSha = sha => {
  if (!FULL_SHA.test(sha ?? '')) throw new Error(`Expected a full lowercase commit SHA, got "${sha}"`);
  return sha;
};

export const devTag = sha => `dev-${requireSha(sha)}`;

/** Immutable tags first, then the moving tags; agent before app in both. */
export function devImageTags(sha, namespace = 'propr') {
  const tag = devTag(sha);
  return [
    ...DEV_IMAGES.map(image => ({ source: `${namespace}/${image}:${sha}`, target: `docker.io/${namespace}/${image}:${tag}`, moving: false })),
    ...DEV_IMAGES.map(image => ({ source: `${namespace}/${image}:${sha}`, target: `docker.io/${namespace}/${image}:${DEV_MOVING_TAG}`, moving: true })),
  ];
}

/**
 * CI state of one commit from its check runs and commit statuses. The dev
 * image workflow's own runs are ignored so a previous run cannot gate itself.
 */
export function summarizeCi({ checkRuns = [], statuses = [] }, { ignore = [] } = {}) {
  const runs = checkRuns.filter(run => !ignore.includes(run.name));
  const latestStatuses = [...new Map(statuses.map(status => [status.context, status])).values()];
  if (runs.some(run => run.status === 'completed' && FAILED_CONCLUSIONS.has(run.conclusion))
    || latestStatuses.some(status => status.state === 'failure' || status.state === 'error')) return 'failure';
  if (runs.some(run => run.status !== 'completed') || latestStatuses.some(status => status.state === 'pending')) return 'pending';
  if (runs.some(run => run.conclusion === 'success')
    || latestStatuses.some(status => status.state === 'success')) return 'success';
  return 'none';
}

/** Combines the CI of the main commit and of the pull request head it merged. */
export function combineCi(states) {
  if (states.includes('failure')) return 'failure';
  if (states.includes('pending')) return 'pending';
  if (states.includes('success')) return 'success';
  return 'none';
}

/** Whether tonight's run publishes `headSha`. */
export function decideDevBuild({ headSha, lastDevSha, ci }) {
  requireSha(headSha);
  if (lastDevSha === headSha) return { publish: false, reason: `main is unchanged since the last dev build (${headSha.slice(0, 7)})` };
  if (ci !== 'success') {
    const state = ci === 'none' ? 'has no CI result' : ci === 'pending' ? 'is still running CI' : 'has red CI';
    return { publish: false, reason: `main ${headSha.slice(0, 7)} ${state}` };
  }
  return { publish: true, reason: `main moved to ${headSha.slice(0, 7)}${lastDevSha ? ` since ${lastDevSha.slice(0, 7)}` : ''} and CI is green` };
}

/** The dev-<sha> tag the moving `dev` tag points at (by digest), or the newest one. */
export function lastDevSha(tags) {
  const builds = tags.filter(tag => DEV_TAG.test(tag.name ?? ''))
    .sort((a, b) => String(b.tag_last_pushed ?? b.last_updated ?? '').localeCompare(String(a.tag_last_pushed ?? a.last_updated ?? '')));
  const moving = tags.find(tag => tag.name === DEV_MOVING_TAG);
  const current = (moving && DIGEST.test(moving.digest ?? '') && builds.find(build => build.digest === moving.digest)) || builds[0];
  return current ? DEV_TAG.exec(current.name)[1] : undefined;
}

/**
 * dev-<sha> tags to delete: everything after the newest `keep`. Never `dev`
 * itself, any tag that is not dev-<full sha>, or the build `dev` points at.
 */
export function selectDevTagsToPrune(tags, keep = DEV_TAG_RETENTION) {
  if (!Number.isSafeInteger(keep) || keep < 1) throw new Error(`keep must be a positive integer, got ${keep}`);
  const moving = tags.find(tag => tag.name === DEV_MOVING_TAG);
  const builds = tags.filter(tag => DEV_TAG.test(tag.name ?? ''))
    .sort((a, b) => String(b.tag_last_pushed ?? b.last_updated ?? '').localeCompare(String(a.tag_last_pushed ?? a.last_updated ?? '')));
  return builds.slice(keep)
    .filter(tag => !(moving?.digest && tag.digest === moving.digest))
    .map(tag => tag.name);
}

// --- GitHub and Docker Hub ---------------------------------------------------

async function json(url, init = {}) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${init.method ?? 'GET'} ${url} returned HTTP ${response.status}`);
  return response.status === 204 ? undefined : response.json();
}

const githubHeaders = () => ({
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  ...(process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}),
});

async function commitCi(repository, sha, ignore) {
  const api = `https://api.github.com/repos/${repository}/commits/${sha}`;
  const [{ check_runs: checkRuns = [] }, statuses = []] = await Promise.all([
    json(`${api}/check-runs?per_page=100`, { headers: githubHeaders() }),
    json(`${api}/statuses?per_page=100`, { headers: githubHeaders() }),
  ]);
  return summarizeCi({ checkRuns, statuses }, { ignore });
}

/** CI of the main commit and of the head of the pull request that merged it. */
export async function mainCi(repository, sha, { ignore = [] } = {}) {
  const states = [await commitCi(repository, sha, ignore)];
  const pulls = await json(`https://api.github.com/repos/${repository}/commits/${sha}/pulls`, { headers: githubHeaders() }).catch(() => []);
  const merged = (pulls ?? []).find(pull => pull.merge_commit_sha === sha && pull.head?.sha);
  if (merged) states.push(await commitCi(repository, merged.head.sha, ignore));
  return combineCi(states);
}

export async function listHubTags(namespace, repository, { name = 'dev', token } = {}) {
  const tags = [];
  let url = `https://hub.docker.com/v2/namespaces/${namespace}/repositories/${repository}/tags?page_size=100&name=${name}`;
  while (url) {
    const page = await json(url, { headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
    tags.push(...(page.results ?? []));
    url = page.next || '';
  }
  return tags;
}

async function hubToken() {
  const username = process.env.DOCKERHUB_USERNAME;
  const password = process.env.DOCKERHUB_TOKEN;
  if (!username || !password) throw new Error('DOCKERHUB_USERNAME and DOCKERHUB_TOKEN are required to prune dev tags');
  const { token } = await json('https://hub.docker.com/v2/users/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }),
  });
  if (!token) throw new Error('Docker Hub login returned no token');
  return token;
}

export async function pruneDevTags({ namespace = 'propr', repository, keep = DEV_TAG_RETENTION, dryRun = false, log = console.log }) {
  if (!DEV_IMAGES.includes(repository)) throw new Error(`Refusing to prune ${repository}; expected one of ${DEV_IMAGES.join(', ')}`);
  const token = dryRun ? undefined : await hubToken();
  const doomed = selectDevTagsToPrune(await listHubTags(namespace, repository, { token }), keep);
  for (const tag of doomed) {
    log(`${dryRun ? 'Would delete' : 'Deleting'} ${namespace}/${repository}:${tag}`);
    if (!dryRun) {
      await json(`https://hub.docker.com/v2/namespaces/${namespace}/repositories/${repository}/tags/${tag}`,
        { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
    }
  }
  return doomed;
}

export function verifyLocalImages(sha, inspect = image => JSON.parse(execFileSync('docker', ['image', 'inspect', image], { encoding: 'utf8' }))[0]) {
  requireSha(sha);
  const app = validateLocalDockerImageInspection(inspect(`propr/app:${sha}`), 'app', sha, 'amd64');
  validateLocalAgentImageInspection(inspect(`propr/agent:${sha}`), sha);
  const env = Object.fromEntries((app.Config?.Env ?? []).map(entry => [entry.slice(0, entry.indexOf('=')), entry.slice(entry.indexOf('=') + 1)]));
  if (env.PROPR_BUILD_CHANNEL !== 'dev' || env.PROPR_BUILD_SHA !== sha || !env.PROPR_BUILD_DATE) {
    throw new Error('propr/app does not record the dev channel, commit and build date (PROPR_BUILD_CHANNEL, PROPR_BUILD_SHA, PROPR_BUILD_DATE)');
  }
  return env;
}

const argumentsOf = argv => {
  const args = {};
  for (let index = 0; index < argv.length; index++) {
    const key = argv[index].replace(/^--/, '');
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) args[key] = true;
    else { args[key] = next; index++; }
  }
  return args;
};

async function main() {
  const [command, ...argv] = process.argv.slice(2);
  const args = argumentsOf(argv);
  const namespace = args.namespace ?? 'propr';
  if (command === 'gate') {
    const headSha = requireSha(args['head-sha']);
    const repository = args.repository ?? process.env.GITHUB_REPOSITORY ?? 'integry/propr';
    const [ci, last] = await Promise.all([
      mainCi(repository, headSha, { ignore: [args['ignore-check'] ?? 'Build and publish dev images'] }),
      listHubTags(namespace, 'app').then(lastDevSha),
    ]);
    const decision = decideDevBuild({ headSha, lastDevSha: last, ci });
    console.log(decision.reason);
    if (args.output) appendFileSync(args.output, `publish=${decision.publish}\nsource_revision=${headSha}\nreason=${decision.reason}\n`);
  } else if (command === 'verify-local') {
    verifyLocalImages(args.sha);
    console.log(`propr/app and propr/agent ${args.sha} are linux/amd64 dev builds of the commit`);
  } else if (command === 'tags') {
    for (const tag of devImageTags(args.sha, namespace)) console.log(`${tag.source} ${tag.target}`);
  } else if (command === 'prune') {
    await pruneDevTags({ namespace, repository: args.repository, keep: args.keep ? Number(args.keep) : DEV_TAG_RETENTION, dryRun: args['dry-run'] === true });
  } else {
    throw new Error('Expected gate, verify-local, tags or prune');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
