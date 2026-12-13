import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CredentialBrokerError, MAX_RETURNED_CREDENTIAL_BYTES } from '../packages/core/src/agents/credentials/broker.ts';
import { CredentialStoreLeaseRevokedError, CredentialStoreLockTimeoutError } from '../packages/core/src/agents/credentials/credentialStoreLock.ts';
import { MachinesClient, MachinesExecResponseError } from '../packages/core/src/agents/runtime/fly/api.ts';
import { credentialStoreLabel, flyWriteBackReason, readFlyExport } from '../packages/core/src/agents/runtime/fly/credentialDiagnostics.ts';

const privatePath = '/private/synthetic-login';
const secret = Buffer.from('synthetic token not known to the launcher').toString('base64');

test('only known credential paths and static stderr excerpts reach Fly export failures', async () => {
    assert.equal(credentialStoreLabel(privatePath), 'credential store');
    assert.equal(credentialStoreLabel('/home/node/.pi-source'), '/home/node/.pi-source');
    const fail = async (path: string, stderr: string, code: number) =>
        readFlyExport(path, async () => ({ exit_code: code, stdout: secret, stderr })).catch(flyWriteBackReason);
    assert.equal(await fail(privatePath, secret, 127), 'export failed for guest file: exec exit code 127 (stderr withheld)');
    assert.equal(await fail(privatePath, secret, 999999), 'export failed for guest file: exec exit code unknown (stderr withheld)');
    const file = '/home/node/.local/share/opencode-source/auth.json';
    const permission = 'PermissionError: [Errno 13] Permission denied';
    assert.equal(await fail(file, permission + ': ' + privatePath + secret, 1), 'export failed for ' + file + ': exec exit code 1 (' + permission + ')');
});

test('missing files are benign; transport, shape and size errors remain distinct without exposing payloads', async () => {
    const read = (stdout: string) => readFlyExport(privatePath, async () => ({ exit_code: 0, stdout })).catch(flyWriteBackReason);
    const prefix = 'export failed for guest file: ';
    assert.equal(await read('null'), null);
    assert.equal(await read(JSON.stringify({ value: secret })), prefix + 'invalid export payload');
    assert.equal(await read(JSON.stringify([1, Buffer.alloc(MAX_RETURNED_CREDENTIAL_BYTES + 1).toString('base64')])), prefix + 'export exceeds the file size limit');
    for (const [error, detail] of [
        [new TypeError(secret, { cause: Object.assign(new Error(secret), { code: 'ECONNRESET' }) }), 'TypeError: ECONNRESET'],
        [new Error(secret), 'Error (details withheld)'],
        [new DOMException(secret, 'TimeoutError'), 'TimeoutError: request timed out'],
        [new MachinesExecResponseError(9), 'Invalid Fly exec response (signal 9)'],
    ] as const) {
        const reason = await readFlyExport(privatePath, async () => { throw error; }).catch(flyWriteBackReason);
        assert.equal(reason, prefix + 'exec request failed: ' + detail);
    }
});

test('write-back reports lock, lease, broker and filesystem failures without quoting host paths or arbitrary error fields', () => {
    for (const [error, detail] of [
        [new CredentialStoreLockTimeoutError(privatePath, 200), 'CredentialStoreLockTimeoutError: timed out waiting for the store lock'],
        [new CredentialStoreLeaseRevokedError(privatePath, 4), 'CredentialStoreLeaseRevokedError: store lock was taken over'],
        [new CredentialBrokerError(secret), 'CredentialBrokerError: broker refused the credential update'],
        [Object.assign(new Error(privatePath), { code: 'ENOSPC' }), 'Error: ENOSPC'],
        [Object.assign(new Error(privatePath), { code: secret, name: secret }), 'Error (details withheld)'],
        [secret, 'unknown failure'],
    ] as const) {
        assert.equal(flyWriteBackReason(error), 'broker write-back failed: ' + detail);
    }
});

test('Machines client preserves bounded exit metadata when Fly omits stdout or reports a signal', async t => {
    const client = new MachinesClient({ app: 'synthetic', token: 'synthetic' });
    t.mock.method(globalThis, 'fetch', async () => Response.json({ exit_code: 137, exit_signal: 9, stderr: secret }));
    const reason = await readFlyExport(privatePath, () => client.exec('fake', ['export'])).catch(flyWriteBackReason);
    assert.equal(reason, 'export failed for guest file: exec request failed: Invalid Fly exec response (signal 9) (exit code 137)');
});
