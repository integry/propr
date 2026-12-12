/** Companion entrypoint. Read one policy from stdin, serve the shared volume until stopped. */
import { readFileSync } from 'node:fs';
import { EGRESS_CONTAINER_SOCKET_DIR } from './egressBridge.js';
import { startRunnerProxy } from './runnerEgress.js';

const proxy = await startRunnerProxy(EGRESS_CONTAINER_SOCKET_DIR, JSON.parse(readFileSync(0, 'utf8')));
process.stdout.write('ready\n');
async function stop() {
    await proxy.close();
    process.stdout.write(JSON.stringify(proxy.stats()) + '\n');
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
