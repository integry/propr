#!/usr/bin/env node
/**
 * The nightly development app image (#4119), for .github/workflows/dev-app-image.yml.
 *
 *   decide  — whether to build today: main moved since the last dev build and
 *             CI on the new head is green (writes publish/sha/reason outputs)
 *   tags    — the tags a build of <sha> publishes
 *   prune   — keeps the newest KEEP (7) `dev-<sha>` tags on Docker Hub and deletes the rest
 *
 * The image itself is built by scripts/build-images.sh (the release build
 * definition), only for linux/amd64 and with PROPR_BUILD_CHANNEL=dev. There is
 * no dev agent image.
 *
 * The decisions are pure functions (exported for test/devAppImage.test.mjs);
 * the commands only gather their inputs from the GitHub and Docker Hub APIs.
 */

import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The public Docker Hub namespace (never read from a secret: see preview-runtime-images.mjs). */
export const DEV_NAMESPACE = 'propr';
export const DEV_REPOSITORY = 'app';
/** The moving tag: always the latest dev build. */
export const DEV_MOVING_TAG = 'dev';
/** How many `dev-<sha>` tags are kept. */
export const DEV_TAGS_KEPT = 7;
/** This workflow's own name: its runs never count as CI of the commit it builds. */
export const DEV_WORKFLOW_NAME = 'Dev App Image';

const SHA = /^[0-9a-f]{40}$/;
const DEV_TAG = /^dev-([0-9a-f]{40})$/;
const PASSING = new Set(['success', 'skipped', 'neutral']);

/** `dev-<full sha>`. */
export function devTag(sha) {
  if (!SHA.test(sha ?? '')) throw new Error(`Expected a full lowercase 40-character commit sha; got '${sha}'`);
  return `dev-${sha}`;
}

/** The references a build of `sha` publishes: the immutable `dev-<sha>` and the moving `dev`. */
export function devImageTags(sha, namespace = DEV_NAMESPACE) {
  const repository = `docker.io/${namespace}/${DEV_REPOSITORY}`;
  return [`${repository}:${devTag(sha)}`, `${repository}:${DEV_MOVING_TAG}`];
}

/**
 * Whether CI on a commit is green, from the GitHub Actions runs its push to
 * main started (`GET /repos/{repo}/actions/runs?head_sha=…&event=push`).
 * This workflow's own runs never count. `green`: at least one run, all
 * finished, none failed; `pending`: some still run; `red`: one failed (or was
 * cancelled); `none`: no CI ran on it.
 */
export function classifyCi(runs) {
  const relevant = (runs ?? []).filter(run => run && run.name !== DEV_WORKFLOW_NAME);
  if (relevant.length === 0) return 'none';
  // A workflow re-run keeps only its latest attempt: the newest run per workflow decides.
  const latest = new Map();
  for (const run of relevant) {
    const key = run.workflow_id ?? run.name;
    const previous = latest.get(key);
    if (!previous || (run.run_attempt ?? 1) > (previous.run_attempt ?? 1) || Date.parse(run.created_at ?? 0) > Date.parse(previous.created_at ?? 0)) latest.set(key, run);
  }
  const runsNow = [...latest.values()];
  if (runsNow.some(run => run.status === 'completed' && !PASSING.has(run.conclusion))) return 'red';
  if (runsNow.some(run => run.status !== 'completed')) return 'pending';
  return 'green';
}

/**
 * Whether to build today: only when main moved since the last dev build
 * (`lastDevSha`, null when none was published) and CI on the new head is
 * green. `force` (a manual dispatch) rebuilds an unchanged head, still only
 * on green CI.
 */
export function decideDevBuild({ headSha, lastDevSha, ci, force = false }) {
  if (!SHA.test(headSha ?? '')) return { publish: false, reason: `main has no readable head commit (${headSha})` };
  if (!force && lastDevSha === headSha) return { publish: false, reason: `main is unchanged since the last dev build (${headSha.slice(0, 7)})` };
  if (ci !== 'green') {
    const why = ci === 'red' ? 'is red' : ci === 'pending' ? 'is still running' : 'has not run';
    return { publish: false, reason: `CI on ${headSha.slice(0, 7)} ${why}` };
  }
  return { publish: true, reason: lastDevSha ? `main moved from ${lastDevSha.slice(0, 7)} to ${headSha.slice(0, 7)}, CI green` : `first dev build (${headSha.slice(0, 7)}), CI green` };
}

/**
 * The commit the moving `dev` tag names: the `dev-<sha>` tag with the same
 * digest (Docker Hub's tag list), or null when there is no `dev` tag yet.
 */
export function lastDevBuildSha(tags) {
  const moving = tags.find(tag => tag.name === DEV_MOVING_TAG);
  if (!moving?.digest) return null;
  const match = tags.find(tag => tag.name !== DEV_MOVING_TAG && DEV_TAG.test(tag.name) && tag.digest === moving.digest);
  return match ? DEV_TAG.exec(match.name)[1] : null;
}

/**
 * The `dev-<sha>` tags to delete: all but the newest `keep` (by when they
 * were pushed). The tag the moving `dev` names is always kept; nothing else
 * (releases, previews, `dev` itself) is ever touched.
 */
export function selectDevTagsToPrune(tags, keep = DEV_TAGS_KEPT) {
  const current = lastDevBuildSha(tags);
  const dev = tags
    .filter(tag => DEV_TAG.test(tag.name))
    .sort((a, b) => Date.parse(b.last_updated ?? b.tag_last_pushed ?? 0) - Date.parse(a.last_updated ?? a.tag_last_pushed ?? 0) || b.name.localeCompare(a.name));
  return dev.slice(keep).map(tag => tag.name).filter(name => !current || name !== devTag(current));
}

// ---------------------------------------------------------------------------
// Commands (network)
// ---------------------------------------------------------------------------

const HUB = 'https://hub.docker.com/v2';

async function json(fetchImpl, url, init = {}) {
  const response = await fetchImpl(url, init);
  if (!response.ok) throw new Error(`${init.method ?? 'GET'} ${url} returned HTTP ${response.status}`);
  return response.json();
}

/** Every tag of docker.io/<namespace>/app whose name starts with `dev` (Docker Hub's tag list, paginated). */
export async function listDevTags({ fetchImpl = fetch, namespace = DEV_NAMESPACE, headers = {} } = {}) {
  const tags = [];
  let url = `${HUB}/repositories/${namespace}/${DEV_REPOSITORY}/tags?page_size=100&name=${DEV_MOVING_TAG}`;
  while (url) {
    const page = await json(fetchImpl, url, { headers });
    for (const tag of page.results ?? []) {
      if (typeof tag?.name === 'string' && (tag.name === DEV_MOVING_TAG || DEV_TAG.test(tag.name))) tags.push(tag);
    }
    url = typeof page.next === 'string' && page.next.startsWith(`${HUB}/`) ? page.next : null;
  }
  return tags;
}

/** The workflow runs a push of `sha` started (GitHub Actions API). */
async function listPushRuns({ fetchImpl, repository, sha, token }) {
  const headers = { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' };
  const body = await json(fetchImpl, `https://api.github.com/repos/${repository}/actions/runs?head_sha=${sha}&event=push&branch=main&per_page=100`, { headers });
  return body.workflow_runs ?? [];
}

async function decideCommand({ fetchImpl = fetch, env = process.env } = {}) {
  const headSha = env.HEAD_SHA?.trim().toLowerCase();
  const repository = env.GITHUB_REPOSITORY ?? 'integry/propr';
  const [tags, runs] = await Promise.all([
    listDevTags({ fetchImpl }),
    listPushRuns({ fetchImpl, repository, sha: headSha, token: env.GITHUB_TOKEN }),
  ]);
  const decision = decideDevBuild({ headSha, lastDevSha: lastDevBuildSha(tags), ci: classifyCi(runs), force: env.FORCE === 'true' });
  return { ...decision, sha: headSha };
}

/** Docker Hub's API token for a username and access token. */
async function hubLogin(fetchImpl, username, password) {
  const body = await json(fetchImpl, `${HUB}/users/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  if (typeof body.token !== 'string' || !body.token) throw new Error('Docker Hub login returned no token');
  return body.token;
}

/** Deletes the `dev-<sha>` tags beyond the newest {@link DEV_TAGS_KEPT}. Returns their names. */
export async function pruneDevTags({ fetchImpl = fetch, namespace = DEV_NAMESPACE, username, password, keep = DEV_TAGS_KEPT, log = console.log } = {}) {
  if (!username || !password) throw new Error('DOCKERHUB_USERNAME and DOCKERHUB_TOKEN are required to prune dev tags');
  const token = await hubLogin(fetchImpl, username, password);
  const headers = { Authorization: `Bearer ${token}` };
  const doomed = selectDevTagsToPrune(await listDevTags({ fetchImpl, namespace, headers }), keep);
  for (const name of doomed) {
    if (!DEV_TAG.test(name)) throw new Error(`Refusing to delete ${name}: only dev-<sha> tags are pruned`);
    const response = await fetchImpl(`${HUB}/repositories/${namespace}/${DEV_REPOSITORY}/tags/${name}/`, { method: 'DELETE', headers });
    if (!response.ok && response.status !== 404) throw new Error(`Deleting ${namespace}/${DEV_REPOSITORY}:${name} returned HTTP ${response.status}`);
    log(`deleted ${namespace}/${DEV_REPOSITORY}:${name}`);
  }
  return doomed;
}

function writeOutputs(outputs, file = process.env.GITHUB_OUTPUT) {
  const lines = Object.entries(outputs).map(([key, value]) => `${key}=${String(value).replace(/\n/g, ' ')}`).join('\n');
  if (file) appendFileSync(file, `${lines}\n`);
  else console.log(lines);
}

async function main(argv) {
  const [command, ...rest] = argv;
  if (command === 'decide') {
    const decision = await decideCommand();
    console.log(decision.reason);
    writeOutputs({ publish: decision.publish, sha: decision.sha ?? '', reason: decision.reason });
  } else if (command === 'tags') {
    const sha = rest[0];
    const tags = devImageTags(sha);
    writeOutputs({ immutable: tags[0], moving: tags[1] });
  } else if (command === 'prune') {
    const pruned = await pruneDevTags({ username: process.env.DOCKERHUB_USERNAME, password: process.env.DOCKERHUB_TOKEN });
    console.log(pruned.length ? `Pruned ${pruned.length} dev tag(s).` : `Nothing to prune: at most ${DEV_TAGS_KEPT} dev tags exist.`);
  } else {
    throw new Error('Expected decide, tags <sha>, or prune');
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
