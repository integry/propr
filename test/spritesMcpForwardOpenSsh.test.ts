/**
 * Exercise the real Sprite OpenSSH configuration and reverse-forward/reset
 * logic without claiming the runner's 39022/39080 listeners or signalling
 * runner processes. Each scenario gets its own loopback and /proc; even
 * concurrently running test suites can use the production ports unchanged.
 */
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { SPRITES_MCP_FORWARD_PORT, SPRITES_MCP_SSHD_PORT } from '../packages/core/src/agents/runtime/sprites/spritesMcpForwardConfig.ts';

const sshdPath = [process.env.PROPR_TEST_SSHD, '/usr/sbin/sshd'].find(candidate => candidate && spawnSync(candidate, ['-V']).error === undefined
    && /OpenSSH/.test(spawnSync(candidate, ['-V'], { encoding: 'utf8' }).stderr));
const skip = !sshdPath && 'OpenSSH sshd is not installed (set PROPR_TEST_SSHD)';
const run = promisify(execFile);

// This fixture already requires Linux's /proc/net/tcp and, on root CI
// runners, mount namespaces. A runner lacking namespace support must fail
// rather than fall back to binding production ports or running host pkill.
const setup = [
    'network=$(readlink /proc/self/ns/net)',
    'pid=$(readlink /proc/self/ns/pid)',
    'init_pid=$(readlink /proc/1/ns/pid)',
    '[ "$network" != "$1" ]',
    '[ "$pid" != "$2" ]',
    '[ "$init_pid" = "$pid" ]',
    'ip link set lo up',
    // No veth endpoint leaves the namespace. Preserve the real negative
    // assertion that sshd cannot be reached on a non-loopback local address.
    'ip link add propr-test-eth type veth peer name propr-test-peer',
    'ip addr add 192.0.2.1/32 dev propr-test-eth',
    'ip link set propr-test-eth up',
    'ip link set propr-test-peer up',
    // Reserve fixed listeners (and the intentionally denied adjacent port)
    // from automatic ephemeral allocation by the API, proxy or TCP clients.
    // ip_local_reserved_ports is per network namespace, never the host here.
    'printf "%s\\n" "$3" > /proc/sys/net/ipv4/ip_local_reserved_ports',
    'shift 3',
    'exec "$@"',
].join('\n');

for (const [scenario, name] of [
    ['security', 'real sshd: loopback only, key only, and nothing but the one remote listener'],
    ['forward', 'real sshd: the forward carries streamed MCP responses through the proxy, reconnects and tears down'],
] as const) {
    test(name, { skip }, async t => {
        assert.equal(process.platform, 'linux', 'the real OpenSSH fixture requires Linux namespaces and /proc');
        const parentNetwork = fs.readlinkSync('/proc/self/ns/net');
        const parentPid = fs.readlinkSync('/proc/self/ns/pid');
        const reserved = [SPRITES_MCP_SSHD_PORT, SPRITES_MCP_FORWARD_PORT, SPRITES_MCP_FORWARD_PORT + 1].join(',');
        const uid = process.getuid!();
        const gid = process.getgid!();
        // Non-root Linux developers get CAP_NET_ADMIN in a temporary user
        // namespace for setup, then remap back to their own UID/GID before
        // launching sshd so PermitRootLogin and StrictModes are unchanged.
        const userNamespace = uid === 0 ? [] : ['--user', '--map-root-user'];
        const unprivileged = uid === 0 ? [] : ['unshare', '--user', `--map-user=${uid}`, `--map-group=${gid}`, '--'];
        const fixture = fileURLToPath(new URL('./helpers/spritesMcpForwardOpenSshFixture.ts', import.meta.url));
        const env = { ...process.env };
        delete env.NODE_TEST_CONTEXT; // nested node:test emits its own TAP, not the parent's IPC protocol
        const { stdout, stderr } = await run('unshare', [
            ...userNamespace, '--net', '--pid', '--fork', '--kill-child', '--mount-proc', '--',
            '/bin/sh', '-eu', '-c', setup, 'propr-sshd-fixture', parentNetwork, parentPid, reserved,
            ...unprivileged, process.execPath, '--import', 'tsx', fixture, scenario, sshdPath!, parentNetwork, parentPid,
        ], { env, signal: t.signal, timeout: 60_000 }).catch((error: Error & { stdout?: string; stderr?: string }) => {
            // execFile's error message does not include the child's TAP stdout.
            // Retain the actual OpenSSH assertion failures in CI diagnostics.
            if (error.stdout) t.diagnostic(error.stdout);
            if (error.stderr) t.diagnostic(error.stderr);
            throw error;
        });
        // Do not turn a child with zero executed tests into a successful test.
        assert.match(stdout, /^# pass 1$/m, stdout + stderr);
        assert.match(stdout, /^# fail 0$/m, stdout + stderr);
        assert.match(stdout, /^# skipped 0$/m, stdout + stderr);
    });
}
