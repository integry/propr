import { execFile } from 'node:child_process';
import { DOCKER_CONTAINER_FILE_LIMIT_BYTES, extractSingleFileFromTar as extractSingleTarFile } from '@propr/shared';

export { DOCKER_CONTAINER_FILE_LIMIT_BYTES };

const COPY_TIMEOUT_MS = 60_000;

/**
 * The first regular file in a tar stream (`docker cp <container>:<file> -`
 * writes exactly one), or null when the archive holds none.
 */
export function extractSingleFileFromTar(archive: Buffer): Buffer | null {
    const file = extractSingleTarFile(archive);
    return file ? Buffer.from(file.buffer, file.byteOffset, file.byteLength) : null;
}

/** A file from a (stopped) container through `docker cp`, or null when it does not exist. */
export function readDockerContainerFile(
    container: string,
    filePath: string,
    dockerEnvironment?: Readonly<Record<string, string>>,
): Promise<Buffer | null> {
    return new Promise((resolve, reject) => {
        execFile('docker', ['cp', `${container}:${filePath}`, '-'], {
            encoding: 'buffer', timeout: COPY_TIMEOUT_MS, maxBuffer: DOCKER_CONTAINER_FILE_LIMIT_BYTES + 64 * 1024,
            env: dockerEnvironment ? { ...process.env, ...dockerEnvironment } : process.env,
        }, (error, stdout, stderr) => {
            if (error) {
                const message = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr ?? '');
                if (/Could not find the file|No such container|no such file/i.test(message)) { resolve(null); return; }
                reject(new Error(`docker cp ${container}:${filePath} failed: ${message.trim() || error.message}`));
                return;
            }
            try { resolve(extractSingleFileFromTar(stdout)); } catch (parseError) { reject(parseError as Error); }
        });
    });
}
