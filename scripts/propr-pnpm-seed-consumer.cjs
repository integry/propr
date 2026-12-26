'use strict';
// Trusted provider-side native pnpm seed consumer. No package code execution,
// tar extraction, provider credentials, ambient configuration or network I/O.
// This fixed program is installed root-owned in the agent image. Production
// entrypoint is constrained to one read-only seed mount and per-run cache root.
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const ROOT = '/opt/propr/dependency-cache-seed';
const CACHE = '/tmp/propr-setup-cache';
const FILE = 'propr-pnpm-native-store-v1.bin';
const MAGIC = Buffer.from('PROPR-PNPM-NATIVE-STORE1\n');
const PROTOCOL = 'propr-pnpm-native-replay-v1';
const VERSION = '10.12.1';
const LIMIT = 512 * 1024 * 1024;
const MAX_INDEX = 8 * 1024 * 1024;
const MAX_RECEIPT = 32 * 1024 * 1024;
const MAX_FILES = 102_000;
const HEX = /^[a-f0-9]{64}$/;
const SRI = /^sha512-[A-Za-z0-9+/]{86}==$/;
const CONTENT_PATH = /^v10\/files\/([a-f0-9]{2})\/([a-f0-9]{126})(-exec)?$/;
const INDEX_PATH = /^v10\/index\/[a-f0-9]{2}\/[a-f0-9]{62}-(?:@[a-z0-9][a-z0-9._-]*\+)?[a-z0-9][a-z0-9._-]*@(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})(?:-[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?\.json$/;
const AGENTS = new Set(['claude', 'codex', 'antigravity', 'opencode', 'vibe', 'grok', 'pi']);
const sha = (kind, bytes) => crypto.createHash(kind).update(bytes).digest('hex');
function requireSeed(condition) { if (!condition) throw new Error('Unsupported or invalid native seed'); }
function ownDirectory(stat) { return stat.isDirectory() && !stat.isSymbolicLink() && stat.uid === process.geteuid() && !(stat.mode & 0o022); }
function sameInode(a, b) { return a.dev === b.dev && a.ino === b.ino; }
function sameFile(a, b) { return sameInode(a, b) && a.size === b.size && a.mode === b.mode && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs; }
function plain(value, fields) {
    requireSeed(value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype);
    requireSeed(!fields || Object.keys(value).every(key => fields.includes(key)));
    return value;
}
function strictJson(bytes) {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const value = JSON.parse(text), canonical = JSON.stringify(value);
    requireSeed(text === canonical || text === `${canonical}\n`);
    return value;
}
function validMode(mode) { return Number.isSafeInteger(mode) && mode >= 0 && mode <= 0o777 && !(mode & 0o022) && (mode & 0o400); }
function parseReceipt(bytes, expectedBytes) {
    const value = plain(strictJson(bytes), ['protocol', 'artifact', 'managerVersion', 'files']);
    const artifact = plain(value.artifact, ['digest', 'bytes']);
    requireSeed(value.protocol === PROTOCOL && value.managerVersion === VERSION && typeof artifact.digest === 'string' && HEX.test(artifact.digest)
        && Number.isSafeInteger(artifact.bytes) && artifact.bytes > 0 && artifact.bytes <= LIMIT && Array.isArray(value.files) && value.files.length > 0 && value.files.length <= MAX_FILES);
    let previous = '', total = MAGIC.length + 4 + bytes.length;
    for (const raw of value.files) {
        const file = plain(raw, ['path', 'bytes', 'mode', 'sha256']);
        requireSeed(typeof file.path === 'string' && file.path.length <= 512 && file.path > previous && (CONTENT_PATH.test(file.path) || INDEX_PATH.test(file.path))
            && Number.isSafeInteger(file.bytes) && file.bytes >= 0 && file.bytes <= (INDEX_PATH.test(file.path) ? MAX_INDEX : 64 * 1024 * 1024)
            && typeof file.sha256 === 'string' && HEX.test(file.sha256) && validMode(file.mode));
        previous = file.path; total += file.bytes;
        requireSeed(total <= expectedBytes);
    }
    requireSeed(total === expectedBytes);
    return value.files;
}
function contentPath(integrity, executable) {
    requireSeed(typeof integrity === 'string' && SRI.test(integrity));
    const digest = Buffer.from(integrity.slice(7), 'base64');
    requireSeed(digest.length === 64 && digest.toString('base64') === integrity.slice(7));
    const hex = digest.toString('hex');
    return `v10/files/${hex.slice(0, 2)}/${hex.slice(2)}${executable ? '-exec' : ''}`;
}
function validateIndex(relative, bytes, contents, referenced) {
    const value = plain(strictJson(bytes), ['name', 'version', 'requiresBuild', 'files']);
    requireSeed(typeof value.name === 'string' && typeof value.version === 'string' && typeof value.requiresBuild === 'boolean'
        && relative.split('/').at(-1).slice(63) === `${value.name.replace('/', '+')}@${value.version}.json` && value.name.length <= 214 && value.version.length <= 64);
    const files = plain(value.files);
    requireSeed(Object.keys(files).length > 0 && Object.keys(files).length <= 10_000 && Object.hasOwn(files, 'package.json'));
    for (const [member, raw] of Object.entries(files)) {
        const stored = plain(raw, ['checkedAt', 'integrity', 'mode', 'size']);
        requireSeed(member.length > 0 && Buffer.byteLength(member) <= 255 && member.split('/').every(part => part && part !== '.' && part !== '..' && !/[\\:\x00-\x1f\x7f]/.test(part))
            && Number.isSafeInteger(stored.mode) && stored.mode >= 0 && stored.mode <= 0o177777 && !(stored.mode & 0o7000)
            && ((stored.mode & 0o170000) === 0 || (stored.mode & 0o170000) === 0o100000)
            && Number.isSafeInteger(stored.size) && stored.size >= 0 && Number.isSafeInteger(stored.checkedAt) && stored.checkedAt > 0);
        const content = contentPath(stored.integrity, !!(stored.mode & 0o111));
        requireSeed(contents.get(content) === stored.size);
        referenced.add(content);
    }
}
async function createOwnDirectory(root) {
    try { await fs.mkdir(root, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    requireSeed(ownDirectory(await fs.lstat(root)));
}
async function mkdirInside(stage, dirname) {
    let current = stage;
    for (const part of dirname.split('/')) { current = path.join(current, part); await createOwnDirectory(current); }
}
async function verifyWrittenFile(handle, filename, data, mode) {
    const before = await handle.stat();
    requireSeed(before.isFile() && before.nlink === 1 && before.uid === process.geteuid() && before.size === data.length && (before.mode & 0o777) === mode);
    const hash = crypto.createHash('sha256'); let position = 0;
    while (position < data.length) {
        const chunk = Buffer.alloc(Math.min(64 * 1024, data.length - position));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
        requireSeed(bytesRead > 0); hash.update(chunk.subarray(0, bytesRead)); position += bytesRead;
    }
    requireSeed(hash.digest('hex') === sha('sha256', data) && sameFile(before, await handle.stat()) && sameFile(before, await fs.lstat(filename)));
    return before.blocks * 512;
}
async function removeOwnDirectory(root, identity) {
    try { const stat = await fs.lstat(root); if (ownDirectory(stat) && sameInode(stat, identity)) await fs.rm(root, { recursive: true, force: true }); }
    catch { /* never remove replaced/unowned paths */ }
}
/** Test fixture provides only isolated private roots. The CLI below fixes
 * production roots and checks the actual mounted readonly seed. */
async function restoreNativePnpmSeed({ seedRoot, cacheRoot, digest, bytes, seedOwner = 0 }) {
    requireSeed(typeof digest === 'string' && HEX.test(digest) && Number.isSafeInteger(bytes) && bytes > MAGIC.length && bytes <= LIMIT);
    const target = await fs.lstat(seedRoot);
    requireSeed(target.isDirectory() && !target.isSymbolicLink() && target.uid === seedOwner && !(target.mode & 0o022));
    const filename = path.join(seedRoot, FILE);
    const dest = path.join(cacheRoot, 'pnpm-store');
    requireSeed(ownDirectory(await fs.lstat(cacheRoot)));
    // Never overwrite an existing store (including empty or symlinked).
    try { await fs.lstat(dest); throw new Error('Seed store already exists'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    // Open only the fixed regular sealed file, not user-supplied paths.
    const named = await fs.lstat(filename);
    requireSeed(named.isFile() && !named.isSymbolicLink() && named.uid === seedOwner && named.nlink === 1 && (named.mode & 0o7777) === 0o444 && named.size === bytes);
    const handle = await fs.open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let stage, identity, reserved;
    try {
        requireSeed(sameFile(named, await handle.stat()));
        stage = await fs.mkdtemp(path.join(cacheRoot, '.propr-native-stage-'));
        identity = await fs.lstat(stage); requireSeed(ownDirectory(identity));
        const hash = crypto.createHash('sha256'); let position = 0, allocated = 0, rounded = 0;
        const block = identity.blksize; requireSeed(Number.isSafeInteger(block) && block >= 512);
        async function read(size) {
            requireSeed(Number.isSafeInteger(size) && size >= 0 && size <= 64 * 1024 * 1024 && size <= bytes - position);
            const data = Buffer.allocUnsafe(size); let off = 0;
            while (off < size) { const result = await handle.read(data, off, size - off, position + off); requireSeed(result.bytesRead > 0); off += result.bytesRead; }
            position += size; hash.update(data); return data;
        }
        requireSeed((await read(MAGIC.length)).equals(MAGIC));
        const receiptLength = (await read(4)).readUInt32BE(); requireSeed(receiptLength > 0 && receiptLength <= MAX_RECEIPT);
        const files = parseReceipt(await read(receiptLength), bytes), contents = new Map(), referenced = new Set();
        let indexes = 0;
        // Receipt order lists all content-addressed paths before indexes, so
        // each index can independently verify its references against exact bytes.
        for (const file of files) {
            const data = await read(file.bytes); requireSeed(sha('sha256', data) === file.sha256);
            const content = CONTENT_PATH.exec(file.path);
            if (content) {
                requireSeed(sha('sha512', data) === `${content[1]}${content[2]}` && !!(file.mode & 0o111) === !!content[3]); contents.set(file.path, data.length);
            } else {
                requireSeed(!(file.mode & 0o111)); validateIndex(file.path, data, contents, referenced); indexes++;
            }
            rounded += Math.ceil(data.length / block) * block; requireSeed(rounded <= LIMIT);
            await mkdirInside(stage, path.posix.dirname(file.path));
            const outPath = path.join(stage, file.path);
            const out = await fs.open(outPath, constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
            try {
                await out.writeFile(data); await out.chmod(file.mode); await out.sync();
                allocated += await verifyWrittenFile(out, outPath, data, file.mode); requireSeed(allocated <= LIMIT);
            } finally { await out.close(); }
        }
        requireSeed(indexes > 0 && referenced.size === contents.size && position === bytes && hash.digest('hex') === digest);
        requireSeed(sameFile(named, await handle.stat()) && sameFile(named, await fs.lstat(filename)) && sameInode(target, await fs.lstat(seedRoot)));
        await handle.close();
        // Complete validated staging store before reserving the final name.
        // Exclusive destination creation avoids replacing an existing store;
        // only a fully verified v10 tree is moved into our fresh empty dir.
        await fs.mkdir(dest, { mode: 0o700 }); reserved = await fs.lstat(dest); requireSeed(ownDirectory(reserved));
        requireSeed((await fs.readdir(dest)).length === 0 && sameInode(reserved, await fs.lstat(dest)));
        await fs.rename(path.join(stage, 'v10'), path.join(dest, 'v10'));
        await fs.rmdir(stage); stage = undefined;
        return dest;
    } catch (error) {
        // Any partial content lives under our fresh unique stage, never the
        // normal store path. If publication had begun, delete only our own dir.
        if (stage && identity) await removeOwnDirectory(stage, identity);
        if (reserved) await removeOwnDirectory(dest, reserved);
        throw error;
    } finally { await handle.close().catch(() => undefined); }
}
// Only confirms an unambiguous readonly mount at the fixed pathname. It
// cannot distinguish a managed named volume from a similarly shaped bind.
// A future trusted launch gate must independently attest the actual Docker
// .Mounts named volume, owner/scope and exact readonly/nocopy configuration.
function hasReadonlySeedMount(mountInfo) {
    const matches = mountInfo.trim().split('\n').map(line => line.split(' ')).filter(parts => parts[4] === ROOT);
    if (matches.length !== 1) return false;
    const options = matches[0][5]?.split(',') ?? [];
    return options.includes('ro') && !options.includes('rw');
}
async function run() {
    const [agentArg, digestArg, bytesArg, extra] = process.argv.slice(2);
    requireSeed(process.argv.length === 5 && !extra && agentArg?.startsWith('--agent=') && digestArg?.startsWith('--digest=') && bytesArg?.startsWith('--bytes='));
    const agent = agentArg.slice(8), digest = digestArg.slice(9), size = bytesArg.slice(8);
    requireSeed(AGENTS.has(agent) && HEX.test(digest) && /^[1-9]\d*$/.test(size) && process.geteuid() === 1000 && process.getegid() === 1000);
    // This is a local read-only mount check, not proof of named-volume provenance.
    requireSeed(hasReadonlySeedMount(await fs.readFile('/proc/self/mountinfo', 'utf8')));
    const temporary = await fs.lstat('/tmp'); requireSeed(temporary.isDirectory() && !temporary.isSymbolicLink() && temporary.uid === 0 && (temporary.mode & 0o1000));
    await createOwnDirectory(CACHE);
    const cacheRoot = path.join(CACHE, agent); await createOwnDirectory(cacheRoot);
    await restoreNativePnpmSeed({ seedRoot: ROOT, cacheRoot, digest, bytes: Number(size) });
}
module.exports = { restoreNativePnpmSeed, hasReadonlySeedMount };
if (require.main === module) void run().catch(() => { process.stderr.write('ProPR dependency seed unavailable; using ordinary setup.\n'); process.exitCode = 1; });
