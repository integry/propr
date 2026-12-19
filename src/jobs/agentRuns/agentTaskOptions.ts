import type { AgentTaskOptions, ExplicitExtensionItems, IssueRef, StoredAgentDefinition } from '@propr/core';
import { agentRuntimeSupportsExtensions } from '@propr/shared';
import { definitionReadsRepositories, type AgentRunWorkspace } from './workspace.js';
import { agentRunToolPolicy, type AgentRunMcpGrant, type AgentRunPhase } from './toolPolicy.js';

/** Launch options for the agent of one run phase. */
export function agentTaskOptions(input: {
    runId: string;
    taskId: string;
    definition: StoredAgentDefinition;
    issueRef: IssueRef;
    prompt: string;
    model: string | undefined;
    token: string;
    workspace: AgentRunWorkspace;
    /** Run-scoped ProPR MCP credential, when one was issued. */
    mcpGrant?: AgentRunMcpGrant | null;
    /** Defaults to the report phase. */
    phase?: AgentRunPhase;
}): AgentTaskOptions {
    const { runId, taskId, definition, issueRef, prompt, model, token, workspace, mcpGrant, phase = 'report' } = input;
    const repositoryReadable = definitionReadsRepositories(definition) && workspace.promptWorkspace.repositoriesReadable;
    // Web and MCP are enforced by the runtime; repository access through `repositoryAccess`.
    const toolPolicy = agentRunToolPolicy({ phase, capabilities: definition.capabilities, mcpGrant });
    return {
        // Library items that apply automatically plus the automation's added ones,
        // resolved against the current library revision at launch.
        extensions: {
            autoApply: true,
            servers: [...(definition.extensions?.servers ?? [])],
            skills: [...(definition.extensions?.skills ?? [])],
            repositories: definition.repositories,
            allowWrite: phase === 'action',
        },
        worktreePath: workspace.worktreePath,
        issueRef,
        prompt,
        model,
        // Without repository_read the adapter mounts no clones and mints no repository token.
        githubToken: repositoryReadable ? token : '',
        ...(repositoryReadable ? {} : { repositoryAccess: 'none' as const }),
        branchName: workspace.branchName,
        taskId,
        toolPolicy,
        metadata: { agentRunId: runId, agentDefinitionId: definition.id },
    };
}

/**
 * The library items a run phase adds explicitly, as `agentTaskOptions`
 * requests them (and the launch resolves their repositories), or undefined
 * when it adds none: its ProPR MCP grant is planned for a listed runner that
 * can apply them.
 */
export function explicitRunExtensions(definition: StoredAgentDefinition, issueRef: IssueRef, phase: AgentRunPhase = 'report'): ExplicitExtensionItems | undefined {
    const servers = definition.extensions?.servers ?? [];
    const skills = definition.extensions?.skills ?? [];
    if (!servers.length && !skills.length) return undefined;
    const repositories = definition.repositories ?? [`${issueRef.repoOwner}/${issueRef.repoName}`];
    return { servers: [...servers], skills: [...skills], repositories: [...repositories], allowWrite: phase === 'action' };
}

/**
 * The execution step of a run phase, recording the agent and model it
 * actually resolved: a definition without an alias or model runs on defaults
 * that may change later, so the task's identity comes from this record. An
 * unresolved model is left unrecorded rather than guessed.
 */
export function agentRunExecutionUpdate(alias: string, model: string | undefined): { reason: string; historyMetadata?: Record<string, unknown> } {
    const reason = `Running agent ${alias}`;
    if (!model) return { reason };
    return { reason, historyMetadata: { model, executionRouting: { model, agentAlias: alias } } };
}

/**
 * Whether this launch may receive extension library items, so the run
 * executes under the network-policy scope they need. Decided without reading
 * the library: the scope must exist before the launch resolves its items.
 * Both run phases request extensions in agentTaskOptions above.
 */
export function launchCarriesExtensions(resolved: { agent: unknown }): boolean {
    const config = (resolved.agent as { config?: { type: string; cliVersionResolved?: string } }).config;
    // The runtimes the capability map enables for library items (`executeWithExtensions`).
    return !!config && agentRuntimeSupportsExtensions(config.type, config.cliVersionResolved);
}
