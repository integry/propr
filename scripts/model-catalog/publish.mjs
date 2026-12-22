// Fixed-destination publication only. The build job has no production secret;
// the deployment job executes no catalog code and installs no packages.
import { modelFeedPrefix, firstParentCommits, historyLimit, inputs, manifestByteLimit } from './paths.mjs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const bucket = 'propr-model-catalog';
const pointer = `${modelFeedPrefix}/manifest.json`;
const maxBytes = 1024 * 1024;
const hash = b => createHash('sha256').update(b).digest('hex');
const isSha = value => /^[a-f0-9]{40}$/.test(value);
const blobKey = revision => `${modelFeedPrefix}/catalog-${revision}.json`;

function manifest(bytes) {
  if (bytes.length > manifestByteLimit) throw Error('Oversized catalog manifest');
  const data = JSON.parse(bytes);
  if (!data || Object.keys(data).some(key => !['changedAt','revision','schemaVersion','previousRevisions'].includes(key)) ||
    data.schemaVersion !== 1 || typeof data.revision !== 'string' || !/^[a-f0-9]{64}$/.test(data.revision) ||
    typeof data.changedAt !== 'string' || !Number.isFinite(Date.parse(data.changedAt)) ||
    new Date(data.changedAt).toISOString() !== data.changedAt) throw Error('Invalid v1 manifest');
  const history = data.previousRevisions;
  if (history !== undefined && (!Array.isArray(history) || history.length > historyLimit
    || history.some(revision => typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision) || revision === data.revision)
    || new Set(history).size !== history.length)) throw Error('Invalid v1 manifest history');
  return data;
}

function readBounded(path, max) {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > max) throw Error('Unexpected artifact size/type');
  return readFileSync(path);
}

export async function publishCatalog({ dir, store, isCurrent, source, isAncestor }) {
  if (!isSha(source)) throw Error('Invalid source commit');
  const bytes = readBounded(join(dir, pointer), manifestByteLimit);
  const next = manifest(bytes);
  const key = blobKey(next.revision);
  const body = readBounded(join(dir, key), maxBytes);
  if (hash(body) !== next.revision) throw Error('Catalog digest mismatch');
  if (!await isCurrent()) return 'Superseded by main';
  const previous = await store.get(pointer, manifestByteLimit);
  let unchanged = false;
  if (previous) {
    const current = manifest(previous.bytes);
    if (!isSha(previous.source) || !await isAncestor(previous.source, source)) {
      throw Error('Published catalog source is not an ancestor; refusing promotion');
    }
    unchanged = previous.bytes.equals(bytes);
    if (current.changedAt > next.changedAt) throw Error('Catalog last-change time would go backwards');
  }
  // Old immutable objects may exist after a failed promotion or a legitimate revert.
  // Never overwrite them; verify their contents before pointing clients there.
  const stored = await store.get(key, maxBytes);
  if (!stored) {
    await store.put(key, body, { create: true, source, cache: 'public, max-age=31536000, immutable' });
  } else if (hash(stored.bytes) !== next.revision) { throw Error('Invalid existing catalog blob'); }
  if (!await isCurrent()) return 'Superseded by main';
  if (unchanged) return 'Catalog already current';
  // A concurrent promotion causes the condition to fail, never an unconditional retry.
  await store.put(pointer, bytes, {
    ...(previous ? { etag: previous.etag } : { create: true }), source, cache: 'no-store',
  });
  const result = await store.get(pointer, manifestByteLimit);
  if (!result || !result.bytes.equals(bytes) || result.source !== source) throw Error('Manifest read-back mismatch');
  return `Published ${next.revision}`;
}

export function r2Store(dir, environment = process.env, execute = execFileSync) {
  const { MODEL_CATALOG_ACCOUNT_ID: account, AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY } = environment;
  if (!/^[a-f0-9]{32}$/.test(account ?? '') || !AWS_ACCESS_KEY_ID || !AWS_SECRET_ACCESS_KEY) {
    throw Error('Catalog-specific production credentials are missing or invalid');
  }
  const endpoint = `https://${account}.r2.cloudflarestorage.com`;
  // Pin the destination and disable ambient credential/profile/proxy discovery.
  const env = {
    PATH: process.env.PATH, HOME: dir, AWS_REGION: 'auto', AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY,
    AWS_EC2_METADATA_DISABLED: 'true', AWS_MAX_ATTEMPTS: '1', AWS_CONFIG_FILE: '/dev/null',
    AWS_SHARED_CREDENTIALS_FILE: '/dev/null', AWS_PAGER: '',
  };
  const aws = (action, key, args, allowAbsent = false) => {
    try {
      const out = execute('aws', ['s3api', action, '--endpoint-url', endpoint, '--bucket', bucket,
        '--key', key, '--no-cli-pager', '--cli-connect-timeout', '5', '--cli-read-timeout', '15',
        '--output', 'json', ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 25000 });
      return JSON.parse(out);
    } catch (error) {
      // Only a definite *object* absence is permission to initialize. Wrong
      // bucket/account, access denied, precondition failure and timeouts all stop.
      if (allowAbsent && /\(NoSuchKey\) when calling the GetObject operation:/.test(String(error.stderr))) return null;
      throw Error(`R2 ${action} failed for ${key}; promotion stopped`);
    }
  };
  return {
    get(key, max) {
      const path = join(dir, 'download');
      const meta = aws('get-object', key, ['--range', `bytes=0-${max}`, path], true);
      if (!meta) return null;
      const bytes = readBounded(path, max);
      if (typeof meta.ETag !== 'string' || !/^"[a-fA-F0-9-]+"$/.test(meta.ETag)) throw Error('Invalid R2 ETag');
      return { bytes, etag: meta.ETag, source: meta.Metadata?.source };
    },
    put(key, bytes, opts) {
      const path = join(dir, 'upload');
      writeFileSync(path, bytes);
      if (!opts.create && !opts.etag) throw Error('Unconditional writes are forbidden');
      aws('put-object', key, ['--body', path, '--content-type', 'application/json',
        '--cache-control', opts.cache, '--metadata', `source=${opts.source}`,
        ...(opts.create ? ['--if-none-match', '*'] : ['--if-match', opts.etag])]);
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const e = process.env;
  if (process.argv.length !== 3 || e.GITHUB_REPOSITORY !== 'integry/propr' || e.GITHUB_REF !== 'refs/heads/main'
    || !['push', 'workflow_dispatch'].includes(e.GITHUB_EVENT_NAME) || !isSha(e.GITHUB_SHA ?? '')) {
    throw Error('Publication requires the integry/propr main workflow');
  }
  // These are the only paths that can affect a build/promotion. An unrelated
  // newer main commit doesn't suppress a legitimate update; a newer edit to
  // any of these paths supersedes an old or retried run, even after a revert.
  // The job has contents:read only. Supply its ephemeral GitHub token only
  // to this exact upstream fetch; no production credential goes to git.
  const git = (...args) => {
    const env = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0' };
    if (args[0] === 'fetch') {
      if (!e.MODEL_CATALOG_REPO_READ_TOKEN) throw Error('Read-only repository token required to check main');
      env.GIT_CONFIG_COUNT = '1';
      env.GIT_CONFIG_KEY_0 = 'http.https://github.com/integry/propr.git.extraheader';
      env.GIT_CONFIG_VALUE_0 = 'AUTHORIZATION: basic ' +
        Buffer.from('x-access-token:' + e.MODEL_CATALOG_REPO_READ_TOKEN).toString('base64');
    }
    return execFileSync('git', args, { encoding: 'utf8', timeout: 30000, env }).trim();
  };
  if (git('rev-parse', 'HEAD') !== e.GITHUB_SHA) throw Error('Checkout differs from run commit');
  const last = ref => {
    const [commit] = firstParentCommits(git, ref, inputs, 1);
    if (!commit) throw Error('No catalog inputs in Git history');
    return commit;
  };
  const candidate = last('HEAD');
  const isCurrent = () => {
    git('fetch', '--quiet', '--no-tags', 'https://github.com/integry/propr.git', 'refs/heads/main');
    return last('FETCH_HEAD') === candidate;
  };
  const work = mkdtempSync(join(tmpdir(), 'propr-catalog-r2-'));
  try {
    console.log(await publishCatalog({ dir: resolve(process.argv[2]), store: r2Store(work),
      source: e.GITHUB_SHA, isCurrent, isAncestor: (older, newer) => {
        git('merge-base', '--is-ancestor', older, newer); return true;
      } }));
  } finally { rmSync(work, { recursive: true, force: true }); }
}
