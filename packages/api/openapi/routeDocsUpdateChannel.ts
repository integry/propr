import { z } from 'zod';
import { component } from './schemas.js';
import type { RouteDoc } from './types.js';

const channel = z.enum(['stable', 'dev']);

const Decision = z.object({
  allowed: z.boolean(),
  code: z.string().describe('`ok`, `already-running`, `downgrade`, `not-descendant`, `release-lacks-dev-commit`, `unknown-ancestry` or `unknown-running-commit`.'),
  message: z.string(),
  requiresConfirmation: z.boolean().describe('Development builds are unreleased and need `confirm: true`.'),
  suggestWaitForRelease: z.boolean().optional(),
});

export const UpdateChannelStatus = component('UpdateChannelStatus', z.object({
  running: z.object({
    channel,
    version: z.string(),
    sha: z.string().optional(),
    date: z.string().optional(),
    label: z.string().describe('`dev @ <short sha> (<date>)` or `v<version>`.'),
  }),
  fly: z.object({ app: z.string(), machineId: z.string(), tokenConfigured: z.boolean() }).nullable(),
  plan: z.object({
    runningLabel: z.string(),
    channel,
    targetLabel: z.string().optional(),
    decision: Decision,
    appImage: z.string().optional().describe('Digest-pinned app image, for example `docker.io/propr/app:dev-<sha>@sha256:…`.'),
    agentImage: z.string().optional().describe('Digest-pinned `propr/agent:dev-<sha>` for Fly Machines runs (Development only).'),
    builtAt: z.string().optional(),
    aheadBy: z.number().int().optional(),
    compareUrl: z.string().optional(),
  }).loose().nullable(),
  error: z.string().optional(),
}), 'The running build and the latest build on the selected channel.');

export const UpdateChannelApplyRequest = component('UpdateChannelApplyRequest', z.object({
  channel,
  version: z.string().optional().describe('`dev-<full sha>` or `X.Y.Z`; defaults to the latest build on the channel.'),
  confirm: z.boolean().optional(),
  token: z.string().optional().describe('App-scoped Fly deploy token; not stored. Defaults to `PROPR_FLY_UPDATE_TOKEN`.'),
}).strict(), 'Move this Fly Machine to the latest build on a channel.');

export const UpdateChannelApplied = component('UpdateChannelApplied', z.object({
  image: z.string(),
  agentImage: z.string().nullable(),
  previousImage: z.string().nullable().describe('Rollback target.'),
  target: z.string().optional(),
  message: z.string(),
}), 'The Machine update was accepted; Fly restarts it.');

/** Fly update channels (#4119). */
export const UPDATE_CHANNEL_ROUTE_DOCS: Record<string, RouteDoc> = {
  'GET /api/admin/updates/channel': {
    operationId: 'getUpdateChannel',
    summary: 'Check the latest build on an update channel',
    description: 'Query `channel=stable|dev` (default: the running build\'s channel). Moves that involve a dev build follow git ancestry from the GitHub compare API, not semver.',
    tags: ['Administration'],
    responses: { 200: { description: 'The running build and the plan for the channel.', schema: UpdateChannelStatus } },
  },
  'POST /api/admin/updates/channel': {
    operationId: 'applyUpdateChannel',
    summary: 'Update this Fly Machine to the latest build on a channel',
    description: 'Pins the image by digest, never the moving `:dev` tag. On Development the matching agent image is recorded for Fly Machines runs.',
    tags: ['Administration'],
    requestBody: { schema: UpdateChannelApplyRequest },
    responses: {
      202: { description: 'Fly is restarting the Machine with the new image.', schema: UpdateChannelApplied },
      400: { description: 'Invalid channel or version.' },
      403: { description: 'The Fly token cannot update this app; code `FLY_TOKEN_REFUSED`.' },
      409: { description: '`NOT_ON_FLY`, `FLY_TOKEN_REQUIRED` or `MOVE_REFUSED` (with the `decision`).' },
      428: { description: 'A Development update needs `confirm: true`; code `CONFIRMATION_REQUIRED`.' },
      502: { description: 'The Fly Machines API failed.' },
    },
  },
};
