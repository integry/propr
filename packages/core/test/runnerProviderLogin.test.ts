import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PLUGIN_PROVIDER_AGENT_RUNTIME, type AgentRunnerDefinition } from '@propr/shared';
import { ProviderRunnerRuntime, type ProviderRunnerRuntimeDeps } from '../src/runners/providers/runnerProviderRuntime.js';
import { RemoteLoginCleanupError, type RemoteLoginProcess, type RemoteLoginRequest } from '../src/agents/runtime/remoteLogin.js';

const RUNNER = { id: 'flym2', kind: PLUGIN_PROVIDER_AGENT_RUNTIME, enabled: true, settings: {} } as unknown as AgentRunnerDefinition;

type LoginOptions = { image?: string; location?: string; onClose?: () => Promise<void>; exclusiveMachine?: boolean };

function harness(startLogin: (request: RemoteLoginRequest, options: LoginOptions) => Promise<RemoteLoginProcess>, failRelease = false, mode: 'host' | 'ephemeral' = 'host') {
    const calls: string[] = [];
    const controller = {
        acquire: async (runner: string) => { calls.push(`acquire ${runner}`); return { machine: { runnerId: 'pm-1', mode }, claimId: 'claim-1', waitedMs: 91_000 }; },
        renew: async () => { calls.push('renew'); },
        release: async (claim: string) => { calls.push(`release ${claim}`); if (failRelease) { failRelease = false; throw new Error('Retry'); } },
    };
    const deps = {
        controller: async () => controller,
        provider: () => undefined,
        machineRuntime: (runnerId: string) => { calls.push(`runtime ${runnerId}`); return { startLogin } as never; },
    } as unknown as ProviderRunnerRuntimeDeps;
    return { runtime: new ProviderRunnerRuntime(RUNNER, deps), calls };
}

const request = (): RemoteLoginRequest => ({ agentType: 'codex', command: ['codex', 'login', '--device-auth'], directories: ['/home/node/.codex'], signal: new AbortController().signal });

test('a login on a provider-backed runner claims a machine, runs on its runner and releases the claim when it closes', async () => {
    let options: LoginOptions | undefined;
    const process = { location: 'x', close: async () => { await options?.onClose?.(); } } as unknown as RemoteLoginProcess;
    const { runtime, calls } = harness(async (_request, given) => { options = given; return process; });
    const progress: string[] = [];
    const login = await runtime.startLogin({ ...request(), onProgress: line => progress.push(line) }, { image: 'propr/agent:x' });
    assert.equal(login, process);
    assert.deepEqual(calls, ['acquire flym2', 'runtime pm-1']);
    assert.equal(options?.image, 'propr/agent:x');
    assert.equal(options?.exclusiveMachine, false, 'shared machines may already host worker runs');
    assert.equal(options?.location, 'runner flym2 (machine runner pm-1)');
    assert.ok(progress[0].startsWith('Starting a machine on runner flym2'));
    assert.match(progress[1], /Machine ready after 91 s \(runner pm-1\)/);
    await login.close();
    await options?.onClose?.();
    assert.deepEqual(calls.filter(call => call.startsWith('release')), ['release claim-1'], 'released once');
});

test('a login that cannot start on the machine releases its claim at once', async () => {
    const { runtime, calls } = harness(async () => { throw new Error('Runner pm-1 cannot run an interactive login'); });
    await assert.rejects(runtime.startLogin(request()), /cannot run an interactive login/);
    assert.deepEqual(calls.filter(call => call.startsWith('release')), ['release claim-1']);
});

test('a transient release failure is recoverable without starting another machine', async () => {
    const { runtime, calls } = harness(async () => { throw new Error('Start cancelled'); }, true);
    const outcome = await runtime.startLogin(request()).catch(error => error);
    assert.ok(outcome instanceof RemoteLoginCleanupError);
    await outcome.retry();
    assert.deepEqual(calls, ['acquire flym2', 'runtime pm-1', 'release claim-1', 'release claim-1']);
});

test('recovery confirms a provider run gone only when every machine that may hold it answers', async () => {
    // After a restart the handle is unknown here: every live machine of the runner is asked.
    const answers: Record<string, () => Promise<void>> = {};
    const machines = (ids: string[]) => ({
        controller: async () => ({ store: { live: async () => ids.map(runnerId => ({ runnerId })) } }),
        provider: () => undefined,
        machineRuntime: (runnerId: string) => ({ admission: { removeExecution: () => answers[runnerId]() } }),
    }) as unknown as ProviderRunnerRuntimeDeps;

    // The original machine is unreachable and a replacement does not hold the run: not confirmed.
    answers['pm-old'] = async () => { throw new Error('Runner pm-old is not connected'); };
    answers['pm-new'] = async () => {};
    const both = new ProviderRunnerRuntime(RUNNER, machines(['pm-old', 'pm-new']));
    await assert.rejects(both.admission!.removeExecution('run-1'), /pm-old is not connected/);
    await assert.rejects(both.admission!.confirmExecutionGone!('run-1'), /pm-old is not connected/);

    // Every machine answers: confirmed. No live machine left: every one was destroyed, the run with it.
    answers['pm-old'] = async () => {};
    await both.admission!.removeExecution('run-1');
    await new ProviderRunnerRuntime(RUNNER, machines([])).admission!.removeExecution('run-1');
});

test('an exclusive one-run provider machine may use its own primary connection', async () => {
    let options: LoginOptions | undefined;
    const process = { location: 'x', close: async () => { await options?.onClose?.(); } } as unknown as RemoteLoginProcess;
    const { runtime } = harness(async (_request, given) => { options = given; return process; }, false, 'ephemeral');
    const login = await runtime.startLogin(request());
    assert.equal(options?.exclusiveMachine, true);
    await login.close();
});
