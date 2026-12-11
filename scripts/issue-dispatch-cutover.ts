#!/usr/bin/env tsx
// No application bootstrap: inspection must not create/migrate the SQLite
// database, start workers, or update BullMQ queue metadata on connection.
import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import knex from 'knex';
import { Queue } from 'bullmq';
import {
    activateIssueDispatchCutover, inspectDurableDispatchWork, inspectLegacyDispatchWork,
    listLiveIssueDeliveries, prepareIssueDispatchCutover, readIssueDispatchMode, rollbackIssueDispatch,
} from '../packages/core/src/queue/issueDispatchCutover.js';

const USAGE = 'issue-dispatch-cutover.ts [status|activate|rollback|abort] [--all-instances-stopped --all-executions-reconciled]';
export function parseCutoverArgs(args: string[]) {
    const [command = 'status', ...flags] = args;
    if (!['status', 'activate', 'rollback', 'abort'].includes(command)
        || flags.some(flag => !['--all-instances-stopped', '--all-executions-reconciled'].includes(flag))
        || new Set(flags).size !== flags.length
        || (command === 'status' ? flags.length !== 0 : flags.length !== 2)) throw new Error(USAGE);
    return { command, proof: {
        producersStopped: flags.includes('--all-instances-stopped'), executionsReconciled: flags.includes('--all-executions-reconciled'),
    } };
}

async function main() {
    const { command, proof } = parseCutoverArgs(process.argv.slice(2));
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
        const mode = await readIssueDispatchMode(database);
        if (command === 'status') {
            console.log(JSON.stringify({ database: filename, redis: { host, port, queue: queueName }, mode,
                queuePaused: await queue.isPaused(), queueSnapshot: await listLiveIssueDeliveries(queue),
                ...await database.transaction(async trx => ({ durableWork: await inspectDurableDispatchWork(trx), legacyWork: await inspectLegacyDispatchWork(trx) })),
                note: 'Informational only. This snapshot cannot prove that old processes or remote runners have stopped.',
            }, null, 2));
            return;
        }
        let result;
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
