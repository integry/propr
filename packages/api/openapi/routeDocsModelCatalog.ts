import { z } from 'zod';
import { GROUPABLE_ACCOUNT_PROVIDERS } from '@propr/shared';
import { component } from './schemas.js';
import type { RouteDoc } from './types.js';
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const model = z.object({
  id: z.string(), name: z.string(), shortName: z.string(), shortAlias: z.string(), githubLabel: z.string(),
  contextWindow: z.string(), maxTokens: z.number(), openRouterId: z.string(), lifecycle: z.enum(['active','legacy']),
  minAgentVersion: z.string().optional(), cliEffort: z.boolean().optional(),
}).strict();
const state = component('ModelCatalogStatus', z.object({
  installed: z.object({ source: z.enum(['bundled','downloaded']), revision, changedAt: z.string().nullable(), reconciledWithBundled: z.boolean().optional(), agents: z.record(z.string(), z.array(model)) }),
  available: z.object({ revision, changedAt: z.string() }).nullable(),
  check: z.enum(['current','available','unavailable']),
}).strict(), 'Catalog available to coding-agent model selectors. No account selections are changed.');
const coverage = z.object({ accountIds: z.array(z.string()), models: z.record(z.string(), z.number().int().nonnegative()) }).strict();
const providers = component('ProviderAccountGroups', z.object({ providers: z.array(z.enum(GROUPABLE_ACCOUNT_PROVIDERS)),
  coverage: z.object(Object.fromEntries(GROUPABLE_ACCOUNT_PROVIDERS.map(provider => [provider, coverage.optional()]))).strict() }).strict(), 'Enabled native groups and structural model coverage, not live quota.');
const toggle = component('ProviderAccountGroupToggle', z.object({ enabled: z.boolean() }).strict(), 'Opt in or out for this provider only.');
export const MODEL_CATALOG_ROUTE_DOCS: Readonly<Record<string, RouteDoc>> = {
  'GET /api/config/provider-account-groups': {
    operationId: 'getProviderAccountGroups', summary: 'List enabled native provider account groups', tags: ['Agents'],
    responses: { 200: { description: 'Opted-in providers. An empty list means no automatic account routing.', schema: providers } },
  },
  'PUT /api/config/provider-account-groups/:provider': {
    operationId: 'putProviderAccountGroup', summary: 'Enable or disable rotation for one provider', tags: ['Agents'],
    requestBody: { schema: toggle },
    responses: { 200: { description: 'Enabled provider groups.', schema: providers }, 400: { description: 'Invalid provider or setting.' },
      409: { description: 'Not enough enabled accounts, alias conflict, or group currently selected as default.' } },
  },
  'GET /api/config/agents/model-catalog': {
    operationId: 'getModelCatalog', summary: 'Check the official model catalog', tags: ['Agents'],
    responses: { 200: { description: 'Installed models and availability of an update.', schema: state }, 503: { description: 'Installed catalog unavailable.' } },
  },
  'POST /api/config/agents/model-catalog/apply': {
    operationId: 'applyModelCatalog', summary: 'Install the selected official model catalog revision', tags: ['Agents'],
    requestBody: { schema: component('ApplyModelCatalog', z.object({ revision }).strict(), 'The exact advertised revision to apply.') },
    responses: { 200: { description: 'Applied catalog.', schema: state }, 400: { description: 'Invalid revision.' },
      409: { description: 'Expected revision changed or a newer catalog is installed.' }, 503: { description: 'Fetch, validation or persistence failed.' } },
  },
};
