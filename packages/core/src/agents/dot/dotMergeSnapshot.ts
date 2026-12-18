import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DOT_AGENT_MERGE_MAX_BYTES, DOT_AGENT_MERGE_MAX_FILES, DOT_AGENT_MERGE_MAX_FILE_BYTES } from '@propr/shared';

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MARKER = /^(?:<{7,}|={7,}|>{7,}|\|{7,})(?:\s|$)/m;
const SENSITIVE_COMPONENT = /^(?:\.git[^/]*|\.propr|\.env(?:$|\.)|\.ssh|\.aws|\.kube|\.npmrc|\.netrc|\.pypirc|\.docker|credentials(?:$|\.)|secrets?(?:$|\.))/i;
const KEY_FILE = /(?:\.(?:pem|key|p12|pfx)|^id_(?:rsa|dsa|ecdsa|ed25519)(?!\.pub$))$/i;
const PRIVATE_KEY = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/;
// Refuse obvious token literals even in otherwise permitted source files.
const TOKEN_LITERAL = /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|sk-(?:ant-api|proj-|svcacct-)[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{16})\b/;
const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

interface ConflictFile {
    readonly path: string;
    readonly base: string | null;
    readonly ours: string;
    readonly theirs: string;
    readonly marked: string;
}

export interface DotMergeSnapshotContext {
    readonly worktreePath: string;
    readonly previousHeadSha: string;
    readonly baseCommit: string;
    readonly conflictedFiles: readonly string[];
}

export interface DotMergeSnapshot {
    readonly snapshotId: string;
    readonly previousHeadSha: string;
    readonly baseCommit: string;
    readonly files: readonly ConflictFile[];
}

export interface DotMergeCarrier {
    readonly snapshot: DotMergeSnapshot;
    readonly commitSha: string;
}

export interface DotMergeEdit {
    readonly path: string;
    readonly text: string;
}

function git(cwd: string, ...args: string[]): Buffer {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    return execFileSync('git', ['--no-optional-locks', '--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
        cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000, maxBuffer: 1024 * 1024,
    });
}

function fail(): never {
    // Don't echo the worktree, path, source text, Git output, or Dot response
    // into public job logs. ProPR keeps ownership of the unchanged branch.
    throw new Error('Dot cannot safely resolve these merge conflicts. Use a configured local agent.');
}

function verify(condition: unknown): asserts condition {
    if (!condition) fail();
}

function digest(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function verifyText(value: string) {
    verify(Buffer.byteLength(value) <= DOT_AGENT_MERGE_MAX_FILE_BYTES && Buffer.from(value).toString('utf8') === value);
    // eslint-disable-next-line no-control-regex -- Disallow bytes that indicate non-text payloads.
    verify(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value) && !PRIVATE_KEY.test(value) && !TOKEN_LITERAL.test(value));
    return value;
}

function text(buffer: Buffer): string {
    verify(buffer.length <= DOT_AGENT_MERGE_MAX_FILE_BYTES);
    return verifyText(decode.decode(buffer));
}

function checkPacket(value: unknown) {
    // The stringified packet is itself put inside the lease's JSON string.
    verify(Buffer.byteLength(JSON.stringify(JSON.stringify(value))) <= DOT_AGENT_MERGE_MAX_BYTES);
}

function checkPath(path: string) {
    // eslint-disable-next-line no-control-regex -- Disallow ambiguous paths with control characters.
    verify(path.length <= 255 && !/[\\:\u0000-\u001f\u007f]/.test(path));
    verify(path.split('/').every(part => part && part !== '.' && part !== '..' && !/[. ]$/.test(part) &&
        !SENSITIVE_COMPONENT.test(part) && !KEY_FILE.test(part)));
    return path;
}

function markerFile(root: string, path: string): string {
    const segments = checkPath(path).split('/');
    let absolute = root;
    for (const [i, part] of segments.entries()) {
        absolute = join(absolute, part);
        const info = lstatSync(absolute);
        verify(i === segments.length - 1 ? info.isFile() : info.isDirectory());
    }
    const fd = openSync(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const info = fstatSync(fd);
        verify(info.isFile() && info.nlink === 1 && (info.mode & 0o111) === 0 && info.size <= DOT_AGENT_MERGE_MAX_FILE_BYTES);
        const buffer = Buffer.alloc(DOT_AGENT_MERGE_MAX_FILE_BYTES + 1);
        const count = readSync(fd, buffer, 0, buffer.length, 0);
        verify(count === info.size && count === fstatSync(fd).size);
        return text(buffer.subarray(0, count));
    } finally { closeSync(fd); }
}

function ref(root: string, name: string): string {
    return decode.decode(git(root, 'rev-parse', '--verify', name)).trim();
}

function getRoot(cwd: string): string {
    const root = realpathSync(cwd);
    verify(realpathSync(decode.decode(git(root, 'rev-parse', '--show-toplevel')).trimEnd()) === root);
    return root;
}

function mergeHeadFile(root: string) {
    return decode.decode(git(root, 'rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD')).trimEnd();
}

function mergeIdentity(root: string, previousHeadSha: string, baseCommit: string) {
    verify(SHA.test(previousHeadSha) && SHA.test(baseCommit) && previousHeadSha !== baseCommit);
    const mergeHead = mergeHeadFile(root);
    const info = lstatSync(mergeHead);
    verify(info.isFile() && info.size === baseCommit.length + 1);
    verify(ref(root, 'HEAD') === previousHeadSha && readFileSync(mergeHead, 'ascii') === `${baseCommit}\n`);
}

function mergeStages(root: string): string {
    return decode.decode(git(root, 'ls-files', '--unmerged', '-z', '--'));
}

function readStages(input: string): Map<string, Map<string, string>> {
    verify(input.endsWith('\0'));
    const files = new Map<string, Map<string, string>>();
    for (const line of input.slice(0, -1).split('\0')) {
        const match = /^100644 ((?:[0-9a-f]{40}|[0-9a-f]{64})) ([123])\t([^\n]+)$/.exec(line);
        verify(match);
        const [, oid, stage, path] = match;
        checkPath(path);
        const stages = files.get(path) ?? new Map<string, string>();
        verify(!stages.has(stage));
        stages.set(stage, oid);
        files.set(path, stages);
        verify(files.size <= DOT_AGENT_MERGE_MAX_FILES);
    }
    return files;
}

function readBlob(root: string, oid: string): string {
    const size = Number(decode.decode(git(root, 'cat-file', '-s', oid)).trim());
    verify(Number.isSafeInteger(size) && size >= 0 && size <= DOT_AGENT_MERGE_MAX_FILE_BYTES);
    const blob = git(root, 'cat-file', 'blob', oid);
    verify(blob.length === size);
    return text(blob);
}

function readConflict(root: string, path: string, stages: Map<string, string>): ConflictFile {
    const ours = stages.get('2');
    const theirs = stages.get('3');
    const base = stages.get('1');
    // No add/delete, mode-only or type conflicts. Both sides must be text.
    verify(ours && theirs);
    const marked = markerFile(root, path);
    verify(MARKER.test(marked));
    return { path, base: base ? readBlob(root, base) : null, ours: readBlob(root, ours), theirs: readBlob(root, theirs), marked };
}

/** Call inside performConflictResolution.onMerged, before the temporary commit clears the index stages. */
export function captureDotMergeSnapshot(context: DotMergeSnapshotContext): DotMergeSnapshot {
    const { worktreePath, baseCommit, previousHeadSha, conflictedFiles } = context;
    try {
        const root = getRoot(worktreePath);
        mergeIdentity(root, previousHeadSha, baseCommit);
        verify(conflictedFiles.length > 0 && conflictedFiles.length <= DOT_AGENT_MERGE_MAX_FILES);
        const allowed = new Set(conflictedFiles);
        verify(allowed.size === conflictedFiles.length && new Set(conflictedFiles.map(file => file.toLowerCase())).size === allowed.size);
        const stageInput = mergeStages(root);
        const stages = readStages(stageInput);
        verify(stages.size === allowed.size);
        const files = [...stages.entries()].map(([path, stageMap]) => {
            verify(allowed.has(path));
            return readConflict(root, path, stageMap);
        });
        mergeIdentity(root, previousHeadSha, baseCommit);
        verify(mergeStages(root) === stageInput);
        const payload = { previousHeadSha, baseCommit, files };
        const snapshot = { ...payload, snapshotId: digest(payload) };
        checkPacket(snapshot);
        return snapshot;
    } catch { return fail(); }
}

function assertCarrier(root: string, snapshot: DotMergeSnapshot, commitSha: string) {
    const { previousHeadSha, baseCommit, files, snapshotId } = snapshot;
    verify(digest({ previousHeadSha, baseCommit, files }) === snapshotId);
    verify(SHA.test(commitSha) && commitSha !== previousHeadSha && commitSha !== baseCommit);
    verify(ref(root, 'HEAD') === commitSha);
    verify(decode.decode(git(root, 'rev-list', '--parents', '-1', 'HEAD')).trim() === `${commitSha} ${previousHeadSha}`);
    const status = git(root, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none', '--');
    verify(status.length === 0 && !mergeStages(root));
    verify(!lstatSync(mergeHeadFile(root), { throwIfNoEntry: false }));
    for (const file of files) verify(markerFile(root, file.path) === file.marked);
}

/** Call in resolveConflicts after the merge engine commits its temporary marked tree; retain the returned exact SHA. */
export function bindDotMergeCarrier(worktreePath: string, snapshot: DotMergeSnapshot): DotMergeCarrier {
    try {
        const root = getRoot(worktreePath);
        const commitSha = ref(root, 'HEAD');
        assertCarrier(root, snapshot, commitSha);
        return { snapshot, commitSha };
    } catch { return fail(); }
}

function record(value: unknown, keys: readonly string[]): Record<string, unknown> {
    verify(value !== null && typeof value === 'object' && !Array.isArray(value));
    verify(Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
    const descriptors = Object.getOwnPropertyDescriptors(value);
    verify(Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(descriptors, key) && 'value' in descriptors[key]));
    return value as Record<string, unknown>;
}

/** Validates exact-path text responses and your unchanged local carrier, without any Git or file mutation. */
export function validateDotMergeResolutions(worktreePath: string, carrier: DotMergeCarrier, response: unknown): DotMergeEdit[] {
    try {
        const { snapshot, commitSha } = carrier;
        const { snapshotId, files } = record(response, ['snapshotId', 'files']);
        verify(snapshotId === snapshot.snapshotId && Array.isArray(files) && files.length === snapshot.files.length);
        const expected = new Set(snapshot.files.map(file => file.path));
        const edits: DotMergeEdit[] = [];
        for (const input of files as unknown[]) {
            const { path, text } = record(input, ['path', 'text']);
            verify(typeof path === 'string' && expected.delete(path) && typeof text === 'string');
            verifyText(text);
            verify(!MARKER.test(text));
            edits.push({ path, text });
        }
        checkPacket(edits);
        assertCarrier(getRoot(worktreePath), snapshot, commitSha);
        return edits;
    } catch { return fail(); }
}
