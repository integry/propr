import { selectMonitoredBranch } from '@propr/shared';
import { McpError } from './config.js';

export function selectedRepository<T extends { name: string; baseBranch?: string }>(repos: T[], name: string, branch?: string): T {
  try { return selectMonitoredBranch(repos, name, branch); }
  catch (error) { throw new McpError('PRECONDITION_FAILED', (error as Error).message, 409); }
}
