/**
 * Sprites side of physical agent-run admission. A run's execution handle is
 * `<Sprite name>:<input path>`: the input path is unique per run and appears
 * in the command line of the run's (detached) session, so the session can be
 * told apart from a later run on the same Sprite after the pool restored and
 * reused it. Removing an execution never touches another run's session or
 * deletes a (reusable) Sprite.
 */
import { createHash } from 'node:crypto';
import type { AgentRuntimeAdmission } from '../types.js';
import type { SpriteClient } from './spritesProvisioning.js';
import { spriteGone } from './spritesInventory.js';
import { spriteInbox } from './spritesRun.js';

type Lookup = Partial<Pick<SpriteClient, 'getSprite'>>;
type Sessions = { listSessions(): Promise<Array<{ id: string; command: string; workdir: string; tty: boolean }>>; killSession(id: string, signal?: string, timeout?: string): Promise<{ processAll(handler: () => void): Promise<void> }> };

export function spriteExecutionHandle(sprite: string, inputPath: string): string {
    return `${sprite}:${inputPath}`;
}

function parseHandle(handle: string): { sprite: string; inputPath: string } {
    const separator = handle.indexOf(':');
    const sprite = handle.slice(0, separator);
    const inputPath = handle.slice(separator + 1);
    if (separator <= 0 || !/^[a-z0-9-]+$/.test(sprite) || !inputPath.startsWith(spriteInbox + '/')) throw new Error('Invalid Sprite execution handle');
    return { sprite, inputPath };
}

/** Fenced per runner: the Sprites account the token belongs to, never the token itself. */
export function spritesAdmissionIdentity(token: string): string {
    return `sprites:${createHash('sha256').update(token).digest('hex').slice(0, 32)}`;
}

/**
 * Removes the run's execution and resolves once the Sprite confirms it gone:
 * a deleted Sprite or a session list without the run's session. Only the run's
 * own session (matched by its unique input path) is killed. A session that
 * survives the kill throws, so the holder stays charged and recovery retries:
 * the Sprite itself is never deleted here, because the pool may restore and
 * hand it to another run between this check and a deletion, and a deletion by
 * the reusable Sprite name would then end that run too.
 */
export async function removeSpriteExecution(client: Lookup, handle: string): Promise<void> {
    const { sprite: name, inputPath } = parseHandle(handle);
    if (!client.getSprite) throw new Error('This Sprites client cannot look up Sprites; the execution cannot be confirmed gone');
    let sprite: Sessions;
    try { sprite = await client.getSprite(name) as unknown as Sessions; }
    catch (error) { if (spriteGone(error)) return; throw error; }
    const running = async () => (await sprite.listSessions()).filter(session => !session.tty && session.command.includes(inputPath));
    let survivors: Awaited<ReturnType<typeof running>>;
    try { survivors = await running(); }
    catch (error) { if (spriteGone(error)) return; throw error; }
    for (const session of survivors) {
        try { await (await sprite.killSession(session.id, 'SIGKILL', '10s')).processAll(() => {}); }
        catch (error) { if (spriteGone(error)) return; }
    }
    if (!survivors.length) return;
    try { if ((await running()).length === 0) return; }
    catch (error) { if (spriteGone(error)) return; throw error; }
    throw new Error(`The run's session on Sprite ${name} survived SIGKILL; its admission holder stays charged and recovery retries`);
}

/** Throws while a task Sprite of this deployment still runs a (non-TTY) agent session. */
export async function assertNoSpriteExecutions(sprites: Array<{ listSessions(): Promise<Array<{ tty: boolean; workdir: string }>> }> | undefined): Promise<void> {
    if (!sprites) throw new Error('Sprites inventory unavailable; cannot confirm no Sprite execution survives');
    for (const sprite of sprites) {
        const sessions = await sprite.listSessions();
        if (sessions.some(session => !session.tty && session.workdir.startsWith(spriteInbox))) {
            throw new Error('Agent admission state missing while Sprite executions survive; drain before recovery');
        }
    }
}

/**
 * Sprites take part in admission at dispatch: `runAgent` takes the holder, and
 * the run attaches `<Sprite>:<input path>` once its Sprite is leased, before
 * anything is uploaded or started. The pool's own Sprite leases stay
 * underneath (they protect the provider quota). Recovery kills the run's own
 * session and keeps the holder charged while it survives (never deleting the
 * pooled Sprite); the owner checks the same after its run settled, since a
 * detached session can outlive its connection by up to a minute. The session
 * is spawned inert (its launcher waits on a start gate) and the gate opens only
 * after `confirmHeld`: a recovery that saw no session released the holder, so
 * the check fails and the gate never opens; a recovery after the check finds the
 * inert session by its input path and kills it, so a late gate starts nothing.
 */
export function spritesRuntimeAdmission(token: () => string, client: (token: string) => Promise<Lookup>,
    taskSprites: (token: string) => Promise<Parameters<typeof assertNoSpriteExecutions>[0]>): AgentRuntimeAdmission {
    const remove = async (handle: string) => { const value = token(); await removeSpriteExecution(await client(value), handle); };
    return {
        boundary: 'dispatch',
        identity: async () => spritesAdmissionIdentity(token()),
        assertEmpty: async () => assertNoSpriteExecutions(await taskSprites(token())),
        removeExecution: remove,
        confirmExecutionGone: remove,
    };
}
