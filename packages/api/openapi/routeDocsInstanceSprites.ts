import { z } from 'zod';
import { component } from './schemas.js';
import type { RouteDoc } from './types.js';

const InstanceSprite = z.object({
  name: z.string().describe('Starts with the instance prefix `propr-<marker>-`.'),
  status: z.string().nullable(),
  createdAt: z.string().meta({ format: 'date-time' }).nullable(),
});

const version = z.union([z.literal(1), z.literal(2)]);
const SpriteVersion = component('SpriteVersion', z.object({ version }).strict(), 'Protocol for new Sprite tasks and logins. Defaults to Sprites 1.');
const poolSize = z.number().int().positive();
const SpriteCapacityRequest = component('SpriteCapacityRequest', z.object({ poolSize }).strict(), 'New maximum number of task Sprites.');
const SpriteCapacity = component('SpriteCapacity', z.object({
  poolSize,
  maxPoolSize: poolSize,
  workerConcurrency: z.number().int().positive(),
}), 'Sprites available for tasks and the job concurrency per worker. One additional Sprite is reserved for interactive login.');

export const InstanceSprites = component('InstanceSprites', z.object({
  configured: z.boolean().describe('A Sprites token is configured in Settings or in the environment.'),
  tokenSource: z.enum(['settings', 'environment', 'none']).optional(),
  fallbackChanged: z.enum(['changed', 'removed']).optional().describe('A previously verified fallback changed or was removed. A new credential needs verification before use.'),
  prefix: z.string().nullable().describe('Name prefix of this instance\'s Sprites; null until the agent pool has a marker.'),
  count: z.number().int(),
  busy: z.number().int().describe('Pool Sprites running an agent or being provisioned; these block removal.'),
  version: version.optional(),
  versionUnavailable: z.literal(true).optional().describe('The version could not be read. `version` is omitted; do not assume Sprites 1.'),
  capacity: SpriteCapacity.optional(),
  sprites: z.array(InstanceSprite),
}), 'The Sprites this instance created, from the Sprites organization of its token.');

export const InstanceSpritesRemoveRequest = component('InstanceSpritesRemoveRequest', z.object({
  count: z.number().int().min(1).describe('The number of Sprites the administrator confirmed.'),
}).strict(), 'Remove every Sprite of this instance.');

export const InstanceSpritesRemoved = component('InstanceSpritesRemoved', z.object({
  deleted: z.number().int(),
  failed: z.array(z.string()).describe('Names that could not be deleted.'),
}).loose(), 'Result of removing this instance\'s Sprites.');

/** Instance Sprites cleanup before deleting a deployment (issue #3827 follow-up). */
export const INSTANCE_SPRITES_ROUTE_DOCS: Record<string, RouteDoc> = {
  'GET /api/admin/sprites': {
    operationId: 'listInstanceSprites',
    summary: 'List the Sprites this instance created',
    description: 'Sprites belong to the Sprites organization, not the Fly app, so they outlive a deleted app. Lists Sprites named `propr-<marker>-*` with the instance\'s Sprites token.',
    tags: ['Administration'],
    responses: {
      200: { description: 'The instance\'s Sprites; `configured: false` without a Sprites token.', schema: InstanceSprites },
      502: { description: 'The Sprites API refused or could not be reached; code `SPRITES_UNAVAILABLE`.' },
      503: { description: 'The agent pool activity or Sprite capacity could not be read.' },
    },
  },
  'PUT /api/admin/sprites/token': {
    operationId: 'updateSpriteCredential',
    summary: 'Set, replace or clear the private credential of the built-in Sprites runner',
    tags: ['Administration'],
    requestBody: { schema: component('SpriteTokenRequest', z.object({ token: z.string().min(1).max(16384).nullable().describe('A Sprites token, or null to clear the saved token or verify a changed environment fallback.') }).strict()) },
    responses: {
      200: { description: 'Credential source; the token is never returned.', schema: component('SpriteTokenStatus', z.object({ source: z.enum(['settings', 'environment', 'none']), organization: z.string().optional(), free: z.number().optional() })) },
      400: { description: 'Invalid input or credential refused by Sprites.' }, 403: { description: 'Instance administrator required.' },
      409: { description: 'The credential changed concurrently or its organization could not be matched.' }, 503: { description: 'Credential storage or provider unavailable; the active token was not changed.' },
    },
  },
  'PUT /api/admin/sprites/version': {
    operationId: 'updateSpriteVersion',
    summary: 'Set the Sprites protocol for new runs and logins',
    description: 'Does not change the Fly organization default or migrate existing Sprites.',
    tags: ['Administration'],
    requestBody: { schema: SpriteVersion },
    responses: {
      200: { description: 'The saved protocol version.', schema: SpriteVersion },
      400: { description: 'Expected version 1 or 2.' },
      409: { description: 'No Sprites token is configured.' },
      503: { description: 'The version could not be saved.' },
    },
  },
  'PUT /api/admin/sprites/capacity': {
    operationId: 'updateSpriteCapacity',
    summary: 'Set the instance Sprite task pool size',
    tags: ['Administration'],
    requestBody: { schema: SpriteCapacityRequest },
    responses: {
      200: { description: 'The saved task pool size and current worker concurrency.', schema: SpriteCapacity },
      400: { description: 'The pool size must leave one Sprite available for logins.' },
      409: { description: 'No Sprites token is configured.' },
      503: { description: 'The pool size could not be saved.' },
    },
  },
  'POST /api/admin/sprites/remove': {
    operationId: 'removeInstanceSprites',
    summary: 'Remove all Sprites of this instance',
    description: 'Run before deleting the deployment. Deletes nothing when the current count differs from the confirmed one, while a Sprite runs an agent, or when that activity cannot be read.',
    tags: ['Administration'],
    requestBody: { schema: InstanceSpritesRemoveRequest },
    responses: {
      200: { description: 'Every Sprite was deleted.', schema: InstanceSpritesRemoved },
      400: { description: 'The body is not `{ count }` with a positive integer.' },
      409: { description: 'Code `COUNT_CHANGED` (with the current `count`), `SPRITES_BUSY` or `SPRITES_NOT_CONFIGURED`.' },
      502: { description: 'Some Sprites could not be deleted (`PARTIAL_FAILURE`, with `failed`), or the Sprites API failed (`SPRITES_UNAVAILABLE`).' },
      503: { description: 'The agent pool activity could not be read; nothing is deleted. Code `SPRITES_ACTIVITY_UNAVAILABLE`.' },
    },
  },
};
