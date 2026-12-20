/**
 * Live: a real `propr runner run` on a second host, driven over SSH.
 *
 * The suite starts `propr runner run --transport stdio` on the host with
 * `ssh` and speaks the runner protocol over the SSH session's stdin and
 * stdout, as an instance would. Dropping the connection kills the local
 * `ssh`; the remote runner keeps supervising its runs, and the next `ssh`
 * starts a second `propr runner run` that relays to it through its attach
 * endpoint, exactly as on a real disconnect. Every scenario runs against the
 * host's own Docker engine (Docker Engine on Linux, Docker Desktop on macOS).
 *
 * Skipped unless these are set:
 *
 *   PROPR_RUNNER_LIVE_SSH        user@host (key-based, non-interactive) of the runner host
 *   PROPR_RUNNER_LIVE_IMAGE      image by digest with `sh` and `node`: the ProPR agent image
 *                                (`docker.io/propr/agent@sha256:...`) or a Node image
 *
 * Optional:
 *
 *   PROPR_RUNNER_LIVE_COMMAND    remote command that starts the runner (default `propr runner run`);
 *                                for example `PATH=/opt/homebrew/bin:/usr/local/bin:$PATH propr runner run`
 *                                on a Mac, whose non-interactive SSH sessions lack Homebrew and Docker on PATH
 *   PROPR_RUNNER_LIVE_DOCKER     remote Docker CLI used to inspect containers (default `docker`)
 *   PROPR_RUNNER_LIVE_EXECUTION  `native` or `emulated`: assert how the image runs (an Apple Silicon Mac: `emulated`)
 *   PROPR_RUNNER_LIVE_GRACE_SECONDS  the runner's grace window for this suite (default 20)
 *   PROPR_RUNNER_LIVE_SSH_OPTIONS    extra `ssh` options, space-separated (for example `-p 2222`)
 *
 *   npx tsx --test test/remoteRunner.live.test.ts
 *
 * Record the printed outcomes in docs/docs/operations/runner-acceptance.md.
 */
import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { Duplex } from 'node:stream';
import { promisify } from 'node:util';
import { after, before, describe, test } from 'node:test';
import type { RunnerAcceptanceTarget } from '../packages/cli/src/runner/testing/runnerAcceptance.ts';
import type { TestInstance, TestInstanceOptions } from '../packages/cli/src/runner/testing/testInstance.ts';

const host = process.env.PROPR_RUNNER_LIVE_SSH?.trim();
const image = process.env.PROPR_RUNNER_LIVE_IMAGE?.trim();
const command = process.env.PROPR_RUNNER_LIVE_COMMAND?.trim() || 'propr runner run';
const dockerCli = process.env.PROPR_RUNNER_LIVE_DOCKER?.trim() || 'docker';
const execution = process.env.PROPR_RUNNER_LIVE_EXECUTION?.trim() as 'native' | 'emulated' | undefined;
const graceSeconds = Number(process.env.PROPR_RUNNER_LIVE_GRACE_SECONDS ?? 20);
const sshOptions = (process.env.PROPR_RUNNER_LIVE_SSH_OPTIONS ?? '').split(/\s+/).filter(Boolean);
const skip = (!host || !image) && 'set PROPR_RUNNER_LIVE_SSH and PROPR_RUNNER_LIVE_IMAGE';

const SAFE = /^[A-Za-z0-9._@:/=-]+$/;
const sshArgs = () => ['-T', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=15', ...sshOptions, host!];
const record = (line: string) => console.log(`[runner-live] ${new Date().toISOString()} ${line}`);

/** One SSH session per protocol connection; the runner on the host outlives a killed session. */
class SshRunnerTarget implements RunnerAcceptanceTarget {
    readonly graceMs = graceSeconds * 1000;
    readonly runnerId = `live-${randomBytes(4).toString('hex')}`;
    private session?: ChildProcessWithoutNullStreams;

    async connect(options: TestInstanceOptions = {}): Promise<TestInstance> {
        await this.drop();
        const { TestInstance } = await import('../packages/cli/src/runner/testing/testInstance.ts');
        const { createInstanceStreamChannel } = await import('../packages/core/src/runners/runnerStreamChannel.ts');
        const remote = `${command} --transport stdio --runner-id ${this.runnerId} --instance live-acceptance --grace-seconds ${graceSeconds}`;
        const session = spawn('ssh', [...sshArgs(), remote], { stdio: ['pipe', 'pipe', 'pipe'] });
        session.stderr.on('data', (chunk: Buffer) => { if (process.env.PROPR_RUNNER_LIVE_VERBOSE === '1') process.stderr.write(`[runner] ${chunk}`); });
        this.session = session;
        const channel = createInstanceStreamChannel(Duplex.from({ readable: session.stdout, writable: session.stdin }));
        const instance = new TestInstance(channel, options);
        const exited = once(session, 'exit').then(([code]) => { throw new Error(`ssh exited with ${code} before the runner said hello`); });
        // The race handles `exited` rejecting later, when this session is killed on purpose.
        await Promise.race([instance.hello, exited]);
        assert.equal(instance.refusal, undefined, instance.refusal);
        return instance;
    }

    async drop(): Promise<void> {
        const session = this.session;
        this.session = undefined;
        if (!session || session.exitCode !== null || session.signalCode !== null) return;
        const exit = once(session, 'exit');
        session.kill('SIGKILL');
        await exit;
    }

    async containers(runId: string): Promise<string[]> {
        assert.match(runId, SAFE);
        const remote = `${dockerCli} ps --all --filter label=propr.runner.id=${this.runnerId} --filter label=propr.runner.run=${runId} --format '{{.Names}}'`;
        const { stdout } = await promisify(execFile)('ssh', [...sshArgs(), remote], { timeout: 60_000 });
        return stdout.split('\n').map(line => line.trim()).filter(Boolean);
    }

    /** Ends the session gracefully and removes anything of this runner left on the host. */
    async close(): Promise<void> {
        await this.drop();
        // No `xargs -r`: BSD xargs on macOS may not have it.
        const remote = `ids=$(${dockerCli} ps --all --quiet --filter label=propr.runner.id=${this.runnerId}); [ -z "$ids" ] || ${dockerCli} rm --force $ids`;
        await promisify(execFile)('ssh', [...sshArgs(), remote], { timeout: 60_000 }).catch(() => undefined);
    }
}

describe('a real propr runner on a second host, over SSH', { skip, timeout: 60 * 60_000 }, () => {
    let target: SshRunnerTarget;
    let scenarios: typeof import('../packages/cli/src/runner/testing/runnerAcceptance.ts');

    before(async () => {
        assert.ok(Number.isInteger(graceSeconds) && graceSeconds > 0, 'PROPR_RUNNER_LIVE_GRACE_SECONDS must be a positive whole number');
        assert.match(host!, SAFE);
        assert.match(dockerCli, SAFE);
        scenarios = await import('../packages/cli/src/runner/testing/runnerAcceptance.ts');
        target = new SshRunnerTarget();
        record(`host ${host}, runner id ${target.runnerId}, image ${image}, command "${command}", grace ${graceSeconds}s`);
    });

    after(async () => { await target?.close(); });

    test('the runner reports its host and runs the image', async () => {
        const { capabilities, probe } = await scenarios.checkCapabilities(target, image!, execution);
        record(`host ${capabilities.os}/${capabilities.hostArchitecture}, engine ${capabilities.docker.operatingSystem ?? capabilities.docker.engineOs}`
            + ` ${capabilities.docker.engineArchitecture} Docker ${capabilities.docker.version}, ${capabilities.docker.cpus} CPUs,`
            + ` ${Math.round(capabilities.docker.memoryBytes / 2 ** 30)} GiB; image ${probe.execution}`);
    });

    test('a run streams live output and completes', async () => {
        const outcome = await scenarios.checkRunCompletesWithLiveOutput(target, image!);
        record(`run ${outcome.runId} exited ${outcome.exitCode} with live output, collected and removed`);
    });

    test('ProPR MCP\'s loopback forward carries a connection from the run', async () => {
        const outcome = await scenarios.checkLoopbackForward(target, image!);
        record(`run ${outcome.runId} got "${outcome.reply}" over the forward`);
    });

    test('killing the connection mid-run and reattaching replays the missed output in order', async () => {
        const resumed = await scenarios.checkReattachResumes(target, image!);
        record(`run ${resumed.runId}: ${resumed.beforeDrop} lines before the kill, ${resumed.afterReattach} after reattaching, none lost or repeated`);
        const replayed = await scenarios.checkReplayFromAcknowledged(target, image!);
        record(`run ${replayed.runId}: unacknowledged output replayed from the spool in order`);
    });

    test('past the grace window the runner removes the run before the slot is reused', async () => {
        const outcome = await scenarios.checkGraceExpiryRemovesRun(target, image!);
        record(`run ${outcome.runId} removed by the runner ${Math.round(outcome.removedAfterMs / 1000)}s after the kill, reported lease-expired, id reused`);
    });
});
