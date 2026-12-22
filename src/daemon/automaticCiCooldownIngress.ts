import type { CollectAutomaticCiReport, AutomaticCiEvidenceClient } from '@propr/core';
import { queueRedisConnection, supportsCooldownSpool } from '../automaticCiSpoolRedis.js';

/** Use the same Redis connection and delayed set as the BullMQ writer and spool. */
export function createDaemonAutomaticCiIngress(): CollectAutomaticCiReport | undefined {
    if (process.env.PROPR_INTERNAL_AUTOMATIC_CI_COOLDOWN !== '1') return;
    return async input => {
        const { getIssueQueue, getAuthenticatedOctokit, createAutomaticCiCooldownIngress,
            AutomaticCiCooldownSpool, verifyAutomaticCiCooldownWake } = await import('@propr/core');
        const queue = await getIssueQueue();
        const redis = await queueRedisConnection(queue);
        if (!redis || !supportsCooldownSpool(redis)) return false;
        const collect = createAutomaticCiCooldownIngress({
            redis,
            spool: new AutomaticCiCooldownSpool(redis),
            verifyWake: (scope, schedule) => verifyAutomaticCiCooldownWake(queue, scope, schedule),
            getGithub: async () => {
                const github = await getAuthenticatedOctokit() as unknown as AutomaticCiEvidenceClient;
                const signal = AbortSignal.timeout(5_000);
                return { request: (route, parameters) =>
                    github.request(route, { ...parameters, request: { signal } }) };
            },
        });
        return collect(input);
    };
}
