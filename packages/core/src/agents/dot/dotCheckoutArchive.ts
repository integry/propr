import { spawn } from 'node:child_process';
import { Buffer } from 'node:buffer';

const BLOCK_BYTES = 512;
const MAX_TREE_BYTES = 2 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const MAX_FILES = 12_000;
const SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const utf8 = new TextDecoder('utf-8', { fatal: true });

/** Internal policy result. Do not reflect the exception or an entry path to an MCP client. */
export class DotCheckoutTreePolicyError extends Error {}

export interface DotArchiveLimits {
    maxTreeBytes: number;
    maxArchiveBytes: number;
    maxFiles: number;
}

const limitsDefault: DotArchiveLimits = { maxTreeBytes: MAX_TREE_BYTES, maxArchiveBytes: MAX_ARCHIVE_BYTES, maxFiles: MAX_FILES };

function readGit(cwd: string, args: string[], { maxBytes, signal, input }: { maxBytes: number; signal: AbortSignal; input?: string }): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const git = spawn('git', ['--no-optional-locks', '-c', `safe.directory=${cwd}`, '-c', 'core.hooksPath=/dev/null', ...args], {
            cwd, signal,
            env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0',
                GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', GIT_OPTIONAL_LOCKS: '0' },
            stdio: ['pipe', 'pipe', 'ignore'],
        });
        const chunks: Buffer[] = [];
        let size = 0;
        git.on('error', () => reject(new Error('Could not read the pinned Dot checkout.')));
        git.stdin.on('error', () => { /* The child close/error handler reports failure. */ });
        git.stdout.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxBytes) {
                git.kill('SIGKILL');
                reject(new Error('Dot checkout exceeds the export limit.'));
            } else chunks.push(chunk);
        });
        git.on('close', code => {
            if (code !== 0 || size > maxBytes) reject(new Error('Could not read the pinned Dot checkout.'));
            else resolve(Buffer.concat(chunks, size));
        });
        git.stdin.end(input);
    });
}

/** Read the metadata from the managed checkout, never an ambient process Git dir. */
export async function inspectDotGitCheckout(worktree: string, signal: AbortSignal): Promise<{ sha: string; common: string }> {
    const raw = await readGit(worktree, ['rev-parse', '--path-format=absolute', 'HEAD', '--git-common-dir'], { maxBytes: 8_192, signal });
    const [sha, common, ...rest] = utf8.decode(raw).trimEnd().split('\n');
    if (!SHA.test(sha) || !common || rest.length) throw new Error('Dot checkout has invalid Git metadata.');
    return { sha, common };
}

export interface DotCheckoutTreeEntry {
    path: string;
    mode: number;
    oid: string;
    size: number;
}

function allowedSegment(segment: string): boolean {
    const lower = segment.toLowerCase();
    if (!segment || segment === '.' || segment === '..' || /[\\:]/.test(segment) || /[. ]$/.test(segment) ||
        [...segment].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) return false;
    if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment)) return false;
    if (/^\.(?:git(?:modules|-credentials)?|ssh|aws|netrc|npmrc|pypirc)$/.test(lower) || /^\.env(?:$|\.(?!example$))/.test(lower)) return false;
    return !/^(?:id_(?:rsa|dsa|ecdsa|ed25519)|credentials\.json|.+\.(?:pem|p12|pfx|key))$/i.test(segment);
}

function allowedPath(path: string): boolean {
    const segments = path.split('/');
    return segments.every(allowedSegment) && !/(?:^|\/)(?:\.docker\/config\.json|\.kube\/config)(?:\/|$)/i.test(path);
}

function parseTree(raw: Buffer, maxFiles: number): DotCheckoutTreeEntry[] {
    const fields = utf8.decode(raw).split('\0');
    if (fields.pop() !== '' || fields.length > maxFiles) throw new DotCheckoutTreePolicyError('Dot checkout exceeds the file limit.');
    return fields.map(parseRegularTreeEntry);
}

function parseRegularTreeEntry(field: string): DotCheckoutTreeEntry {
    const match = /^(100644|100755) blob ([a-f0-9]{40}(?:[a-f0-9]{24})?)\s+(\d+)\t(.+)$/s.exec(field);
    if (!match) throw new DotCheckoutTreePolicyError('Dot checkout contains a non-regular file.');
    const [, mode, oid, encodedSize, path] = match;
    const size = Number(encodedSize);
    if (!Number.isSafeInteger(size) || size < 0 || !allowedPath(path)) {
        throw new DotCheckoutTreePolicyError('Dot checkout contains an ineligible path or size.');
    }
    return { mode: mode === '100755' ? 0o755 : 0o644, oid, size, path };
}

function tarPath(path: string): [Buffer, Buffer] {
    const raw = Buffer.from(path);
    if (raw.length <= 100) return [raw, Buffer.alloc(0)];
    for (let split = path.lastIndexOf('/'); split > 0; split = path.lastIndexOf('/', split - 1)) {
        const name = Buffer.from(path.slice(split + 1));
        const prefix = Buffer.from(path.slice(0, split));
        if (name.length <= 100 && prefix.length <= 155) return [name, prefix];
    }
    throw new DotCheckoutTreePolicyError('Dot checkout contains a path too long for the export format.');
}

function tarHeader(file: DotCheckoutTreeEntry): Buffer {
    const header = Buffer.alloc(BLOCK_BYTES);
    const [name, prefix] = tarPath(file.path);
    name.copy(header);
    prefix.copy(header, 345);
    const number = (offset: number, length: number, value: number) => header.write(`${value.toString(8).padStart(length - 1, '0')}\0`, offset, length, 'ascii');
    number(100, 8, file.mode);
    number(108, 8, 0);
    number(116, 8, 0);
    number(124, 12, file.size);
    number(136, 12, 0);
    header.fill(0x20, 148, 156);
    header.write('0', 156, 'ascii');
    header.write('ustar\0' + '00', 257, 'ascii');
    const checksum = header.reduce((sum, value) => sum + value, 0);
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    return header;
}

/** Apply the same tree metadata, file-kind and path rules to binary and text checkout. */
export async function readDotCheckoutTree(worktree: string, sha: string, signal: AbortSignal,
    limits: Pick<DotArchiveLimits, 'maxTreeBytes' | 'maxFiles'> = limitsDefault): Promise<DotCheckoutTreeEntry[]> {
    if (!SHA.test(sha)) throw new Error('Dot checkout requires a pinned commit.');
    const raw = await readGit(worktree, ['ls-tree', '-r', '-l', '-z', sha], { maxBytes: limits.maxTreeBytes, signal });
    const entries = parseTree(raw, limits.maxFiles);
    // Preserve the same bounded, portable path representation for every consumer.
    for (const entry of entries) tarPath(entry.path);
    return entries;
}

async function assertNamedCheckoutCommit(worktree: string, sha: string, signal: AbortSignal): Promise<void> {
    const format = await readGit(worktree, ['rev-parse', '--is-inside-work-tree', '--show-object-format=storage', '--show-prefix'],
        { maxBytes: 512, signal });
    // The worktree root must be the one selected by the caller, not an
    // ancestor discovered by Git. Match the repository's native hash width.
    const expected = sha.length === 40 ? 'true\nsha1\n\n' : 'true\nsha256\n\n';
    if (format.toString('ascii') !== expected) throw new Error('Named checkout requires a full commit ID at the repository root.');
    const identity = await readGit(worktree, ['cat-file', '--batch-check=%(objectname) %(objecttype)'],
        { maxBytes: 128, signal, input: `${sha}\n` });
    // Git can resolve even a hex-looking ref by name. Do not accept the
    // result unless it is the requested canonical commit ID, not a tree or
    // a peeled object. All readGit calls also disable replacement refs.
    if (identity.toString('ascii') !== `${sha} commit\n`) throw new Error('Named checkout requires an exact commit.');
}

export const DOT_NAMED_CHECKOUT_MAX_PATHS = 8;

/** Internal exact-name lookup, not an export or a client-callable path selector. */
export async function readDotNamedCheckoutEntries(worktree: string, sha: string, signal: AbortSignal,
    paths: readonly string[]): Promise<DotCheckoutTreeEntry[]> {
    signal.throwIfAborted();
    if (!SHA.test(sha) || paths.length > DOT_NAMED_CHECKOUT_MAX_PATHS ||
        paths.some(path => typeof path !== 'string' || Buffer.byteLength(path) > 256)) {
        throw new Error('Invalid named checkout selection.');
    }
    await assertNamedCheckoutCommit(worktree, sha, signal);
    const selected = new Set(paths.filter(allowedPath));
    if (selected.size === 0) return [];
    // Literal pathspecs are exact names, not patterns. No recursive listing for
    // directories, history, hooks, integrations or shell/agent commands.
    const raw = await readGit(worktree, ['--literal-pathspecs', 'ls-tree', '-l', '-z', '--full-tree', sha, '--', ...selected],
        { maxBytes: 4096, signal });
    const fields = utf8.decode(raw).split('\0');
    if (fields.pop() !== '' || fields.length > selected.size) throw new Error('Invalid named checkout response.');
    const entries = new Map<string, DotCheckoutTreeEntry>();
    for (const field of fields) {
        try {
            const entry = parseRegularTreeEntry(field);
            if (selected.has(entry.path)) entries.set(entry.path, entry);
        } catch (error) {
            if (!(error instanceof DotCheckoutTreePolicyError)) throw error;
        }
    }
    // Preserve the server's nomination order, not Git's tree order.
    return [...selected].flatMap(path => entries.get(path) ?? []);
}

/** Read only object IDs and byte sizes returned from the validated immutable tree. */
export async function readDotCheckoutBlobs(worktree: string, entries: readonly DotCheckoutTreeEntry[], signal: AbortSignal): Promise<readonly Buffer[]> {
    if (!entries.length) return [];
    const blobHeader = ({ oid, size }: DotCheckoutTreeEntry) => `${oid} blob ${size}\n`;
    const maxBytes = entries.reduce((sum, entry) => sum + Buffer.byteLength(blobHeader(entry)) + entry.size + 1, 0);
    const blobs = await readGit(worktree, ['cat-file', '--batch'], { maxBytes, signal,
        input: entries.map(entry => `${entry.oid}\n`).join('') });
    let offset = 0;
    const contents = entries.map(entry => {
        const prefix = Buffer.from(blobHeader(entry));
        const start = offset + prefix.length;
        const end = start + entry.size;
        if (!blobs.subarray(offset, start).equals(prefix) || blobs[end] !== 10) {
            throw new Error('Dot checkout data did not match the pinned tree.');
        }
        offset = end + 1;
        return blobs.subarray(start, end);
    });
    if (offset !== blobs.length) throw new Error('Dot checkout data did not match the pinned tree.');
    return contents;
}

export interface DotCheckoutTar { chunks: readonly Buffer[]; size: number }

/** Export raw objects rather than `git archive`, whose attributes can rewrite or omit tracked data. */
export async function makeDotCheckoutTar(worktree: string, sha: string, signal: AbortSignal,
    limits: DotArchiveLimits = limitsDefault): Promise<DotCheckoutTar> {
    const entries = await readDotCheckoutTree(worktree, sha, signal, limits);
    // The cumulative padded limit is for the whole binary export only. Text
    // consumers read small admitted pages/files and never fetch the other blobs.
    const size = archiveBytes(entries, limits.maxArchiveBytes);
    const headers = entries.map(tarHeader);
    const blobs = await readDotCheckoutBlobs(worktree, entries, signal);
    const chunks: Buffer[] = [];
    for (const [index, entry] of entries.entries()) {
        chunks.push(headers[index]);
        if (entry.size > 0) chunks.push(blobs[index]);
        const padding = (BLOCK_BYTES - (entry.size % BLOCK_BYTES)) % BLOCK_BYTES;
        if (padding) chunks.push(Buffer.alloc(padding));
    }
    chunks.push(Buffer.alloc(BLOCK_BYTES * 2));
    return { chunks, size };
}

function archiveBytes(entries: readonly DotCheckoutTreeEntry[], maxBytes: number): number {
    let size = BLOCK_BYTES * 2;
    for (const entry of entries) {
        size += BLOCK_BYTES + Math.ceil(entry.size / BLOCK_BYTES) * BLOCK_BYTES;
        if (size > maxBytes) throw new Error('Dot checkout exceeds the export limit.');
    }
    return size;
}
