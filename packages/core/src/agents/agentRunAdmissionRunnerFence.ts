import logger from '../utils/logger.js';
import { ADMISSION_SCRIPT as SCRIPT } from './agentRunAdmissionScript.js';
import { agentAdmissionKeys, agentAdmissionRunnersKey, createAdmissionClient, resolveAgentRunAdmission, type AdmissionConfig, type AdmissionRedis } from './agentRunAdmission.js';

export interface RunnerFenceOptions {
    /** Infrastructure injection for real Redis tests; never sourced from request data. */
    client?: Pick<AdmissionRedis, 'eval'>;
    config?: AdmissionConfig | null;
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
    const config = options.config === undefined ? resolveAgentRunAdmission() : options.config;
    if (!config) return 0;
    const ownedClient = options.client ? undefined : createAdmissionClient();
    const client = options.client ?? ownedClient!;
    const [holders, configKey, , parents] = agentAdmissionKeys(config.instance);
    try {
        const fenced = await client.eval(SCRIPT, 4, holders, configKey, parents, agentAdmissionRunnersKey(config.instance), 'fence-runner', '', '0', runnerId, '', '', '', '', '', '', '', '');
        const count = Number(fenced) || 0;
        logger.info({ instance: config.instance, runnerId, fenced: count }, 'Fenced the admission holders of a revoked runner');
        return count;
    } finally { ownedClient?.disconnect(); }
}
