import type { Sprite } from '@fly/sprites';
import logger from '../../../utils/logger.js';
import {
    assertRemoteLoginPath, parseRemoteFileReply, REMOTE_FILE_READ_SCRIPT, REMOTE_LOGIN_COLUMNS, REMOTE_LOGIN_HOME, REMOTE_LOGIN_ROWS,
    REMOTE_FILE_WRITE_SCRIPT, REMOTE_LOGIN_SLOT_WAIT_MS, remoteLoginEnvironment, remoteLoginFiles, sizeOpenCodeLoginPty,
    RemoteLoginCapacityError, RemoteLoginCleanupError, type RemoteLoginProcess, type RemoteLoginRequest,
} from '../remoteLogin.js';
import { SpritePoolCapacityError, type Slot, type SpritePool } from './spritesProvisioning.js';

/** The agent user's PATH on a provisioned Sprite (see `sprites-agent-setup.sh`). */
const SPRITE_LOGIN_PATH = `${REMOTE_LOGIN_HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin`;
const SU_EXEC = '/usr/local/bin/su-exec';

type LoginPool = Pick<SpritePool, 'acquire' | 'discard'> & Partial<Pick<SpritePool, 'recheckLoginRemoval'>>;

/**
 * Runs the provider login CLI with a TTY on the dedicated temporary Sprite.
 * It gets the same provisioned CLIs and is always deleted afterwards.
 */
export async function startSpriteLogin(pool: LoginPool, request: RemoteLoginRequest,
    options: { slotWaitMs?: number } = {}): Promise<RemoteLoginProcess> {
    const slotWaitMs = request.slotWaitMs ?? options.slotWaitMs ?? REMOTE_LOGIN_SLOT_WAIT_MS;
    const directories = request.directories.map(assertRemoteLoginPath);
    const files = remoteLoginFiles(request);
    let slot: Slot;
    try {
        slot = await pool.acquire(request.signal, {
            onWaiting(message, reason) {
                request.onProgress?.(reason === 'recovery' ? message : `All Sprites are in use; waiting up to ${Math.round(slotWaitMs / 1000)}s for a free one…`);
            },
        }, undefined, { maxQueueMs: slotWaitMs, login: true });
    } catch (error) {
        if (error instanceof SpritePoolCapacityError) {
            throw new RemoteLoginCapacityError('No Sprite is free for the login. Wait for the current login to finish, then try again. '
                + 'Check that your token cap leaves one Sprite available for logins.');
        }
        throw error;
    }
    const sprite: Sprite = slot.sprite;
    let closed: Promise<void> | undefined;
    const close = () => closed ??= pool.discard(sprite).catch(error => {
        logger.warn({ sprite: sprite.name, err: error }, 'Could not delete the Sprite used for an agent login');
        throw new RemoteLoginCleanupError(() => pool.recheckLoginRemoval?.(sprite) ?? pool.discard(sprite));
    });
    try {
        request.signal.throwIfAborted();
        if (directories.length > 0) {
            await sprite.execFile('sudo', ['-n', SU_EXEC, 'node', 'mkdir', '-p', '-m', '700', ...directories], { cwd: REMOTE_LOGIN_HOME, timeout: 30_000 });
        }
        // Written by the agent user, so the command owns its copies; the Sprite is deleted with them.
        for (const file of files) {
            request.signal.throwIfAborted();
            if (slot.version === 2) {
                // Keep credentials and inputs larger than the 8 KiB argument limit off the command line.
                const script = 'umask 077; mkdir -p "$(dirname "$1")" && cat > "$1" && chmod "$2" "$1"';
                await sprite.execFile('sudo', ['-n', SU_EXEC, 'node', '/bin/sh', '-c', script, 'sh', file.path, file.mode],
                    { cwd: REMOTE_LOGIN_HOME, input: file.content, signal: request.signal, timeout: 30_000 })
                    .catch(() => { throw new Error('Failed to stage Sprites 2 login file'); });
                continue;
            }
            await sprite.execFile('sudo', ['-n', SU_EXEC, 'node', '/bin/sh', '-c', REMOTE_FILE_WRITE_SCRIPT, 'sh',
                file.path, file.content.toString('base64'), file.mode], { cwd: REMOTE_LOGIN_HOME, timeout: 30_000 });
        }
        request.signal.throwIfAborted();
        const environment = remoteLoginEnvironment(request, SPRITE_LOGIN_PATH);
        // The exec size parameters alone can leave the child PTY at zero columns.
        const args = request.agentType === 'opencode' ? sizeOpenCodeLoginPty(request.command) : request.command;
        const command = sprite.spawn('sudo', ['-n', SU_EXEC, 'node', 'env', '-i', ...environment, ...args],
            { tty: true, cwd: REMOTE_LOGIN_HOME, cols: REMOTE_LOGIN_COLUMNS, rows: REMOTE_LOGIN_ROWS });
        const listeners: Array<(chunk: string) => void> = [];
        const buffered: string[] = [];
        const emit = (chunk: string) => {
            if (listeners.length === 0) buffered.push(chunk);
            else for (const listener of listeners) listener(chunk);
        };
        command.stdout.setEncoding('utf8').on('data', emit);
        command.stderr.setEncoding('utf8').on('data', emit);
        const exited = new Promise<number>((resolve, reject) => {
            command.once('exit', (code: number) => resolve(code));
            command.once('error', (error: Error) => reject(error));
        });
        exited.catch(() => {});
        return {
            location: `Sprite ${sprite.name}`,
            onOutput(listener) {
                listeners.push(listener);
                for (const chunk of buffered.splice(0)) listener(chunk);
            },
            write: input => new Promise<void>((resolve, reject) => {
                command.stdin.write(input, error => error ? reject(error) : resolve());
            }),
            exited,
            kill: () => { try { command.kill(); } catch { /* already gone */ } },
            async readFile(absolutePath) {
                const file = assertRemoteLoginPath(absolutePath);
                const result = await sprite.execFile('sudo', ['-n', '/bin/sh', '-c', REMOTE_FILE_READ_SCRIPT, 'sh', file], { cwd: '/', timeout: 30_000 });
                return parseRemoteFileReply(result.stdout.toString());
            },
            close,
        };
    } catch (error) {
        await close();
        throw error;
    }
}
