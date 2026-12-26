import { isUtf8 } from 'node:buffer';
import { spawn } from 'node:child_process';
import type { GitFileInfo } from './summaryFileFilter.js';
import { isSummarizableFileSize, isTextLikeBuffer, shouldProcessFilePath } from './summaryFileFilter.js';

const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const MAX_TREE_BYTES = 64 * 1024 * 1024;
const MAX_METADATA_BYTES = 256 * 1024;
const BLOB_BATCH_SIZE = 64;
const TEXT_SAMPLE_BYTES = 8192;

/** Read only local Git objects; never the checkout, replacement objects or a lazy remote fetch. */
function readLocalGit(repoPath: string, args: string[], maxBytes: number, input?: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['--no-optional-locks', '-c', `safe.directory=${repoPath}`, '-c', 'core.hooksPath=/dev/null', ...args], {
      cwd: repoPath, timeout: 120_000, killSignal: 'SIGKILL',
      env: { PATH: process.env.PATH, LANG: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0' },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    child.on('error', () => reject(new Error(`Could not read repository Git object metadata (${args[0]})`)));
    child.stdin.on('error', () => { /* The process close/error handler reports the failure. */ });
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        child.kill('SIGKILL');
        reject(new Error('Repository Git object read exceeds the indexing limit'));
      } else chunks.push(chunk);
    });
    child.on('close', code => {
      if (code !== 0 || size > maxBytes) reject(new Error(`Could not read repository Git objects (${args[0]})`));
      else resolve(Buffer.concat(chunks, size));
    });
    child.stdin.end(input);
  });
}

export interface IndexingRevision { hash: string; commitMessage: string }

/** Resolve the branch once. No fallback to a mutable local HEAD or an unrelated branch. */
export async function resolveIndexingRevision(repoPath: string, branch: string): Promise<IndexingRevision> {
  let hash: string;
  try {
    let ref = `refs/remotes/origin/${branch}`;
    if (branch === 'HEAD') {
      const rawTarget = await readLocalGit(repoPath, ['symbolic-ref', ref], MAX_METADATA_BYTES);
      if (!isUtf8(rawTarget)) throw new Error('Invalid tracked default branch encoding');
      const target = rawTarget.toString('utf8').replace(/\r?\n$/, '');
      if (!target.startsWith('refs/remotes/origin/') || target === ref) throw new Error('Invalid tracked default branch');
      await readLocalGit(repoPath, ['check-ref-format', target], MAX_METADATA_BYTES);
      // Resolve the exact validated target, not a mutable alias that can move
      // between validation and lookup. UTF-8 decoding above is lossless.
      ref = target;
    }
    hash = (await readLocalGit(repoPath, ['show-ref', '--verify', '--hash', ref], MAX_METADATA_BYTES)).toString('ascii').trim();
  } catch (error) {
    throw new Error(`Tracked indexing branch ${branch} is unavailable; fetch the configured branch before indexing`, { cause: error });
  }
  if (!OBJECT_ID.test(hash)) throw new Error('Configured indexing branch has no valid commit ID');
  const type = (await readLocalGit(repoPath, ['cat-file', '-t', hash], MAX_METADATA_BYTES)).toString('ascii').trim();
  if (type !== 'commit') throw new Error('Configured indexing branch does not resolve to a commit');
  const message = (await readLocalGit(repoPath, ['log', '-1', '--format=%s', hash, '--'], MAX_METADATA_BYTES)).toString('utf8').trim();
  return { hash, commitMessage: message };
}

export interface RevisionTreeFile extends GitFileInfo { size: number }

/** NUL-delimited tree paths and sizes at one exact commit, not the mutable Git index. */
export async function scanRevisionTree(repoPath: string, commit: string): Promise<RevisionTreeFile[]> {
  if (!OBJECT_ID.test(commit)) throw new Error('Indexing requires a pinned commit ID');
  const raw = await readLocalGit(repoPath, ['ls-tree', '-r', '-l', '-z', '--full-tree', commit], MAX_TREE_BYTES);
  const files: RevisionTreeFile[] = [];
  for (let offset = 0; offset < raw.length;) {
    const end = raw.indexOf(0, offset);
    if (end < 0) throw new Error('Incomplete Git tree listing');
    const field = raw.subarray(offset, end);
    offset = end + 1;
    const tab = field.indexOf(0x09);
    if (tab < 0 || tab + 1 === field.length) throw new Error('Invalid Git tree entry');
    const metadata = /^([0-7]{6}) (blob|commit) ([0-9a-f]{40}(?:[0-9a-f]{24})?) +(\d+|-)$/.exec(field.toString('latin1', 0, tab));
    if (!metadata) throw new Error('Invalid Git tree entry');
    const [, mode, kind, blobHash, rawSize] = metadata;
    // Symlinks and submodules are not regular files. Never follow their targets.
    if (mode !== '100644' && mode !== '100755') continue;
    const size = Number(rawSize);
    if (kind !== 'blob' || !Number.isSafeInteger(size) || size < 0) throw new Error('Invalid regular Git tree entry');
    // Git paths are bytes; skip only names that cannot be represented losslessly as summary keys.
    const path = field.subarray(tab + 1);
    if (isUtf8(path)) files.push({ path: path.toString('utf8'), blobHash, size });
  }
  return files;
}

/** Read bounded groups of immutable object IDs; verify the batch frame and exact byte count. */
export async function* readRevisionBlobs(repoPath: string, files: readonly RevisionTreeFile[]): AsyncGenerator<{ file: RevisionTreeFile; bytes: Buffer }> {
  for (let start = 0; start < files.length; start += BLOB_BATCH_SIZE) {
    const batch = files.slice(start, start + BLOB_BATCH_SIZE);
    const headers = batch.map(file => {
      if (!OBJECT_ID.test(file.blobHash) || !Number.isSafeInteger(file.size) || file.size < 0 || !isSummarizableFileSize(file.size)) {
        throw new Error('Invalid indexed blob metadata');
      }
      return Buffer.from(`${file.blobHash} blob ${file.size}\n`);
    });
    const maxBytes = batch.reduce((sum, file, index) => sum + headers[index].length + file.size + 1, 0);
    const contents = await readLocalGit(repoPath, ['cat-file', '--batch'], maxBytes, batch.map(file => `${file.blobHash}\n`).join(''));
    let offset = 0;
    const blobs = batch.map((file, index) => {
      const header = headers[index];
      const begin = offset + header.length;
      const end = begin + file.size;
      if (!contents.subarray(offset, begin).equals(header) || contents[end] !== 10) throw new Error('Indexed blob does not match the pinned Git tree');
      offset = end + 1;
      return { file, bytes: contents.subarray(begin, end) };
    });
    if (offset !== contents.length) throw new Error('Unexpected indexed blob data');
    yield* blobs;
  }
}

/** Match the existing path, 100 KiB size and 8 KiB text sampling policy. */
export async function filterRevisionFiles(repoPath: string, tree: readonly RevisionTreeFile[]): Promise<RevisionTreeFile[]> {
  const candidates = tree.filter(file => shouldProcessFilePath(file.path) && isSummarizableFileSize(file.size));
  const processable: RevisionTreeFile[] = [];
  for await (const { file, bytes } of readRevisionBlobs(repoPath, candidates)) {
    if (isTextLikeBuffer(bytes.subarray(0, TEXT_SAMPLE_BYTES))) processable.push(file);
  }
  return processable;
}
