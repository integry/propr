import path from 'node:path';
import { CredentialBrokerError, MAX_RETURNED_CREDENTIAL_BYTES } from '../../credentials/broker.js';
import { CredentialStoreLeaseRevokedError, CredentialStoreLockTimeoutError } from '../../credentials/credentialStoreLock.js';
import { providerCredentialManifests, refreshableCredentialPaths } from '../../credentials/providerManifests.js';
import { PI_REMOTE_SOURCE_DIR, remoteCredentialStoreTarget } from '../remoteRunMounts.js';
import { MachinesExecResponseError, MachinesHttpError, type MachinesApi } from './api.js';

// Only display paths from the fixed launch contract, never canonical host paths or arbitrary recovery data.
const stores = new Set<string>();
const outputs = new Set<string>();
for (const manifest of providerCredentialManifests()) {
    const target = manifest.provider === 'pi' ? PI_REMOTE_SOURCE_DIR : remoteCredentialStoreTarget(manifest.provider, manifest.store);
    if (!target) continue;
    stores.add(target);
    for (const file of refreshableCredentialPaths(manifest)) outputs.add(path.posix.join(target, file));
}

export function credentialStoreLabel(target: string): string {
    return stores.has(target) ? target : 'credential store';
}

function systemErrorCode(error: unknown): string | undefined {
    if (!(error instanceof Error) || !('code' in error)) return;
    const code = error.code;
    const known = ['EACCES', 'EPERM', 'EROFS', 'EISDIR', 'ENOTDIR', 'ENOENT', 'ENOSPC', 'EIO',
        'ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT'];
    if (typeof code === 'string' && known.includes(code)) return code;
}

// Never quote free-form text: HTTP errors can echo the request, JSON.parse includes input,
// and neither new tokens nor their encodings are necessarily in the launch redaction set.
function safeCause(error: unknown): string {
    if (error instanceof MachinesHttpError) {
        const status = error.status;
        return Number.isInteger(status) && status >= 100 && status <= 599 ? 'MachinesHttpError: HTTP ' + status : 'MachinesHttpError';
    }
    if (error instanceof MachinesExecResponseError) {
        return 'Invalid Fly exec response' + (error.signal ? ' (signal ' + error.signal + ')' : '')
            + (error.exitCode ? ' (exit code ' + error.exitCode + ')' : '');
    }
    if (error instanceof CredentialStoreLockTimeoutError) return 'CredentialStoreLockTimeoutError: timed out waiting for the store lock';
    if (error instanceof CredentialStoreLeaseRevokedError) return 'CredentialStoreLeaseRevokedError: store lock was taken over';
    if (error instanceof CredentialBrokerError) return 'CredentialBrokerError: broker refused the credential update';
    if (error instanceof DOMException && error.name === 'TimeoutError') return 'TimeoutError: request timed out';
    if (error instanceof DOMException && error.name === 'AbortError') return 'AbortError: request aborted';
    if (error instanceof SyntaxError) return 'SyntaxError: invalid JSON response';
    if (!(error instanceof Error)) return 'unknown failure';
    const code = systemErrorCode(error) ?? systemErrorCode(error.cause);
    const kind = error instanceof TypeError ? 'TypeError' : 'Error';
    return kind + (code ? ': ' + code : ' (details withheld)');
}

function guestDiagnostic(stderr: unknown): string {
    if (typeof stderr !== 'string' || !stderr.trim()) return 'no stderr';
    // Recognize only fixed diagnostics emitted by the Python export helper, not filenames or tracebacks.
    const known = ['ValueError: Invalid credential file', 'ValueError: Incomplete credential file',
        'PermissionError: [Errno 13] Permission denied', 'OSError: [Errno 40] Too many levels of symbolic links',
        'NotADirectoryError: [Errno 20] Not a directory', 'IsADirectoryError: [Errno 21] Is a directory'];
    return known.find(line => stderr.includes(line)) ?? 'stderr withheld';
}

class ExportFailure extends Error {
    constructor(readonly diagnostic: string) { super(diagnostic); }
}

export function flyWriteBackReason(error: unknown): string {
    return error instanceof ExportFailure ? error.diagnostic : 'broker write-back failed: ' + safeCause(error);
}

/** A missing guest file is not an export failure. All other failures must keep the Machine for recovery. */
export async function readFlyExport(file: string, exec: () => ReturnType<MachinesApi['exec']>) {
    const label = outputs.has(file) ? file : 'guest file';
    const failure = (reason: string) => new ExportFailure('export failed for ' + label + ': ' + reason);
    let response;
    try {
        response = await exec();
    } catch (error) {
        throw failure('exec request failed: ' + safeCause(error));
    }
    const { exit_code: code, stdout, stderr } = response;
    if (code !== 0) {
        const exit = Number.isInteger(code) && code >= 1 && code <= 255 ? String(code) : 'unknown';
        throw failure('exec exit code ' + exit + ' (' + guestDiagnostic(stderr) + ')');
    }
    let exported: unknown;
    try {
        exported = JSON.parse(stdout);
    } catch {
        throw failure('SyntaxError: invalid export JSON');
    }
    if (exported === null) return null;
    if (!Array.isArray(exported) || !Number.isFinite(exported[0]) || typeof exported[1] !== 'string') {
        throw failure('invalid export payload');
    }
    const [mtimeMs, encoded] = exported;
    const content = Buffer.from(encoded, 'base64');
    if (content.length > MAX_RETURNED_CREDENTIAL_BYTES) throw failure('export exceeds the file size limit');
    if (content.toString('base64') !== encoded) throw failure('invalid base64 export');
    return { mtimeMs: mtimeMs as number, content };
}
