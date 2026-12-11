/** Conservative attribution on the epic's actual first-parent history. No commit messages, checkout or reviewer I/O. */
import { execFile } from 'node:child_process';
import { promisify, TextDecoder } from 'node:util';

const exec = promisify(execFile);
const utf8 = new TextDecoder('utf-8', { fatal: true });
const OID = /^[a-f0-9]{40}$/;
export interface PassingIssueReview { pr: number; task: string; head: string }
export interface IssueLanding { landed: string; head: string; review?: PassingIssueReview }
export type EpicCoverage = Map<string, PassingIssueReview[]>;

async function readGit(dir: string, args: string[], allowOne = false): Promise<string> {
    const invoke = ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-C', dir, ...args];
    try { return utf8.decode((await exec('git', invoke, { encoding: 'buffer', maxBuffer: 32 * 1024 * 1024, timeout: 60_000 })).stdout); }
    catch (error) {
        const failed = error as { code?: number; stdout?: Buffer };
        if (allowOne && failed.code === 1 && Buffer.isBuffer(failed.stdout)) return utf8.decode(failed.stdout);
        throw error;
    }
}
const paths = (nul: string): string[] => nul.split('\0').filter(Boolean);

/** Compute the ordinary Git merge, including conflicts. Never run a custom merge driver on the host. */
async function mechanicalMerge(dir: string, first: string, second: string, landed: string): Promise<Set<string>> {
    const [tree, ...conflicts] = paths(await readGit(dir,
        ['-c', 'merge.renormalize=false', 'merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', first, second], true));
    if (!OID.test(tree)) throw new Error('Merge tree unavailable');
    const changed = await readGit(dir, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', tree, landed, '--']);
    return new Set([...conflicts, ...paths(changed)]);
}

async function changeRows(dir: string, parent: string, sha: string): Promise<Array<{ path: string; from?: string }>> {
    const words = paths(await readGit(dir, ['diff', '--no-ext-diff', '--no-textconv', '--find-renames', '--name-status', '-z', parent, sha, '--']));
    const rows: Array<{ path: string; from?: string }> = [];
    for (let i = 0; i < words.length;) {
        const status = words[i++], path = words[i++];
        if (!status || !path) throw new Error('Incomplete file diff');
        if (/^R[0-9]+$/.test(status)) {
            const to = words[i++];
            if (!to) throw new Error('Incomplete rename diff');
            rows.push({ path: to, from: path });
        } else if (/^[ADMT]$/.test(status)) rows.push({ path });
        else throw new Error('Unsupported file diff');
    }
    return rows;
}

async function sameInventory(dir: string, base: string, head: string, changed: readonly string[]) {
    const names = new Set((await changeRows(dir, base, head)).map(r => r.path));
    return names.size === new Set(changed).size && changed.every(name => names.has(name));
}

function recordChanges(incoming: Awaited<ReturnType<typeof changeRows>>,
    classification: { allowed: boolean; review?: PassingIssueReview }, tainted: Set<string>, evidence: Map<string, Map<number, PassingIssueReview>>) {
    for (const row of incoming) {
        const prev = row.from;
        if (prev && tainted.has(prev)) tainted.add(row.path);
        if (!classification.allowed) tainted.add(row.path);
        if (prev && !classification.allowed) tainted.add(prev);
        const refs = new Map(evidence.get(row.path));
        if (prev) for (const [k, v] of evidence.get(prev) ?? []) refs.set(k, v);
        if (classification.review) refs.set(classification.review.pr, classification.review);
        evidence.set(row.path, refs);
    }
}

async function classifyLanding(dir: string, parents: string[], pull: IssueLanding | undefined, base: string) {
    const [sha, first, ...others] = parents;
    const source = others.length === 1 ? others[0] : pull?.head;
    const isReviewed = !!pull?.review && pull.head === pull.review.head &&
        ((others.length === 1 && source === pull.head) || others.length === 0);
    const isBase = !pull && others.length === 1 && (await readGit(dir, ['merge-base', source!, base])).trim() === source;
    const allowed = isReviewed || isBase;
    return { allowed, review: isReviewed ? pull?.review : undefined,
        exceptions: allowed ? await mechanicalMerge(dir, first, source!, sha) : new Set<string>() };
}

export interface EpicProofInput {
    base: string; head: string; changed: readonly string[]; landings: readonly IssueLanding[]; verifyInventory?: boolean;
}

/** Missing objects, shallow boundaries, ambiguous topology or Git errors never grant coverage. */
export async function proveEpicCoverage(dir: string, { base, head, changed, landings, verifyInventory }: EpicProofInput): Promise<EpicCoverage> {
    if (![base, head, ...landings.flatMap(p => [p.head, p.landed])].every(id => OID.test(id))) return new Map();
    if ((await readGit(dir, ['rev-parse', '--is-shallow-repository'])).trim() !== 'false') return new Map();
    if ((await readGit(dir, ['config', '--get-regexp', '^merge\\..*\\.driver$'], true)).trim()) return new Map();
    const mergeBase = (await readGit(dir, ['merge-base', base, head])).trim();
    // GitHub paginates/limits its files list. Never remove the partial flag based on
    // a list that does not match all changed paths in the pinned comparison.
    if (verifyInventory && !await sameInventory(dir, mergeBase, head, changed)) return new Map();
    const history = (await readGit(dir, ['rev-list', '--first-parent', '--reverse', '--parents', head, '^' + base])).trim();
    if (!history) return new Map();
    const byMerge = new Map(landings.map(p => [p.landed, p]));
    if (byMerge.size !== landings.length) return new Map();

    const tainted = new Set<string>();
    const evidence = new Map<string, Map<number, PassingIssueReview>>();
    for (const line of history.split('\n')) {
        const [sha, first, ...others] = line.split(' ');
        if (!first || ![sha, first, ...others].every(id => OID.test(id))) return new Map();
        const { allowed, exceptions, review } = await classifyLanding(dir, [sha, first, ...others], byMerge.get(sha), base);
        for (const name of exceptions) tainted.add(name);
        const incoming = await changeRows(dir, first, sha);
        recordChanges(incoming, { allowed, review }, tainted, evidence);
    }
    return new Map(changed.flatMap(path => {
        const reviews = evidence.get(path);
        return !tainted.has(path) && reviews?.size ? [[path, [...reviews.values()]] as const] : [];
    }));
}
