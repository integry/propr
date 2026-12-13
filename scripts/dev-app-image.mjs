#!/usr/bin/env node
/**
 * The nightly development images (#4119), for .github/workflows/dev-app-image.yml.
 *
 *   decide  — whether to build today: no dev build was published yet today
 *             (UTC), main moved since the last dev build, and the PR's CI passed — the merged PR that produced the new head
 *             passed every check on its final head, and no push run on the
 *             head failed (writes publish/sha/reason outputs)
 *   tags    — the tags a build of <sha> publishes
 *   prune   — keeps the newest KEEP (7) `dev-<sha>` tags on Docker Hub and deletes the rest
 *
 * Images are built by scripts/build-images.sh (the release build
 * definition), only for linux/amd64 and with PROPR_BUILD_CHANNEL=dev. The app
 * moving tag is the channel pointer and is promoted last.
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
export const DEV_REPOSITORIES = ['agent', 'ui', 'docs', DEV_REPOSITORY];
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
export function devImageTags(sha, name = DEV_REPOSITORY) {
  if (!DEV_REPOSITORIES.includes(name)) throw new Error(`Unknown dev repository: ${name}`);
  const repository = `docker.io/${DEV_NAMESPACE}/${name}`;
  return [`${repository}:${devTag(sha)}`, `${repository}:${DEV_MOVING_TAG}`];
}

/**
 * The pull request that produced `sha` on main, from
 * `GET /repos/{repo}/commits/{sha}/pulls`: merged, with `sha` as its merge
 * commit. Main is squash-merged, so the commit has no PR checks of its own and
 * is judged by this PR's final head. Null for a direct push.
 */
export function findMergedPullRequest(pulls, sha) {
  return (pulls ?? []).find(pull => pull && pull.merged_at && pull.merge_commit_sha === sha && SHA.test(pull.head?.sha ?? '')) ?? null;
}

/**
 * The state of a pull request's final head, from its check runs
 * (`GET /repos/{repo}/commits/{pr head sha}/check-runs`, the latest run per
 * check). `green`: every run completed with success, skipped or neutral;
 * `red`: one completed otherwise; `pending`: some still run; `none`: no checks.
 */
export function classifyPrChecks(checkRuns) {
  const runs = (checkRuns ?? []).filter(Boolean);
  if (runs.length === 0) return 'none';
  if (runs.some(run => run.status === 'completed' && !PASSING.has(run.conclusion))) return 'red';
  if (runs.some(run => run.status !== 'completed')) return 'pending';
  return 'green';
}

const runTime = run => Date.parse(run.created_at ?? 0) || 0;

/**
 * The state of the GitHub Actions runs a push of the commit to main started
 * (`GET /repos/{repo}/actions/runs?head_sha=…&event=push`; on main these are
 * CodeQL and the docs push, not the tests). This workflow's own runs never
 * count. The newest run of each workflow decides, so a cancelled run is not
 * red when a newer run of the same workflow on the commit succeeded, and a
 * re-run replaces the attempt before it. `red`: one failed (or the newest was
 * cancelled); `pending`: some still run; `green`: all passed or none ran.
 */
export function classifyPushRuns(runs) {
  const latest = new Map();
  for (const run of (runs ?? []).filter(run => run && run.name !== DEV_WORKFLOW_NAME)) {
    const key = run.workflow_id ?? run.name;
    const previous = latest.get(key);
    const newer = !previous
      || runTime(run) > runTime(previous)
      || (runTime(run) === runTime(previous) && ((run.run_attempt ?? 1) > (previous.run_attempt ?? 1) || (run.id ?? 0) > (previous.id ?? 0)));
    if (newer) latest.set(key, run);
  }
  const runsNow = [...latest.values()];
  if (runsNow.some(run => run.status === 'completed' && !PASSING.has(run.conclusion))) return 'red';
  if (runsNow.some(run => run.status !== 'completed')) return 'pending';
  return 'green';
}

/**
 * Whether the head of main passed CI: the PR that produced it passed every
 * check on its final head, and no push run on the commit itself failed.
 * Returns `{ state, detail }`; `state` is `green`, `red`, `pending` or `none`
 * (no merged PR for the commit, e.g. a direct push, or a PR with no checks).
 * The Nightly Test Suite is deliberately not the gate.
 */
export function classifyCommitCi({ pullRequest, prChecks, pushRuns }) {
  const push = classifyPushRuns(pushRuns);
  if (push === 'red') return { state: 'red', detail: 'a push run on it failed' };
  if (!pullRequest) return { state: 'none', detail: 'it has no merged pull request (a direct push)' };
  const pr = classifyPrChecks(prChecks);
  const name = `#${pullRequest.number}`;
  if (pr === 'red') return { state: 'red', detail: `a check on ${name} failed` };
  if (pr === 'none') return { state: 'none', detail: `${name} has no checks` };
  if (pr === 'pending' || push === 'pending') return { state: 'pending', detail: pr === 'pending' ? `checks on ${name} are still running` : 'a push run on it is still running' };
  return { state: 'green', detail: `${name} passed CI` };
}

/** The UTC calendar day (`2026-12-10`) of a time, or null when it is not one. */
function utcDay(value) {
  const time = typeof value === 'number' ? value : Date.parse(value ?? '');
  return Number.isFinite(time) ? new Date(time).toISOString().slice(0, 10) : null;
}

/**
 * Whether to build today: at most once a UTC day (`lastBuiltAt`, when the
 * last dev build was published, null when none was; `now`, the time of this
 * run), only when main moved since the last dev build (`lastDevSha`, null
 * when none was published), and only when the PR's CI passed (`ci`, from
 * {@link classifyCommitCi}, or just its state). The limits apply to scheduled
 * and manual runs alike: nothing overrides them.
 */
export function decideDevBuild({ headSha, lastDevSha, lastBuiltAt = null, now = Date.now(), ci, incomplete = false }) {
  const { state, detail } = typeof ci === 'string' ? { state: ci, detail: null } : (ci ?? { state: 'none', detail: null });
  if (!SHA.test(headSha ?? '')) return { publish: false, reason: `main has no readable head commit (${headSha})` };
  if (lastDevSha === headSha && !incomplete) return { publish: false, reason: `main is unchanged since the last dev build (${headSha.slice(0, 7)})` };
  const today = utcDay(now);
  if (!today) return { publish: false, reason: 'the current time cannot be read, so the daily limit cannot be checked' };
  if (lastBuiltAt && utcDay(lastBuiltAt) === today) {
    return { publish: false, reason: `a dev build was already published today (${lastBuiltAt}); at most one is published a day` };
  }
  if (state !== 'green') {
    const why = state === 'red' ? 'is red' : state === 'pending' ? 'is still running' : 'has not run';
    return { publish: false, reason: `CI on ${headSha.slice(0, 7)} ${why}${detail ? `: ${detail}` : ''}` };
  }
  const passed = detail ?? 'CI green';
  if (incomplete) return { publish: true, reason: `completing the dev image set of ${headSha.slice(0, 7)}, ${passed}` };
  return { publish: true, reason: lastDevSha ? `main moved from ${lastDevSha.slice(0, 7)} to ${headSha.slice(0, 7)}, ${passed}` : `first dev build (${headSha.slice(0, 7)}), ${passed}` };
}

/**
 * When the last dev build was published: the newest push of any dev tag
 * (`dev` or `dev-<sha>`, Docker Hub's `tag_last_pushed`), so a run that
 * pushed its `dev-<sha>` but not `dev` still counts. Null when none was.
 */
export function lastDevBuildAt(tags) {
  let newest = null;
  for (const tag of tags ?? []) {
    if (!tag || (tag.name !== DEV_MOVING_TAG && !DEV_TAG.test(tag.name ?? ''))) continue;
    const time = Date.parse(tag.tag_last_pushed ?? tag.last_updated ?? '');
    if (Number.isFinite(time) && (newest === null || time > newest)) newest = time;
  }
  return newest === null ? null : new Date(newest).toISOString();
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

/** Every tag of docker.io/<namespace>/<name> whose name starts with `dev` (Docker Hub's tag list, paginated). */
export async function listDevTags({ fetchImpl = fetch, namespace = DEV_NAMESPACE, name = DEV_REPOSITORY, headers = {} } = {}) {
  const tags = [];
  let url = `${HUB}/repositories/${namespace}/${name}/tags?page_size=100&name=${DEV_MOVING_TAG}`;
  while (url) {
    const page = await json(fetchImpl, url, { headers });
    for (const tag of page.results ?? []) {
      if (typeof tag?.name === 'string' && (tag.name === DEV_MOVING_TAG || DEV_TAG.test(tag.name))) tags.push(tag);
    }
    url = typeof page.next === 'string' && page.next.startsWith(`${HUB}/`) ? page.next : null;
  }
  return tags;
}

const githubHeaders = token => ({ Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' });

/** The workflow runs a push of `sha` started (GitHub Actions API). */
async function listPushRuns({ fetchImpl, repository, sha, headers }) {
  const body = await json(fetchImpl, `https://api.github.com/repos/${repository}/actions/runs?head_sha=${sha}&event=push&branch=main&per_page=100`, { headers });
  return body.workflow_runs ?? [];
}

/** The pull requests associated with commit `sha`. */
async function listCommitPulls({ fetchImpl, repository, sha, headers }) {
  const body = await json(fetchImpl, `https://api.github.com/repos/${repository}/commits/${sha}/pulls?per_page=100`, { headers });
  return Array.isArray(body) ? body : [];
}

/** Every check run on commit `sha` (the latest run of each check), paginated. */
export async function listCheckRuns({ fetchImpl = fetch, repository, sha, headers = {} }) {
  const runs = [];
  for (let page = 1; ; page += 1) {
    const body = await json(fetchImpl, `https://api.github.com/repos/${repository}/commits/${sha}/check-runs?filter=latest&per_page=100&page=${page}`, { headers });
    const batch = body.check_runs ?? [];
    runs.push(...batch);
    if (batch.length < 100 || (typeof body.total_count === 'number' && runs.length >= body.total_count)) return runs;
  }
}

/** Gathers what {@link classifyCommitCi} needs for `sha` on main. */
export async function readCommitCi({ fetchImpl = fetch, repository, sha, token }) {
  const headers = githubHeaders(token);
  const [pushRuns, pulls] = await Promise.all([
    listPushRuns({ fetchImpl, repository, sha, headers }),
    listCommitPulls({ fetchImpl, repository, sha, headers }),
  ]);
  const pullRequest = findMergedPullRequest(pulls, sha);
  const prChecks = pullRequest ? await listCheckRuns({ fetchImpl, repository, sha: pullRequest.head.sha, headers }) : [];
  return classifyCommitCi({ pullRequest, prChecks, pushRuns });
}

export async function decideCommand({ fetchImpl = fetch, env = process.env, now = Date.now } = {}) {
  const headSha = env.HEAD_SHA?.trim().toLowerCase();
  const repository = env.GITHUB_REPOSITORY ?? 'integry/propr';
  if (!SHA.test(headSha ?? '')) return { ...decideDevBuild({ headSha, lastDevSha: null, ci: 'none' }), sha: headSha };
  const [tags, ci] = await Promise.all([
    listDevTags({ fetchImpl }),
    readCommitCi({ fetchImpl, repository, sha: headSha, token: env.GITHUB_TOKEN }),
  ]);
  const lastDevSha = lastDevBuildSha(tags);
  // A pre-upgrade app-only head needs one backfill, even if main has not
  // moved. Never bypass the UTC limit or the merged-PR checks.
  const companions = DEV_REPOSITORIES.filter(name => name !== DEV_REPOSITORY);
  const incomplete = lastDevSha === headSha && (await Promise.all(
    companions.map(name => listDevTags({ fetchImpl, name })),
  )).some(list => lastDevBuildSha(list) !== headSha);
  const decision = decideDevBuild({ headSha, lastDevSha, lastBuiltAt: lastDevBuildAt(tags), now: now(), ci, incomplete });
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
export async function pruneDevTags({ fetchImpl = fetch, namespace = DEV_NAMESPACE, username, password, expectedSha, keep = DEV_TAGS_KEPT, log = console.log } = {}) {
  if (!username || !password) throw new Error('DOCKERHUB_USERNAME and DOCKERHUB_TOKEN are required to prune dev tags');
  const token = await hubLogin(fetchImpl, username, password);
  const headers = { Authorization: `Bearer ${token}` };
  // Prune app tags first. Even after an interrupted run (or out-of-order
  // uploads), never remove a companion still named by any retained snapshot.
  const lists = new Map(await Promise.all(
    DEV_REPOSITORIES.map(async name => [name, await listDevTags({ fetchImpl, namespace, name, headers })]),
  ));
  // Hub's paginated API may lag the registry. Never treat a stale listing as
  // permission to delete; retention can catch up on the next healthy run.
  if (expectedSha && [...lists.values()].some(tags => lastDevBuildSha(tags) !== expectedSha)) {
    log('Tag listings have not converged on the new snapshot; skipping pruning.');
    return [];
  }
  const appTags = lists.get(DEV_REPOSITORY);
  const dropped = new Set(selectDevTagsToPrune(appTags, keep));
  const retained = new Set(appTags.map(tag => tag.name).filter(name => !dropped.has(name)));
  const doomed = [];
  for (const [repo, tags] of [...lists].reverse()) {
    for (const name of selectDevTagsToPrune(tags, keep)) {
      if (retained.has(name)) continue;
      if (!DEV_TAG.test(name)) throw new Error(`Refusing to delete ${name}: only dev-<sha> tags are pruned`);
      const response = await fetchImpl(`${HUB}/repositories/${namespace}/${repo}/tags/${name}/`, { method: 'DELETE', headers });
      if (!response.ok && response.status !== 404) throw new Error(`Deleting ${namespace}/${repo}:${name} returned HTTP ${response.status}`);
      log(`deleted ${namespace}/${repo}:${name}`);
      doomed.push(`${repo}:${name}`);
    }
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
    const pruned = await pruneDevTags({ username: process.env.DOCKERHUB_USERNAME, password: process.env.DOCKERHUB_TOKEN, expectedSha: process.env.HEAD_SHA });
    console.log(pruned.length ? `Pruned ${pruned.length} dev tag(s).` : `No dev tags pruned.`);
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
