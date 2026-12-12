import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { MAX_RETURNED_CREDENTIAL_BYTES, readRegularFileInside } from '../credentials/broker.js';

/**
 * Goal session state on runtimes without bind mounts (Sprites, Fly Machines).
 *
 * Nothing survives on those runtimes between goal steps: a Sprite is restored
 * to its clean checkpoint and a Machine is destroyed. The worker therefore
 * keeps the goal's provider session in its per-goal store (as on Docker) and
 * carries it through each step:
 *
 * - in: the store's files are packed into one gzip archive, uploaded with the
 *   run as a read-only run file (the way prompt files travel);
 * - in the run: a small wrapper, running as the agent user, unpacks the
 *   archive into the session directory, runs the provider, and packs the
 *   directory again into fixed-name parts once the provider exits;
 * - out: the parts come back as runtime-home result files (the way Vibe's
 *   usage export does), and the worker validates and unpacks them into the
 *   store.
 *
 * A flat archive (Pi) holds regular files with safe names only, no
 * directories and no links. A nested archive (Antigravity, whose conversation
 * store has subdirectories) holds regular files under relative paths: every
 * segment is a safe name, never `.` or `..`, never absolute, and nothing is
 * read or written through a link. Sizes are capped on both sides, so a run
 * cannot write outside its session directory on the worker or fill the
 * worker's disk.
 */

/** The goal's session directory inside a remote run; the runtime creates it for the agent user. */
export const REMOTE_GOAL_SESSION_DIR = '/tmp/propr-goal-session';
/** The uploaded archive of the goal's saved session, root-owned and read-only for the agent. */
export const REMOTE_GOAL_SESSION_SEED = '/tmp/propr-goal-session-seed.gz';
/** Returned archive parts, written in {@link REMOTE_GOAL_SESSION_DIR} after the provider exits. */
export const GOAL_SESSION_PART_PREFIX = 'propr-session-state.part-';
/** One returned part stays under the remote runtimes' per-file read limit. */
export const GOAL_SESSION_PART_BYTES = 1_000_000;
export const GOAL_SESSION_MAX_PARTS = 8;
export const GOAL_SESSION_RETURN_FILES: readonly string[] = Object.freeze(
    Array.from({ length: GOAL_SESSION_MAX_PARTS }, (_, index) => `${GOAL_SESSION_PART_PREFIX}${index}`));
/**
 * The uploaded archive: within the remote prompt-file limit and, base64-encoded,
 * well inside one Fly Machine create request.
 */
export const MAX_GOAL_SESSION_SEED_BYTES = 1536 * 1024;
/** Uncompressed session files the worker accepts back from one run. */
export const MAX_GOAL_SESSION_RAW_BYTES = 64 * 1024 * 1024;
const MAX_GOAL_SESSION_FILES = 256;
/** A nested store (a conversation database plus per-conversation directories) holds more, smaller files. */
const MAX_NESTED_GOAL_SESSION_FILES = 2048;
const MAX_NESTED_PATH_DEPTH = 16;
const MAX_NESTED_PATH_LENGTH = 1024;
const ARCHIVE_VERSION = 1;
const NESTED_ARCHIVE_VERSION = 2;
/** Temporary files the worker writes while saving a store; never session state. */
const WORKER_TEMPORARY_PREFIX = '.propr-';

/** Session file names: letters, digits, `.`, `_` and `-`, starting with a letter or digit. */
const SESSION_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;
/** One segment of a nested path: letters, digits, `.`, `_` and `-` (so `.system_generated` too), never `.` or `..`. */
const NESTED_SEGMENT = /^[A-Za-z0-9._-]{1,200}$/;

export function isGoalSessionFileName(name: string): boolean {
    return SESSION_FILE_NAME.test(name) && !name.startsWith(GOAL_SESSION_PART_PREFIX);
}

/**
 * How a provider's session store is carried. The default is flat (Pi's
 * session files). A nested store carries files under subdirectories as
 * relative paths, minus `exclude`d paths (credentials, per-run configuration,
 * caches), which are never read into an archive nor accepted from one.
 */
export interface GoalSessionLayout {
    nested?: boolean;
    /** Relative paths (files or whole directories) that are never carried. */
    exclude?: readonly string[];
    /**
     * When set, only these relative paths (files, or whole directories) are
     * carried: a provider whose state directory also holds other sessions or
     * caches carries just the goal's own session files. Anything else is never
     * read into an archive nor accepted from one.
     */
    include?: readonly string[];
    /**
     * What the operator can do once the store compresses past the seed cap.
     * The default suits a provider whose Docker goals resume from the same
     * store (Pi); a provider whose Docker goals keep their session elsewhere
     * must not point at Docker.
     */
    outgrownAdvice?: string;
}

const DEFAULT_OUTGROWN_ADVICE = 'Continue this goal on the Docker runtime, or start a new goal.';

const isExcluded = (relative: string, exclude: readonly string[] = []) =>
    exclude.some(entry => relative === entry || relative.startsWith(`${entry}/`));

/** Whether `relative` is, lies in, or (a directory) leads to an included path. */
const isIncluded = (relative: string, include: readonly string[] | undefined, directory = false) => !include
    || include.some(entry => relative === entry || relative.startsWith(`${entry}/`) || (directory && entry.startsWith(`${relative}/`)));

/** Whether `relative` is a path a nested goal session archive may carry: no `..`, no absolute path, safe segments only. */
export function isNestedGoalSessionPath(relative: string, layout: GoalSessionLayout = {}): boolean {
    if (relative.length > MAX_NESTED_PATH_LENGTH) return false;
    const segments = relative.split('/');
    if (segments.length > MAX_NESTED_PATH_DEPTH) return false;
    if (!segments.every(segment => NESTED_SEGMENT.test(segment) && segment !== '.' && segment !== '..' && !segment.startsWith(WORKER_TEMPORARY_PREFIX))) return false;
    return !segments[0].startsWith(GOAL_SESSION_PART_PREFIX) && !isExcluded(relative, layout.exclude);
}

function isCarriedPath(relative: string, layout: GoalSessionLayout): boolean {
    const safe = layout.nested ? isNestedGoalSessionPath(relative, layout) : isGoalSessionFileName(relative);
    return safe && isIncluded(relative, layout.include);
}

export class GoalSessionStateError extends Error {}

const mib = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MiB`;

/**
 * The store's session files as one gzip archive, or undefined when there are
 * none. Links, directories and other names are not session files and are
 * skipped; the archive must fit the upload limit.
 */
export function packGoalSessionState(dir: string, limits: { maxSeedBytes?: number; maxRawBytes?: number } = {}, layout: GoalSessionLayout = {}): Buffer | undefined {
    const maxSeed = limits.maxSeedBytes ?? MAX_GOAL_SESSION_SEED_BYTES;
    const maxRaw = limits.maxRawBytes ?? MAX_GOAL_SESSION_RAW_BYTES;
    const relativePaths = listStoreFiles(dir, layout);
    if (!relativePaths) return undefined;
    const files: Array<[string, string]> = [];
    let total = 0;
    for (const relative of relativePaths) {
        const read = readRegularFileInside(dir, relative, maxRaw - total);
        if (read === 'oversized') throw new GoalSessionStateError(`The goal's saved session is over ${mib(maxRaw)} and cannot be carried to a remote goal step`);
        if (!read) continue;
        total += read.content.length;
        files.push([relative, read.content.toString('base64')]);
    }
    if (!files.length) return undefined;
    if (files.length > maxFiles(layout)) throw new GoalSessionStateError(`The goal's saved session has more than ${maxFiles(layout)} files and cannot be carried to a remote goal step`);
    const archive = gzipSync(JSON.stringify({ version: archiveVersion(layout), files }), { level: 9 });
    if (archive.length > maxSeed) {
        throw new GoalSessionStateError(`The goal's saved session compresses to ${mib(archive.length)}, over the ${mib(maxSeed)} a remote goal step can carry. `
            + (layout.outgrownAdvice ?? DEFAULT_OUTGROWN_ADVICE));
    }
    return archive;
}

const maxFiles = (layout: GoalSessionLayout) => layout.nested ? MAX_NESTED_GOAL_SESSION_FILES : MAX_GOAL_SESSION_FILES;
const archiveVersion = (layout: GoalSessionLayout) => layout.nested ? NESTED_ARCHIVE_VERSION : ARCHIVE_VERSION;

/**
 * The store's carried files as sorted relative paths, or undefined when the
 * store does not exist. Links are never followed: a linked directory or file
 * is skipped like any other entry that is not session state.
 */
function listStoreFiles(dir: string, layout: GoalSessionLayout): string[] | undefined {
    const list = (relative: string): fs.Dirent[] | undefined => {
        try { return fs.readdirSync(relative ? path.join(dir, relative) : dir, { withFileTypes: true }); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
            throw error;
        }
    };
    const top = list('');
    if (!top) return undefined;
    const files: string[] = [];
    const walk = (relative: string, entries: fs.Dirent[], depth: number): void => {
        for (const entry of entries) {
            const child = relative ? `${relative}/${entry.name}` : entry.name;
            if (entry.isFile() && isCarriedPath(child, layout)) files.push(child);
            else if (layout.nested && entry.isDirectory() && depth < MAX_NESTED_PATH_DEPTH - 1 && isNestedGoalSessionPath(child, layout)
                && isIncluded(child, layout.include, true)) {
                walk(child, list(child) ?? [], depth + 1);
            }
        }
    };
    walk('', top, 0);
    return files.sort();
}

/** The returned archive parts in order, or undefined when the run returned none. */
export function readReturnedGoalSessionArchive(outDir: string): Buffer | undefined {
    const parts: Buffer[] = [];
    for (const name of GOAL_SESSION_RETURN_FILES) {
        const read = readRegularFileInside(outDir, name, MAX_RETURNED_CREDENTIAL_BYTES);
        if (read === 'oversized') throw new GoalSessionStateError(`Returned goal session part ${name} is oversized`);
        if (!read) break;
        parts.push(read.content);
    }
    return parts.length ? Buffer.concat(parts) : undefined;
}

/** The validated files of an archive a run returned. Anything unexpected refuses the whole archive. */
export function parseGoalSessionArchive(archive: Buffer, maxRawBytes = MAX_GOAL_SESSION_RAW_BYTES, layout: GoalSessionLayout = {}): Array<{ name: string; content: Buffer }> {
    let parsed: unknown;
    try {
        // Bounds the decompressed JSON: base64 grows the files by a third.
        parsed = JSON.parse(gunzipSync(archive, { maxOutputLength: Math.ceil(maxRawBytes * 4 / 3) + 64 * 1024 }).toString('utf8'));
    } catch (error) {
        throw new GoalSessionStateError(`Invalid goal session archive: ${(error as Error).message}`);
    }
    const record = parsed as { version?: unknown; files?: unknown };
    if (!record || record.version !== archiveVersion(layout) || !Array.isArray(record.files) || record.files.length > maxFiles(layout)) {
        throw new GoalSessionStateError('Invalid goal session archive');
    }
    const seen = new Set<string>();
    const directories = new Set<string>();
    let total = 0;
    const files = record.files.map(item => {
        if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== 'string' || typeof item[1] !== 'string') throw new GoalSessionStateError('Invalid goal session archive entry');
        const [name, encoded] = item as [string, string];
        // Safe relative names only (flat names for a flat store): nothing can reach outside the session store.
        if (!isCarriedPath(name, layout) || seen.has(name)) throw new GoalSessionStateError(`Invalid goal session file name ${JSON.stringify(name)}`);
        seen.add(name);
        const segments = name.split('/');
        for (let depth = 1; depth < segments.length; depth++) directories.add(segments.slice(0, depth).join('/'));
        const content = Buffer.from(encoded, 'base64');
        if (content.toString('base64') !== encoded) throw new GoalSessionStateError(`Invalid goal session file content for ${name}`);
        total += content.length;
        if (total > maxRawBytes) throw new GoalSessionStateError(`Returned goal session is over ${mib(maxRawBytes)}`);
        return { name, content };
    });
    // A path cannot be both a file and the directory of another file.
    const clash = files.find(file => directories.has(file.name));
    if (clash) throw new GoalSessionStateError(`Invalid goal session file name ${JSON.stringify(clash.name)}`);
    return files;
}

/**
 * Writes returned session files into the store, owner-only. Each file is
 * written to a new temporary file and renamed into place, so a link standing at
 * a name is replaced, never followed.
 */
export function writeGoalSessionFiles(dir: string, files: ReadonlyArray<{ name: string; content: Buffer }>, layout: GoalSessionLayout = {}): void {
    if (fs.lstatSync(dir).isSymbolicLink()) throw new GoalSessionStateError('Refusing to write goal session files through a link');
    for (const { name, content } of files) {
        if (!isCarriedPath(name, layout)) throw new GoalSessionStateError(`Invalid goal session file name ${JSON.stringify(name)}`);
        const parent = ensureStoreDirectory(dir, path.posix.dirname(name));
        const base = path.posix.basename(name);
        const target = path.join(parent, base);
        const temporary = path.join(parent, `${WORKER_TEMPORARY_PREFIX}${process.pid}-${Date.now()}-${base}`);
        fs.writeFileSync(temporary, content, { mode: 0o600, flag: 'wx' });
        try { fs.renameSync(temporary, target); }
        catch (error) {
            fs.rmSync(temporary, { force: true });
            throw error;
        }
    }
}

/** Creates each directory of `relative` under `dir` owner-only; an existing one must be a real directory, never a link. */
function ensureStoreDirectory(dir: string, relative: string): string {
    let current = dir;
    if (relative === '.') return current;
    for (const segment of relative.split('/')) {
        current = path.join(current, segment);
        try { fs.mkdirSync(current, { mode: 0o700 }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink() || !stat.isDirectory()) throw new GoalSessionStateError(`Refusing to write goal session files through ${JSON.stringify(relative)}`);
    }
    return current;
}

/**
 * Replaces a nested store with exactly the returned files. A conversation
 * database is only consistent with its own journal files, so a file an older
 * step left must not survive beside a newer step's state: the files are
 * written to a new directory, which then takes the store's place.
 */
export function replaceGoalSessionStore(dir: string, files: ReadonlyArray<{ name: string; content: Buffer }>, layout: GoalSessionLayout): void {
    const stamp = `${process.pid}-${Date.now()}`;
    const parent = path.dirname(dir);
    const next = path.join(parent, `${WORKER_TEMPORARY_PREFIX}new-${stamp}-${path.basename(dir)}`);
    const previous = path.join(parent, `${WORKER_TEMPORARY_PREFIX}old-${stamp}-${path.basename(dir)}`);
    fs.mkdirSync(next, { mode: 0o700 });
    try {
        writeGoalSessionFiles(next, files, layout);
        const existing = fs.existsSync(dir);
        if (existing) {
            if (fs.lstatSync(dir).isSymbolicLink()) throw new GoalSessionStateError('Refusing to replace goal session files through a link');
            fs.renameSync(dir, previous);
        }
        try { fs.renameSync(next, dir); }
        catch (error) {
            if (existing) fs.renameSync(previous, dir);
            throw error;
        }
    } catch (error) {
        fs.rmSync(next, { recursive: true, force: true });
        throw error;
    }
    fs.rmSync(previous, { recursive: true, force: true });
}

/**
 * Runs as the agent user inside the remote run: unpack the seed into the
 * session directory, run the provider command with stdin and signals passed
 * through, then pack the directory into the returned parts. The provider's
 * exit status is kept; packing problems are reported on stderr and leave no
 * parts, which the worker reports as missing session state.
 *
 * An optional first command argument `--carry=<json>` (see
 * {@link goalSessionCarryCommand}) selects a nested store: the store root the
 * provider uses (the parts still go to the session directory), excluded paths,
 * and a signal the provider gets in place of the first SIGTERM (Antigravity
 * ends its turn and saves the conversation on SIGINT).
 */
export const GOAL_SESSION_CARRY_SCRIPT = String.raw`
import base64, gzip, json, os, re, signal, stat, subprocess, sys
state, seed, command = sys.argv[1], sys.argv[2], sys.argv[3:]
options = {}
if command and command[0].startswith('--carry='):
    options = json.loads(command[0][len('--carry='):])
    command = command[1:]
root = options.get('root') or state
nested = bool(options.get('nested'))
exclude = list(options.get('exclude') or [])
include = options.get('include')
interrupt = getattr(signal, options['interrupt']) if options.get('interrupt') in ('SIGINT', 'SIGTERM') else None
NAME = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$')
SEGMENT = re.compile(r'^[A-Za-z0-9._-]{1,200}$')
PART = '${GOAL_SESSION_PART_PREFIX}'
PART_BYTES = ${GOAL_SESSION_PART_BYTES}
PARTS = ${GOAL_SESSION_MAX_PARTS}
RAW = ${MAX_GOAL_SESSION_RAW_BYTES}
DEPTH = ${MAX_NESTED_PATH_DEPTH}
def excluded(rel):
    return any(rel == entry or rel.startswith(entry + '/') for entry in exclude)
def included(rel, directory=False):
    if include is None:
        return True
    return any(rel == entry or rel.startswith(entry + '/') or (directory and entry.startswith(rel + '/')) for entry in include)
def session_file(rel, directory=False):
    if not included(rel, directory):
        return False
    if not nested:
        return bool(NAME.match(rel)) and not rel.startswith(PART)
    parts = rel.split('/')
    if len(rel) > ${MAX_NESTED_PATH_LENGTH} or len(parts) > DEPTH or parts[0].startswith(PART):
        return False
    if not all(SEGMENT.match(p) and p not in ('.', '..') and not p.startswith('${WORKER_TEMPORARY_PREFIX}') for p in parts):
        return False
    return not excluded(rel)
def parent_dir(rel):
    current = root
    for part in rel.split('/')[:-1]:
        current = os.path.join(current, part)
        try:
            os.mkdir(current, 0o700)
        except FileExistsError:
            pass
        if not stat.S_ISDIR(os.lstat(current).st_mode):
            raise ValueError('goal session path is not a directory')
def unpack():
    try:
        with open(seed, 'rb') as f:
            data = f.read(${MAX_GOAL_SESSION_SEED_BYTES} + 1)
    except FileNotFoundError:
        return
    archive = json.loads(gzip.decompress(data))
    os.makedirs(root, 0o700, exist_ok=True)
    for name, content in archive['files']:
        if not session_file(name):
            raise ValueError('invalid goal session file name')
        parent_dir(name)
        flags = os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | (os.O_TRUNC if nested else os.O_EXCL)
        fd = os.open(os.path.join(root, name), flags, 0o600)
        with os.fdopen(fd, 'wb') as out:
            out.write(base64.b64decode(content))
def read(rel, budget):
    fd = os.open(os.path.join(root, rel), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as f:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            return None
        content = f.read(budget + 1)
    if len(content) > budget:
        raise ValueError('goal session over the size limit')
    return content
def listed(rel, depth):
    found = []
    try:
        entries = sorted(os.scandir(os.path.join(root, rel) if rel else root), key=lambda e: e.name)
    except FileNotFoundError:
        return found
    for entry in entries:
        child = rel + '/' + entry.name if rel else entry.name
        if entry.is_file(follow_symlinks=False):
            if session_file(child):
                found.append(child)
        elif nested and entry.is_dir(follow_symlinks=False) and depth < DEPTH - 1 and session_file(child, True):
            found.extend(listed(child, depth + 1))
    return found
def pack():
    files, total = [], 0
    for rel in sorted(listed('', 0)):
        content = read(rel, RAW - total)
        if content is None:
            continue
        total += len(content)
        files.append([rel, base64.b64encode(content).decode()])
    version = ${NESTED_ARCHIVE_VERSION} if nested else ${ARCHIVE_VERSION}
    payload = gzip.compress(json.dumps({'version': version, 'files': files}).encode(), 9)
    if len(payload) > PART_BYTES * PARTS:
        raise ValueError('goal session archive over the return limit')
    for index in range(0, max(len(payload), 1), PART_BYTES):
        fd = os.open(os.path.join(state, PART + str(index // PART_BYTES)), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'wb') as out:
            out.write(payload[index:index + PART_BYTES])
unpack()
child = subprocess.Popen(command)
terminations = []
def forward(signum, _frame):
    if signum == signal.SIGTERM and interrupt is not None:
        terminations.append(signum)
        if len(terminations) == 1:
            signum = interrupt
    try:
        child.send_signal(signum)
    except ProcessLookupError:
        pass
for signum in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
    signal.signal(signum, forward)
code = child.wait()
try:
    pack()
except Exception as error:
    print('ProPR could not save the goal session state: %s' % error, file=sys.stderr)
sys.exit(code if code >= 0 else 128 - code)
`;

/** A nested store carried by {@link GOAL_SESSION_CARRY_SCRIPT}. */
export interface GoalSessionCarry extends GoalSessionLayout {
    /** The store's directory inside the run, when it is not {@link REMOTE_GOAL_SESSION_DIR}. */
    root?: string;
    /** Sent to the provider in place of the first SIGTERM (a goal boundary's stop). */
    interruptSignal?: 'SIGINT';
}

/** The provider command wrapped by {@link GOAL_SESSION_CARRY_SCRIPT}; the provider entrypoint runs it as the agent user. */
export function goalSessionCarryCommand(command: readonly string[], carry?: GoalSessionCarry): string[] {
    const options = carry && JSON.stringify({
        ...(carry.root && { root: carry.root }), ...(carry.nested && { nested: true }),
        ...(carry.exclude?.length && { exclude: carry.exclude }), ...(carry.include && { include: carry.include }),
        ...(carry.interruptSignal && { interrupt: carry.interruptSignal }),
    });
    return ['/usr/bin/python3', '-I', '-c', GOAL_SESSION_CARRY_SCRIPT, REMOTE_GOAL_SESSION_DIR, REMOTE_GOAL_SESSION_SEED, ...(options ? [`--carry=${options}`] : []), ...command];
}

/** A goal step's staged session state on the worker: the seed to upload and the directory the returned parts land in. */
export interface RemoteGoalSessionStage {
    /** Host file uploaded read-only at {@link REMOTE_GOAL_SESSION_SEED}; absent when the store holds no session yet. */
    seedPath?: string;
    /** Host directory of the runtime home at {@link REMOTE_GOAL_SESSION_DIR}; returned parts are written here. */
    outDir: string;
    /**
     * Validates the returned state and unpacks it into the store; undefined when
     * the run returned none. Throws when the returned state is invalid.
     * `accept` judges the parsed state before anything is written: a problem
     * it returns leaves the saved store untouched and is reported as
     * {@link CollectedGoalSession.rejected}.
     */
    collect(accept?: (returned: ReturnedGoalSession) => string | undefined): CollectedGoalSession | undefined;
    cleanup(): void;
}

/** What one remote goal step returned, before it is saved. */
export interface ReturnedGoalSession {
    /** Every session file the step returned, with its content. */
    files: ReadonlyArray<{ name: string; content: Buffer }>;
    /** The returned files that are new or differ from the copy uploaded with the step. */
    changed: readonly string[];
}

/** What one remote goal step returned and the worker saved into the store. */
export interface CollectedGoalSession {
    /** Every session file the step returned, written to the store unless {@link rejected}. */
    files: string[];
    /** The returned files that are new or differ from the copy uploaded with the step. */
    changed: string[];
    /** Why the returned state was not saved; the store still holds the previous state. */
    rejected?: string;
}

const digest = (content: Buffer) => createHash('sha256').update(content).digest('hex');

export function stageRemoteGoalSession(storeDir: string, stagingRoot: string = os.tmpdir(), layout: GoalSessionLayout = {}): RemoteGoalSessionStage {
    const seed = packGoalSessionState(storeDir, {}, layout);
    const staging = fs.mkdtempSync(path.join(stagingRoot, 'propr-goal-session-'));
    try {
        const outDir = path.join(staging, 'out');
        fs.mkdirSync(outDir, { mode: 0o700 });
        let seedPath: string | undefined;
        const seeded = new Map<string, string>();
        if (seed) {
            for (const file of parseGoalSessionArchive(seed, MAX_GOAL_SESSION_RAW_BYTES, layout)) seeded.set(file.name, digest(file.content));
            seedPath = path.join(staging, 'seed.gz');
            fs.writeFileSync(seedPath, seed, { mode: 0o600, flag: 'wx' });
        }
        return {
            seedPath, outDir,
            collect(accept) {
                const archive = readReturnedGoalSessionArchive(outDir);
                if (!archive) return undefined;
                // Size, name and shape checks: an invalid archive throws before anything is written.
                const files = parseGoalSessionArchive(archive, MAX_GOAL_SESSION_RAW_BYTES, layout);
                const changed = files.filter(file => seeded.get(file.name) !== digest(file.content)).map(file => file.name);
                const collected = { files: files.map(file => file.name), changed };
                // A rejected snapshot must not replace the last valid store: a manual
                // Continue resumes that store.
                const rejected = accept?.({ files, changed });
                if (rejected) return { ...collected, rejected };
                // An empty nested archive leaves the saved store as it was: the step
                // fails for returning no state, and nothing is replaced by nothing.
                if (!layout.nested) writeGoalSessionFiles(storeDir, files, layout);
                else if (files.length) replaceGoalSessionStore(storeDir, files, layout);
                return collected;
            },
            cleanup: () => fs.rmSync(staging, { recursive: true, force: true }),
        };
    } catch (error) {
        fs.rmSync(staging, { recursive: true, force: true });
        throw error;
    }
}
