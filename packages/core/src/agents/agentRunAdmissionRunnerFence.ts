import logger from '../utils/logger.js';
import { ADMISSION_SCRIPT as SCRIPT } from './agentRunAdmissionScript.js';
import { agentAdmissionKeys, agentAdmissionRunnersKey, createAdmissionClient, resolveAgentRunAdmission, type AdmissionConfig, type AdmissionRedis } from './agentRunAdmission.js';

export interface RunnerFenceOptions {
    /** The id identifies the enrolled machine, not a runner definition. */
    enrolled?: boolean;
    /** Infrastructure injection for real Redis tests; never sourced from request data. */
    client?: Pick<AdmissionRedis, 'eval'>;
    config?: AdmissionConfig | null;
    /**
     * Fence only the holders admitted at or before this time (Redis TIME, ms):
     * a disconnect fence must not reach work admitted once the runner
     * reconnected. Holders recorded without an admission time count as
     * admitted before it. Unset: every holder on the runner (revocation).
     */
    admittedUntil?: number;
}

/**
 * Fence every admission holder executing on `runnerId` (and the nested
 * executions charged under them). Their owners' next renew fails, so they stop
 * their work, and recovery removes and releases them: capacity is never reused
 * before removal is confirmed. Returns the number of holders fenced; 0 when
 * agent-run admission is not configured on this instance.
 */
export async function fenceAgentRunnerHolders(runnerId: string, options: RunnerFenceOptions = {}): Promise<number> {
    if (!runnerId.trim()) throw new Error('A runner id is required to fence its admission holders');
    if (options.admittedUntil !== undefined && !Number.isFinite(options.admittedUntil)) throw new Error('The admission cutoff of a runner fence must be a time');
    const config = options.config === undefined ? resolveAgentRunAdmission() : options.config;
    if (!config) return 0;
    const ownedClient = options.client ? undefined : createAdmissionClient();
    const client = options.client ?? ownedClient!;
    const [holders, configKey, , parents] = agentAdmissionKeys(config.instance);
    try {
        const fenced = await client.eval(SCRIPT, 4, holders, configKey, parents, agentAdmissionRunnersKey(config.instance),
            options.enrolled ? 'fence-enrolment' : 'fence-runner', '', '0', runnerId,
            options.admittedUntil === undefined ? '' : String(Math.floor(options.admittedUntil)), '', '', '', '', '', '', '');
        const count = Number(fenced) || 0;
        logger.info({ instance: config.instance, runnerId, fenced: count }, options.admittedUntil === undefined
            ? 'Fenced revoked runner holders; unconfirmed executions still count against capacity' : 'Fenced the admission holders of a runner disconnected past its lease window');
        return count;
    } finally { ownedClient?.disconnect(); }
}
