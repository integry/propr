import { z } from 'zod';
import { createRunnerRoutes } from '../routes/runnerRoutes.js';
import { sharedRunnerOperations } from '../services/runnerOperations.js';
import { type McpTool, type ToolDeps, mutationShape, ok, workflow } from './tools.js';

export const LIST_RUNNERS_TOOL = 'list_runners';
export const SET_RUNNER_LIMIT_TOOL = 'set_runner_limit';

const runnerIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).describe('Runner id, as agents name it (`docker`, `gpu-box`).');

/**
 * Runner tools under the operator permissions the REST routes use: reading
 * the runners is an instance setting (`instance.manage_settings`); changing a
 * limit is a runner change (`instance.manage_members`, like every runner
 * administration route).
 */
export function addRunnerTools(tools: McpTool[], deps: ToolDeps): void {
  const operations = () => deps.runnerOperations ?? sharedRunnerOperations(deps.db);
  tools.push({
    name: LIST_RUNNERS_TOOL,
    description: 'List every runner agents can run on (built-in Docker, Sprites and Fly Machines, operator-defined, remote and provider-backed) with its kind, operating system and architecture, emulation, connection state, last seen, capabilities, inferred, operator-set and effective limit, running and waiting counts with wait reasons, rate and its source, package status, load, health (ok, disabled, disconnected, at_limit), the agents that use it and, for a provider-backed runner, its machines with state, age and cost so far. Requires the instance-settings permission. Same data as GET /api/admin/runners/status and propr runner list.',
    scope: 'manage',
    permission: 'instance.manage_settings',
    readOnly: true,
    schema: z.object({ runner: runnerIdSchema.optional().describe('Only this runner.') }).strict(),
    run: async ({ args }) => {
      const runners = await operations().list();
      const selected = args.runner ? runners.filter(runner => runner.id === args.runner) : runners;
      return ok({ runners: selected, asOf: new Date().toISOString() });
    },
  });
  const routes = createRunnerRoutes({ database: deps.db, operations: deps.runnerOperations });
  workflow(tools, {
    name: SET_RUNNER_LIMIT_TOOL,
    description: 'Set a runner\'s operator limit on concurrent runs, or clear it with null. The effective limit is the lower of this and what the runner infers from its resources; it applies to waiting launches at once, and lowering it stops no running run. Built-in runners are configured from the environment and refuse. Requires the member-administration permission, like every runner change.',
    scope: 'manage',
    permission: 'instance.manage_members',
    schema: z.object({ ...mutationShape, runner: runnerIdSchema, limit: z.number().int().positive().nullable() }).strict(),
  }, routes.setLimit, args => ({ params: { runnerId: args.runner }, body: { limit: args.limit } }));
}

/** Runner rows for the admission tool: the shared read model, or a test's. */
export function admissionRunners(deps: ToolDeps) {
  return () => (deps.runnerOperations ?? sharedRunnerOperations(deps.db)).list();
}
