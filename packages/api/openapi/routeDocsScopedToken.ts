import { z } from 'zod';
import { apiSchemas } from './schemas.js';
import type { RouteDoc } from './types.js';

const scopedTokenProbe = z.object({
  status: z.enum(['passed', 'failed', 'not_applicable', 'not_run']),
  detail: z.string(),
});
const scopedTokenPreflightRequest = z.object({ repository: z.string().min(3).max(255) }).strict();
const scopedTokenPreflightReport = z.object({
  repository: z.string(), ok: z.boolean(), error: z.string().optional(),
  scope: z.object({
    kind: z.enum(['agent', 'clone-transport']), authMode: z.string(), permissions: z.record(z.string(), z.string()),
    repositorySelection: z.enum(['installation', 'selected']),
    repositories: z.array(z.object({ id: z.number().int(), fullName: z.string() })),
    droppedOptionalPermissions: z.array(z.string()), expiresAt: z.string().nullable(),
  }).nullable(),
  probes: z.object({ readRepository: scopedTokenProbe, outsideRepository: scopedTokenProbe,
    dryRunPush: scopedTokenProbe, revoke: scopedTokenProbe }),
});

apiSchemas.add(scopedTokenPreflightRequest, { id: 'ScopedTokenPreflightRequest' });
apiSchemas.add(scopedTokenPreflightReport, { id: 'ScopedTokenPreflightReport' });

export const SCOPED_TOKEN_ROUTE_DOCS: Record<string, RouteDoc> = {
  'POST /api/admin/github/scoped-token-preflight': {
    operationId: 'checkScopedAgentToken',
    summary: 'Preflight a repository’s scoped GitHub agent token',
    description: 'Requires runtime-management permission. Uses the same token mint as an agent launch and revokes the diagnostic token. Runs no task and writes no Git ref.',
    tags: ['System'],
    requestBody: { schema: scopedTokenPreflightRequest },
    responses: { 200: { description: 'Secret-free scope and probe results; read ok to distinguish pass and failure.', schema: scopedTokenPreflightReport } },
  },
};
