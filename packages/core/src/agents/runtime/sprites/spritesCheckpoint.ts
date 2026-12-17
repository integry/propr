import type { Sprite, StreamMessage } from '@fly/sprites';
import { checkpointV2, restoreV2 } from './spritesV2.js';
import { startupStep } from '../startupStep.js';

async function complete(stream: AsyncIterable<StreamMessage>) {
    let finished = false;
    for await (const message of stream) {
        if (message.type === 'error') throw new Error(message.error || message.data || 'Sprite checkpoint operation failed');
        finished = message.type === 'complete';
    }
    if (!finished) throw new Error('Sprite checkpoint operation ended before completion');
}

export async function createCleanCheckpoint(sprite: Sprite, version: 1 | 2, signal: AbortSignal) {
    const comment = 'propr clean setup';
    let id: string | undefined;
    if (version === 2) id = await checkpointV2(sprite, comment, signal);
    else await startupStep(signal, async () => complete(await sprite.createCheckpoint(comment)));
    const checkpoints = await startupStep(signal, () => sprite.listCheckpoints());
    const checkpoint = checkpoints.find(cp => cp.comment === comment && cp.id !== 'Current' && (!id || cp.id === id));
    if (!checkpoint) throw new Error('Missing clean Sprite checkpoint');
    return checkpoint.id;
}

export function restoreCleanCheckpoint(sprite: Sprite, version: 1 | 2, id: string, signal: AbortSignal) {
    return startupStep(signal, async () => version === 2 ? restoreV2(sprite, id, signal) : complete(await sprite.restoreCheckpoint(id)));
}
