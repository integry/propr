#!/usr/bin/env tsx
// No application bootstrap: inspection must not create/migrate the SQLite
// database, start workers, or update BullMQ queue metadata on connection.
import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import knex from 'knex';
import { Queue } from 'bullmq';
import { assertCompatibleQueueLayout } from '../packages/core/src/queue/queueCompatibility.js';
import {
    activateIssueDispatchCutover, inspectDurableDispatchWork, inspectLegacyDispatchWork,
    listLiveIssueDeliveries, prepareIssueDispatchCutover, readIssueDispatchMode, rollbackIssueDispatch,
} from '../packages/core/src/queue/issueDispatchCutover.js';
import { attestIssueDispatchRestart, inspectHeldIssueDispatches } from '../packages/core/src/queue/issueDispatchRestart.js';
import { inspectPendingFollowups, retirePendingFollowup } from '../packages/core/src/queue/issueDispatchPendingFollowup.js';
import { attestRefusalNotSent, inspectHeldRefusals } from '../packages/core/src/services/issueDispatchRefusalOutbox.js';

const USAGE = 'issue-dispatch-cutover.ts [status|activate|rollback|abort|(attest|retire-parent) <dispatch> <job> <claim> <audit-reference>|retire-pending-followup <dispatch> <job> <checkpoint> <audit-reference> --comment-reconciled|attest-refusal-not-sent <dispatch> <claim> <audit-reference>] [--all-instances-stopped --all-executions-reconciled]';
export function parseCutoverArgs(args: string[]) {
    const [command = 'status', ...options] = args;
    const attestation = ['attest', 'retire-parent', 'retire-pending-followup'].includes(command) ? {
        dispatchId: options[0], jobId: options[1], claim: options[2], reference: options[3], retireParent: command === 'retire-parent',
    } : undefined;
    if (attestation && (!attestation.dispatchId || !attestation.jobId || !/^[0-9a-f]{64}$/.test(attestation.claim)
        || !attestation.reference?.trim() || attestation.reference.length > 300)) throw new Error(USAGE);
    const refusal = command === 'attest-refusal-not-sent' ? {
        dispatchId: options[0], claim: options[1], reference: options[2],
    } : undefined;
    if (refusal && (!refusal.dispatchId || !/^[0-9a-f]{64}$/.test(refusal.claim)
        || !refusal.reference?.trim() || refusal.reference.startsWith('--') || refusal.reference.length > 300)) throw new Error(USAGE);
    const flags = attestation ? options.slice(4) : refusal ? options.slice(3) : options;
    const required = command === 'status' ? [] : ['--all-instances-stopped', '--all-executions-reconciled'];
    if (command === 'retire-pending-followup') required.push('--comment-reconciled');
    if ((!attestation && !refusal && !['status', 'activate', 'rollback', 'abort'].includes(command))
        || flags.length !== required.length || required.some(flag => !flags.includes(flag))) throw new Error(USAGE);
    return { command, attestation, refusal, proof: {
        producersStopped: flags.includes('--all-instances-stopped'), executionsReconciled: flags.includes('--all-executions-reconciled'),
    } };
}

async function main() {
    const { command, attestation, refusal, proof } = parseCutoverArgs(process.argv.slice(2));
    const { DB_FILENAME: filename, REDIS_HOST: host, REDIS_PORT, GITHUB_ISSUE_QUEUE_NAME: queueName } = process.env;
    if (!filename || !isAbsolute(filename) || !(await stat(filename)).isFile()
        || !host || !REDIS_PORT || !/^\d+$/.test(REDIS_PORT) || !queueName) {
        throw new Error('Specify the existing absolute DB_FILENAME, REDIS_HOST, REDIS_PORT, and GITHUB_ISSUE_QUEUE_NAME from the same deployment.');
    }
    const port = Number(REDIS_PORT);
    if (port < 1 || port > 65535) throw new Error('Invalid REDIS_PORT');
    const database = knex({ client: 'better-sqlite3', connection: { filename, options: { readonly: command === 'status' } },
        useNullAsDefault: true, pool: { min: 0, max: 1 } });
    const queue = new Queue(queueName, { connection: { host, port, retryStrategy: () => null, maxRetriesPerRequest: 1 },
        skipMetasUpdate: true });
    try {
        await assertCompatibleQueueLayout(await queue.getBackend().client, [queueName], queue.opts.prefix);
        const mode = await readIssueDispatchMode(database);
        if (command === 'status') {
            console.log(JSON.stringify({ database: filename, redis: { host, port, queue: queueName }, mode,
                queuePaused: await queue.isPaused(), queueSnapshot: await listLiveIssueDeliveries(queue),
                ...await database.transaction(async trx => ({
                    durableWork: await inspectDurableDispatchWork(trx), legacyWork: await inspectLegacyDispatchWork(trx, mode === 'durable'),
                    heldClaims: await inspectHeldIssueDispatches(trx), heldRefusals: await inspectHeldRefusals(trx),
                    pendingFollowups: await inspectPendingFollowups(trx),
                })),
                note: 'Informational only. This snapshot cannot prove that old processes or remote runners have stopped.',
            }, null, 2));
            return;
        }
        let result;
        if (refusal) {
            if (!await queue.isPaused()) throw new Error('Pause the issue queue and fence all publishers before attesting non-delivery.');
            if (!await attestRefusalNotSent(database, refusal)) throw new Error('Refusal proof not recorded: stale, delivered, already attested, or not durable.');
            console.log(JSON.stringify({ state: 'non_delivery_attested', dispatchId: refusal.dispatchId }));
            return;
        }
        if (attestation) {
            if (!await queue.isPaused()) throw new Error('Pause the issue queue and fence all instances before recording stop evidence.');
            if (command === 'retire-pending-followup') {
                if (!await retirePendingFollowup(database, attestation)) throw new Error('Pending follow-up not retired: stale, live, not awaiting read-back, or not durable.');
                console.log(JSON.stringify({ state: 'pending_followup_retired', jobId: attestation.jobId }));
                return;
            }
            if (!await attestIssueDispatchRestart(database, attestation)) throw new Error('Attestation was not recorded: claim stale, live, already attested, or not durable.');
            console.log(JSON.stringify({ state: 'attested', jobId: attestation.jobId }));
            return;
        }
        if (command === 'activate') {
            if (mode === 'legacy') {
                const prepared = await prepareIssueDispatchCutover(database, queue, proof);
                if (prepared.state !== 'locked') result = prepared;
            }
            result ??= await activateIssueDispatchCutover(database, queue, proof);
        } else {
            result = await rollbackIssueDispatch(database, queue, proof, command === 'abort' ? 'transition' : 'durable');
        }
        console.log(JSON.stringify(result, null, 2));
        if (result.state !== 'activated' && result.state !== 'legacy_restored') process.exitCode = 1;
    } finally { try { await queue.close(); } finally { await database.destroy(); } }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch(error => { console.error((error as Error).message); process.exitCode = 1; });
}
