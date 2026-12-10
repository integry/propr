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
 * The archive is flat: regular files with safe names only, no directories and
 * no links. Sizes are capped on both sides, so a run cannot write outside its
 * session directory on the worker or fill the worker's disk.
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
const ARCHIVE_VERSION = 1;

/** Session file names: letters, digits, `.`, `_` and `-`, starting with a letter or digit. */
const SESSION_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;

export function isGoalSessionFileName(name: string): boolean {
    return SESSION_FILE_NAME.test(name) && !name.startsWith(GOAL_SESSION_PART_PREFIX);
}

export class GoalSessionStateError extends Error {}

const mib = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MiB`;

/**
 * The store's session files as one gzip archive, or undefined when there are
 * none. Links, directories and other names are not session files and are
 * skipped; the archive must fit the upload limit.
 */
export function packGoalSessionState(dir: string, limits: { maxSeedBytes?: number; maxRawBytes?: number } = {}): Buffer | undefined {
    const maxSeed = limits.maxSeedBytes ?? MAX_GOAL_SESSION_SEED_BYTES;
    const maxRaw = limits.maxRawBytes ?? MAX_GOAL_SESSION_RAW_BYTES;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
    }
    const files: Array<[string, string]> = [];
    let total = 0;
    for (const entry of entries.filter(item => item.isFile() && isGoalSessionFileName(item.name)).sort((a, b) => a.name.localeCompare(b.name))) {
        const read = readRegularFileInside(dir, entry.name, maxRaw - total);
        if (read === 'oversized') throw new GoalSessionStateError(`The goal's saved session is over ${mib(maxRaw)} and cannot be carried to a remote goal step`);
        if (!read) continue;
        total += read.content.length;
        files.push([entry.name, read.content.toString('base64')]);
    }
    if (!files.length) return undefined;
    const archive = gzipSync(JSON.stringify({ version: ARCHIVE_VERSION, files }), { level: 9 });
    if (archive.length > maxSeed) {
        throw new GoalSessionStateError(`The goal's saved session compresses to ${mib(archive.length)}, over the ${mib(maxSeed)} a remote goal step can carry. `
            + 'Continue this goal on the Docker runtime, or start a new goal.');
    }
    return archive;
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
export function parseGoalSessionArchive(archive: Buffer, maxRawBytes = MAX_GOAL_SESSION_RAW_BYTES): Array<{ name: string; content: Buffer }> {
    let parsed: unknown;
    try {
        // Bounds the decompressed JSON: base64 grows the files by a third.
        parsed = JSON.parse(gunzipSync(archive, { maxOutputLength: Math.ceil(maxRawBytes * 4 / 3) + 64 * 1024 }).toString('utf8'));
    } catch (error) {
        throw new GoalSessionStateError(`Invalid goal session archive: ${(error as Error).message}`);
    }
    const record = parsed as { version?: unknown; files?: unknown };
    if (!record || record.version !== ARCHIVE_VERSION || !Array.isArray(record.files) || record.files.length > MAX_GOAL_SESSION_FILES) {
        throw new GoalSessionStateError('Invalid goal session archive');
    }
    const seen = new Set<string>();
    let total = 0;
    return record.files.map(item => {
        if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== 'string' || typeof item[1] !== 'string') throw new GoalSessionStateError('Invalid goal session archive entry');
        const [name, encoded] = item as [string, string];
        // Flat names only: nothing can reach outside the session store.
        if (!isGoalSessionFileName(name) || seen.has(name)) throw new GoalSessionStateError(`Invalid goal session file name ${JSON.stringify(name)}`);
        seen.add(name);
        const content = Buffer.from(encoded, 'base64');
        if (content.toString('base64') !== encoded) throw new GoalSessionStateError(`Invalid goal session file content for ${name}`);
        total += content.length;
        if (total > maxRawBytes) throw new GoalSessionStateError(`Returned goal session is over ${mib(maxRawBytes)}`);
        return { name, content };
    });
}

/**
 * Writes returned session files into the store, owner-only. Each file is
 * written to a new temporary file and renamed into place, so a link standing at
 * a name is replaced, never followed.
 */
export function writeGoalSessionFiles(dir: string, files: ReadonlyArray<{ name: string; content: Buffer }>): void {
    if (fs.lstatSync(dir).isSymbolicLink()) throw new GoalSessionStateError('Refusing to write goal session files through a link');
    for (const { name, content } of files) {
        if (!isGoalSessionFileName(name)) throw new GoalSessionStateError(`Invalid goal session file name ${JSON.stringify(name)}`);
        const target = path.join(dir, name);
        const temporary = path.join(dir, `.propr-${process.pid}-${Date.now()}-${name}`);
        fs.writeFileSync(temporary, content, { mode: 0o600, flag: 'wx' });
        try { fs.renameSync(temporary, target); }
        catch (error) {
            fs.rmSync(temporary, { force: true });
            throw error;
        }
    }
}

/**
 * Runs as the agent user inside the remote run: unpack the seed into the
 * session directory, run the provider command with stdin and signals passed
 * through, then pack the directory into the returned parts. The provider's
 * exit status is kept; packing problems are reported on stderr and leave no
 * parts, which the worker reports as missing session state.
 */
export const GOAL_SESSION_CARRY_SCRIPT = String.raw`
import base64, gzip, json, os, re, signal, stat, subprocess, sys
state, seed, command = sys.argv[1], sys.argv[2], sys.argv[3:]
NAME = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$')
PART = '${GOAL_SESSION_PART_PREFIX}'
PART_BYTES = ${GOAL_SESSION_PART_BYTES}
PARTS = ${GOAL_SESSION_MAX_PARTS}
RAW = ${MAX_GOAL_SESSION_RAW_BYTES}
def session_file(name):
    return bool(NAME.match(name)) and not name.startswith(PART)
def unpack():
    try:
        with open(seed, 'rb') as f:
            data = f.read(${MAX_GOAL_SESSION_SEED_BYTES} + 1)
    except FileNotFoundError:
        return
    archive = json.loads(gzip.decompress(data))
    for name, content in archive['files']:
        if not session_file(name):
            raise ValueError('invalid goal session file name')
        fd = os.open(os.path.join(state, name), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'wb') as out:
            out.write(base64.b64decode(content))
def read(name, budget):
    fd = os.open(os.path.join(state, name), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as f:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            return None
        content = f.read(budget + 1)
    if len(content) > budget:
        raise ValueError('goal session over the size limit')
    return content
def pack():
    files, total = [], 0
    for name in sorted(os.listdir(state)):
        if not session_file(name):
            continue
        content = read(name, RAW - total)
        if content is None:
            continue
        total += len(content)
        files.append([name, base64.b64encode(content).decode()])
    payload = gzip.compress(json.dumps({'version': ${ARCHIVE_VERSION}, 'files': files}).encode(), 9)
    if len(payload) > PART_BYTES * PARTS:
        raise ValueError('goal session archive over the return limit')
    for index in range(0, max(len(payload), 1), PART_BYTES):
        fd = os.open(os.path.join(state, PART + str(index // PART_BYTES)), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, 'wb') as out:
            out.write(payload[index:index + PART_BYTES])
unpack()
child = subprocess.Popen(command)
def forward(signum, _frame):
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

/** The provider command wrapped by {@link GOAL_SESSION_CARRY_SCRIPT}; the provider entrypoint runs it as the agent user. */
export function goalSessionCarryCommand(command: readonly string[]): string[] {
    return ['/usr/bin/python3', '-I', '-c', GOAL_SESSION_CARRY_SCRIPT, REMOTE_GOAL_SESSION_DIR, REMOTE_GOAL_SESSION_SEED, ...command];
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
     */
    collect(): CollectedGoalSession | undefined;
    cleanup(): void;
}

/** What one remote goal step returned and the worker saved into the store. */
export interface CollectedGoalSession {
    /** Every session file the step returned, now written to the store. */
    files: string[];
    /** The returned files that are new or differ from the copy uploaded with the step. */
    changed: string[];
}

const digest = (content: Buffer) => createHash('sha256').update(content).digest('hex');

export function stageRemoteGoalSession(storeDir: string, stagingRoot: string = os.tmpdir()): RemoteGoalSessionStage {
    const seed = packGoalSessionState(storeDir);
    const staging = fs.mkdtempSync(path.join(stagingRoot, 'propr-goal-session-'));
    try {
        const outDir = path.join(staging, 'out');
        fs.mkdirSync(outDir, { mode: 0o700 });
        let seedPath: string | undefined;
        const seeded = new Map<string, string>();
        if (seed) {
            for (const file of parseGoalSessionArchive(seed)) seeded.set(file.name, digest(file.content));
            seedPath = path.join(staging, 'seed.gz');
            fs.writeFileSync(seedPath, seed, { mode: 0o600, flag: 'wx' });
        }
        return {
            seedPath, outDir,
            collect() {
                const archive = readReturnedGoalSessionArchive(outDir);
                if (!archive) return undefined;
                const files = parseGoalSessionArchive(archive);
                writeGoalSessionFiles(storeDir, files);
                return {
                    files: files.map(file => file.name),
                    changed: files.filter(file => seeded.get(file.name) !== digest(file.content)).map(file => file.name),
                };
            },
            cleanup: () => fs.rmSync(staging, { recursive: true, force: true }),
        };
    } catch (error) {
        fs.rmSync(staging, { recursive: true, force: true });
        throw error;
    }
}
