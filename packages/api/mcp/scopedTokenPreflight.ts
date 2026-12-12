import { z } from 'zod';
import { McpError } from './config.js';
import type { McpTool, ToolDeps } from './tools.js';
import { isScopedTokenRepository, scopedTokenPreflightFailure } from '../services/scopedTokenPreflight.js';

export function addScopedTokenPreflightTool(tools: McpTool[], deps: ToolDeps): void {
  tools.push({
    name: 'check_scoped_agent_token',
    description: 'Run the backend GitHub token preflight for an enabled repository: mint the same scoped agent token as a launch, verify read access and write denial, and revoke it. An outside private repository is tested only when a real negative control exists. Returns a secret-free scope and probe report; does not launch a task or push a Git ref. Requires instance runtime-management permission and repository access.',
    scope: 'execute',
    permission: 'instance.manage_runtime',
    // No persistent operation: a diagnostic creates no task, ref, or stored receipt.
    readOnly: true,
    schema: z.object({ repository: z.string().refine(isScopedTokenRepository) }).strict(),
    async run({ principal, args }) {
      await deps.policy.repository(principal, args.repository);
      if (!deps.scopedTokenPreflight) throw new McpError('TOKEN_PREFLIGHT_UNAVAILABLE', 'Scoped token preflight is unavailable.', 503);
      const report = await deps.scopedTokenPreflight(args.repository);
      if (!report.scope) return { status: 200, data: report };
      // A repository-limited MCP delegation cannot discover other installation repository names or IDs.
      const granted = new Set(principal.grant.repositories.map(repository => repository.toLowerCase()));
      const visible: typeof report.scope.repositories = [];
      for (const repo of report.scope.repositories) {
        if (repo.fullName.toLowerCase() === args.repository.toLowerCase()) { visible.push(repo); continue; }
        if (!granted.has(repo.fullName.toLowerCase())) continue;
        try { await deps.policy.repository(principal, repo.fullName); visible.push(repo); }
        catch (error) { if (!(error instanceof McpError) || error.code !== 'REPOSITORY_FORBIDDEN') throw error; }
      }
      return { status: 200, data: { ...report, scope: { ...report.scope, repositories: visible,
        omittedRepositories: report.scope.repositories.length - visible.length } } };
    },
  });
}

export async function requirePlanScopedToken(repository: string, check: ToolDeps['scopedTokenPreflight']): Promise<void> {
  if (!check) return; // Mounts without GitHub execution services (e.g. isolated MCP catalog fixtures).
  const report = await check(repository);
  if (!report.ok) {
    // Don't return repository lists or grant permissions to the plan caller.
    throw new McpError('PLAN_AGENT_TOKEN_PREFLIGHT_FAILED', 'Plan was not started: ' + scopedTokenPreflightFailure(report), 409,
      { stage: 'precondition' });
  }
}
