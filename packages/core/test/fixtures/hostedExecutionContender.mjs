// A real second SQLite writer, held at an IPC barrier by the parent test.
import knex from 'knex';
import { claimHostedExecution } from '../../src/budget/hostedExecutionFence.ts';

const db = knex({ client: 'better-sqlite3', connection: { filename: process.argv[2] }, useNullAsDefault: true });
try {
    await db.raw('SELECT 1');
    const request = new Promise(resolve => process.once('message', resolve));
    process.send('ready');
    const result = await claimHostedExecution(db, await request);
    process.send(result !== null);
} finally {
    await db.destroy();
    process.disconnect();
}
