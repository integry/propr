import { z } from 'zod';
import { PROPR_API_COMPATIBILITY } from '@propr/shared';
import { MCP_SCOPES } from '../mcp/config.js';
import { listRegisteredRoutes, routeKey } from './registeredRoutes.js';
import { ROUTE_DOCS } from './routeDocs.js';
import { GOAL_TASK_GUARD_MOUNTS } from './directRoutes.js';
import { apiQuerySets, apiSchemas, ErrorEnvelope, LegacyError } from './schemas.js';
import type { HeaderDoc, RegisteredRoute, ResponseDoc, RouteAuth, RouteDoc } from './types.js';

type JsonSchema = Record<string, unknown>;
type Operation = Record<string, unknown>;

export interface OpenApiDocument {
  openapi: '3.1.0';
  info: Record<string, unknown>;
  servers: unknown[];
  tags: { name: string; description: string }[];
  paths: Record<string, Record<string, Operation>>;
  components: { schemas: Record<string, JsonSchema>; responses: Record<string, unknown>; securitySchemes: Record<string, unknown> };
}

const METHOD_ORDER = ['get', 'post', 'put', 'patch', 'delete'] as const;
const COMPONENT_PREFIX = '#/components/schemas/';
const RESPONSE_PREFIX = '#/components/responses/';

const TAGS: { name: string; description: string; prefixes: string[] }[] = [
  { name: 'System', description: 'Health, compatibility and status.', prefixes: ['/health', '/api/compatibility', '/api/status', '/api/internal/hosted'] },
  { name: 'Authentication', description: 'Browser login and the signed-in user.', prefixes: ['/api/auth'] },
  { name: 'Tasks', description: 'Task runs, their events, output and follow-ups.', prefixes: ['/api/tasks', '/api/task/', '/api/execution', '/api/import-tasks', '/api/pull-requests'] },
  { name: 'Task submissions', description: 'Idempotent creation of new tasks from an instruction.', prefixes: ['/api/task-submissions', '/api/task-submission-extensions'] },
  { name: 'Goals', description: 'Long-running goals and their inputs.', prefixes: ['/api/goals'] },
  { name: 'Planner', description: 'Plan Studio drafts, revisions and generation.', prefixes: ['/api/planner'] },
  { name: 'Repositories', description: 'Repository context: summaries, chat, to-dos, media, GitHub metadata and the change-event journal.', prefixes: ['/api/repos', '/api/summaries', '/api/repositories', '/api/repository-events', '/api/github', '/api/preview-media', '/api/user'] },
  { name: 'Observability', description: 'Dashboard, statistics, queue, activity and LLM metrics.', prefixes: ['/api/dashboard', '/api/stats', '/api/queue', '/api/activity', '/api/metrics', '/api/llm-', '/api/usage-tips'] },
  { name: 'Notifications', description: 'Inbox notifications, preferences and Web Push subscriptions.', prefixes: ['/api/notifications'] },
  { name: 'Voice', description: 'Spoken briefings.', prefixes: ['/api/voice'] },
  { name: 'Desktop', description: 'Desktop and CLI discovery, pairing and instance tokens.', prefixes: ['/api/desktop'] },
  { name: 'Configuration', description: 'Instance settings. Most routes require a management permission.', prefixes: ['/api/config', '/api/catalog', '/api/instance'] },
  { name: 'Agents', description: 'Agent login, images, runtime packages and health.', prefixes: ['/api/agents', '/api/agent-runtime'] },
  { name: 'Automations', description: 'Saved automation definitions, their runs, reports and approvals. The agent-definitions and agent-runs paths are deprecated compatibility aliases.', prefixes: ['/api/automation-definitions', '/api/automation-runs', '/api/agent-definitions', '/api/agent-runs', '/api/internal/agent-runs'] },
  { name: 'Administration', description: 'Instance members, remote runners and MCP administration.', prefixes: ['/api/admin', '/api/runners'] },
  { name: 'MCP', description: 'The Model Context Protocol endpoint, its OAuth 2.1 authorization server and its browser pages.', prefixes: ['/api/extensions/mcp', '/api/mcp', '/mcp', '/.well-known', '/authorize', '/token', '/register', '/revoke'] },
  { name: 'Webhooks', description: 'GitHub webhook intake.', prefixes: ['/webhook'] },
];

const SECURITY: Record<RouteAuth, Record<string, string[]>[]> = {
  member: [{ sessionCookie: [] }, { bearerAuth: [] }],
  public: [],
  controllerSignature: [], // Signed canonical JSON body, not an HTTP bearer.
  instanceToken: [{ bearerAuth: [] }],
  mcp: [{ mcpOAuth: ['read'] }],
  dotWorker: [{ dotWorkerBearer: [] }],
  extensionGrant: [{ extensionBearer: [] }],
  webhook: [{ webhookSignature: [] }],
  browserSession: [{ sessionCookie: [] }],
  fleetSecret: [{ fleetSecret: [] }],
};

const INFO_DESCRIPTION = `The HTTP API the ProPR web UI, desktop app and CLI use. It is served by the dashboard API process under \`/api\`.

## Authentication

Unless an operation says otherwise, send one of:

- the browser session cookie set by \`GET /api/auth/github\`;
- \`Authorization: Bearer <GitHub token>\`, accepted while \`ENABLE_BEARER_AUTH\` is not \`false\` (the default);
- \`Authorization: Bearer propr_it_…\`, a desktop or CLI instance token issued by pairing.

The caller's GitHub account must be allowed on the instance. Operations with \`x-propr-permission\` also need that instance permission (admins have all of them). Demo instances reject every mutating request.

## Errors

New JSON routes answer errors with the \`ErrorEnvelope\` (\`code\`, \`message\`, optional \`hint\`). Existing routes still return the ad-hoc \`LegacyError\` (\`{ "error": "…" }\`) and are marked \`x-legacy-error: true\`. Specialized non-JSON endpoints document their own response shapes.

## Coverage

Every registered route is listed. Routes without an annotation carry \`x-undocumented: true\`; \`info.x-route-coverage\` counts them.`;

export function expressPathToOpenApi(path: string): string {
  return path.replace(/[:*]([A-Za-z_][A-Za-z0-9_]*)/g, '{$1}');
}

function pathParameterNames(path: string): { name: string; wildcard: boolean }[] {
  return [...path.matchAll(/([:*])([A-Za-z_][A-Za-z0-9_]*)/g)].map(match => ({ name: match[2], wildcard: match[1] === '*' }));
}

export function autoOperationId(method: string, path: string): string {
  const words = path.split(/[^A-Za-z0-9]+/).filter(Boolean)
    .map(word => word[0].toUpperCase() + word.slice(1));
  return `${method}${words.join('')}`;
}

function tagFor(path: string): string {
  const tag = TAGS.find(candidate => candidate.prefixes.some(prefix => path === prefix || path.startsWith(prefix)));
  if (!tag) throw new Error(`No OpenAPI tag covers ${path}; add a prefix to TAGS in buildSpec.ts`);
  return tag.name;
}

/** Remove generator noise so the committed YAML stays readable and stable. */
function tidy(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(tidy);
  if (!value || typeof value !== 'object') return value;
  const result: JsonSchema = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === '$schema' || key === '$id') continue;
    if (key === 'minimum' && child === Number.MIN_SAFE_INTEGER) continue;
    if (key === 'maximum' && child === Number.MAX_SAFE_INTEGER) continue;
    result[key] = tidy(child);
  }
  return result;
}

function schemaRef(schema: z.ZodType, context: string): JsonSchema {
  const id = apiSchemas.get(schema)?.id;
  if (!id) throw new Error(`${context}: register the schema in openapi/schemas.ts with component()`);
  return { $ref: `${COMPONENT_PREFIX}${id}` };
}

function errorContent(doc: RouteDoc | undefined): Record<string, unknown> {
  const schema = doc?.errors === 'envelope' ? ErrorEnvelope : LegacyError;
  return { 'application/json': { schema: schemaRef(schema, 'error schema') } };
}

function queryTypeName(doc: RouteDoc, key: string): string | undefined {
  if (!doc.query) return undefined;
  const id = apiQuerySets.get(doc.query)?.id;
  if (!id) throw new Error(`${key} query: register the parameter set in openapi/schemas.ts with querySet()`);
  return id;
}

function queryParameters(doc: RouteDoc): unknown[] {
  if (!doc.query) return [];
  const schema = z.toJSONSchema(doc.query, { io: 'input' }) as { properties?: Record<string, JsonSchema>; required?: string[] };
  return Object.entries(schema.properties ?? {}).map(([name, property]) => {
    const { description, ...rest } = property;
    return {
      name,
      in: 'query',
      required: schema.required?.includes(name) ?? false,
      ...(description ? { description } : {}),
      schema: tidy(rest),
    };
  });
}

function describeHeader(header: HeaderDoc): Record<string, unknown> {
  return {
    required: header.required ?? false,
    description: header.description,
    schema: { type: 'string', ...(header.maxLength ? { maxLength: header.maxLength } : {}), ...(header.pattern ? { pattern: header.pattern } : {}) },
  };
}

function parameters(route: RegisteredRoute, doc: RouteDoc | undefined): unknown[] {
  const path = pathParameterNames(route.path).map(({ name, wildcard }) => {
    const description = doc?.pathParams?.[name] ?? (wildcard ? 'Remaining path; may contain `/`.' : undefined);
    return { name, in: 'path', required: true, ...(description ? { description } : {}), schema: { type: 'string' } };
  });
  const headers = (doc?.headers ?? []).map(header => ({
    name: header.name,
    in: 'header',
    ...describeHeader(header),
  }));
  return [...path, ...(doc ? queryParameters(doc) : []), ...headers];
}

function requestBody(doc: RouteDoc, key: string): Record<string, unknown> | undefined {
  if (!doc.requestBody) return undefined;
  const { schema, description, multipartFiles } = doc.requestBody;
  const ref = schemaRef(schema, `${key} request body`);
  const content: Record<string, unknown> = { 'application/json': { schema: ref } };
  if (multipartFiles) {
    const name = (ref.$ref as string).slice(COMPONENT_PREFIX.length);
    content['multipart/form-data'] = {
      schema: {
        type: 'object',
        required: ['payload'],
        properties: {
          payload: { type: 'string', description: `The \`${name}\` as a JSON string.`, contentMediaType: 'application/json' },
          files: { type: 'array', maxItems: multipartFiles.maxFiles, items: { type: 'string', contentMediaType: 'application/octet-stream' } },
        },
      },
    };
  }
  return { required: true, ...(description ? { description } : {}), content };
}

function responseContent(response: ResponseDoc, doc: RouteDoc | undefined, status: string, key: string) {
  if (response.schema) return { [response.contentType ?? 'application/json']: { schema: schemaRef(response.schema, `${key} ${status} response`) } };
  // An OpenAPI 3.1 media type without a schema represents the raw binary body.
  if (response.contentType) return { [response.contentType]: response.binary ? {} : { schema: { type: 'string' } } };
  if (Number(status) >= 400 && doc?.errors !== 'empty') return errorContent(doc);
}

function responses(route: RegisteredRoute, doc: RouteDoc | undefined, key: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const documented = doc?.responses ?? { 200: { description: 'Success. The response body is not documented yet.' } };
  for (const [status, response] of Object.entries(documented)) {
    const content = responseContent(response, doc, status, key);
    const headers = response.headers && Object.fromEntries(response.headers.map(header => [header.name, describeHeader(header)]));
    result[status] = { description: response.description, ...(headers ? { headers } : {}), ...(content ? { content } : {}) };
  }
  if (doc?.errors === 'empty') return result;
  const prefix = doc?.errors === 'envelope' ? 'Envelope' : 'Legacy';
  if (['member', 'instanceToken', 'mcp'].includes(route.auth) && !result['401']) {
    result['401'] = { $ref: `${RESPONSE_PREFIX}${prefix}Unauthorized` };
  }
  if (route.permission && !result['403']) result['403'] = { $ref: `${RESPONSE_PREFIX}${prefix}Forbidden` };
  if (goalTaskGuarded(route)) {
    // The guard answers in the legacy shape, whatever the route itself uses.
    const legacy = { 'application/json': { schema: schemaRef(LegacyError, 'error schema') } };
    result['404'] ??= { description: 'Not found, or the task belongs to another user\'s goal.', content: legacy };
    if (route.method !== 'get') result['409'] ??= { description: 'The task belongs to a goal; use the goal controls.', content: legacy };
  }
  result.default = { $ref: `${RESPONSE_PREFIX}${prefix}UnexpectedError` };
  return result;
}

const GOAL_TASK_GUARD_NOTE = 'When the task, session or correlation id belongs to a goal, only the goal owner can use this route (others get `404`), and only for reads: other methods answer `409` and the goal controls must be used instead.';

function segments(path: string): string[] {
  return path.split('/').filter(Boolean);
}

/** Whether `requireGoalTaskOwnership`, mounted with `app.use`, can act on the route. */
export function goalTaskGuarded(route: Pick<RegisteredRoute, 'path'>): boolean {
  const routeSegments = segments(route.path);
  return GOAL_TASK_GUARD_MOUNTS.some(mount => {
    // An `app.use` mount matches its path and everything beneath it.
    const mountSegments = segments(mount).filter(segment => !segment.startsWith('*'));
    // The guard only looks a goal up when the id segment holds an id, so a
    // literal route segment such as `/api/tasks/stats` is not affected by it.
    return mountSegments.length <= routeSegments.length && mountSegments.every((segment, index) =>
      segment.startsWith(':') ? routeSegments[index].startsWith(':') : segment === routeSegments[index]);
  });
}

/** Identity and prose of an operation; undocumented routes get generated values. */
function describeOperation(route: RegisteredRoute, doc: RouteDoc | undefined): Operation {
  const permissionNote = route.permission ? `Requires the \`${route.permission}\` instance permission.` : undefined;
  const guardNote = goalTaskGuarded(route) ? GOAL_TASK_GUARD_NOTE : undefined;
  const description = [doc ? doc.description : 'This route is registered but not documented yet.', permissionNote, guardNote]
    .filter(Boolean).join('\n\n');
  return {
    operationId: doc?.operationId ?? autoOperationId(route.method, route.path),
    summary: doc?.summary ?? `${route.method.toUpperCase()} ${expressPathToOpenApi(route.path)}`,
    ...(description ? { description } : {}),
    tags: doc?.tags ?? [tagFor(route.path)],
    ...(doc?.deprecated || /^\/api\/agent-(definitions|runs)(?:\/|$)/.test(route.path) ? { deprecated: true } : {}),
  };
}

function buildOperation(route: RegisteredRoute): Operation {
  const key = routeKey(route);
  const doc = ROUTE_DOCS[key];
  const params = parameters(route, doc);
  const body = doc ? requestBody(doc, key) : undefined;
  const queryType = doc ? queryTypeName(doc, key) : undefined;
  return {
    ...describeOperation(route, doc),
    security: SECURITY[route.auth],
    ...(params.length ? { parameters: params } : {}),
    ...(body ? { requestBody: body } : {}),
    responses: responses(route, doc, key),
    ...(queryType ? { 'x-propr-query-type': queryType } : {}),
    'x-propr-auth': route.auth,
    ...(route.permission ? { 'x-propr-permission': route.permission } : {}),
    ...(doc ? {} : { 'x-undocumented': true }),
    ...(!doc?.errors || doc.errors === 'legacy' ? { 'x-legacy-error': true } : {}),
  };
}

/** Shared error responses, in the legacy shape and in the common envelope. */
function componentResponses(): Record<string, unknown> {
  const responses: Record<string, unknown> = {};
  for (const [prefix, schema] of [['Envelope', ErrorEnvelope], ['Legacy', LegacyError]] as const) {
    const content = { 'application/json': { schema: schemaRef(schema, 'error schema') } };
    responses[`${prefix}Unauthorized`] = { description: 'Authentication is missing or invalid.', content };
    responses[`${prefix}Forbidden`] = { description: 'The caller lacks the instance permission named in `x-propr-permission`.', content };
    responses[`${prefix}UnexpectedError`] = { description: 'Unexpected error.', content };
  }
  return responses;
}

function componentSchemas(): Record<string, JsonSchema> {
  const { schemas } = z.toJSONSchema(apiSchemas, { uri: id => `${COMPONENT_PREFIX}${id}` }) as { schemas: Record<string, JsonSchema> };
  return Object.fromEntries(Object.keys(schemas).sort().map(id => [id, tidy(schemas[id]) as JsonSchema]));
}

function assertConsistent(routes: RegisteredRoute[]): void {
  const keys = new Set(routes.map(routeKey));
  const stale = Object.keys(ROUTE_DOCS).filter(key => !keys.has(key));
  if (stale.length) throw new Error(`ROUTE_DOCS annotates routes that are not registered: ${stale.join(', ')}`);
  const templates = new Map<string, string>();
  for (const route of routes) {
    const path = expressPathToOpenApi(route.path);
    const shape = path.replace(/\{[^}]+\}/g, '{}');
    const existing = templates.get(shape);
    if (existing && existing !== path) throw new Error(`OpenAPI paths ${existing} and ${path} differ only in parameter names`);
    templates.set(shape, path);
  }
}

/** Build the OpenAPI 3.1 document for every registered dashboard API route. */
export function buildOpenApiDocument(routes: RegisteredRoute[] = listRegisteredRoutes()): OpenApiDocument {
  assertConsistent(routes);
  const paths: OpenApiDocument['paths'] = {};
  const operationIds = new Set<string>();
  // Code-point order, so the output does not depend on the generating machine's locale.
  const byPath = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
  const sorted = [...routes].sort((left, right) => byPath(expressPathToOpenApi(left.path), expressPathToOpenApi(right.path))
    || METHOD_ORDER.indexOf(left.method) - METHOD_ORDER.indexOf(right.method));
  for (const route of sorted) {
    const operation = buildOperation(route);
    const operationId = operation.operationId as string;
    if (operationIds.has(operationId)) throw new Error(`Duplicate operationId ${operationId}`);
    operationIds.add(operationId);
    (paths[expressPathToOpenApi(route.path)] ??= {})[route.method] = operation;
  }
  const documented = routes.filter(route => ROUTE_DOCS[routeKey(route)]).length;
  return {
    openapi: '3.1.0',
    info: {
      title: 'ProPR Dashboard API',
      version: PROPR_API_COMPATIBILITY,
      summary: 'REST API of a self-hosted ProPR instance.',
      description: INFO_DESCRIPTION,
      license: { name: 'Apache-2.0', identifier: 'Apache-2.0' },
      'x-route-coverage': { total: routes.length, documented, undocumented: routes.length - documented },
    },
    servers: [{
      url: '{origin}',
      description: 'Your ProPR API origin, for example the value of `API_PUBLIC_URL`.',
      variables: { origin: { default: 'http://localhost:4000' } },
    }],
    tags: TAGS.map(({ name, description }) => ({ name, description })),
    paths,
    components: {
      schemas: componentSchemas(),
      responses: componentResponses(),
      securitySchemes: {
        sessionCookie: {
          type: 'apiKey',
          in: 'cookie',
          name: 'connect.sid',
          description: 'Browser session created by the GitHub OAuth login (express-session\'s default cookie name, which auth.ts keeps).',
        },
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'A GitHub token (when `ENABLE_BEARER_AUTH` is not `false`) or a desktop/CLI instance token (`propr_it_…`).',
        },
        extensionBearer: { type: 'http', scheme: 'bearer', description: 'Ephemeral, run-scoped extension gateway token. Not a GitHub, Connect or MCP OAuth grant.' },
        dotWorkerBearer: { type: 'http', scheme: 'bearer', description: 'A Dot worker OAuth access token with dedicated /api/mcp/dot audience and dot-worker scope, or a legacy registered worker bearer. Browser, GitHub, instance and ordinary MCP credentials do not authorize Dot checkout.' },
        mcpOAuth: {
          type: 'oauth2',
          description: 'OAuth 2.1 access token issued to MCP clients by `/authorize` and `/token` (PKCE, public clients). Every token carries `read`, which is all `/api/mcp` itself requires; each MCP tool then checks its own scope, as listed in the MCP guide (docs/features/mcp).',
          flows: {
            authorizationCode: {
              authorizationUrl: '/authorize',
              tokenUrl: '/token',
              scopes: Object.fromEntries(MCP_SCOPES.map(scope => [scope, `MCP \`${scope}\` scope`])),
            },
          },
        },
        webhookSignature: {
          type: 'apiKey',
          in: 'header',
          name: 'X-Hub-Signature-256',
          description: 'HMAC SHA-256 signature of the body with `GH_WEBHOOK_SECRET`.',
        },
        fleetSecret: {
          type: 'apiKey',
          in: 'header',
          name: 'x-propr-fleet-secret',
          description: 'The hosted Fleet control secret, `PROPR_FLEET_CONTROL_SECRET`. The routes that accept it are registered only when that secret is configured.',
        },
      },
    },
  };
}
