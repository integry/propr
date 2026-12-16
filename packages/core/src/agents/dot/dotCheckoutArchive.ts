import { spawn } from 'node:child_process';
import { Buffer } from 'node:buffer';

const BLOCK_BYTES = 512;
const MAX_TREE_BYTES = 2 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const MAX_FILES = 12_000;
const SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const utf8 = new TextDecoder('utf-8', { fatal: true });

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

interface TreeEntry {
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

function parseTree(raw: Buffer, limits: DotArchiveLimits): { entries: TreeEntry[]; tarSize: number; batchSize: number } {
    const fields = utf8.decode(raw).split('\0');
    if (fields.pop() !== '' || fields.length > limits.maxFiles) throw new Error('Dot checkout exceeds the file limit.');
    let tarSize = BLOCK_BYTES * 2;
    let batchSize = 0;
    const entries = fields.map(field => {
        const match = /^(100644|100755) blob ([a-f0-9]{40}(?:[a-f0-9]{24})?)\s+(\d+)\t(.+)$/s.exec(field);
        if (!match) throw new Error('Dot checkout contains a non-regular file.');
        const [, mode, oid, encodedSize, path] = match;
        const size = Number(encodedSize);
        if (!Number.isSafeInteger(size) || size < 0 || !allowedPath(path)) {
            throw new Error('Dot checkout contains an ineligible path or size.');
        }
        tarSize += BLOCK_BYTES + Math.ceil(size / BLOCK_BYTES) * BLOCK_BYTES;
        batchSize += Buffer.byteLength(`${oid} blob ${size}\n`) + size + 1;
        if (tarSize > limits.maxArchiveBytes) throw new Error('Dot checkout exceeds the export limit.');
        return { mode: mode === '100755' ? 0o755 : 0o644, oid, size, path };
    });
    return { entries, tarSize, batchSize };
}

function tarPath(path: string): [Buffer, Buffer] {
    const raw = Buffer.from(path);
    if (raw.length <= 100) return [raw, Buffer.alloc(0)];
    for (let split = path.lastIndexOf('/'); split > 0; split = path.lastIndexOf('/', split - 1)) {
        const name = Buffer.from(path.slice(split + 1));
        const prefix = Buffer.from(path.slice(0, split));
        if (name.length <= 100 && prefix.length <= 155) return [name, prefix];
    }
    throw new Error('Dot checkout contains a path too long for the export format.');
}

function tarHeader(file: TreeEntry): Buffer {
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

export interface DotCheckoutTar { chunks: readonly Buffer[]; size: number }

/** Export raw objects rather than `git archive`, whose attributes can rewrite or omit tracked data. */
export async function makeDotCheckoutTar(worktree: string, sha: string, signal: AbortSignal,
    limits: DotArchiveLimits = limitsDefault): Promise<DotCheckoutTar> {
    if (!SHA.test(sha)) throw new Error('Dot checkout requires a pinned commit.');
    const raw = await readGit(worktree, ['ls-tree', '-r', '-l', '-z', sha], { maxBytes: limits.maxTreeBytes, signal });
    const tree = parseTree(raw, limits);
    const chunks: Buffer[] = [];
    // Pre-validate path encoding before asking Git for contents.
    const headers = tree.entries.map(tarHeader);
    const blobs = await readGit(worktree, ['cat-file', '--batch'], { maxBytes: tree.batchSize, signal,
        input: tree.entries.map(entry => `${entry.oid}\n`).join('') });
    let offset = 0;
    for (const [index, entry] of tree.entries.entries()) {
        const prefix = Buffer.from(`${entry.oid} blob ${entry.size}\n`);
        const end = offset + prefix.length + entry.size;
        if (!blobs.subarray(offset, offset + prefix.length).equals(prefix) || blobs[end] !== 10) {
            throw new Error('Dot checkout data did not match the pinned tree.');
        }
        chunks.push(headers[index]);
        if (entry.size > 0) chunks.push(blobs.subarray(offset + prefix.length, end));
        const padding = (BLOCK_BYTES - (entry.size % BLOCK_BYTES)) % BLOCK_BYTES;
        if (padding) chunks.push(Buffer.alloc(padding));
        offset = end + 1;
    }
    if (offset !== blobs.length) throw new Error('Dot checkout data did not match the pinned tree.');
    chunks.push(Buffer.alloc(BLOCK_BYTES * 2));
    return { chunks, size: tree.tarSize };
}
