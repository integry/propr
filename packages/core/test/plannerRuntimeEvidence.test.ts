import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { DockerRuntime } from '../src/agents/runtime/dockerRuntime.js';
import { AgentRunSpecBuilder, agentRunNetwork } from '../src/agents/runtime/agentRunSpec.js';
import { launchResolvedRun } from '../src/agents/runtime/providerRunLaunch.js';
import { beginPlannerRuntimeCall, plannerRuntimeKnownStopped, sealPlannerRuntimeEvidence, withPlannerRuntimeEvidence, witnessPlannerRuntime } from '../src/agents/runtime/plannerRuntimeEvidence.js';
import { closeConnection } from '../src/db/connection.js';

after(closeConnection);

const spec = new AgentRunSpecBuilder({ agentType: 'codex', image: 'fixture-image', name: 'planner-stop-fixture', stdin: false,
    workdir: '/', network: agentRunNetwork('bridge'), security: {}, workspace: { mode: 'none' } }).command('fixture').build();

test('exceptional local Docker call settles only after its exact handle wait, release and terminal inspection', async () => {
    for (const [docker, liveness, cleanupFails, expected] of [
        [true, 'not_found', false, true], [true, 'stopped', false, true],
        [true, 'running', false, false], [true, 'unavailable', false, false],
        [true, 'not_found', true, false], [false, 'stopped', false, false],
    ] as const) {
        let waited = false;
        let released = false;
        let inspected = 0;
        const runtime = Object.assign(docker ? Object.create(DockerRuntime.prototype) : {}, {
            kind: 'docker', capabilities: { supportsBindMounts: false, workspaceTransports: [] },
            start: () => ({
                wait: async () => { waited = true; throw new Error('cancelled'); },
                release: async () => { if (cleanupFails) throw new Error('release failed'); released = true; },
                inspect: async () => { assert.ok(waited && released); inspected++; return { liveness }; },
            }),
        });
        await withPlannerRuntimeEvidence('draft', 'run', async () => {
            await assert.rejects(() => witnessPlannerRuntime((observe, starting, observeFailure) => launchResolvedRun({
                runtime, resolved: spec, mode: 'none', options: { taskId: 'draft', timeout: 1000 },
            }, { witness: { observe, starting, observeFailure } }), async () => {}, () => {}), /cancelled|release failed/);
            assert.equal(plannerRuntimeKnownStopped('draft', 'run'), expected, `${docker}/${liveness}/${cleanupFails}`);
            assert.equal(inspected, docker && !cleanupFails ? 1 : 0);
        });
    }
});

test('one unresolved launch cannot be erased by a stopped fallback; a sealed run cannot launch late work', async () => {
    await withPlannerRuntimeEvidence('draft', 'run', async () => {
        beginPlannerRuntimeCall();
        beginPlannerRuntimeCall()?.();
        assert.equal(sealPlannerRuntimeEvidence('draft', 'run'), false);
    });
    await withPlannerRuntimeEvidence('draft', 'other', async () => {
        beginPlannerRuntimeCall()?.();
        assert.equal(sealPlannerRuntimeEvidence('draft', 'run'), false);
        assert.equal(sealPlannerRuntimeEvidence('draft', 'other', true), true);
        assert.throws(() => beginPlannerRuntimeCall(), /sealed/);
    });
});

test('Dot planner work needs its exact completed queue result; expiry or a mismatched receipt remains unconfirmed', async () => {
    const { DotAgent } = await import('../src/agents/impl/DotAgent.js');
    type Work = import('../src/agents/dot/DotAgentQueue.js').DotAgentWorkSubmission;
    type WorkState = import('../src/agents/dot/DotAgentQueue.js').DotAgentWorkState;
    const model = 'dot-gpt-6.3-astra';
    for (const kind of ['completed', 'mismatched', 'expired'] as const) {
        let work: Work | undefined;
        let cancelled = 0;
        const dot = new DotAgent({ id: 'dot', alias: 'dot', type: 'dot', enabled: true, supportedModels: [model], defaultModel: model } as never, {
            queue: {
                enqueue: async input => { work = input; },
                read: async id => ({ ...work, id: kind === 'mismatched' ? 'wrong-work' : id,
                    state: kind === 'expired' ? 'expired' : 'completed', progress: [],
                    result: kind === 'expired' ? null : { status: 'succeeded', summary: 'Synthetic result' },
                }) as WorkState,
                cancel: async () => { cancelled++; return true; },
            },
            workerConfigured: () => true, now: Date.now,
            stopCheck: () => ({ check: async () => {}, close: async () => {} }),
            assertPolicy: async () => {}, wait: async () => {},
        });
        await withPlannerRuntimeEvidence('draft', `dot-${kind}`, async () => {
            await dot.analyze('Synthetic planning analysis', { repository: 'acme/repo', taskId: 'draft', model });
            assert.ok(work);
            assert.equal(plannerRuntimeKnownStopped('draft', `dot-${kind}`, true), kind === 'completed');
            assert.equal(cancelled, kind === 'expired' ? 1 : 0);
        });
    }
});
