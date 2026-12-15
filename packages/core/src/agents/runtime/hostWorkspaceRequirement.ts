import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentRunSpec } from './types.js';

/**
 * Runs whose caller reads files back from a workspace on the instance after the
 * run (the plan file agent seeds a local folder and reads `plan.md` and the task
 * files from it). Only the bind transport gives the run that folder: a clone runs
 * elsewhere and returns a commit, never those files. Inside {@link withHostWorkspace}
 * every agent run requests the bind transport, so placement refuses runners
 * that cannot bind-mount (remote and provider-backed runners, Sprites, Fly) before
 * any machine is started, and an agent that also lists Docker runs there.
 */
const requirement = new AsyncLocalStorage<{ purpose: string }>();

/** Run `fn` with its agent runs requiring the workspace bind-mounted on the instance, for `purpose` (e.g. "plan generation"). */
export function withHostWorkspace<T>(purpose: string, fn: () => Promise<T>): Promise<T> {
    return requirement.run({ purpose }, fn);
}

/** The spec with the bind transport required, when a caller asked for it; specs without a workspace (`none`) are unchanged. */
export function applyHostWorkspaceRequirement(spec: AgentRunSpec): AgentRunSpec {
    const required = requirement.getStore();
    if (!required || spec.workspace.mode === 'none') return spec;
    return { ...spec, workspace: { ...spec.workspace, mode: 'bind', hostWorkspaceFor: required.purpose } };
}
