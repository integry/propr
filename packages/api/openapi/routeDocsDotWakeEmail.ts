import { z } from 'zod';
import { component } from './schemas.js';
import type { RouteDoc } from './types.js';

const preferences = {
  enabled: z.boolean(),
  recipient: z.string().describe('A single Dot email address, or an empty string when disabled.'),
};
const worker = z.object({ ...preferences, connectionId: z.string().uuid(), generation: z.string().uuid(), label: z.string().max(80) }).strict();
const update = component('DotWakeEmailUpdate', z.union([z.object(preferences).strict(), worker]), 'Change the optional Dot email wake-up preferences.');
const settings = component('DotWakeEmailSettings', z.object({
  ...preferences,
  workers: z.array(worker).describe('Currently eligible Dot worker connections; names and email addresses do not authorize a worker.'),
  relayConfigured: z.boolean().describe('The server has relay settings; this is not a delivery check.'),
  sender: z.string().nullable().describe('The configured sender address, without credentials.'),
}).strict(), 'Private settings for administrators who manage agents.');

export const DOT_WAKE_EMAIL_ROUTE_DOCS: Readonly<Record<string, RouteDoc>> = {
  'GET /api/config/agents/dot/wake-email': {
    operationId: 'getDotWakeEmail',
    summary: 'Read Dot email wake-up settings',
    tags: ['Agents'],
    responses: { 200: { description: 'Current settings.', schema: settings } },
  },
  'PUT /api/config/agents/dot/wake-email': {
    operationId: 'putDotWakeEmail',
    summary: 'Save Dot email wake-up settings',
    description: 'Does not send an email or change polling or queued work.',
    tags: ['Agents'],
    requestBody: { schema: update },
    responses: {
      204: { description: 'Settings saved.' },
      400: { description: 'The settings are invalid or the SMTP relay is not configured.' },
    },
  },
};
