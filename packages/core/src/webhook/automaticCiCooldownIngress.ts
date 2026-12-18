import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import { AUTOMATIC_CI_WAKE_SLACK_MS, MAX_AUTOMATIC_CI_COOLDOWN_MS } from './automaticCiCooldownPolicy.js';
import type { AutomaticCiCooldownSpool, AutomaticCiSpoolSchedule, AutomaticCiSpoolScope } from './automaticCiCooldownSpool.js';
import { resolveAutomaticCiHead, type AutomaticCiEvidenceClient, type AutomaticCiReport } from './automaticCiFollowupEvidence.js';

type Route = Omit<AutomaticCiSpoolScope, 'generation'>;
type IngressRedis = Pick<Redis, 'eval' | 'get'>;
type PublishSpool = Pick<AutomaticCiCooldownSpool, 'open'>;
type AppendSpool = Pick<AutomaticCiCooldownSpool, 'appendGuarded'>;
type WakeProof = { delayedKey: string; primaryScore: string; fallbackScore: string };
type WakeVerifier = (
    scope: AutomaticCiSpoolScope, schedule: AutomaticCiSpoolSchedule & { expectedHeadSha: string },
) => Promise<WakeProof | undefined>;

interface AdvertisedCollector extends AutomaticCiSpoolSchedule {
    generation: string;
    headSha: string;
}

const PUBLISH_COLLECTOR = `
local key = KEYS[1]
local previous = redis.call('GET', key)
if previous and previous ~= ARGV[1] then return 0 end
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local wake = tonumber(ARGV[2])
if wake <= now or wake - now > tonumber(ARGV[3]) then return 0 end
if redis.call('ZSCORE', KEYS[2], ARGV[4]) ~= ARGV[5]
    or redis.call('ZSCORE', KEYS[2], ARGV[6]) ~= ARGV[7] then return 0 end
if not previous then redis.call('SET', key, ARGV[1], 'PXAT', wake + tonumber(ARGV[8])) end
return 1
`;

function indexKey(route: Route): string {
    return 'pr-auto-ci-cooldown-index:v1:' + createHash('sha256').update(JSON.stringify([
        route.repoOwner.toLowerCase(), route.repoName.toLowerCase(), route.pullRequestNumber,
        route.branchName, route.llm ?? null, route.reasoningLevel ?? null,
    ])).digest('hex');
}

export function automaticCiCooldownReceiptKey(evidence: AutomaticCiReport): string {
    return 'pr-auto-ci-cooldown-receipt:v1:' + createHash('sha256').update(JSON.stringify([
        evidence.scope.owner.toLowerCase(), evidence.scope.repo.toLowerCase(), evidence.scope.prNumber,
        evidence.commentId, evidence.revision,
    ])).digest('hex');
}

function isHead(sha: unknown): sha is string {
    return typeof sha === 'string' && (sha.length === 40 || sha.length === 64) && !/[^a-f0-9]/.test(sha);
}

function safeIdentity(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= 512 && !/[^A-Za-z0-9_-]/.test(value);
}

function readCollector(raw: string | null): AdvertisedCollector | undefined {
    if (!raw || raw.length > 2048) return;
    try {
        const c = JSON.parse(raw) as Partial<AdvertisedCollector> | null;
        if (!c || !safeIdentity(c.generation) || !safeIdentity(c.primaryJobId) || !safeIdentity(c.fallbackJobId)
            || c.primaryJobId === c.fallbackJobId || !isHead(c.headSha) || !Number.isSafeInteger(c.wakeAt)) return;
        return { generation: c.generation, primaryJobId: c.primaryJobId, fallbackJobId: c.fallbackJobId, wakeAt: c.wakeAt!, headSha: c.headSha };
    } catch { return undefined; }
}

/**
 * Called only after the normal usage-limit retry checkpoint and Stop checks,
 * when both exact jobs were verified in the authoritative delayed set. An
 * existing collector stays discoverable until it expires. Opening an empty
 * spool without publishing its index cannot orphan any accepted report.
 */
// eslint-disable-next-line max-params -- Keep durable queue proof and verified head explicit at the scheduler boundary.
export async function publishAutomaticCiCooldownIngress(
    redis: Pick<IngressRedis, 'eval'>, spool: PublishSpool, scope: AutomaticCiSpoolScope,
    schedule: AutomaticCiSpoolSchedule, proof: WakeProof, headSha: string,
): Promise<boolean> {
    const value = JSON.stringify({ ...schedule, generation: scope.generation, headSha });
    if (!readCollector(value)) return false;
    const opened = await spool.open(scope, schedule);
    if (opened.status !== 'created' && opened.status !== 'duplicate') return false;
    return await redis.eval(PUBLISH_COLLECTOR, 2, indexKey(scope), proof.delayedKey, value, schedule.wakeAt,
        MAX_AUTOMATIC_CI_COOLDOWN_MS, schedule.primaryJobId, proof.primaryScore,
        schedule.fallbackJobId, proof.fallbackScore, AUTOMATIC_CI_WAKE_SLACK_MS) === 1;
}

export type CollectAutomaticCiReport = (input: {
    route: Route;
    evidence: AutomaticCiReport;
}) => Promise<boolean>;

/**
 * Normal command/assignment/pause/PR gates run before this hook. The report
 * carries only provenance and exact revision, never cached CI logs. A missing
 * or changed route, unproved/newer head, promoted job, or stopped collector
 * keeps the ordinary intake path. Append itself fences the index and both jobs.
 */
export function createAutomaticCiCooldownIngress(options: {
    redis: Pick<IngressRedis, 'get'>;
    spool: AppendSpool;
    getGithub: () => Promise<AutomaticCiEvidenceClient>;
    verifyWake: WakeVerifier;
    now?: () => number;
}): CollectAutomaticCiReport {
    return async ({ route, evidence }) => {
        if (evidence.scope.owner.toLowerCase() !== route.repoOwner.toLowerCase()
            || evidence.scope.repo.toLowerCase() !== route.repoName.toLowerCase()
            || evidence.scope.prNumber !== route.pullRequestNumber) return false;
        // An accepted delivery remains a duplicate after its queue owner was
        // promoted, canceled or finished. Do not send it through ordinary intake.
        const receiptKey = automaticCiCooldownReceiptKey(evidence);
        if (await options.redis.get(receiptKey)) return true;
        if (!route.branchName || !route.llm) return false;

        const key = indexKey(route);
        const value = await options.redis.get(key);
        const registered = readCollector(value);
        if (!value || !registered || registered.wakeAt <= (options.now?.() ?? Date.now())) return false;
        const { generation, headSha, primaryJobId, fallbackJobId, wakeAt } = registered;
        const scope = { ...route, generation };
        const schedule = { primaryJobId, fallbackJobId, wakeAt };
        const wakeProof = await options.verifyWake(scope, { ...schedule, expectedHeadSha: headSha });
        if (!wakeProof) return false;

        let verified;
        try {
            verified = await resolveAutomaticCiHead(evidence, await options.getGithub(), { expectedBranch: route.branchName });
        } catch { return false; }
        if (verified.status !== 'current' || verified.headSha !== headSha) return false;
        const result = await options.spool.appendGuarded(scope, {
            id: evidence.commentId, revision: evidence.updatedAt, payload: JSON.stringify({ evidence, headSha }),
        }, { indexKey: key, expectedIndexValue: value, ...wakeProof, primaryJobId, fallbackJobId, receiptKey });
        // Redis transport errors propagate: a reply can be lost after a successful
        // append, so immediate legacy enqueue would risk running the same report twice.
        return result.status === 'stored' || result.status === 'duplicate';
    };
}
