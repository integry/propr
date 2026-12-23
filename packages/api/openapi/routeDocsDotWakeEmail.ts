import { z } from 'zod';
import { component } from './schemas.js';
import type { RouteDoc } from './types.js';

const preferences = {
  enabled: z.boolean(),
  recipient: z.string().describe('A single Dot email address, or an empty string when disabled.'),
};
const worker = z.object({ ...preferences, connectionId: z.string().uuid(), generation: z.string().uuid(), label: z.string().max(80) }).strict();
const connection = z.object({ connectionId: z.string().uuid(), generation: z.string().uuid() }).strict();
const selection = z.array(connection).max(32);
const repoUpdate = z.object({ repository: z.string().max(255), connections: selection, expectedConnections: selection.optional() }).strict();
const update = component('DotWakeEmailUpdate', z.union([z.object(preferences).strict(), worker, repoUpdate]), 'Set a repository route, name a worker, or change optional email wake-up preferences.');
const settings = component('DotWakeEmailSettings', z.object({
  ...preferences,
  repositories: z.array(z.string()).describe('Enabled monitored repositories.'),
  repoRouting: z.record(z.string(), selection).describe('Explicit pins per repository, including inactive connections. Missing or empty means use all eligible connections.'),
  workers: z.array(worker.extend({ lastCheckedAt: z.string().datetime().nullable().describe('Most recent successful work check on this registration, not a live availability signal.') })).describe('Currently eligible Dot worker connections; names and email addresses do not authorize a worker.'),
  relayConfigured: z.boolean().describe('The server has relay settings; this is not a delivery check.'),
  sender: z.string().nullable().describe('The configured sender address, without credentials.'),
}).strict(), 'Private settings for administrators who manage agents.');

export const DOT_WAKE_EMAIL_ROUTE_DOCS: Readonly<Record<string, RouteDoc>> = {
  'GET /api/config/agents/dot/wake-email': {
    operationId: 'getDotWakeEmail',
    summary: 'Read Dot routing and email wake-up settings',
    tags: ['Agents'],
    responses: { 200: { description: 'Current settings.', schema: settings } },
  },
  'PUT /api/config/agents/dot/wake-email': {
    operationId: 'putDotWakeEmail',
    summary: 'Save Dot routing or email wake-up settings',
    description: 'Optional wake preferences never send mail directly. Repository selection applies to new claims, not existing leases.',
    tags: ['Agents'],
    requestBody: { schema: update },
    responses: {
      204: { description: 'Settings saved.' },
      400: { description: 'The settings or repository selection are invalid, stale, or cannot be enabled.' },
    },
  },
};
