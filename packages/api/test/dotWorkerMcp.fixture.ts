import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import knex from 'knex';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { closeConnection, DotAgentQueue } from '@propr/core';
import { buildDotWorkerServer } from '../mcp/dotWorker.js';

const [, , filename, repository] = process.argv;
const storage = knex({ client: 'better-sqlite3', connection: { filename }, useNullAsDefault: true });
const queue = new DotAgentQueue(storage);
const app = express();
app.post('/api/mcp', express.json(), async (req, res) => {
  const handler = createMcpHandler(() => buildDotWorkerServer(
    { id: 'worker-1', tokenSha256: '0'.repeat(64), repositories: [repository] },
    queue, async repo => repo === repository), { legacy: 'stateless' });
  try { await toNodeHandler(handler)(req, res, req.body); }
  finally { await handler.close(); }
});
const server = createServer(app);
server.listen(0, '127.0.0.1', () => process.send?.({ port: (server.address() as AddressInfo).port }));
process.once('disconnect', () => {
  server.close(async () => { await Promise.all([storage.destroy(), closeConnection()]); process.exit(0); });
});
