import { AgentRunSpecBuilder, agentRunNetwork } from '../../packages/core/src/agents/runtime/agentRunSpec.ts';
import { WORKSPACE_TRANSPORT_RESULT_DIR, WORKSPACE_TRANSPORT_SCRIPT } from '../../packages/core/src/git/workspaceTransportScript.ts';

/**
 * A clone-mode Claude run, as a PR comment task starts on Fly Machines. With `FLY_CRASH_CREDENTIAL_ROOT`
 * set (inherited by the worker process), it runs with that Claude login and returns its refreshed tokens.
 */
export function flyCrashRunSpec() {
    const builder = new AgentRunSpecBuilder({
        agentType: 'claude', image: 'propr/agent', name: 'task', stdin: true, user: '0:0', network: agentRunNetwork('bridge'),
        workspace: { hostPath: '/unused', containerPath: '/home/node/workspace', readOnly: false, mode: 'clone',
            clone: { remote: 'unused', baseRef: 'base', baseCommit: '0123', branch: 'test', resultDir: WORKSPACE_TRANSPORT_RESULT_DIR, script: WORKSPACE_TRANSPORT_SCRIPT } },
    }).command('claude', '--version');
    const credentials = process.env.FLY_CRASH_CREDENTIAL_ROOT;
    if (credentials) builder.credentialBind(credentials, '/home/node/.claude', false, { provider: 'claude', store: 'config', perRun: true });
    return builder.build();
}
